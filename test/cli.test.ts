import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseUnifiedZero, unquotePath } from '../src/changed';
import { bundledFeed } from '../src/feed';
import { checkModel } from '../src/lookup';
import { escapeData, escapeProperty, formatAnnotations, formatCheck, formatPretty } from '../src/report';

// Runs the built CLI (npm test builds first via pretest).
const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'dist/cli.js');
const env = { ...process.env, MODEL_GRAVEYARD_CACHE_DIR: mkdtempSync(join(tmpdir(), 'mg-cli-')), NO_COLOR: '1' } as Record<string, string | undefined>;
// These tests may themselves run in GitHub Actions or inside a git hook; neither may leak in.
for (const key of Object.keys(env)) if (key.startsWith('GITHUB_') || key.startsWith('GIT_')) delete env[key];

function run(...args: string[]) {
  const res = spawnSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: 'utf8' });
  return { code: res.status, out: res.stdout, err: res.stderr };
}

function runWith(extra: Record<string, string>, cwd: string, ...args: string[]) {
  const res = spawnSync(process.execPath, [cli, ...args], { cwd, env: { ...env, ...extra }, encoding: 'utf8' });
  return { code: res.status, out: res.stdout, err: res.stderr };
}

describe('cli', () => {
  it('exits 1 and prints the report for a project with dead models', () => {
    const r = run('test/fixtures/app', '--offline', '--today', '2026-12-05');
    expect(r.code).toBe(1);
    expect(r.out).toContain('bundled snapshot');
    expect(r.out).toContain('gpt-4-turbo');
    // Paths print with the OS separator, so build the expected one with join().
    expect(r.out).toContain(`${join('test', 'fixtures', 'app', 'src', 'chat.ts')}:8:13`);
  });

  it('exits 0 for a clean project', () => {
    const r = run('test/fixtures/clean', '--offline', '--today', '2026-12-05');
    expect(r.code).toBe(0);
    expect(r.out).toContain('No retired or retiring model IDs found.');
  });

  it('emits JSON with --json', () => {
    const r = run('test/fixtures/app', '--offline', '--json', '--today', '2026-12-05');
    expect(r.code).toBe(1);
    const json = JSON.parse(r.out);
    expect(json.summary.retired).toBe(7);
    expect(json.models[0].locations[0]).toHaveProperty('file');
  });

  it('honors --fail-within', () => {
    // On 2026-12-05 the only finding in this file is gpt-5, which shuts down in 6 days.
    const args = ['test/fixtures/app/config.yaml', '--offline', '--ext', 'yaml', '--today', '2026-12-05', '--provider', 'openai'];
    const json = JSON.parse(run(...args, '--json').out);
    expect(json.models.map((m: { modelId: string }) => m.modelId)).toEqual(['gpt-4-turbo', 'gpt-5']);
    // Off by default: a model that shuts down in 6 days is a warning, not a failure.
    expect(run('check', 'gpt-5', '--offline', '--today', '2026-12-05').code).toBe(0);
    expect(run('check', 'gpt-5', '--offline', '--today', '2026-12-05', '--fail-within', '3').code).toBe(0);
    expect(run('check', 'gpt-5', '--offline', '--today', '2026-12-05', '--fail-within', '30').code).toBe(1);
    // Already-retired models fail with or without the flag.
    expect(run('check', 'gpt-4-turbo', '--offline', '--today', '2026-12-05').code).toBe(1);
  });

  it('looks up single IDs with check', () => {
    const r = run('check', 'gpt-4-turbo', 'claude-opus-5-5', '--offline', '--today', '2026-12-05');
    expect(r.code).toBe(1);
    expect(r.out).toContain('gpt-4-turbo');
    expect(r.out).toContain('use gpt-5.6-sol');
    expect(r.out).toContain('claude-opus-5-5  no deprecation on record');
  });

  it('exits 2 on bad usage', () => {
    expect(run('--nope').code).toBe(2);
    expect(run('does/not/exist', '--offline').code).toBe(2);
    expect(run('check', '--offline').code).toBe(2);
  });
});

