import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { bundledFeed, checkModel, fixFileText, fixPaths, fixToJson, planRewrite, scanPaths, unifiedDiff, writeFixes } from '../src/index';

const feed = bundledFeed();
const today = '2026-12-05';
const fixtures = fileURLToPath(new URL('./fixtures/fix', import.meta.url));
const project = join(fixtures, 'project');
const read = (...parts: string[]) => readFileSync(join(...parts), 'utf8');

/** Line number to new text, for every line that differs. Fails if the line count changed. */
function changedLines(before: string, after: string): Record<number, string> {
  const a = before.split('\n');
  const b = after.split('\n');
  expect(b.length).toBe(a.length);
  const out: Record<number, string> = {};
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) out[i + 1] = b[i]!;
  return out;
}

/** Fixes one fixture file. `strings: true` unless told otherwise, so the fixtures exercise every kind of string. */
function fixFixture(name: string, options: { fixWithinDays?: number; strings?: boolean } = {}) {
  const before = read(project, name);
  const res = fixFileText(name, before, feed, { today, strings: true, ...options });
  return { before, ...res, changed: changedLines(before, res.output) };
}

/** A fresh copy of a fixture directory that tests may write to. */
function tempCopy(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'mg-fix-'));
  cpSync(join(fixtures, name), dir, { recursive: true });
  return dir;
}

function allFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? allFiles(join(dir, e.name)) : [join(dir, e.name)]))
    .sort();
}

function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(allFiles(dir).map((f) => [relative(dir, f), readFileSync(f).toString('base64')]));
}

function rewrite(text: string, options: { fixWithinDays?: number } = {}) {
  const result = checkModel(feed, text, { today });
  return planRewrite(text, result, feed, { today, ...options });
}

