import { readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, relative, sep } from 'node:path';
import { checkModel, providerSlug, todayIso } from './lookup';
import { describeDate, feedLine } from './report';
import {
  BACKTICK_STRINGS,
  PYTHON,
  insideAny,
  isAmbiguous,
  isConfigFile,
  openBracket,
  scanFileText,
  scanFiles,
  scanText,
  tripleQuoted,
} from './scan';
import type { CheckResult, Feed, Finding, ScanOptions, Status } from './types';

export interface FixOptions extends ScanOptions {
  /**
   * Also fix models that still work but shut down within this many days (the
   * `--fix-within` flag). Null or absent: only retired models are fixed.
   */
  fixWithinDays?: number | null;
  /**
   * Also fix IDs in strings that are not assigned to a model field: list items, positional
   * arguments, return values (the `--fix-strings` flag). Off by default, because such strings
   * are sometimes labels, test inputs or table rows rather than the model of a call.
   */
  strings?: boolean;
  /** Directory that paths in the plan and the diff are relative to. Default: the working directory. */
  cwd?: string;
}

/**
 * Why a finding was left as it is.
 * no-replacement: the provider lists none. multiple-replacements: it lists several, a person has to pick.
 * unmapped-form: the ID is written in a form (Bedrock, Vertex, a gateway prefix, a fine-tune) with no safe mapping.
 * not-a-call: the string is a mapping key, a comparison, a lookup or a regex, so changing it would change logic.
 * unassigned-string: a string in code that is not assigned to a model field. Fixed only with `strings: true`.
 * not-due: the model still works and fixWithinDays does not cover it.
 * unwritable: the file cannot be rewritten without changing other bytes.
 */
export type SkipReason = 'no-replacement' | 'multiple-replacements' | 'unmapped-form' | 'not-a-call' | 'unassigned-string' | 'not-due' | 'unwritable';

export interface Rewrite {
  /** The text to write in place of the ID, prefix included. */
  to: string;
  /** The replacement model ID on its own. */
  target: string;
  /** Things to check by hand. Empty for a plain swap. */
  notes: string[];
}

export interface Skip {
  reason: SkipReason;
  detail: string;
  /** Replacements a person could choose from. May be empty. */
  choices: string[];
  /** The provider's own wording about the replacement, when there is any. */
  note: string | null;
}

interface Located {
  file: string;
  line: number;
  column: number;
  modelId: string;
  provider: string;
  status: Status;
  shutdownDate: string | null;
  daysUntilShutdown: number | null;
}

export interface FixEdit extends Located {
  /** The text that was replaced, exactly as written. */
  from: string;
  to: string;
  notes: string[];
}

export interface FixSkip extends Located, Skip {
  text: string;
}

export interface FileFix {
  /** Path as shown in the diff. */
  file: string;
  /** Absolute path. */
  path: string;
  before: string;
  after: string;
}

export interface FixPlan {
  today: string;
  filesScanned: number;
  edits: FixEdit[];
  skipped: FixSkip[];
  files: FileFix[];
  /** Unified diff of every planned edit. Empty when there is nothing to change. */
  diff: string;
}

// ---- which replacement ------------------------------------------------------

function isDue(result: CheckResult, fixWithinDays: number | null | undefined): boolean {
  if (result.status === 'retired') return true;
  // The provider already answers with the new model, so writing its ID changes nothing that runs.
  if (result.status === 'rerouted') return result.daysUntilShutdown === null || result.daysUntilShutdown <= 0;
  return (
    fixWithinDays !== null &&
    fixWithinDays !== undefined &&
    result.status === 'retiring' &&
    result.daysUntilShutdown !== null &&
    result.daysUntilShutdown <= fixWithinDays
  );
}

function skip(reason: SkipReason, detail: string, choices: string[] = [], note: string | null = null): Skip {
  return { reason, detail, choices, note };
}

/**
 * Follows the provider's listed replacement until it reaches a model that is not
 * on a deprecation list, or one that still works and has no single successor.
 * Stops and asks for a person whenever a step has no replacement or more than one.
 */
