import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { applyWaivers, ConfigError, findConfig, isIsoDate, pathMatcher, validateConfig } from '../src/config';
import { bundledFeed } from '../src/feed';
import { checkModel } from '../src/lookup';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'dist/cli.js');
const env = { ...process.env, MODEL_GRAVEYARD_CACHE_DIR: mkdtempSync(join(tmpdir(), 'mg-config-')), NO_COLOR: '1' } as Record<string, string | undefined>;
for (const key of ['GITHUB_ACTIONS', 'GITHUB_STEP_SUMMARY', 'GITHUB_WORKSPACE']) delete env[key];

function runIn(cwd: string, ...args: string[]) {
  const res = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8' });
  return { code: res.status, out: res.stdout, err: res.stderr };
}

/** A temp project: a .git marker, a config file and a few source files. */
function project(config: unknown, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'mg-proj-'));
  mkdirSync(join(dir, '.git'));
  if (config !== undefined) writeFileSync(join(dir, '.model-graveyard.json'), typeof config === 'string' ? config : JSON.stringify(config));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}

const today = '2026-12-05';

describe('config validation', () => {
  it('accepts a full config', () => {
    const config = validateConfig(
      { $schema: 'x', ignore: ['tests/**'], providers: ['openai'], failWithin: 30, waivers: [{ model: 'gpt-4', paths: ['a/**'], reason: 'r', expires: '2027-01-31' }] },
      'c.json',
    );
    expect(config.failWithin).toBe(30);
    expect(config.waivers![0]).toEqual({ model: 'gpt-4', paths: ['a/**'], reason: 'r', expires: '2027-01-31' });
  });

  it('names the problem for unknown keys, bad dates and missing fields', () => {
    const bad = (raw: unknown) => {
      try {
        validateConfig(raw, 'c.json');
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        return (error as Error).message;
      }
      throw new Error('expected an error');
    };
    expect(bad({ ignores: [] })).toBe('c.json: unknown key "ignores". Allowed: ignore, providers, failWithin, waivers');
    expect(bad({ waivers: [{ model: 'gpt-4', reason: 'r', expires: '2027-02-30' }] })).toBe('c.json: waivers[0]: "expires" must be a date like 2027-03-31, got "2027-02-30"');
    expect(bad({ waivers: [{ model: 'gpt-4', reason: 'r', expires: '31/01/2027' }] })).toContain('"expires" must be a date');
    expect(bad({ waivers: [{ model: 'gpt-4', reason: 'r' }] })).toContain('"expires" is required');
    expect(bad({ waivers: [{ model: 'gpt-4', expires: '2027-01-01' }] })).toContain('"reason" is required');
    expect(bad({ waivers: [{ model: 'gpt-4', reason: 'r', expires: '2027-01-01', until: 'x' }] })).toContain('waivers[0]: unknown key "until"');
    expect(bad({ failWithin: '30' })).toContain('"failWithin" must be a number');
    expect(bad({ ignore: 'tests' })).toContain('"ignore" must be a list');
    expect(bad([])).toContain('expected a JSON object');
  });

  it('checks dates for real', () => {
    expect(isIsoDate('2028-02-29')).toBe(true);
    expect(isIsoDate('2027-02-29')).toBe(false);
    expect(isIsoDate('2027-1-01')).toBe(false);
  });
});

describe('path globs', () => {
  it('works like .gitignore', () => {
    const m = pathMatcher(['tests/**', '*.spec.ts', 'fixtures', '/root-only.py']);
    expect(m('tests/a/b.py')).toBe(true);
    expect(m('src/tests/a.py')).toBe(false); // has a slash, so anchored
    expect(m('src/x.spec.ts')).toBe(true);
    expect(m('a/fixtures/data.json')).toBe(true); // a directory name covers what is inside
    expect(m('root-only.py')).toBe(true);
    expect(m('sub/root-only.py')).toBe(false);
    expect(m('src/main.py')).toBe(false);
  });
});

describe('waivers', () => {
  const feed = bundledFeed();
  const f = (file: string) => ({ file, line: 1, column: 1, text: 'gpt-4-turbo', result: checkModel(feed, 'gpt-4-turbo', { today }) });

  it('apply through the expiry date, then stop', () => {
    const waiver = { model: 'GPT-4-Turbo', reason: 'r', expires: '2026-12-31' };
    expect(applyWaivers([f('a.ts')], [waiver], '2026-12-31', process.cwd()).findings[0]!.waived).toEqual({ reason: 'r', expires: '2026-12-31' });
    const after = applyWaivers([f('a.ts')], [waiver], '2027-01-01', process.cwd());
    expect(after.findings[0]!.waived).toBeUndefined();
    expect(after.expired).toEqual([waiver]);
  });

  it('respect paths', () => {
    const waiver = { model: 'gpt-4-turbo', paths: ['legacy/**'], reason: 'r', expires: '2027-01-01' };
    const out = applyWaivers([f('legacy/a.ts'), f('src/a.ts')], [waiver], today, process.cwd());
    expect(out.findings.map((x) => Boolean(x.waived))).toEqual([true, false]);
  });
});