describe('planRewrite', () => {
  it('swaps a retired ID for its one listed replacement', () => {
    expect(rewrite('gpt-4-turbo')).toMatchObject({ to: 'gpt-5.6-sol' });
    expect(rewrite('claude-3-opus-20240229')).toMatchObject({ to: 'claude-opus-4-8' });
  });

  it('keeps provider and models/ prefixes', () => {
    expect(rewrite('openai/gpt-4-turbo')).toMatchObject({ to: 'openai/gpt-5.6-sol' });
    expect(rewrite('models/gemini-2.0-flash')).toMatchObject({ to: 'models/gemini-3.6-flash' });
    expect(rewrite('google/gemini-2.0-flash')).toMatchObject({ to: 'google/gemini-3.6-flash' });
    expect(rewrite('anthropic/claude-3-opus-20240229')).toMatchObject({ to: 'anthropic/claude-opus-4-8' });
  });

  it('replaces an undated Anthropic alias as a whole', () => {
    expect(rewrite('claude-3-5-sonnet-latest')).toMatchObject({ to: 'claude-sonnet-5-5' });
    expect(rewrite('claude-3-opus-latest')).toMatchObject({ to: 'claude-opus-4-8' });
  });

  it('follows the chain when the listed replacement is retired too', () => {
    // gpt-3.5-turbo-0613 -> gpt-3.5-turbo (retired 2026-10-23) -> gpt-5.6-terra
    const r = rewrite('gpt-3.5-turbo-0613');
    expect(r).toMatchObject({ to: 'gpt-5.6-terra' });
    expect('notes' in r && r.notes.join(' ')).toContain('gpt-3.5-turbo');
  });

  it('skips forms it cannot map, and says why', () => {
    // Lookup now judges platform forms by the platform's own listing. The fixer must refuse
    // them even when handed a first-party result, so these pass the first-party ID's result.
    for (const [text, why, judgedAs] of [
      ['us.anthropic.claude-3-opus-20240229-v1:0', /Bedrock/, 'claude-3-opus-20240229'],
      ['anthropic.claude-3-haiku-20240307-v1:0', /Bedrock/, 'claude-3-haiku-20240307'],
      ['claude-3-5-sonnet@20240620', /Vertex/, 'claude-3-5-sonnet-20240620'],
      ['azure/gpt-4-turbo', /azure\//, 'gpt-4-turbo'],
      ['openrouter/openai/gpt-4-turbo', /openrouter\/openai\//, undefined],
      ['anthropic/claude-3.5-sonnet', /./, undefined],
      ['ft:gpt-3.5-turbo-0613:acme::abc123', /fine-tune/, undefined],
    ] as const) {
      const r = judgedAs ? planRewrite(text, checkModel(feed, judgedAs, { today }), feed, { today }) : rewrite(text);
      expect(r, text).toMatchObject({ reason: 'unmapped-form' });
      expect('detail' in r && r.detail, text).toMatch(why);
    }
  });

  it('does not guess between several replacements, or invent one', () => {
    expect(rewrite('gpt-image-1')).toMatchObject({
      reason: 'multiple-replacements',
      choices: ['gpt-image-2.5-sunburst', 'gpt-image-2.5-flare'],
    });
    expect(rewrite('gpt-4-turbo-preview')).toMatchObject({ reason: 'multiple-replacements', choices: ['gpt-5', 'gpt-4.1'] });
    expect(rewrite('gemini-1.5-flash')).toMatchObject({ reason: 'no-replacement', choices: [] });
  });

  it('leaves models that still work unless fixWithinDays covers them', () => {
    // gpt-5 shuts down 2026-12-11, six days after the pinned date.
    expect(rewrite('gpt-5')).toMatchObject({ reason: 'not-due' });
    expect(rewrite('gpt-5', { fixWithinDays: 5 })).toMatchObject({ reason: 'not-due' });
    expect(rewrite('gpt-5', { fixWithinDays: 6 })).toMatchObject({ to: 'gpt-6.2-sol' });
  });

  it('carries the provider note when the replacement is not a plain swap', () => {
    const r = rewrite('o1-pro');
    expect(r).toMatchObject({ to: 'gpt-5.6-sol' });
    expect('notes' in r && r.notes.join(' ')).toContain('reasoning.mode: pro');
    // A plain swap has no notes.
    expect(rewrite('gpt-4-turbo')).toMatchObject({ notes: [] });
  });

  it('never returns a target that the same run would fix again', () => {
    for (const fixWithinDays of [undefined, 30, 4000]) {
      for (const entry of feed.entries) {
        const options = { today, fixWithinDays };
        const r = planRewrite(entry.id, checkModel(feed, entry.id, { today }), feed, options);
        if (!('to' in r)) continue;
        const again = planRewrite(r.to, checkModel(feed, r.to, { today }), feed, options);
        expect('to' in again, `${entry.id} -> ${r.to} -> ${'to' in again ? again.to : ''} (fixWithinDays ${fixWithinDays})`).toBe(false);
      }
    }
  });
});

describe('fixFileText', () => {
  it('python: rewrites call sites and nothing else', () => {
    const r = fixFixture('agent.py');
    expect(r.changed).toEqual({
      5: 'MODEL = "gpt-5.6-sol"',
      6: "FALLBACK = 'claude-opus-4-8'",
      7: 'ALIAS = "claude-sonnet-5-5"',
      8: 'LITELLM = "openai/gpt-5.6-sol"',
      9: 'GEMINI = "models/gemini-3.6-flash"',
      13: 'PRO = "gpt-5.6-sol"',
      17: 'CHAINED = "gpt-5.6-terra"',
      18: 'DATED = "gpt-5.6-sol"',
      41: 'client.chat.completions.create(model="gpt-5.6-sol", messages=[{"role": "user", "content": "gpt-4-turbo or gpt-4?"}])',
      42: 'REASONING_MODEL = "gpt-5.6-sol"',
      47: 'for candidate in ["gpt-5.6-sol", "claude-opus-4-8"]:',
      49: 'def ask(model="gpt-5.6-sol"):',
    });
    expect(r.edits).toHaveLength(13);
    const skipped = Object.fromEntries(r.skipped.map((s) => [`${s.line}:${s.text}`, s.reason]));
    expect(skipped).toEqual({
      // Lines 10 and 11 (a Bedrock ID and azure/gpt-4-turbo) are judged by Bedrock's and
      // Azure's own listings, which do not list them, so they never reach the fixer.
      '12:ft:gpt-3.5-turbo-0613:acme::abc123': 'unmapped-form',
      '14:gpt-image-1': 'multiple-replacements',
      '15:gemini-1.5-flash': 'no-replacement',
      '16:gpt-5': 'not-due',
      // Mapping keys, a regex, a comparison and a lookup are reported by the scanner but are not calls.
      '20:gpt-4-turbo': 'not-a-call',
      '20:gpt-4': 'not-a-call',
      '30:gpt-4-turbo': 'not-a-call',
      '32:gpt-4-turbo': 'not-a-call',
      '34:gpt-4-turbo': 'not-a-call',
      // A membership test. The prefix test on line 43 and the docstring on lines 50-51
      // are not reported by the scanner at all, so they never reach the fixer.
      '45:gpt-4-turbo': 'not-a-call',
      '45:gpt-4': 'not-a-call',
    });
    const why = (line: number) => r.skipped.find((s) => s.line === line)!.detail;
    expect(why(45)).toMatch(/tested against/);
  });

  it('treats backticks as a string only where the language does', () => {
    const fix = (file: string, src: string) => fixFileText(file, src, feed, { today, strings: true });
    expect(fix('a.ts', 'const m = `gpt-4-turbo`;').output).toBe('const m = `gpt-5.6-sol`;');
    expect(fix('a.go', 'model := `gpt-4-turbo`').output).toBe('model := `gpt-5.6-sol`');
    const py = 'help = "set model to `gpt-4-turbo`"\n';
    // In Python a backtick marks prose, so the scanner does not report it and nothing is changed.
    expect(fix('a.py', py).output).toBe(py);
    expect(fix('a.py', py).skipped).toEqual([]);
  });

  it('leaves prompt text and docstrings in triple-quoted strings alone', () => {
    const src = [
      'PROMPT = """',
      'You are "gpt-4-turbo". Answer as `gpt-4` would.',
      '"""',
      'MODEL = "gpt-4-turbo"',
      `NOTE = '''one line with "gpt-4-turbo"''' ; AFTER = "gpt-4"`,
    ].join('\n');
    const r = fixFileText('a.py', src, feed, { today, strings: true });
    expect(changedLines(src, r.output)).toEqual({
      4: 'MODEL = "gpt-5.6-sol"',
      5: `NOTE = '''one line with "gpt-4-turbo"''' ; AFTER = "gpt-5.6-sol"`,
    });
  });

  it('is not fooled by triple quotes inside ordinary strings and comments', () => {
    // Seen in a real repo: a quote table. Counting """ would put the rest of the file "inside a docstring".
    const src = [
      `table = str.maketrans("x", '<>"""\\'\\'')`,
      '# a """ in a comment, and an apostrophe: it\'s fine',
      'MODEL = "gpt-4-turbo"',
      'def f():',
      '    """Real docstring: "gpt-4-turbo"."""',
      '    return "gpt-4"',
    ].join('\n');
    const r = fixFileText('a.py', src, feed, { today, strings: true });
    expect(changedLines(src, r.output)).toEqual({ 3: 'MODEL = "gpt-5.6-sol"', 6: '    return "gpt-5.6-sol"' });
    // The docstring on line 5 is not reported by the scanner, so it is neither changed nor listed.
    expect(r.skipped).toEqual([]);
  });

  it('applies the docstring rule across the lines of a notebook cell', () => {
    const cell = (source: string[]) => ({ cell_type: 'code', execution_count: null, metadata: {}, outputs: [], source });
    const book = JSON.stringify(
      { cells: [cell(['def f():\n', '    """Uses "gpt-4-turbo"\n', '    by default: "gpt-4".\n', '    """\n', '    return "gpt-4-turbo"'])], metadata: {}, nbformat: 4, nbformat_minor: 5 },
      null,
      1,
    );
    const r = fixFileText('a.ipynb', book, feed, { today, strings: true });
    expect(Object.values(changedLines(book, r.output))).toEqual(['    "    return \\"gpt-5.6-sol\\""']);
    // Cells are scanned line by line. The scanner drops the first docstring line (the ID sits inside
    // a longer string); the second is reported and the fixer's docstring rule leaves it alone.
    expect(r.skipped.map((s) => [s.text, s.reason])).toEqual([['gpt-4', 'not-a-call']]);
  });

  it('gives up on a notebook when an edit cannot be placed exactly', () => {
    // The same text appears as an output line before the source line, so the first match in the
    // file is the wrong one. The parsed result would differ from the intended one, so nothing is changed.
    const line = 'MODEL = "gpt-4-turbo"';
    const book = [
      '{',
      ' "cells": [',
      '  {',
      '   "cell_type": "code",',
      '   "outputs": [',
      `    ${JSON.stringify(line)},`,
      '    "x"',
      '   ],',
      '   "source": [',
      `    ${JSON.stringify(line)}`,
      '   ]',
      '  }',
      ' ]',
      '}',
    ].join('\n');
    const r = fixFileText('a.ipynb', book, feed, { today });
    expect(r.output).toBe(book);
    expect(r.edits).toEqual([]);
    expect(r.skipped).toMatchObject([{ reason: 'unmapped-form', text: 'gpt-4-turbo' }]);
  });

  it('fixes a short ID only where it is assigned to a model field', () => {
    const fix = (src: string) => fixFileText('a.py', src, feed, { today }).output;
    expect(fix('client.create(model="o1")')).toBe('client.create(model="gpt-5.6-sol")');
    expect(fix('cfg = {"model": "o1"}')).toBe('cfg = {"model": "gpt-5.6-sol"}');
    expect(fix('model_name: str = "o1"')).toBe('model_name: str = "gpt-5.6-sol"');
    // Flagged by the scanner (a model is mentioned nearby), but not assigned to one.
    // A prefix test is not reported by the scanner at all.
    const prefix = 'is_reasoning_model = name.endswith(("o1", "o3"))';
    expect(fixFileText('a.py', prefix, feed, { today }).output).toBe(prefix);
    expect(fixFileText('a.py', prefix, feed, { today }).skipped).toEqual([]);
    // Flagged by the scanner (a model is mentioned nearby), but not assigned to one.
    const list = 'models = ["o1", "gpt-4o"]';
    const r = fixFileText('a.py', list, feed, { today });
    expect(r.output).toBe(list);
    expect(r.skipped.some((s) => s.text === 'o1' && s.reason === 'not-a-call')).toBe(true);
  });

  it('by default only fixes IDs set on a model field, and config values', () => {
    const py = fixFixture('agent.py', { strings: false });
    expect(py.changed).toEqual({
      5: 'MODEL = "gpt-5.6-sol"',
      8: 'LITELLM = "openai/gpt-5.6-sol"',
      41: 'client.chat.completions.create(model="gpt-5.6-sol", messages=[{"role": "user", "content": "gpt-4-turbo or gpt-4?"}])',
      42: 'REASONING_MODEL = "gpt-5.6-sol"',
      49: 'def ask(model="gpt-5.6-sol"):',
    });
    // Everything the looser mode would change is reported, with what it would become.
    const loose = py.skipped.filter((s) => s.reason === 'unassigned-string');
    expect(loose.map((s) => [s.line, s.text, s.choices[0]])).toEqual([
      [6, 'claude-3-opus-20240229', 'claude-opus-4-8'],
      [7, 'claude-3-5-sonnet-latest', 'claude-sonnet-5-5'],
      [9, 'models/gemini-2.0-flash', 'models/gemini-3.6-flash'],
      [13, 'o1-pro', 'gpt-5.6-sol'],
      [17, 'gpt-3.5-turbo-0613', 'gpt-5.6-terra'],
      [18, 'gpt-4-turbo-2024-04-09', 'gpt-5.6-sol'],
      [47, 'gpt-4-turbo', 'gpt-5.6-sol'],
      [47, 'claude-3-opus-20240229', 'claude-opus-4-8'],
    ]);
    const ts = fixFixture('src/chat.ts', { strings: false });
    expect(Object.keys(ts.changed)).toEqual(['3', '6', '15']);
    // Config and data files have no such split: a value there is a setting.
    for (const name of ['config.yaml', 'settings.json', '.env.example']) {
      expect(fixFixture(name, { strings: false }).output, name).toBe(fixFixture(name).output);
    }
  });

  it('recognizes the common ways a model is set', () => {
    const fixed = (src: string, file = 'a.py') => fixFileText(file, src, feed, { today }).edits.length;
    for (const src of [
      'client.chat.completions.create(model="gpt-4-turbo")',
      'DEFAULT_MODEL = "gpt-4-turbo"',
      'model_name: str = "gpt-4-turbo"',
      'def run(model: str | None = "gpt-4-turbo"):',
      'cfg = {"model": "gpt-4-turbo"}',
      'llm = ChatModel("gpt-4-turbo")',
      'llm = LLM("gpt-4-turbo")',
      'engine="gpt-4-turbo"',
      'models = ["gpt-4-turbo", "gpt-4o"]',
      'MODELS: list[str] = ["gpt-4o", "gpt-4-turbo"]',
      'args = parse_args(["--model", "gpt-4-turbo"])',
      'url = f"https://example.test/v1/chat?model=gpt-4-turbo"',
    ]) {
      expect(fixed(src), src).toBe(1);
    }
    expect(fixed('const opts = { model: "gpt-4-turbo" };', 'a.ts')).toBe(1);
    expect(fixed('const m = openai("gpt-4-turbo");', 'a.ts')).toBe(1);
    expect(fixed('const m = anthropic.chat("claude-3-opus-20240229");', 'a.ts')).toBe(1);
    expect(fixed('const m = new OpenAIModel("gpt-4-turbo");', 'a.ts')).toBe(1);
    expect(fixed('var req = ChatRequest.builder().model("gpt-4-turbo").build();', 'A.java')).toBe(1);
    expect(fixed('client.withModel("gpt-4-turbo")', 'a.kt')).toBe(1);
    expect(fixed('cfg := Config{Model: "gpt-4-turbo"}', 'a.go')).toBe(1);
    expect(fixed('let m = registry.get_model("gpt-4-turbo");', 'a.rs')).toBe(0);
    expect(fixed('const model = cond ? "gpt-4-turbo" : other;', 'a.ts')).toBe(0);
    for (const src of [
      'name = "gpt-4-turbo"',
      'label = {"old": "gpt-4-turbo"}',
      'assert provider_of("gpt-4-turbo") is not None',
      'return "gpt-4-turbo"',
      'FAMILIES = [["gpt-4-turbo_low", "gpt-4-turbo"]]',
      'cost = compute_cost(tokens, "gpt-4-turbo")',
      'limit = token_rate_limit_for_model("gpt-4-turbo")',
      'ok = is_known_model("gpt-4-turbo")',
    ]) {
      const r = fixFileText('a.py', src, feed, { today });
      expect(r.edits, src).toEqual([]);
      expect(r.skipped.map((s) => s.reason), src).toEqual(['unassigned-string']);
      // The looser mode takes them.
      expect(fixFileText('a.py', src, feed, { today, strings: true }).edits, src).toHaveLength(1);
    }
  });

  it('python: the retiring model is fixed only when asked', () => {
    const r = fixFixture('agent.py', { fixWithinDays: 30 });
    expect(r.changed[16]).toBe('SOON = "gpt-6.2-sol"');
    expect(r.edits).toHaveLength(14);
  });

  it('typescript: all three quote styles, comments and patterns untouched', () => {
    const r = fixFixture('src/chat.ts');
    expect(r.changed).toEqual({
      3: 'const model = "gpt-5.6-sol";',
      4: "const single = 'gpt-5.6-sol';",
      5: 'const tpl = `gpt-5.6-sol`;',
      6: 'const url = `https://example.test/v1/chat?model=gpt-5.6-sol`;',
      7: 'const pair = ["gpt-5.6-sol", "claude-opus-4-8"];',
      13: 'const picked = fast ? "gpt-5.6-sol" : "gpt-4o";',
      15: 'export const config = { model: "gpt-5.6-sol", fallback: "gpt-4o" }; // "gpt-4-turbo" until we migrate',
    });
    expect(r.skipped.map((s) => [s.line, s.reason])).toEqual([
      [9, 'not-a-call'],
      [11, 'not-a-call'],
      [12, 'not-a-call'],
      // gpt-4o shuts down 2027-01-14, outside the default fix window.
      [13, 'not-due'],
      [15, 'not-due'],
      [16, 'not-a-call'],
      [16, 'not-a-call'],
    ]);
  });

  it('yaml: bare and quoted values, not keys or comments', () => {
    const r = fixFixture('config.yaml');
    expect(r.changed).toEqual({
      2: 'model: gpt-5.6-sol',
      3: 'fallback: "claude-opus-4-8"',
      4: "single: 'gpt-5.6-sol'",
      5: 'litellm_model: openai/gpt-5.6-sol',
    });
    expect(r.skipped.map((s) => [s.line, s.reason])).toEqual([
      [6, 'multiple-replacements'],
      [7, 'not-due'],
      [9, 'not-a-call'],
    ]);
  });

  it('json: values, not keys or prose', () => {
    const r = fixFixture('settings.json');
    expect(r.changed).toEqual({
      2: '  "model": "gpt-5.6-sol",',
      3: '  "fallbacks": ["claude-opus-4-8", "gpt-4o"],',
    });
    expect(r.skipped.map((s) => [s.line, s.reason])).toEqual([[3, 'not-due'], [4, 'not-a-call']]);
    expect(() => JSON.parse(r.output)).not.toThrow();
  });

  it('.env: bare, double-quoted and single-quoted values', () => {
    const r = fixFixture('.env.example');
    expect(r.changed).toEqual({
      2: 'OPENAI_MODEL=gpt-5.6-sol',
      3: 'ANTHROPIC_MODEL="claude-opus-4-8"',
      4: "export SMALL_MODEL='gpt-5.6-sol'",
      5: 'GEMINI_MODEL=models/gemini-3.6-flash',
    });
    expect(r.skipped).toEqual([]);
  });

  it('notebook: only the code cell source line, and the file stays valid JSON', () => {
    const r = fixFixture('notebook.ipynb');
    expect(r.changed).toEqual({
      25: '    "r = client.chat.completions.create(model=\\"gpt-5.6-sol\\", messages=[])\\n",',
    });
    expect(() => JSON.parse(r.output)).not.toThrow();
  });

  it('reports each edit with the exact span it replaced', () => {
    // Rebuild the output from the original using only the reported spans. If any edit
    // landed anywhere but its span, or anything else changed, this fails.
    for (const name of ['agent.py', 'src/chat.ts', 'config.yaml', 'settings.json', '.env.example', 'notebook.ipynb']) {
      const r = fixFixture(name, { fixWithinDays: 30 });
      const lines = r.before.split('\n');
      const byLine = new Map<number, typeof r.edits>();
      for (const e of r.edits) byLine.set(e.line, [...(byLine.get(e.line) ?? []), e]);
      for (const [line, edits] of byLine) {
        let text = lines[line - 1]!;
        for (const e of [...edits].sort((a, b) => b.column - a.column)) {
          expect(text.slice(e.column - 1, e.column - 1 + e.from.length), `${name}:${line}`).toBe(e.from);
          text = text.slice(0, e.column - 1) + e.to + text.slice(e.column - 1 + e.from.length);
        }
        lines[line - 1] = text;
      }
      expect(lines.join('\n'), name).toBe(r.output);
    }
  });

  it('does not touch an ID that is part of a longer name', () => {
    const src = [
      'a = "gpt-4-turbo-custom"',
      'b = "my-gpt-4-turbo"',
      'c = "gpt-4-turbo_v2"',
      'd = "x_gpt-4-turbo"',
      'e = "gpt-4-turbo.bak"',
      'f = "gpt-4o-mini"',
    ].join('\n');
    const r = fixFileText('a.py', src, feed, { today });
    expect(r.output).toBe(src);
    expect(r.edits).toEqual([]);
    const yaml = 'deploy: prod_gpt-4-turbo\nname: gpt-4-turbo_canary\n';
    expect(fixFileText('a.yaml', yaml, feed, { today }).output).toBe(yaml);
  });

  it('marks non-drop-in swaps on the edit', () => {
    const r = fixFixture('agent.py');
    const pro = r.edits.find((e) => e.from === 'o1-pro')!;
    expect(pro.notes.join(' ')).toContain('reasoning.mode: pro');
    expect(r.edits.find((e) => e.line === 5)!.notes).toEqual([]);
  });

  it('is idempotent on its own output', () => {
    for (const name of ['agent.py', 'src/chat.ts', 'config.yaml', 'settings.json', '.env.example', 'notebook.ipynb']) {
      for (const fixWithinDays of [undefined, 30]) {
        for (const strings of [false, true]) {
          const first = fixFileText(name, read(project, name), feed, { today, fixWithinDays, strings });
          const second = fixFileText(name, first.output, feed, { today, fixWithinDays, strings });
          expect(second.edits, name).toEqual([]);
          expect(second.output, name).toBe(first.output);
        }
      }
    }
  });
});

describe('fixPaths and writeFixes', () => {
  it('plans without writing', () => {
    const dir = tempCopy('project');
    const before = snapshot(dir);
    const plan = fixPaths([dir], feed, { today, strings: true });
    expect(plan.edits.length).toBe(13 + 8 + 4 + 2 + 4 + 1);
    expect(plan.files).toHaveLength(6);
    expect(fixPaths([dir], feed, { today }).edits.length).toBe(5 + 3 + 4 + 2 + 4 + 1);
    expect(snapshot(dir)).toEqual(before);
  });

  it.each([false, true])('writes, then finds nothing left to change (strings: %s)', (strings) => {
    const dir = tempCopy('project');
    const plan = fixPaths([dir], feed, { today, strings });
    const { written, failed } = writeFixes(plan);
    expect(failed).toEqual([]);
    expect(written).toHaveLength(6);
    const after = snapshot(dir);
    const again = fixPaths([dir], feed, { today, strings });
    expect(again.edits).toEqual([]);
    expect(again.diff).toBe('');
    expect(writeFixes(again).written).toEqual([]);
    expect(snapshot(dir)).toEqual(after);
    // The scanner agrees: every retired reference that is left is one the plan skipped.
    const left = scanPaths([dir], feed, { today }).findings.filter((f) => f.result.status === 'retired').length;
    expect(left).toBe(again.skipped.filter((s) => s.status === 'retired').length);
  });

  it('keeps CRLF line endings', () => {
    const dir = tempCopy('crlf');
    const original = readFileSync(join(dir, 'client.py'));
    // Guard: git must have checked the fixture out with CRLF, or this test proves nothing.
    expect(original.includes('\r\n')).toBe(true);
    expect(original.toString().replace(/\r\n/g, '').includes('\n')).toBe(false);
    const plan = fixPaths([dir], feed, { today, strings: true });
    expect(writeFixes(plan).failed).toEqual([]);
    const fixed = readFileSync(join(dir, 'client.py'), 'utf8');
    expect(fixed).toBe(
      '# gpt-4-turbo in a comment\r\nfrom openai import OpenAI\r\n\r\nMODEL = "gpt-5.6-sol"\r\nFALLBACK = "claude-opus-4-8"\r\nclient = OpenAI()\r\n',
    );
    expect(readFileSync(join(dir, 'config.yaml'), 'utf8')).toBe('model: gpt-5.6-sol\r\nfallback: gpt-4o\r\n');
    expect(fixPaths([dir], feed, { today, strings: true }).edits).toEqual([]);
  });

  it('keeps a BOM, a missing final newline and the file mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mg-fix-'));
    const file = join(dir, 'bom.py');
    writeFileSync(file, '﻿name = "héllo 日本"\nMODEL = "gpt-4-turbo"', { mode: 0o755 });
    const plan = fixPaths([dir], feed, { today });
    expect(plan.diff).toContain('\\ No newline at end of file');
    writeFixes(plan);
    const bytes = readFileSync(file);
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(bytes.toString('utf8')).toBe('﻿name = "héllo 日本"\nMODEL = "gpt-5.6-sol"');
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o755);
  });

  it('leaves a file that is not valid UTF-8 alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mg-fix-'));
    const file = join(dir, 'latin1.py');
    // "café" in Latin-1: 0xE9 is not valid UTF-8, so a read-modify-write would corrupt it.
    const bytes = Buffer.concat([Buffer.from('name = "caf'), Buffer.from([0xe9]), Buffer.from('"\nMODEL = "gpt-4-turbo"\n')]);
    writeFileSync(file, bytes);
    const plan = fixPaths([dir], feed, { today });
    expect(plan.edits).toEqual([]);
    expect(plan.skipped).toMatchObject([{ reason: 'unwritable', text: 'gpt-4-turbo' }]);
    writeFixes(plan);
    expect(readFileSync(file).equals(bytes)).toBe(true);
  });

  it('refuses to write a file that changed after it was planned', () => {
    const dir = tempCopy('crlf');
    const plan = fixPaths([dir], feed, { today });
    writeFileSync(join(dir, 'client.py'), 'MODEL = "gpt-4-turbo"  # edited meanwhile\n');
    const { written, failed } = writeFixes(plan);
    expect(written).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(readFileSync(join(dir, 'client.py'), 'utf8')).toBe('MODEL = "gpt-4-turbo"  # edited meanwhile\n');
  });
});