function resolveTarget(result: CheckResult, feed: Feed, options: FixOptions): { target: string; notes: string[] } | Skip {
  const lookup = { today: options.today, providers: options.providers };
  const notes: string[] = [];
  const seen = new Set<string>([result.modelId!.toLowerCase()]);
  let current = result;
  for (let hop = 0; hop < 10; hop++) {
    const also = hop === 0 ? '' : `the listed replacement ${current.modelId} is deprecated too, and `;
    if (current.replacements.length === 0) {
      return skip('no-replacement', `${also}no replacement is listed`, [], current.replacementNote);
    }
    if (current.replacements.length > 1) {
      return skip('multiple-replacements', `${also}${current.replacements.length} replacements are listed`, current.replacements, current.replacementNote);
    }
    const next = current.replacements[0]!;
    if (current.replacementNote) {
      notes.push(`${current.provider} lists the replacement for ${current.modelId} as "${current.replacementNote}". Changing the ID alone does not cover that.`);
    }
    const listed = checkModel(feed, next, lookup);
    if (listed.status === 'not_listed' || !listed.modelId) return { target: next, notes };
    const when = describeDate(listed.status, listed.shutdownDate, listed.daysUntilShutdown, listed.reroutedTo);
    const key = listed.modelId.toLowerCase();
    if (listed.replacements.length !== 1 || seen.has(key)) {
      // A dead end. Usable only if the model still answers.
      if (listed.status === 'retired') {
        return skip(
          listed.replacements.length > 1 ? 'multiple-replacements' : 'no-replacement',
          `the listed replacement ${next} ${when}, and ${listed.replacements.length > 1 ? `${listed.replacements.length} replacements are listed for it` : 'no replacement is listed for it'}`,
          listed.replacements,
          listed.replacementNote,
        );
      }
      notes.push(`${next} is on a deprecation list itself: ${when}.`);
      return { target: next, notes };
    }
    notes.push(`The listed replacement ${next} ${when}, so this follows it to ${listed.replacements[0]}.`);
    seen.add(key);
    current = listed;
  }
  return skip('no-replacement', 'the replacement chain is too long to follow');
}

const BEDROCK_FORM = /^((us|eu|apac|au|jp|global|us-gov)\.)?(anthropic|cohere|meta|mistral|amazon|ai21|openai|deepseek)\./;

/** "claude-3-5-sonnet" and "claude-3-5-sonnet-latest" are aliases of "claude-3-5-sonnet-20241022". */
function isAliasOf(core: string, id: string): boolean {
  const alias = core.replace(/-latest$/, '');
  return id.startsWith(`${alias}-`) && /^\d{8}$/.test(id.slice(alias.length + 1));
}

/**
 * Writes the replacement the way the old ID was written. Only two prefixes are
 * carried over: Google's "models/" and the provider's own name ("openai/", "anthropic/"),
 * which is how LiteLLM and similar routers address first-party models. Everything
 * else names a gateway, a cloud or a deployment with its own ID scheme.
 */
function mapForm(text: string, result: CheckResult, target: string): string | Skip {
  const id = result.modelId!.toLowerCase();
  const lower = text.toLowerCase();
  const unmapped = (detail: string) => skip('unmapped-form', detail, [target], result.replacementNote);
  if (lower === id) return target;
  if (lower.startsWith('ft:')) return unmapped('this is a fine-tune, and a fine-tune cannot be swapped for a base model');
  if (lower.includes('://')) return unmapped('the ID is inside a URL, and the path for the replacement may differ');

  const cut = lower.endsWith(`/${id}`) ? text.length - id.length : text.lastIndexOf('/') + 1;
  const prefix = text.slice(0, cut);
  const core = lower.slice(cut);
  if (BEDROCK_FORM.test(core)) {
    return unmapped('this is a Bedrock ID; the Bedrock ID of the replacement (version suffix, region profile) is not in the data');
  }
  if (core.includes('@')) return unmapped('this is a Vertex "@version" ID; the Vertex ID of the replacement is not in the data');
  if (core !== id && !(result.matched === 'alias' && isAliasOf(core, id))) {
    return unmapped(`"${text}" is not written in a form this tool can map onto ${target}`);
  }
  if (!prefix) return target;
  const segment = prefix.slice(0, -1).toLowerCase();
  const provider = providerSlug(result.provider ?? '');
  const known = !segment.includes('/') && ((segment === 'models' && provider === 'google') || providerSlug(segment) === provider);
  if (!known) return unmapped(`the prefix "${prefix}" names a gateway or deployment whose ID for ${target} may differ`);
  return prefix + target;
}

/**
 * Decides what one found ID should become: the text to write, or the reason to leave it.
 * `text` is the ID as written in the file; `result` is what the scanner looked up for it.
 */
export function planRewrite(text: string, result: CheckResult, feed: Feed, options: FixOptions = {}): Rewrite | Skip {
  if (result.status === 'not_listed' || !result.modelId) return skip('not-due', 'no deprecation on record');
  const resolved = resolveTarget(result, feed, { ...options, today: options.today ?? todayIso() });
  if (!isDue(result, options.fixWithinDays)) {
    const choices = 'target' in resolved ? [resolved.target] : resolved.choices;
    return skip('not-due', describeDate(result.status, result.shutdownDate, result.daysUntilShutdown, result.reroutedTo), choices, result.replacementNote);
  }
  if ('reason' in resolved) return resolved;
  const to = mapForm(text, result, resolved.target);
  if (typeof to !== 'string') return to;
  return { to, target: resolved.target, notes: resolved.notes };
}

