import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { bundledFeed, exitCode, formatPretty, groupFindings, scanPaths, scanText, toJson } from '../src/index';

const feed = bundledFeed();
const today = '2026-12-05';
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

describe('scanText', () => {
  it('finds IDs with line and column', () => {
    const found = scanText(`const a = 1;\nconst m = { model: "gpt-4-turbo" };\n`, feed, { today });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ text: 'gpt-4-turbo', line: 2, column: 21 });
    expect(found[0]!.result.status).toBe('retired');
  });

  it('does not match an ID inside a longer ID', () => {
    // gpt-4 is retired; gpt-4o-mini and gpt-4-custom are different names.
    expect(scanText(`model = "gpt-4-turbo-custom"\nname = "gpt-4-custom"`, feed, { today })).toHaveLength(0);
    expect(scanText(`model = "gpt-4"`, feed, { today })).toHaveLength(1);
  });

  it('handles trailing punctuation and unquoted config values', () => {
    expect(scanText('Use gpt-4-turbo.', feed, { today })).toHaveLength(1);
    expect(scanText('MODEL=gpt-4-turbo', feed, { today })).toHaveLength(1);
    expect(scanText('model: gpt-4-turbo # main', feed, { today })).toHaveLength(1);
  });

  it('only counts word-like IDs when quoted on a model line', () => {
    expect(scanText(`const command = 'whisper';`, feed, { today, providers: ['all'] })).toHaveLength(0);
    expect(scanText(`run the command with ada and curie`, feed, { today })).toHaveLength(0);
    expect(scanText(`engine = "davinci"`, feed, { today })).toHaveLength(1);
    expect(scanText(`{ model: 'o1' }`, feed, { today })).toHaveLength(1);
    expect(scanText(`const o1 = objects[1]; // model`, feed, { today })).toHaveLength(0);
  });

  it('skips lines carrying the ignore marker', () => {
    expect(scanText(`m = "gpt-4" # model-graveyard-ignore`, feed, { today })).toHaveLength(0);
  });

  it('counts bare short IDs that are a whole config value, flag argument or model list item', () => {
    const ids = (text: string) => scanText(text, feed, { today }).map((f) => `${f.line}:${f.text}`);
    expect(ids('MODEL=o3\nOPENAI_MODEL=o3\nmodel: o3\nfallback_model: o3 # cheap\nengine = "o3"')).toEqual(['1:o3', '2:o3', '3:o3', '4:o3', '5:o3']);
    expect(ids('llm -m o3 "hello"\ncodex exec --model o3\ncodex exec --model=o1')).toEqual(['1:o3', '2:o3', '3:o1']);
    expect(ids('models:\n  - o3\n  - gpt-4o-mini-2024-07-18\nfallback_models:\n- o1\nother:\n  - o3')).toEqual(['2:o3', '3:gpt-4o-mini-2024-07-18', '5:o1']);
  });

  it('keeps refusing bare short IDs that are not a model value', () => {
    expect(scanText('o3 is cheaper than o1', feed, { today })).toHaveLength(0);
    expect(scanText('model: o3-ish thing', feed, { today })).toHaveLength(0);
    expect(scanText('tags:\n  - o3', feed, { today })).toHaveLength(0);
    expect(scanText('MODEL=o3 # ok', feed, { today, strict: true })).toHaveLength(0);
    expect(scanText('const model = o3;', feed, { today, strict: true })).toHaveLength(0);
  });

  it('counts a short quoted ID in a catalog next to a clear finding', () => {
    const catalog = '{\n  "gpt-5-mini": { "price": 1 },\n  "o3": { "price": 2 },\n  "o4-mini": {}\n}';
    expect(scanText(catalog, feed, { today, strict: true }).map((f) => f.text)).toEqual(['gpt-5-mini', 'o3', 'o4-mini']);
    // No clear finding nearby: a lone "o3" key stays unproven.
    expect(scanText('{\n  "o3": { "price": 2 }\n}', feed, { today, strict: true })).toHaveLength(0);
  });

  it('respects the provider filter', () => {
    expect(scanText(`m = "gpt-5.2"`, feed, { today })).toHaveLength(0);
    expect(scanText(`m = "gpt-5.2"`, feed, { today, providers: ['azure'] })).toHaveLength(1);
  });
});