describe('unified diff', () => {
  it('has headers, hunks and context', () => {
    const before = ['a', 'b', 'c', 'd', 'MODEL = "gpt-4-turbo"', 'f', 'g', 'h', 'i', ''].join('\n');
    const after = before.replace('gpt-4-turbo', 'gpt-5.6-sol');
    expect(unifiedDiff('src/x.py', before, after)).toBe(
      [
        '--- a/src/x.py',
        '+++ b/src/x.py',
        '@@ -2,7 +2,7 @@',
        ' b',
        ' c',
        ' d',
        '-MODEL = "gpt-4-turbo"',
        '+MODEL = "gpt-5.6-sol"',
        ' f',
        ' g',
        ' h',
        '',
      ].join('\n'),
    );
    expect(unifiedDiff('src/x.py', before, before)).toBe('');
  });

  const git = spawnSync('git', ['--version'], { encoding: 'utf8' });
  it.skipIf(git.status !== 0)('applies with git apply and gives the same bytes as --write', () => {
    for (const name of ['project', 'crlf']) {
      const viaWrite = tempCopy(name);
      const viaPatch = tempCopy(name);
      const plan = fixPaths([viaWrite], feed, { today, cwd: viaWrite, strings: true });
      writeFixes(plan);
      // Same plan, computed against the second copy so the paths in the diff are relative to it.
      const patch = fixPaths([viaPatch], feed, { today, cwd: viaPatch, strings: true }).diff;
      writeFileSync(join(viaPatch, 'fix.patch'), patch);
      spawnSync('git', ['init', '-q'], { cwd: viaPatch });
      // Windows runners set core.autocrlf=true, which would make git apply write CRLF; compare raw bytes.
      const applied = spawnSync('git', ['-c', 'core.autocrlf=false', 'apply', '--whitespace=nowarn', 'fix.patch'], { cwd: viaPatch, encoding: 'utf8' });
      expect(applied.stderr, name).toBe('');
      expect(applied.status, name).toBe(0);
      const got = snapshot(viaPatch);
      for (const [file, bytes] of Object.entries(snapshot(viaWrite))) expect(got[file], `${name}/${file}`).toBe(bytes);
    }
  });
});