// ---- where it is safe to write ----------------------------------------------

const QUOTES = new Set(['"', "'", '`']);
/** What may sit right before an unquoted ID: "model: x", "MODEL=x", "?model=x", "<model>x". */
const BARE_LEAD = new Set([' ', '\t', '=', ':', '/', '"', "'", '`', '(', '[', '{', ',', '>']);
/** What may sit right after one. Anything else means the ID runs into other text. */
const BARE_TAIL = new Set([' ', '\t', '\r', '"', "'", '`', ',', ';', ')', ']', '}', '&', '<', '#']);
const REGEX_CALL =
  /(RegExp|\bre\.(compile|match|search|fullmatch|sub|subn|split|findall|finditer)|regexp\.(MustCompile|Compile)|Pattern\.compile|Regex(\.new)?|\bregex)\(\s*[rR]?$/;

/** Data formats the scanner reads with source-code rules, but which hold settings, not program logic. */
const DATA_FILES = new Set(['json', 'jsonc', 'json5']);
/**
 * Text that ends right where a model is being set: model="...", "model": "...", MODEL = "...",
 * model_name: str = "...". An optional type annotation may sit before the "=". The same pattern,
 * applied to the text before an open bracket, finds a list: models = ["...", "..."].
 */
const MODEL_FIELD = /(model|engine|llm)\w*["']?(\s*:\s*[\w.[\] |]+)?\s*[:=]\s*$/i;
/**
 * A constructor or provider function that takes the model first: GenerativeModel("..."), LLM("..."),
 * openai("..."), anthropic.chat("..."), and builder methods: .model("..."), .withModel("..."), .setModelName("...").
 * Capitalized names only for the first kind, so that helpers such as token_limit_for_model("...")
 * or get_model("...") do not count.
 */
const MODEL_CALL =
  /(\b(?=[A-Z])[A-Za-z0-9]*(Model|LLM|Engine)[A-Za-z0-9]*|\b(openai|anthropic|google|azure|mistral|groq|xai|cohere|bedrock|vertex)(\.\w+)?|\.(with|set)?[Mm]odel(Name|Id)?)\(\s*$/;
/** A command-line flag in an argument list: ["--model", "..."] */
const MODEL_FLAG = /--?model[\w-]*["']?\s*[,=\s]\s*$/i;

/** Is the ID at `start` the value of a model field, an item of a model list, or a --model argument? */
function atModelField(line: string, start: number): boolean {
  const quoted = QUOTES.has(line[start - 1] ?? '');
  const head = line.slice(0, quoted ? start - 1 : start);
  if (MODEL_FIELD.test(head) || MODEL_CALL.test(head) || MODEL_FLAG.test(head)) return true;
  const open = openBracket(head);
  return open !== -1 && MODEL_FIELD.test(head.slice(0, open));
}

/** What the fixer needs to know about the text around a line. */
interface LineContext {
  /** A config or data format (YAML, .env, JSON), where every value the scanner reports is a setting. */
  config: boolean;
  backtickStrings: boolean;
  /** Python: is this 0-based column of the line inside a triple-quoted string? */
  inTriple: (column: number) => boolean;
}

const NEVER = () => false;


/**
 * Places the scanner reports where changing the string would change the program's
 * logic or its prose rather than the model it calls. These are fix-only checks:
 * the scan still lists them, the fixer leaves them for a person.
 */
function notACall(line: string, start: number, end: number, modelId: string, ctx: LineContext): string | null {
  const before = line[start - 1];
  const after = line[end];
  if (ctx.inTriple(start)) return 'it is inside a triple-quoted string (a docstring or prompt text)';
  if (!ctx.backtickStrings && (before === '`' || after === '`')) return 'it is in backticks, which mark prose in this file type, not a string';
  const quoted = before !== undefined && QUOTES.has(before) && after === before;
  if (!quoted) {
    if (before !== undefined && !BARE_LEAD.has(before) && !(before === '-' && line[start - 2] === ':')) return 'it is joined to other text, so it may be part of a longer name';
    if (after === ':' && /^:(\s|$)/.test(line.slice(end))) return 'it is a mapping key, not a value';
    if (after !== undefined && !BARE_TAIL.has(after)) return 'it is joined to other text, so it may be part of a longer name';
    return null;
  }
  const head = line.slice(0, start - 1);
  const tail = line.slice(end + 1);
  if (/^:(?!:)/.test(tail)) return 'it is a mapping key (or a case label), not the model of a call';
  if (/(==|!=)=?\s*$/.test(head) || /^\s*(==|!=)/.test(tail)) return 'it is compared against, not called';
  if (/[\w)\]]\[\s*$/.test(head) && /^\s*\]/.test(tail)) return 'it is a lookup key, not the model of a call';
  if (REGEX_CALL.test(head)) return 'it is a regular expression';
  const open = openBracket(head);
  if (open !== -1) {
    const lead = head.slice(0, open);
    const tested =
      // Python: "if model in [...]", but not "for model in [...]", which is a list of models to run.
      (/\bin\s*$/.test(lead) && !/\bfor\s+[^:]*\bin\s*$/.test(lead)) ||
      // JavaScript: [...].includes(model)
      /^[^()[\]{}]*[)\]}]\s*\.(includes|indexOf|contains|has|some|find)\b/.test(tail);
    if (tested) return 'it is in a list that a value is tested against, not a model that is called';
  }
  if (isAmbiguous(modelId.toLowerCase()) && !MODEL_FIELD.test(head) && !MODEL_CALL.test(head)) {
    return 'it is a short or word-like ID that is not directly assigned to a model field';
  }
  return null;
}