describe('config file in the CLI', () => {
  const files = {
    'src/app.ts': 'export const m = "gpt-4-turbo";\n',
    'tests/app.test.ts': 'export const t = "gpt-4-turbo";\n',
    'src/soon.ts': 'export const s = "gpt-5";\n',
  };

  it('is found from a subdirectory, up to the git root', () => {
    const dir = project({ ignore: ['tests/**', 'src/app.ts'] }, files);
    expect(findConfig(join(dir, 'src'))).toBe(join(dir, '.model-graveyard.json'));
    // Ignored: the test file and src/app.ts. Left: gpt-5, which only warns.
    const r = runIn(join(dir, 'src'), '..', '--offline', '--today', today);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain('gpt-4-turbo');
    expect(r.out).toContain('gpt-5');
    expect(r.out).toContain('1 file scanned');
  });

  it('lets flags beat the file', () => {
    const dir = project({ failWithin: 30, providers: ['anthropic'] }, { 'src/soon.ts': files['src/soon.ts'] });
    // providers: anthropic hides the OpenAI model entirely.
    expect(runIn(dir, '.', '--offline', '--today', today).out).toContain('No retired or retiring model IDs found.');
    // --provider beats it, and then failWithin 30 from the file fails on gpt-5 (6 days out).
    expect(runIn(dir, '.', '--offline', '--today', today, '--provider', 'openai').code).toBe(1);
    // --fail-within beats the file's failWithin.
    expect(runIn(dir, '.', '--offline', '--today', today, '--provider', 'openai', '--fail-within', '3').code).toBe(0);
    // --no-config drops the file; --config reads another one.
    expect(runIn(dir, '.', '--offline', '--today', today, '--no-config').code).toBe(0);
    writeFileSync(join(dir, 'other.json'), JSON.stringify({ failWithin: 7 }));
    expect(runIn(dir, '.', '--offline', '--today', today, '--config', 'other.json').code).toBe(1);
  });

  it('prints waived findings, keeps them out of the exit code, and says when a waiver expired', () => {
    const waiver = { model: 'gpt-4-turbo', paths: ['src/**'], reason: 'migrating in JIRA-123', expires: '2026-12-31' };
    const dir = project({ waivers: [waiver] }, { 'src/app.ts': files['src/app.ts'] });
    const live = runIn(dir, '.', '--offline', '--today', today);
    expect(live.code).toBe(0);
    expect(live.out).toContain('waived until 2026-12-31: migrating in JIRA-123');
    expect(live.out).toContain('1 reference is waived');
    expect(live.out).toContain('Every retired reference is waived, so the exit code is 0.');
    // Same exit code in every format.
    for (const format of ['json', 'sarif', 'github']) expect(runIn(dir, '.', '--offline', '--today', today, '--format', format).code).toBe(0);
    expect(JSON.parse(runIn(dir, '.', '--offline', '--today', today, '--json').out)).toMatchObject({ failed: false, summary: { waived: 1 } });

    const expired = runIn(dir, '.', '--offline', '--today', '2027-01-01');
    expect(expired.code).toBe(1);
    expect(expired.out).not.toContain('waived until');
    expect(expired.out).toContain('Waiver for gpt-4-turbo expired on 2026-12-31 (migrating in JIRA-123). Its findings count again.');
    for (const format of ['json', 'sarif', 'github']) {
      const r = runIn(dir, '.', '--offline', '--today', '2027-01-01', '--format', format);
      expect(r.code).toBe(1);
    }
    expect(runIn(dir, '.', '--offline', '--today', '2027-01-01', '--json').err).toContain('Waiver for gpt-4-turbo expired on 2026-12-31');
    expect(runIn(dir, '.', '--offline', '--today', '2027-01-01', '--format', 'github').out).toContain(
      '::warning file=.model-graveyard.json,title=Waiver expired::Waiver for gpt-4-turbo expired',
    );
  });

  it('a waiver for other paths does not cover the finding', () => {
    const dir = project({ waivers: [{ model: 'gpt-4-turbo', paths: ['legacy/**'], reason: 'r', expires: '2027-12-31' }] }, { 'src/app.ts': files['src/app.ts'] });
    expect(runIn(dir, '.', '--offline', '--today', today).code).toBe(1);
  });

  it('exits 2 with a clear message for a bad config', () => {
    const dir = project({ waivers: [{ model: 'gpt-4-turbo', reason: 'r', expires: '2026-13-01' }] }, files);
    const r = runIn(dir, '.', '--offline', '--today', today);
    expect(r.code).toBe(2);
    expect(r.err).toContain('waivers[0]: "expires" must be a date like 2027-03-31, got "2026-13-01"');
    const broken = project('{ "ignore": [', files);
    const b = runIn(broken, '.', '--offline');
    expect(b.code).toBe(2);
    expect(b.err).toContain('.model-graveyard.json is not valid JSON');
    expect(runIn(broken, '.', '--offline', '--no-config').code).toBe(1);
    expect(runIn(broken, '.', '--offline', '--config', 'missing.json').err).toContain('Cannot read config file missing.json');
  });
});