describe('package entry points', () => {
  it('loads from CommonJS and ESM', async () => {
    const require = createRequire(import.meta.url);
    const cjs = require(join(root, 'dist/index.cjs'));
    expect(cjs.checkModel(cjs.bundledFeed(), 'gpt-4-turbo', { today: '2026-12-05' }).status).toBe('retired');
    const esm = await import(join(root, 'dist/index.js'));
    expect(esm.checkModel(esm.bundledFeed(), 'gpt-4-turbo', { today: '2026-12-05' }).status).toBe('retired');
  });

  it('names the data it used on the last line, online or not', () => {
    const r = run('test/fixtures/clean', '--offline');
    expect(r.out.trimEnd().split('\n').at(-1)).toMatch(/^Data: bundled snapshot from \d{4}-\d{2}-\d{2} \(offline\), \d+ models tracked/);
    const json = JSON.parse(run('test/fixtures/clean', '--offline', '--json').out);
    expect(json.feed).toMatchObject({ origin: 'bundled', refresh: 'offline' });
    const check = JSON.parse(run('check', 'gpt-4', '--offline', '--json').out);
    expect(check.feed).toMatchObject({ origin: 'bundled', refresh: 'offline' });
  });

  it('does not stall when the feed host is unreachable', () => {
    // An unroutable address: the connection hangs instead of failing, which is the slow-network case.
    const slow = { ...env, MODEL_GRAVEYARD_CACHE_DIR: mkdtempSync(join(tmpdir(), 'mg-slow-')), MODEL_GRAVEYARD_FEED_URL: 'http://10.255.255.1/data.json' };
    const started = performance.now();
    const first = spawnSync(process.execPath, [cli, 'check', 'gpt-4-turbo'], { cwd: root, env: slow, encoding: 'utf8' });
    const firstMs = performance.now() - started;
    expect(first.status).toBe(1);
    expect(first.stdout).toMatch(/bundled snapshot from \S+ \(live refresh (timed out|failed)\)/);
    expect(firstMs).toBeLessThan(3000);
    const again = performance.now();
    const second = spawnSync(process.execPath, [cli, 'check', 'gpt-4-turbo'], { cwd: root, env: slow, encoding: 'utf8' });
    expect(second.stdout).toContain('not retried');
    expect(performance.now() - again).toBeLessThan(1000);
  });

  it('is plain text when piped or NO_COLOR is set, and colored when FORCE_COLOR asks', () => {
    const base = { ...env } as Record<string, string | undefined>;
    delete base.NO_COLOR;
    const go = (extra: Record<string, string>, ...args: string[]) =>
      spawnSync(process.execPath, [cli, 'test/fixtures/app', '--offline', '--today', '2026-12-05', ...args], { cwd: root, env: { ...base, ...extra }, encoding: 'utf8' }).stdout;
    const ansi = /\u001b\[/;
    const piped = go({});
    expect(piped).not.toMatch(ansi);
    expect(piped).not.toMatch(/[^\x00-\x7f]/);
    expect(piped).toContain('Your code calls 7 dead models, 2 with a shutdown date (11 references in 3 files).');
    const forced = go({ FORCE_COLOR: '1' });
    expect(forced).toMatch(ansi);
    expect(forced).toContain('\u2020');
    // Same words either way.
    expect(forced.replace(/\u001b\[\d+m/g, '').replace(/\u2020/g, 'x').replace(/\u2192 /g, '')).toBe(piped);
    expect(go({ FORCE_COLOR: '1', NO_COLOR: '1' })).not.toMatch(ansi);
    expect(go({ FORCE_COLOR: '1' }, '--no-color')).not.toMatch(ansi);
    expect(go({ FORCE_COLOR: '1' }, '--json')).not.toMatch(ansi);
  });

  it('explains what to do next on usage errors', () => {
    const missing = run('does/not/exist', '--offline');
    expect(missing.err).toContain('No such file or directory: does/not/exist');
    const check = run('check', '--offline');
    expect(check.err).toContain('model-graveyard check gpt-4-turbo');
    expect(check.err).toContain('--help');
    expect(run('--fail-within', 'soon').err).toContain('--fail-within needs a number of days');
    const help = run('--help');
    expect(help.code).toBe(0);
    for (const word of ['install-hook', '--no-gitignore', '.gitignore', 'Exit codes', 'NO_COLOR', 'check <id...>']) expect(help.out).toContain(word);
  });

  it('respects .gitignore unless told not to', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mg-ign-'));
    writeFileSync(join(dir, '.gitignore'), 'generated.ts\n');
    writeFileSync(join(dir, 'generated.ts'), 'export const m = "gpt-4-turbo";\n');
    expect(run(dir, '--offline').code).toBe(0);
    expect(run(dir, '--offline', '--no-gitignore').code).toBe(1);
  });
});

describe('output formats', () => {
  const base = ['test/fixtures/app', '--offline', '--today', '2026-12-05'];

  it('exits the same way in every format', () => {
    for (const [target, expected] of [
      ['test/fixtures/app', 1],
      ['test/fixtures/clean', 0],
    ] as const) {
      for (const format of ['text', 'json', 'sarif', 'github']) {
        expect(run(target, '--offline', '--today', '2026-12-05', '--format', format).code, `${target} ${format}`).toBe(expected);
      }
    }
    // A model 6 days out fails only with --fail-within, in every format.
    const soon = ['test/fixtures/app/config.yaml', '--offline', '--ext', 'yaml', '--today', '2026-12-05', '--provider', 'openai', '--fail-within', '30'];
    for (const format of ['text', 'json', 'sarif', 'github']) expect(run(...soon, '--format', format).code).toBe(1);
  });

  it('keeps --json as an alias and rejects conflicting or unknown formats', () => {
    expect(run(...base, '--json').out).toBe(run(...base, '--format', 'json').out);
    expect(run(...base, '--json', '--format', 'sarif').err).toContain('--json and --format sarif disagree');
    const bad = run(...base, '--format', 'xml');
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('--format must be one of text, json, sarif, github');
    expect(run('check', 'gpt-4', '--offline', '--format', 'sarif').err).toContain('--format sarif works with scans, not check');
    expect(run('check', 'gpt-4', '--offline', '--format', 'json').code).toBe(1);
  });

  it('prints GitHub workflow commands with --format github', () => {
    const r = run(...base, '--format', 'github');
    expect(r.code).toBe(1);
    const lines = r.out.trimEnd().split('\n');
    const commands = lines.filter((l) => l.startsWith('::'));
    expect(commands).toHaveLength(11);
    expect(commands).toContain(
      '::error file=test/fixtures/app/src/chat.ts,line=8,col=13,endColumn=24,title=Retired model%3A gpt-4-turbo::gpt-4-turbo (OpenAI) shut down 2026-10-23 (43 days ago). Use gpt-5.6-sol. Source: https://platform.openai.com/docs/deprecations#past-deprecations',
    );
    // Errors first, then warnings (a shutdown date), then notices.
    const levels = commands.map((l) => l.slice(2, l.indexOf(' ')));
    expect(levels).toEqual([...levels].sort((a, b) => ['error', 'warning', 'notice'].indexOf(a) - ['error', 'warning', 'notice'].indexOf(b)));
    expect(levels.filter((l) => l === 'error')).toHaveLength(8);
    expect(levels.filter((l) => l === 'warning')).toHaveLength(3);
    expect(lines.at(-2)).toBe('model-graveyard: 7 retired, 2 retiring, 0 deprecated or rerouted (11 references). Exit code 1.');
    expect(lines.at(-1)).toMatch(/^Data: bundled snapshot/);
    // With --fail-within, a retiring model that fails the run is an error too.
    const strict = run('test/fixtures/app/config.yaml', '--offline', '--ext', 'yaml', '--today', '2026-12-05', '--format', 'github', '--fail-within', '30');
    expect(strict.out).toContain('::error file=test/fixtures/app/config.yaml,line=2,col=10,endColumn=15,title=Model shutting down%3A gpt-5::');
  });

  it('escapes workflow-command data and properties', () => {
    expect(escapeData('100% done\r\nnext')).toBe('100%25 done%0D%0Anext');
    expect(escapeProperty('a:b,c%d\ne')).toBe('a%3Ab%2Cc%25d%0Ae');
    const feed = bundledFeed();
    const out = formatAnnotations(
      {
        today: '2026-12-05',
        filesScanned: 1,
        findings: [{ file: 'we,ird:dir/a%b.ts', line: 2, column: 3, text: 'gpt-4-turbo', result: checkModel(feed, 'gpt-4-turbo', { today: '2026-12-05' }) }],
      },
      { root: process.cwd() },
    );
    expect(out).toMatch(/^::error file=we%2Cird%3Adir\/a%25b\.ts,line=2,col=3,endColumn=14,title=Retired model%3A gpt-4-turbo::/);
  });

  it('adds annotations and a job summary to the text report in GitHub Actions', () => {
    const summary = join(mkdtempSync(join(tmpdir(), 'mg-summary-')), 'summary.md');
    writeFileSync(summary, '');
    const actions = { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary, GITHUB_WORKSPACE: root };
    const r = runWith(actions, root, ...base);
    expect(r.code).toBe(1);
    // The header line can carry the scan time, so compare from the second line on.
    const body = (s: string) => s.slice(s.indexOf('\n'));
    const report = r.out.slice(0, r.out.indexOf('\n::') + 1);
    expect(body(report)).toBe(body(run(...base).out));
    const annotations = r.out.slice(report.length).trimEnd().split('\n');
    expect(annotations).toHaveLength(11);
    expect(annotations.every((l) => l.startsWith('::'))).toBe(true);
    const md = readFileSync(summary, 'utf8');
    expect(md).toContain('### model-graveyard');
    expect(md).toContain('| Retired | [`gpt-4-turbo`](https://platform.openai.com/docs/deprecations#past-deprecations) | OpenAI |');
    expect(md).toContain('`test/fixtures/app/config.yaml:4` and 1 more');

    writeFileSync(summary, '');
    const quiet = runWith(actions, root, ...base, '--no-annotations');
    expect(body(quiet.out)).toBe(body(run(...base).out));
    expect(readFileSync(summary, 'utf8')).toBe('');
    // Not in Actions: no annotations.
    expect(run(...base).out).not.toContain('::error');
  });

  it('writes SARIF to --sarif-file alongside the main output', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'mg-sarif-file-')), 'out.sarif');
    const r = run(...base, '--format', 'github', '--sarif-file', file);
    expect(r.code).toBe(1);
    expect(r.out).toContain('::error');
    expect(JSON.parse(readFileSync(file, 'utf8')).runs[0].results).toHaveLength(11);
    expect(run('check', 'gpt-4', '--offline', '--sarif-file', file).err).toContain('--sarif-file works with scans, not check');
  });

  it('says when a status was inferred', () => {
    const feed = bundledFeed();
    const result = { ...checkModel(feed, 'gpt-4-turbo', { today: '2026-12-05' }), inferred: 'all-snapshots-retire' };
    const text = formatPretty({ today: '2026-12-05', filesScanned: 1, findings: [{ file: 'a.ts', line: 1, column: 1, text: 'gpt-4-turbo', result }] }, feed, {});
    expect(text).toContain('(inferred: all-snapshots-retire)');
    expect(formatCheck(result)).toContain('(inferred: all-snapshots-retire)');
    const annotation = formatAnnotations({ today: '2026-12-05', filesScanned: 1, findings: [{ file: 'a.ts', line: 1, column: 1, text: 'gpt-4-turbo', result }] }, { root: process.cwd() });
    expect(annotation).toContain('Inferred: all-snapshots-retire.');
    // Without the field nothing changes.
    expect(formatCheck(checkModel(feed, 'gpt-4-turbo', { today: '2026-12-05' }))).not.toContain('inferred');
  });
});