interface LineEdit {
  start: number;
  from: string;
  to: string;
}

interface LineOutcome {
  text: string;
  edits: Array<{ column: number; finding: Finding; rewrite: Rewrite }>;
  skips: Array<{ column: number; finding: Finding; skip: Skip }>;
}

/** Applies every safe rewrite on one line. `findings` carry 1-based columns into `line`. */
function fixLine(line: string, findings: Finding[], feed: Feed, options: FixOptions, ctx: LineContext): LineOutcome {
  const out: LineOutcome = { text: line, edits: [], skips: [] };
  const todo: LineEdit[] = [];
  for (const finding of findings) {
    const start = finding.column - 1;
    const end = start + finding.text.length;
    const planned = planRewrite(finding.text, finding.result, feed, options);
    let outcome: Rewrite | Skip = planned;
    if ('to' in planned) {
      const choices = [planned.target];
      if (line.slice(start, end) !== finding.text) {
        outcome = skip('unmapped-form', 'its exact position on the line could not be confirmed', choices);
      } else {
        const why = notACall(line, start, end, finding.result.modelId ?? finding.text, ctx);
        if (why) outcome = skip(/joined/.test(why) ? 'unmapped-form' : 'not-a-call', why, choices, finding.result.replacementNote);
        else if (!options.strings && !ctx.config && !atModelField(line, start)) {
          outcome = skip('unassigned-string', 'it is a string that is not assigned to a model field', [planned.to], finding.result.replacementNote);
        }
      }
    }
    if ('to' in outcome) {
      out.edits.push({ column: finding.column, finding, rewrite: outcome });
      todo.push({ start, from: finding.text, to: outcome.to });
    } else {
      out.skips.push({ column: finding.column, finding, skip: outcome });
    }
  }
  // Right to left, so earlier columns stay valid.
  for (const edit of todo.sort((a, b) => b.start - a.start)) {
    out.text = out.text.slice(0, edit.start) + edit.to + out.text.slice(edit.start + edit.from.length);
  }
  return out;
}

function located(file: string, line: number, column: number, finding: Finding): Located {
  const r = finding.result;
  return {
    file,
    line,
    column,
    modelId: r.modelId ?? finding.text,
    provider: r.provider ?? '',
    status: r.status,
    shutdownDate: r.shutdownDate,
    daysUntilShutdown: r.daysUntilShutdown,
  };
}

/** The result of fixing one file's text. */
export interface FileOutcome {
  /** The text after every safe rewrite. Equal to the input when nothing changed. */
  output: string;
  edits: FixEdit[];
  skipped: FixSkip[];
}

function record(out: FileOutcome, file: string, line: number, shift: (column: number) => number, done: LineOutcome): void {
  for (const e of done.edits) {
    out.edits.push({ ...located(file, line, shift(e.column), e.finding), from: e.finding.text, to: e.rewrite.to, notes: e.rewrite.notes });
  }
  for (const s of done.skips) out.skipped.push({ ...located(file, line, shift(s.column), s.finding), text: s.finding.text, ...s.skip });
}