describe('plan shape', () => {
  it('serializes to JSON without whole file contents', () => {
    const plan = fixPaths([project], feed, { today });
    const json = JSON.parse(JSON.stringify(fixToJson(plan, feed)));
    expect(json.summary).toMatchObject({ edits: plan.edits.length, files: 6 });
    expect(json.edits[0]).toHaveProperty('from');
    expect(json).not.toHaveProperty('files');
    expect(JSON.stringify(json)).not.toContain('import re');
  });
});

describe('cli --fix', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const cli = join(root, 'dist/cli.js');
  const env = { ...process.env, MODEL_GRAVEYARD_CACHE_DIR: mkdtempSync(join(tmpdir(), 'mg-fixcli-')), NO_COLOR: '1' };
  const run = (cwd: string, ...args: string[]) => {
    const res = spawnSync(process.execPath, [cli, ...args, '--offline', '--today', today], { cwd, env, encoding: 'utf8' });
    return { code: res.status, out: res.stdout, err: res.stderr };
  };

  it('prints a diff on stdout and writes nothing without --write', () => {
    const dir = tempCopy('project');
    const before = snapshot(dir);
    const r = run(dir, '--fix', '--fix-strings');
    expect(r.out).toContain('--- a/agent.py\n+++ b/agent.py\n');
    expect(r.out).toContain('\n-MODEL = "gpt-4-turbo"\n');
    expect(r.out).toContain('\n+MODEL = "gpt-5.6-sol"\n');
    // Only the diff goes to stdout, so it can be piped to git apply.
    expect(r.out.split('\n').every((l) => l === '' || /^(---|\+\+\+|@@|[ +\-\\])/.test(l))).toBe(true);
    expect(r.err).toContain('Nothing was written');
    expect(r.err).toContain('gpt-image-1');
    expect(r.err).toContain('reasoning.mode: pro');
    expect(snapshot(dir)).toEqual(before);
  });

  it('leaves strings that are not on a model field out of the diff unless asked', () => {
    const dir = tempCopy('project');
    const r = run(dir, '--fix');
    expect(r.out).toContain('\n+MODEL = "gpt-5.6-sol"\n');
    expect(r.out).not.toContain("+FALLBACK = 'claude-opus-4-8'");
    expect(r.err).toContain('Would change 19 references in 6 files');
    expect(r.err).toContain('Pass --fix-strings');
    expect(r.err).toContain('claude-3-opus-20240229 -> claude-opus-4-8');
    expect(run(dir, '--fix', '--fix-strings').out).toContain("+FALLBACK = 'claude-opus-4-8'");
  });

  it('writes with --write, and a second run changes nothing', () => {
    const dir = tempCopy('project');
    const first = run(dir, '--fix', '--fix-strings', '--write');
    expect(first.err).toContain('Changed 32 references in 6 files');
    const after = snapshot(dir);
    expect(read(dir, 'config.yaml')).toContain('model: gpt-5.6-sol\n');
    const second = run(dir, '--fix', '--fix-strings', '--write');
    expect(second.out).toBe('');
    expect(second.err).toContain('Nothing to change');
    expect(snapshot(dir)).toEqual(after);
  });

  it('exits 1 while retired references are left for a human, 0 once none are', () => {
    const dir = tempCopy('project');
    expect(run(dir, '--fix', '--write').code).toBe(1);
    const clean = tempCopy('crlf');
    // One retired ID there is not on a model field, so the default run leaves it and says so with exit 1.
    expect(run(clean, '--fix').code).toBe(1);
    expect(run(clean, '--fix', '--fix-strings').code).toBe(0);
    expect(run(clean, '--fix', '--fix-strings', '--write').code).toBe(0);
    expect(run(clean).code).toBe(0);
  });

  it('fixes retiring models only with --fix-within', () => {
    const dir = tempCopy('project');
    expect(run(dir, '--fix').out).not.toContain('gpt-6.2-sol');
    expect(run(dir, '--fix').err).toContain('--fix-within 6');
    expect(run(dir, '--fix', '--fix-within', '5').out).not.toContain('gpt-6.2-sol');
    expect(run(dir, '--fix', '--fix-within', '6').out).toContain('+soon: gpt-6.2-sol');
    expect(run(dir, '--fix', '--fix-strings', '--fix-within', '6').out).toContain('+SOON = "gpt-6.2-sol"');
  });

  it('emits the plan as JSON', () => {
    const dir = tempCopy('project');
    const json = JSON.parse(run(dir, '--fix', '--fix-strings', '--json').out);
    expect(json.written).toBe(false);
    expect(json.summary).toMatchObject({ edits: 32, files: 6 });
    expect(json.diff).toContain('+++ b/agent.py');
    expect(json.skipped.some((s: { reason: string }) => s.reason === 'multiple-replacements')).toBe(true);
  });

  it('rejects --write and --fix-within without --fix', () => {
    const dir = tempCopy('crlf');
    const before = snapshot(dir);
    expect(run(dir, '--write').code).toBe(2);
    expect(run(dir, '--fix-within', '30').code).toBe(2);
    expect(run(dir, '--fix-strings').code).toBe(2);
    expect(run(dir, '--fix', '--fix-within', 'soon').code).toBe(2);
    expect(snapshot(dir)).toEqual(before);
  });
});
