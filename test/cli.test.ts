import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Runs the built CLI (npm test builds first via pretest).
const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'dist/cli.js');
const env = { ...process.env, MODEL_GRAVEYARD_CACHE_DIR: mkdtempSync(join(tmpdir(), 'mg-cli-')), NO_COLOR: '1' };

function run(...args: string[]) {
  const res = spawnSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: 'utf8' });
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
    expect(json.summary.retired).toBe(6);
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
    expect(piped).toContain('Your code calls 6 dead models, 2 with a shutdown date (10 references in 3 files).');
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