function fixPlainFile(file: string, content: string, findings: Finding[], feed: Feed, options: FixOptions): FileOutcome {
  const out: FileOutcome = { output: content, edits: [], skipped: [] };
  const byLine = new Map<number, Finding[]>();
  for (const f of findings) byLine.set(f.line, [...(byLine.get(f.line) ?? []), f]);
  // Splitting on "\n" alone leaves any "\r" on the line, so CRLF files are rejoined byte for byte.
  const lines = content.split('\n');
  const ext = extname(file).slice(1).toLowerCase();
  const backtickStrings = BACKTICK_STRINGS.has(ext);
  const config = isConfigFile(file) || DATA_FILES.has(ext);
  const inTripleAt = PYTHON.has(ext) ? insideAny(tripleQuoted(content)) : null;
  let offset = 0;
  const last = Math.min(lines.length, Math.max(0, ...byLine.keys()));
  for (let line = 1; line <= last; line++) {
    const original = lines[line - 1]!;
    const found = byLine.get(line);
    if (found) {
      const lineStart = offset;
      const ctx: LineContext = { config, backtickStrings, inTriple: inTripleAt ? (column) => inTripleAt(lineStart + column) : NEVER };
      const done = fixLine(original, found, feed, options, ctx);
      lines[line - 1] = done.text;
      record(out, file, line, (c) => c, done);
    }
    offset += original.length + 1;
  }
  out.output = lines.join('\n');
  return out;
}

interface Cell {
  cell_type?: unknown;
  source?: unknown;
  input?: unknown;
}

function notebookCells(parsed: unknown): Cell[] | null {
  const book = parsed as { cells?: unknown; worksheets?: Array<{ cells?: unknown }> } | null;
  const cells = book?.cells ?? book?.worksheets?.[0]?.cells;
  return Array.isArray(cells) ? (cells as Cell[]) : null;
}

/**
 * Notebooks are JSON, so a code line sits inside a JSON string. Each code-cell
 * line is fixed as text, then placed back into the raw file. The result is only
 * accepted if parsing it gives exactly the original notebook with those lines
 * changed and nothing else. Otherwise every finding in the notebook is left alone.
 */
function fixNotebook(file: string, raw: string, feed: Feed, options: FixOptions): FileOutcome {
  const out: FileOutcome = { output: raw, edits: [], skipped: [] };
  let expected: unknown;
  try {
    expected = JSON.parse(raw);
  } catch {
    return out;
  }
  const cells = notebookCells(expected);
  if (!cells) return out;

  const rawLines = raw.split('\n');
  const lineOptions = { ...options, strict: true };
  let cursor = 0;
  let placed = true;
  for (const cell of cells) {
    if (!cell || cell.cell_type !== 'code') continue;
    const key = cell.source !== undefined ? 'source' : 'input';
    const source = cell[key];
    if (!Array.isArray(source)) {
      // A cell saved as one string has no line of its own in the file to edit.
      if (typeof source === 'string') {
        for (const f of scanText(source, feed, lineOptions)) {
          const planned = planRewrite(f.text, f.result, feed, options);
          const why = 'to' in planned ? skip('unmapped-form', 'the notebook stores this cell as a single string', [planned.target]) : planned;
          out.skipped.push({ ...located(file, 1, 1, f), text: f.text, ...why });
        }
      }
      continue;
    }
    // Notebook code is treated as Python: backticks are prose, and docstrings can span the cell's lines.
    const inTripleAt = insideAny(tripleQuoted(source.filter((v) => typeof v === 'string').join('')));
    let offset = 0;
    for (let i = 0; i < source.length; i++) {
      const value: unknown = source[i];
      if (typeof value !== 'string') continue;
      const lineStart = offset;
      offset += value.length;
      const ending = /\r?\n$/.exec(value)?.[0] ?? '';
      const code = value.slice(0, value.length - ending.length);
      const found = scanText(code, feed, lineOptions);
      if (found.length === 0) continue;
      const done = fixLine(code, found, feed, options, { config: false, backtickStrings: false, inTriple: (column) => inTripleAt(lineStart + column) });
      // Find this source line in the file: a line holding exactly this JSON string.
      const encoded = JSON.stringify(value);
      let at = -1;
      for (let n = cursor; n < rawLines.length; n++) {
        const candidate = rawLines[n]!.replace(/\r$/, '').trim();
        if (candidate === encoded || candidate === `${encoded},`) {
          at = n;
          break;
        }
      }
      if (at === -1) placed = false;
      else cursor = at + 1;
      const indent = at === -1 ? 0 : rawLines[at]!.indexOf('"') + 1;
      // IDs are plain ASCII, so a column in the code maps to the JSON text by encoding what comes before it.
      const shift = (column: number) => (at === -1 ? 1 : indent + JSON.stringify(code.slice(0, column - 1)).length - 2 + 1);
      record(out, file, at === -1 ? 1 : at + 1, shift, done);
      if (done.edits.length === 0) continue;
      source[i] = done.text + ending;
      if (at !== -1) {
        const old = rawLines[at]!;
        const from = old.indexOf(encoded);
        rawLines[at] = old.slice(0, from) + JSON.stringify(done.text + ending) + old.slice(from + encoded.length);
      }
    }
  }

  const output = rawLines.join('\n');
  let verified = false;
  if (placed) {
    try {
      verified = JSON.stringify(JSON.parse(output)) === JSON.stringify(expected);
    } catch {
      verified = false;
    }
  }
  if (verified) {
    out.output = output;
    return out;
  }
  for (const e of out.edits) {
    const { from, to, notes: _notes, ...where } = e;
    out.skipped.push({ ...where, text: from, ...skip('unmapped-form', 'the edit could not be placed exactly in the notebook JSON', [to]) });
  }
  out.edits = [];
  return out;
}

