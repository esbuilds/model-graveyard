import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv-draft-04';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import { bundledFeed } from '../src/feed';
import { checkModel } from '../src/lookup';
import { toSarif } from '../src/sarif';
import type { FileFinding, ScanReport } from '../src/types';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'dist/cli.js');
const env = { ...process.env, MODEL_GRAVEYARD_CACHE_DIR: mkdtempSync(join(tmpdir(), 'mg-sarif-')), NO_COLOR: '1' } as Record<string, string | undefined>;
for (const key of ['GITHUB_ACTIONS', 'GITHUB_STEP_SUMMARY', 'GITHUB_WORKSPACE']) delete env[key];

// The official OASIS schema (errata 01), downloaded once and committed.
const schema = JSON.parse(readFileSync(join(root, 'test/fixtures/sarif-schema-2.1.0.json'), 'utf8'));
const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);
const validate = ajv.compile(schema);

function expectValid(log: unknown) {
  const ok = validate(log);
  expect(validate.errors ?? [], JSON.stringify(validate.errors, null, 2)).toEqual([]);
  expect(ok).toBe(true);
}

function run(...args: string[]) {
  const res = spawnSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: 'utf8' });
  return { code: res.status, out: res.stdout, err: res.stderr };
}

const feed = bundledFeed();
const today = '2026-12-05';

function finding(id: string, file: string, line: number, extra: Partial<FileFinding> = {}): FileFinding {
  return { file, line, column: 5, text: id, result: checkModel(feed, id, { today }), ...extra };
}

describe('sarif', () => {
  it('validates against the SARIF 2.1.0 schema and carries what a reviewer needs', () => {
    const r = run('test/fixtures/app', '--offline', '--today', today, '--format', 'sarif');
    expect(r.code).toBe(1);
    const log = JSON.parse(r.out);
    expectValid(log);
    const runLog = log.runs[0];
    expect(runLog.tool.driver.rules.map((x: { id: string; defaultConfiguration: { level: string } }) => [x.id, x.defaultConfiguration.level])).toEqual([
      ['retired-model', 'error'],
      ['retiring-model', 'warning'],
      ['deprecated-model', 'note'],
      ['rerouted-model', 'note'],
    ]);
    expect(runLog.results).toHaveLength(11);
    type Res = { ruleId: string; locations: Array<{ physicalLocation: { artifactLocation: { uri: string }; region: { startLine: number } } }> };
    const chat = runLog.results.find(
      (x: Res) => x.locations[0]!.physicalLocation.artifactLocation.uri.endsWith('chat.ts') && x.locations[0]!.physicalLocation.region.startLine === 8,
    );
    expect(chat.ruleId).toBe('retired-model');
    expect(chat.level).toBe('error');
    expect(chat.locations[0].physicalLocation.artifactLocation.uri).toBe('test/fixtures/app/src/chat.ts');
    expect(chat.locations[0].physicalLocation.region).toMatchObject({ startLine: 8, startColumn: 13, endColumn: 24 });
    // Model, provider, date and replacement, in words.
    expect(chat.message.text).toContain('gpt-4-turbo (OpenAI) shut down 2026-10-23');
    expect(chat.message.text).toContain('Use gpt-5.6-sol');
    expect(chat.properties.url).toMatch(/^https:\/\/platform\.openai\.com\//);
    expect(chat.message.text).toContain(chat.properties.url);
    // Every URI is relative with forward slashes, so code scanning can place it.
    for (const res of runLog.results) expect(res.locations[0].physicalLocation.artifactLocation.uri).toMatch(/^test\/fixtures\/app\/[^\\]+$/);
    const retiring = runLog.results.filter((x: { ruleId: string }) => x.ruleId === 'retiring-model');
    expect(retiring.map((x: { level: string }) => x.level)).toEqual(['warning', 'warning', 'warning']);
  });

  it('is valid with no results, and exits 0', () => {
    const r = run('test/fixtures/clean', '--offline', '--today', today, '--format', 'sarif');
    expect(r.code).toBe(0);
    const log = JSON.parse(r.out);
    expectValid(log);
    expect(log.runs[0].results).toEqual([]);
  });

  it('raises a retiring model to error when it fails the run', () => {
    const report: ScanReport = { today, filesScanned: 1, findings: [finding('gpt-5', 'a.ts', 3)] };
    expect(toSarif(report, feed, { version: '0.0.0', root: process.cwd() }).runs[0]!.results[0]!.level).toBe('warning');
    const strict = toSarif(report, feed, { version: '0.0.0', root: process.cwd(), failWithinDays: 30 });
    expectValid(strict);
    expect(strict.runs[0]!.results[0]!.level).toBe('error');
    expect(strict.runs[0]!.results[0]!.ruleId).toBe('retiring-model');
  });

  it('marks waived findings as suppressed and reports expired waivers', () => {
    const report: ScanReport = {
      today,
      filesScanned: 1,
      findings: [finding('gpt-4-turbo', 'a.ts', 3, { waived: { reason: 'migrating in JIRA-1', expires: '2027-01-31' } } as Partial<FileFinding>)],
    };
    const log = toSarif(report, feed, {
      version: '0.0.0',
      root: process.cwd(),
      configFile: join(process.cwd(), '.model-graveyard.json'),
      expiredWaivers: [{ model: 'gpt-4', reason: 'old', expires: '2026-01-01' }],
    });
    expectValid(log);
    const res = log.runs[0]!.results[0]!;
    expect(res.suppressions).toEqual([{ kind: 'external', status: 'accepted', justification: 'migrating in JIRA-1 (waived until 2027-01-31)' }]);
    expect(res.message.text).toContain('Waived until 2027-01-31: migrating in JIRA-1.');
    const note = log.runs[0]!.invocations[0]!.toolExecutionNotifications[0]!;
    expect(note.message.text).toBe('Waiver for gpt-4 expired on 2026-01-01 (old). Its findings count again.');
    expect(note.locations![0]!.physicalLocation.artifactLocation.uri).toBe('.model-graveyard.json');
  });

  it('includes the inference reason when the status was inferred', () => {
    const f = finding('gpt-4-turbo', 'a.ts', 3);
    (f.result as typeof f.result & { inferred?: string }).inferred = 'all-snapshots-retire';
    const log = toSarif({ today, filesScanned: 1, findings: [f] }, feed, { version: '0.0.0' });
    expectValid(log);
    expect(log.runs[0]!.results[0]!.message.text).toContain('Inferred: all-snapshots-retire.');
    expect(log.runs[0]!.results[0]!.properties).toMatchObject({ inferred: 'all-snapshots-retire' });
  });

  it('gives each occurrence its own fingerprint, stable across line moves', () => {
    const at = (a: number, b: number) =>
      toSarif({ today, filesScanned: 1, findings: [finding('gpt-4-turbo', 'a.ts', a), finding('gpt-4-turbo', 'a.ts', b)] }, feed, { version: '0.0.0' }).runs[0]!.results.map(
        (x) => x.partialFingerprints['modelGraveyard/v1'],
      );
    const before = at(3, 9);
    expect(new Set(before).size).toBe(2);
    expect(at(13, 19)).toEqual(before);
  });
});