// Each test spawns git a dozen times; Windows runners take up to ~7s for that.
describe('--changed', { timeout: 30_000 }, () => {
  function git(cwd: string, ...args: string[]) {
    const res = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, env, encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`);
    return res.stdout;
  }

  /**
   * main: app.ts (two retired IDs) and other.ts. The feature branch changes line 1
   * and adds line 3 of app.ts. Main then moves on and edits line 2, which must not
   * count: the comparison is against the merge-base. Plus an uncommitted edit to
   * other.ts and an untracked new.ts.
   */
  function repo(): string {
    const dir = mkdtempSync(join(tmpdir(), 'mg-changed-'));
    git(dir, 'init', '-q', '-b', 'main');
    writeFileSync(join(dir, 'app.ts'), 'export const a = "gpt-4-turbo";\nexport const b = "text-embedding-004";\n');
    writeFileSync(join(dir, 'other.ts'), 'export const o = 1;\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'base');
    git(dir, 'checkout', '-q', '-b', 'feature');
    writeFileSync(join(dir, 'app.ts'), 'export const a = "gpt-4-turbo"; // touched\nexport const b = "text-embedding-004";\nexport const c = "gpt-3.5-turbo-0125";\n');
    git(dir, 'commit', '-q', '-am', 'feature');
    git(dir, 'checkout', '-q', 'main');
    writeFileSync(join(dir, 'app.ts'), 'export const a = "gpt-4-turbo";\nexport const b = "gemini-1.5-flash";\n');
    git(dir, 'commit', '-q', '-am', 'main moves on');
    git(dir, 'checkout', '-q', 'feature');
    appendFileSync(join(dir, 'other.ts'), 'export const p = "claude-3-haiku-20240307";\n');
    writeFileSync(join(dir, 'new.ts'), 'export const n = "gemini-1.5-flash";\n');
    return dir;
  }

  const where = (out: string) =>
    (JSON.parse(out).models as Array<{ locations: Array<{ file: string; line: number }> }>)
      .flatMap((m) => m.locations.map((l) => `${l.file}:${l.line}`))
      .sort();

  it('reports only lines changed since the merge-base, plus uncommitted and untracked work', () => {
    const dir = repo();
    const all = runWith({}, dir, '.', '--offline', '--today', '2026-12-05', '--json');
    expect(where(all.out)).toEqual(['app.ts:1', 'app.ts:2', 'app.ts:3', 'new.ts:1', 'other.ts:2']);
    const changed = runWith({}, dir, '.', '--offline', '--today', '2026-12-05', '--json', '--changed', 'main');
    expect(changed.code).toBe(1);
    expect(where(changed.out)).toEqual(['app.ts:1', 'app.ts:3', 'new.ts:1', 'other.ts:2']);
    expect(JSON.parse(changed.out).changedSince).toBe('main');
    // No ref: falls back to main here, since there is no origin. --changed=<ref> works too.
    expect(where(runWith({}, dir, '.', '--offline', '--today', '2026-12-05', '--json', '--changed').out)).toEqual(where(changed.out));
    expect(where(runWith({}, dir, '--changed=main', '.', '--offline', '--today', '2026-12-05', '--json').out)).toEqual(where(changed.out));
    const text = runWith({}, dir, '.', '--offline', '--today', '2026-12-05', '--changed', 'main');
    expect(text.out).toContain('only lines changed since main');
  });

  it('reads "--changed <existing path>" as a path, and exits 0 when nothing changed', () => {
    const dir = repo();
    git(dir, 'checkout', '-q', '.');
    git(dir, 'clean', '-qfd');
    // other.ts exists, so it is the path to scan; the ref falls back to main.
    const r = runWith({}, dir, '--changed', 'other.ts', '--offline', '--today', '2026-12-05', '--json');
    expect(r.code).toBe(0);
    expect(where(r.out)).toEqual([]);
    expect(JSON.parse(r.out).summary.filesScanned).toBe(1);
    const head = runWith({}, dir, '.', '--offline', '--today', '2026-12-05', '--changed', 'HEAD');
    expect(head.code).toBe(0);
    expect(head.out).toContain('No retired or retiring model IDs on changed lines.');
  });

  it('parses zero-context diffs, including deletions, quoted paths and "++" content lines', () => {
    const diff = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1 +1 @@',
      '-old',
      '+++ new line that starts with two plus signs',
      '@@ -5,2 +4,0 @@',
      '-gone',
      '-gone',
      '@@ -9,0 +9,3 @@',
      '+a',
      '+b',
      '+c',
      'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"',
      '--- "a/caf\\303\\251.ts"',
      '+++ "b/caf\\303\\251.ts"',
      '@@ -0,0 +1 @@',
      '+x',
      'diff --git a/del.ts b/del.ts',
      '--- a/del.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-x',
    ].join('\n');
    const parsed = parseUnifiedZero(diff);
    expect([...parsed.keys()]).toEqual(['a.ts', 'café.ts']);
    expect([...parsed.get('a.ts')!]).toEqual([1, 9, 10, 11]);
    expect([...parsed.get('café.ts')!]).toEqual([1]);
    expect(unquotePath('"b/tab\\there"')).toBe('b/tab\there');
  });

  it('fails clearly outside a git repository or with an unknown ref', () => {
    const plain = mkdtempSync(join(tmpdir(), 'mg-nogit-'));
    writeFileSync(join(plain, 'a.ts'), 'export const a = "gpt-4-turbo";\n');
    const outside = runWith({}, plain, '.', '--offline', '--changed');
    expect(outside.code).toBe(2);
    expect(outside.err).toContain('--changed needs a git repository');
    const dir = repo();
    const unknown = runWith({}, dir, '.', '--offline', '--changed=no-such-branch');
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain('git does not know the ref "no-such-branch"');
    expect(run('check', 'gpt-4', '--offline', '--changed').err).toContain('--changed works with scans, not check');
  });
});

describe('action.yml', () => {
  it('runs the version this package is at by default', () => {
    const action = readFileSync(join(root, 'action.yml'), 'utf8');
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const version = /\n {2}version:\n(?: {4}.*\n)*? {4}default: '([^']+)'/.exec(action);
    expect(version?.[1]).toBe(pkg.version);
    for (const input of ['paths', 'fail-within', 'format', 'sarif-file', 'changed', 'version']) expect(action).toContain(`\n  ${input}:\n`);
    // Inputs reach the script through env, never pasted into it.
    const script = action.slice(action.indexOf('run: |'));
    expect(script).not.toMatch(/\$\{\{\s*inputs\./);
  });
});