function fixContent(file: string, name: string, content: string, findings: Finding[] | null, feed: Feed, options: FixOptions): FileOutcome {
  if (extname(name).toLowerCase() === '.ipynb') return fixNotebook(file, content, feed, options);
  return fixPlainFile(file, content, findings ?? scanFileText(name, content, feed, options), feed, options);
}

/**
 * Fixes the text of one file. `file` picks the rules, as in scanFileText: config
 * formats accept bare IDs, source code needs the ID in a string, notebooks are parsed.
 */
export function fixFileText(file: string, content: string, feed: Feed, options: FixOptions = {}): FileOutcome {
  return fixContent(file, file, content, null, feed, { ...options, today: options.today ?? todayIso() });
}

/**
 * Scans the paths and plans every safe rewrite. Reads only; call writeFixes to apply the plan.
 */
export function fixPaths(paths: string[], feed: Feed, options: FixOptions = {}): FixPlan {
  const today = options.today ?? todayIso();
  const opts = { ...options, today };
  const cwd = options.cwd ?? process.cwd();
  const plan: FixPlan = { today, filesScanned: 0, edits: [], skipped: [], files: [], diff: '' };
  for (const scanned of scanFiles(paths, feed, opts)) {
    plan.filesScanned++;
    if (scanned.findings.length === 0) continue;
    const display = (relative(cwd, scanned.path) || basename(scanned.path)).split(sep).join('/');
    const done = fixContent(display, scanned.path, scanned.content, scanned.findings, feed, opts);
    if (done.edits.length > 0) {
      // The text was decoded as UTF-8. If encoding it again does not give the file's bytes,
      // writing it back would change bytes that have nothing to do with the fix.
      let sameBytes = false;
      try {
        sameBytes = readFileSync(scanned.path).equals(Buffer.from(scanned.content, 'utf8'));
      } catch {
        sameBytes = false;
      }
      if (!sameBytes) {
        for (const e of done.edits) {
          const { from, to, notes: _notes, ...where } = e;
          done.skipped.push({ ...where, text: from, ...skip('unwritable', 'the file is not valid UTF-8, so rewriting it would change other bytes', [to]) });
        }
        done.edits = [];
      } else {
        plan.files.push({ file: display, path: scanned.path, before: scanned.content, after: done.output });
        plan.diff += unifiedDiff(display, scanned.content, done.output);
      }
    }
    plan.edits.push(...done.edits);
    plan.skipped.push(...done.skipped.sort((a, b) => a.line - b.line || a.column - b.column));
  }
  return plan;
}

export interface WriteResult {
  written: string[];
  failed: Array<{ file: string; reason: string }>;
}