describe('scanPaths on the fixture app', () => {
  const report = scanPaths([fixture('app')], feed, { today });
  const groups = groupFindings(report.findings);
  const byId = Object.fromEntries(groups.map((g) => [g.modelId, g]));

  it('scans source and config, skips node_modules and markdown', () => {
    expect(report.filesScanned).toBe(3);
    expect(report.findings.every((f) => !f.file.includes('node_modules') && !f.file.endsWith('.md'))).toBe(true);
  });

  it('finds exactly the dead and dying models', () => {
    expect(Object.keys(byId).sort()).toEqual(
      [
        'anthropic.claude-3-haiku-20240307-v1:0',
        'claude-3-5-sonnet-20241022',
        'davinci',
        'gemini-1.5-flash',
        'gpt-3.5-turbo-0125',
        'gpt-4-turbo',
        'gpt-5',
        'text-embedding-004',
        'whisper-1',
      ].sort(),
    );
    expect(byId['gpt-4-turbo']!.locations).toHaveLength(2);
    expect(byId['gpt-5']!.locations).toHaveLength(2);
    expect(byId['gpt-5']!.status).toBe('retiring');
    expect(byId['whisper-1']!.status).toBe('retiring');
    expect(byId['claude-3-5-sonnet-20241022']!.locations[0]!.text).toBe('claude-3-5-sonnet-latest');
  });

  it('sorts retired first, then by shutdown date', () => {
    const statuses = groups.map((g) => g.status);
    expect(statuses.lastIndexOf('retired')).toBeLessThan(statuses.indexOf('retiring'));
    expect(groups.at(-1)!.modelId).toBe('whisper-1');
  });

  it('fails only on retired models unless --fail-within is set', () => {
    expect(exitCode(groups)).toBe(1);
    expect(exitCode(groups, null)).toBe(1);
    const retiringOnly = groups.filter((g) => g.status === 'retiring');
    expect(exitCode(retiringOnly)).toBe(0); // gpt-5 shuts down in 6 days: warning only
    expect(exitCode(retiringOnly, null)).toBe(0);
    expect(exitCode(retiringOnly, 30)).toBe(1); // opt-in: fail when shutdown is within 30 days
    expect(exitCode(retiringOnly, 5)).toBe(0);
    expect(exitCode([], 30)).toBe(0);
  });

  it('produces the JSON report', () => {
    const json = toJson(report, feed, 30);
    expect(json.summary).toMatchObject({ filesScanned: 3, retired: 7, retiring: 2, deprecated: 0 });
    expect(json.failed).toBe(true);
    expect(json.feed.origin).toBe('bundled');
  });

  it('prints a readable report without em dashes or ANSI when color is off', () => {
    const out = formatPretty(report, feed, { color: false, failWithinDays: 30 });
    expect(out).toContain('RETIRED');
    // Columns are padded so the provider and date line up across models.
    expect(out).toMatch(/x gpt-4-turbo +OpenAI +shut down 2026-10-23 \(43 days ago\)/);
    expect(out).toContain('use gpt-5.6-sol');
    expect(out).toMatch(/! gpt-5 +OpenAI +shuts down 2026-12-11 \(in 6 days\)/);
    expect(out).toContain('(written as claude-3-5-sonnet-latest)');
    expect(out).toContain('Your code calls 7 dead models, 2 with a shutdown date');
    expect(out).not.toMatch(/—|\u001b\[/);
  });
});

describe('scanPaths on a clean project', () => {
  it('finds nothing and passes', () => {
    const report = scanPaths([fixture('clean')], feed, { today });
    expect(report.findings).toHaveLength(0);
    expect(formatPretty(report, feed, { failWithinDays: 30 })).toContain('No retired or retiring model IDs found.');
  });
});