/** Writes a plan to disk. A file that no longer matches what was planned is left alone and reported. */
export function writeFixes(plan: FixPlan): WriteResult {
  const result: WriteResult = { written: [], failed: [] };
  for (const f of plan.files) {
    try {
      if (!readFileSync(f.path).equals(Buffer.from(f.before, 'utf8'))) {
        result.failed.push({ file: f.file, reason: 'the file changed after it was scanned' });
        continue;
      }
      // Written in place, so the file keeps its mode and any links to it.
      writeFileSync(f.path, f.after, 'utf8');
      result.written.push(f.file);
    } catch (error) {
      result.failed.push({ file: f.file, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

// ---- diff -------------------------------------------------------------------

/**
 * A unified diff for a rewrite that changes text within lines and never adds or
 * removes one, which is all the fixer does. `git apply` accepts the output.
 */
export function unifiedDiff(file: string, before: string, after: string, context = 3): string {
  if (before === after) return '';
  const a = before.split('\n');
  const b = after.split('\n');
  if (a.length !== b.length) throw new Error(`unifiedDiff: ${file} changed its line count`);
  // A trailing "\n" leaves one empty element. Without it, the last line has no newline.
  const hasFinalNewline = a[a.length - 1] === '';
  const count = hasFinalNewline ? a.length - 1 : a.length;
  const changed: number[] = [];
  for (let i = 0; i < count; i++) if (a[i] !== b[i]) changed.push(i);

  const out = [`--- a/${file}`, `+++ b/${file}`];
  const noNewline = '\\ No newline at end of file';
  let i = 0;
  while (i < changed.length) {
    let j = i;
    while (j + 1 < changed.length && changed[j + 1]! - changed[j]! <= context * 2) j++;
    const start = Math.max(0, changed[i]! - context);
    const end = Math.min(count - 1, changed[j]! + context);
    const size = end - start + 1;
    out.push(`@@ -${start + 1},${size} +${start + 1},${size} @@`);
    for (let n = start; n <= end; ) {
      const last = (k: number) => !hasFinalNewline && k === count - 1;
      if (a[n] === b[n]) {
        out.push(` ${a[n]}`);
        if (last(n)) out.push(noNewline);
        n++;
        continue;
      }
      let m = n;
      while (m + 1 <= end && a[m + 1] !== b[m + 1]) m++;
      for (let k = n; k <= m; k++) {
        out.push(`-${a[k]}`);
        if (last(k)) out.push(noNewline);
      }
      for (let k = n; k <= m; k++) {
        out.push(`+${b[k]}`);
        if (last(k)) out.push(noNewline);
      }
      n = m + 1;
    }
    i = j + 1;
  }
  return out.join('\n') + '\n';
}

// ---- reporting --------------------------------------------------------------

export interface FixSummary {
  filesScanned: number;
  /** Files with at least one edit. */
  files: number;
  edits: number;
  /** Edits that carry a note to check by hand. */
  review: number;
  /** Retired references left in place for a person. */
  leftRetired: number;
  /** References in strings that are not assigned to a model field. `strings: true` would fix them. */
  unassignedStrings: number;
  /** References to models that still work, left because fixWithinDays does not cover them. */
  notDue: number;
  skipped: number;
}

export function summarizeFix(plan: FixPlan): FixSummary {
  return {
    filesScanned: plan.filesScanned,
    files: plan.files.length,
    edits: plan.edits.length,
    review: plan.edits.filter((e) => e.notes.length > 0).length,
    leftRetired: plan.skipped.filter((s) => s.status === 'retired').length,
    unassignedStrings: plan.skipped.filter((s) => s.reason === 'unassigned-string').length,
    notDue: plan.skipped.filter((s) => s.reason === 'not-due').length,
    skipped: plan.skipped.length,
  };
}

/** 1 when a retired reference is still in the code for a person to deal with, or a write failed. */
export function fixExitCode(plan: FixPlan, write?: WriteResult): 0 | 1 {
  return summarizeFix(plan).leftRetired > 0 || (write?.failed.length ?? 0) > 0 ? 1 : 0;
}

export function fixToJson(plan: FixPlan, feed: Feed, write?: WriteResult) {
  return {
    today: plan.today,
    feed: { origin: feed.origin, refresh: feed.refresh ?? null, fetchedAt: feed.fetchedAt, models: feed.entries.length },
    written: write !== undefined,
    filesWritten: write?.written ?? [],
    writeFailures: write?.failed ?? [],
    summary: summarizeFix(plan),
    edits: plan.edits,
    skipped: plan.skipped,
    diff: plan.diff,
  };
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function grouped<T>(items: T[], keyOf: (item: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.values()];
}

const MAX_SHOWN = 6;

function places(items: Located[]): string[] {
  const lines = items.slice(0, MAX_SHOWN).map((i) => `      ${i.file}:${i.line}:${i.column}`);
  if (items.length > MAX_SHOWN) lines.push(`      and ${items.length - MAX_SHOWN} more`);
  return lines;
}

export interface FixReportOptions {
  /** The result of writeFixes, when --write was given. Absent for a dry run. */
  write?: WriteResult;
  color?: boolean;
  now?: number;
}

/** The summary printed under the diff: what changed, what to check, and what was left for a person. */
export function formatFix(plan: FixPlan, feed: Feed, opts: FixReportOptions = {}): string {
  const paint = (code: number) => (s: string) => (opts.color ? `\u001b[${code}m${s}\u001b[0m` : s);
  const bold = paint(1);
  const dim = paint(2);
  const yellow = paint(33);
  const green = paint(32);
  const lines: string[] = [`${bold('model-graveyard --fix')}  ${dim(`${plural(plan.filesScanned, 'file')} scanned`)}`, ''];

  const refs = plural(plan.edits.length, 'reference');
  const files = plural(plan.files.length, 'file');
  if (plan.edits.length === 0) lines.push(green('Nothing to change.'));
  else if (opts.write) lines.push(green(`Changed ${refs} in ${files}.`));
  else lines.push(`Would change ${refs} in ${files}. Nothing was written: pass --write to apply, or pipe the diff to git apply.`);
  const swaps = grouped(plan.edits, (e) => `${e.from}\u0000${e.to}`);
  const width = Math.min(60, Math.max(0, ...swaps.map((g) => g[0]!.from.length + g[0]!.to.length + 4)));
  for (const g of swaps) lines.push(`  ${`${g[0]!.from} -> ${g[0]!.to}`.padEnd(width)}  ${dim(String(g.length))}`);
  for (const f of opts.write?.failed ?? []) lines.push(yellow(`  Not written: ${f.file} (${f.reason})`));

  const review = grouped(plan.edits.filter((e) => e.notes.length > 0), (e) => `${e.from}\u0000${e.to}`);
  if (review.length) {
    lines.push('', yellow(bold('Check these by hand')) + dim('  changed, but the swap is not the whole migration'));
    for (const g of review) {
      lines.push(`  ${bold(`${g[0]!.from} -> ${g[0]!.to}`)}`);
      for (const note of g[0]!.notes) lines.push(`      ${note}`);
      lines.push(...places(g).map(dim));
    }
  }

  const section = (title: string, hint: string, reasons: SkipReason[], describe: (s: FixSkip, all: FixSkip[]) => string) => {
    const items = plan.skipped.filter((s) => reasons.includes(s.reason));
    if (items.length === 0) return;
    lines.push('', yellow(bold(title)) + dim(`  ${hint}`));
    for (const g of grouped(items, (s) => `${s.text}\u0000${s.reason}\u0000${s.detail}`)) {
      lines.push(`  ${bold(g[0]!.text)}  ${describe(g[0]!, g)}`);
      if (g[0]!.note) lines.push(`      ${g[0]!.provider} says: "${g[0]!.note}"`);
      lines.push(...places(g).map(dim));
    }
  };
  const loose = plan.skipped.filter((s) => s.reason === 'unassigned-string');
  if (loose.length) {
    lines.push(
      '',
      yellow(bold('Not applied')) + dim('  strings that are not assigned to a model field: they may be labels, test inputs or table rows'),
      `  ${plural(loose.length, 'reference')}. Pass --fix-strings to include them in the diff, then check each one.`,
    );
    for (const g of grouped(loose, (s) => `${s.text}\u0000${s.choices[0]}`)) {
      lines.push(`  ${bold(`${g[0]!.text} -> ${g[0]!.choices[0]}`)}`);
      lines.push(...places(g).map(dim));
    }
  }

  section('Needs your choice', 'not changed', ['multiple-replacements', 'no-replacement'], (s) =>
    s.choices.length ? `${s.detail}: ${s.choices.join(' or ')}` : s.detail,
  );
  section('Left alone', 'not changed', ['unmapped-form', 'unwritable'], (s) =>
    s.choices.length ? `${s.detail} (the model's replacement is ${s.choices.join(' or ')})` : s.detail,
  );
  // Keys, comparisons and docstrings can run to dozens of lines in a model table, so these are grouped by what they are.
  const notCalls = plan.skipped.filter((s) => s.reason === 'not-a-call');
  if (notCalls.length) {
    lines.push('', yellow(bold('Not a call')) + dim('  not changed: the scan lists these, but changing them would change logic or prose'));
    for (const g of grouped(notCalls, (s) => s.detail)) {
      const ids = [...new Set(g.map((s) => s.text))];
      const shown = ids.slice(0, 4).join(', ') + (ids.length > 4 ? ` and ${ids.length - 4} more` : '');
      lines.push(`  ${plural(g.length, 'reference')}: ${g[0]!.detail}`);
      lines.push(`      ${shown}`);
      lines.push(...places(g).map(dim));
    }
  }
  section('Still working', 'not changed', ['not-due'], (s, all) => {
    const hint =
      s.status === 'retiring' && s.daysUntilShutdown !== null
        ? ` Pass --fix-within ${s.daysUntilShutdown} to fix ${all.length === 1 ? 'it' : 'them'} now.`
        : '';
    return `${s.detail}, ${plural(all.length, 'reference')}.${hint}`;
  });

  lines.push('', dim(`Data: ${feedLine(feed, opts.now)}`));
  return lines.join('\n') + '\n';
}

/** Colors a unified diff for a terminal. */
export function colorDiff(diff: string): string {
  return diff
    .split('\n')
    .map((l) =>
      l.startsWith('+++') || l.startsWith('---')
        ? `\u001b[1m${l}\u001b[0m`
        : l.startsWith('+')
          ? `\u001b[32m${l}\u001b[0m`
          : l.startsWith('-')
            ? `\u001b[31m${l}\u001b[0m`
            : l.startsWith('@@')
              ? `\u001b[36m${l}\u001b[0m`
              : l,
    )
    .join('\n');
}
