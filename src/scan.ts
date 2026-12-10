import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { checkModel, todayIso } from './lookup';
import type { CheckResult, Feed, FileFinding, Finding, ScanOptions, ScanReport } from './types';

/**
 * What each provider's model IDs look like. A token has to fit one of these
 * shapes, or be an exact feed ID, before it gets a full lookup.
 */
export const PROVIDER_SHAPES: Record<string, RegExp> = {
  openai: /^(gpt-|chatgpt-|o[1-9](-|$)|text-|code-|davinci|babbage|curie|ada|whisper|tts|dall-e|sora-|codex-|ft:)/,
  anthropic: /^claude-/,
  google: /^(gemini-|imagen-|veo-|gemma-|learnlm-|embedding-|text-embedding-|text-bison|chat-bison)/,
  xai: /^grok-/,
  cohere: /^(command|embed-|rerank-|c4ai-)/,
  mistral: /^(mistral-|open-mistral|codestral|ministral-|pixtral-|magistral-|devstral-)/,
  open_weights: /^(llama-|meta-llama|qwen|deepseek-|kimi-|moonshotai|gpt-oss)/,
};
const SHAPES = Object.values(PROVIDER_SHAPES);

export const DEFAULT_EXTENSIONS = [
  'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'mts', 'cts', 'vue', 'svelte', 'astro',
  'py', 'ipynb', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'scala', 'swift', 'php', 'cs',
  'ex', 'exs', 'dart', 'lua', 'r', 'sh', 'bash', 'zsh',
  'json', 'jsonc', 'json5', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'properties', 'tf', 'hcl', 'xml',
];

/**
 * Formats where a model ID is normally written bare ("model: gpt-4", "MODEL=gpt-4",
 * "--model gpt-4"). Everything else is treated as source code, where an ID only
 * counts inside a string.
 */
const CONFIG_EXTENSIONS = new Set([
  'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'properties', 'tf', 'hcl', 'xml', 'sh', 'bash', 'zsh',
]);

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache',
  '.vercel', '.output', '.parcel-cache', '.yarn', '.pnpm-store', 'bower_components', 'coverage', 'vendor',
  'venv', '.venv', 'site-packages', '__pycache__', 'target', '.tox', '.mypy_cache', '.pytest_cache', '.ruff_cache',
  '.gradle', '.terraform', 'Pods', '.ipynb_checkpoints',
]);
const SKIP_FILES = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'composer.lock', 'Pipfile.lock', 'packages.lock.json',
  'go.sum', 'bun.lockb',
]);
const SKIP_SUFFIXES = ['.lock', '.min.js', '.min.mjs', '.min.cjs', '.bundle.js', '.map', '.snap'];
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LINE_LENGTH = 20_000;
const IGNORE_MARKER = 'model-graveyard-ignore';

const TOKEN = /[A-Za-z0-9][A-Za-z0-9._:/@+-]*/g;
const QUOTES = new Set(['"', "'", '`']);
/** In source code an ID has to start a string, or follow one of these inside one ("?model=gpt-4"). */
const CODE_LEAD = new Set(['"', "'", '`', '=', ':', '/']);
/** A character right after the ID that means it is part of a regex, glob or template, not a literal ID. */
const PATTERN_TAIL = new Set(['*', '(', '[', '{', '$', '\\', '|', '^']);
/** Substring and prefix tests ("model.startsWith('gpt-4')") name a family, not a model being called. */
const PREFIX_CALL =
  /\.(startsWith|startswith|starts_with|endsWith|endswith|ends_with|includes|indexOf|contains|hasPrefix|has_prefix|match|test|search)\(\s*$|\.(HasPrefix|HasSuffix|Contains)\([^()"']*,\s*$/;
/** URLs only count when they point at an inference API, not at docs, news or a model card. */
const API_HOST = /^(api\.|[a-z0-9.-]*\.(amazonaws\.com|googleapis\.com|azure\.com)$|localhost$|127\.0\.0\.1$)/;

/**
 * IDs that are also everyday words or very short ("command", "whisper", "ada",
 * "o1"). They only count when they sit alone inside quotes on a line that
 * mentions a model or engine.
 */
export function isAmbiguous(key: string): boolean {
  return /^[a-z]+$/.test(key) || key.length <= 3 || key === 'model-router';
}

function fitsAShape(token: string): boolean {
  if (SHAPES.some((shape) => shape.test(token))) return true;
  // Prefixed forms: "models/gemini-...", "us.anthropic.claude-...", "openai/gpt-...".
  for (const sep of ['/', '.', ':']) {
    const tail = token.slice(token.lastIndexOf(sep) + 1);
    if (tail !== token && SHAPES.some((shape) => shape.test(tail))) return true;
  }
  return token.includes('anthropic.') || token.includes('/models/');
}

/** Index where a trailing or full-line comment starts, or -1. */
function commentStart(line: string): number {
  const lead = /^\s*(\/\/|#|\*|\/\*|<!--|--\s)/.exec(line);
  if (lead) return lead[0].length - lead[1]!.length;
  const tail = /\s(\/\/|#\s)/.exec(line);
  return tail ? tail.index + 1 : -1;
}

function isApiUrl(token: string): boolean {
  const host = token.slice(token.indexOf('://') + 3).split(/[/:]/)[0] ?? '';
  return API_HOST.test(host.toLowerCase());
}

/** File types where a backtick opens a string. Elsewhere `gpt-4` is prose: a docstring, a comment, Markdown. */
export const BACKTICK_STRINGS = new Set(['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'mts', 'cts', 'vue', 'svelte', 'astro', 'go']);
export const PYTHON = new Set(['py', 'pyi', 'pyw']);

/**
 * Start and end offsets of every triple-quoted string in Python source. A small
 * lexer, not a regex, because quotes also show up in comments and in ordinary
 * strings: `'<>"""'` must not open a docstring.
 */
export function tripleQuoted(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i]!;
    if (c === '#') {
      const eol = text.indexOf('\n', i);
      i = eol === -1 ? n : eol + 1;
    } else if (c === '"' || c === "'") {
      const triple = text.startsWith(c + c + c, i);
      const start = i;
      i += triple ? 3 : 1;
      while (i < n) {
        if (text[i] === '\\') i += 2;
        else if (triple ? text.startsWith(c + c + c, i) : text[i] === c) break;
        // An ordinary string ends with its line, closed or not.
        else if (!triple && text[i] === '\n') break;
        else i++;
      }
      i = Math.min(n, i + (triple ? 3 : 1));
      if (triple) ranges.push([start, i]);
    } else i++;
  }
  return ranges;
}

/** A lookup over the ranges from tripleQuoted: is this offset inside one of them? */
export function insideAny(ranges: Array<[number, number]>): (offset: number) => boolean {
  return (offset) => ranges.some(([from, to]) => offset >= from && offset < to);
}

/** Index of the innermost bracket still open at the end of `head`, or -1. Skips over quoted text. */
export function openBracket(head: string): number {
  const stack: number[] = [];
  for (let i = 0; i < head.length; i++) {
    const c = head[i]!;
    if (QUOTES.has(c)) {
      const close = head.indexOf(c, i + 1);
      if (close === -1) break;
      i = close;
    } else if (c === '(' || c === '[' || c === '{') stack.push(i);
    else if (c === ')' || c === ']' || c === '}') stack.pop();
  }
  return stack.length ? stack[stack.length - 1]! : -1;
}

type Cache = Map<string, CheckResult | null>;

interface LineOptions extends ScanOptions {
  today: string;
  cache: Cache;
  /** The file type opens strings with backticks (JS, TS, Go). Elsewhere a backtick marks prose. */
  backtickStrings?: boolean;
  /** Python: is this offset in the file inside a triple-quoted string (a docstring or prompt text)? */
  inTriple?: (offset: number) => boolean;
  /** Config files: this line is a list item under a key that names models ("models:\n  - o3"). */
  inModelList?: boolean;
  /** Collects short quoted IDs that only count if a clear finding sits within a few lines. */
  deferred?: Finding[];
}

/** Key that a bare short ID is the value of: "MODEL=", "fallback_model: ", "engine = '". */
const BARE_KEY = /(model|engine)[\w.-]*["']?\s*[:=]\s*["']?$/i;
/** Command-line flag before a bare ID: "llm -m o3", "codex exec --model o3". */
const BARE_FLAG = /(^|\s)(--model|-m)(\s+|=)["']?$/;
/** What may follow a bare ID that is a whole value: a closing quote, a comma, a comment. */
const BARE_TAIL = /^["']?\s*,?\s*((#|\/\/).*)?$/;
/** A YAML key that opens a block of model IDs: "models:", "fallback_models:". */
const MODEL_LIST_KEY = /^\s*-?\s*["']?[\w.-]*(model|engine)[\w.-]*["']?\s*:\s*(#.*)?$/i;
/** How far, in lines, a clear finding vouches for a short quoted ID next to it. */
const NEIGHBOR_LINES = 3;

/** Text before the ID that marks an example, not a setting: form placeholders, "e.g.". */
const EXAMPLE_LEAD = /placeholder|\be\.g\.|for example/i;
/** Text before a list that tests a name against prefixes: any(x in name for x in [...]). */
const ANY_IN = /\b(any|all)\(\s*\w+\s+in\s+[\w.]+\s+for\s+\w+\s+in\s*$/;

/**
 * Where the string still open at `pos` on this line started, or -1. An ID inside a
 * longer string ('{"model": "gpt-5"}', "try /model gpt-5") is example text, not a setting.
 */
function openStringAt(line: string, pos: number, backticks: boolean): number {
  let quote = '';
  let at = -1;
  for (let i = 0; i < pos; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
      else if (quote === '`' && c === '$' && line[i + 1] === '{') {
        // ponytail: one level of ${...}; nested template literals inside it are rare.
        const close = line.indexOf('}', i);
        if (close === -1 || close >= pos) return -1;
        i = close;
      }
    } else if (c === '"' || c === "'" || (backticks && c === '`')) {
      quote = c;
      at = i;
    }
  }
  return quote ? at : -1;
}

function scanLine(line: string, lineNumber: number, feed: Feed, options: LineOptions, out: Finding[], lineStart = 0): void {
  if (line.length > MAX_LINE_LENGTH || line.includes(IGNORE_MARKER)) return;
  const strict = options.strict === true;
  let comment: number | undefined;
  TOKEN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN.exec(line))) {
    const raw = match[0];
    const token = raw.replace(/[^A-Za-z0-9]+$/, '');
    if (token.length < 2) continue;

    let result = options.cache.get(token);
    if (result === undefined) {
      const lower = token.toLowerCase();
      result = null;
      if (feed.index.has(lower) || fitsAShape(lower)) {
        const checked = checkModel(feed, token, { today: options.today, providers: options.providers });
        if (checked.status !== 'not_listed' && checked.modelId) result = checked;
      }
      options.cache.set(token, result);
    }
    if (!result || !result.modelId) continue;

    // Provider IDs are lowercase. "GPT-4" and "Gemini-1.5-Flash" are prose, not an ID a request would send.
    if (token !== token.toLowerCase() && result.modelId === result.modelId.toLowerCase()) continue;
    // "gpt-4-" and "claude-opus-4(?:-|@)" are prefixes and patterns.
    if (/[-/@+]/.test(raw.slice(token.length))) continue;
    const next = line[match.index + raw.length];
    if (next !== undefined && PATTERN_TAIL.has(next)) continue;
    if (token.includes('://') && !isApiUrl(token)) continue;

    const before = line[match.index - 1];
    const after = line[match.index + token.length];
    const quoted = before !== undefined && QUOTES.has(before) && after === before;
    const opened = before !== undefined && QUOTES.has(before);
    const head = line.slice(0, opened ? match.index - 1 : match.index);
    if (options.inTriple?.(lineStart + match.index)) continue;
    const backticks = options.backtickStrings ?? true;
    if (!backticks && (before === '`' || after === '`')) continue;
    if (EXAMPLE_LEAD.test(head)) continue;
    // Inside a longer string. "?model=gpt-4" and "models/gpt-4" in a URL still count, and so does
    // an ID that is the whole inner string: a SQL default written "'gpt-4'".
    const outer = openStringAt(line, head.length, backticks);
    if (outer !== -1 && line.slice(outer + 1, head.length).trim() !== '' && before !== '=' && before !== '/' && before !== ':') continue;
    if (opened) {
      // includes("gpt-5.") tests a prefix even though the quote does not close right after the ID.
      if (PREFIX_CALL.test(head)) continue;
      // Python membership test: if "gpt-4" in model_name
      if (quoted && /^\s+in\s/.test(line.slice(match.index + token.length + 1))) continue;
      // startswith(("o1", "o3")) and any(x in name for x in ["o1", "o3"]) test prefixes.
      const open = openBracket(head);
      if (open !== -1 && (PREFIX_CALL.test(head.slice(0, open)) || ANY_IN.test(head.slice(0, open)))) continue;
    }
    // In code, the ID has to open a string ("gpt-4"), not sit in a sentence ("gpt-4 is slower").
    if (strict && (before === undefined || !CODE_LEAD.has(before) || after === ' ')) continue;

    comment ??= commentStart(line);
    if (comment !== -1 && match.index >= comment) continue;

    const finding = { text: token, line: lineNumber, column: match.index + 1, result };
    if (isAmbiguous(result.modelId.toLowerCase())) {
      if (result.matched !== 'exact' || before === '`') continue;
      if (!quoted) {
        // Config and shell files write short IDs bare: "MODEL=o3", "model: o3", "--model o3",
        // or as a list item under a models key. The ID has to be the whole value.
        if (strict) continue;
        const tail = line.slice(match.index + token.length);
        const value = BARE_TAIL.test(tail) && (BARE_KEY.test(head) || (options.inModelList === true && /^\s*-\s*$/.test(head)));
        const flag = BARE_FLAG.test(head) && /^["']?(\s|$)/.test(tail);
        if (!value && !flag) continue;
        out.push(finding);
        continue;
      }
      // ponytail: fixed 40-char window around the ID; a real parser if multi-line calls start getting missed.
      const near = line.slice(Math.max(0, match.index - 40), match.index + token.length + 40);
      if (!/model|engine/i.test(near)) {
        // A quoted "o3" in a catalog next to IDs that do count ({"o3": ..., "gpt-5-mini": ...}) is decided later.
        options.deferred?.push(finding);
        continue;
      }
    }
    out.push(finding);
  }
}

/**
 * Finds deprecated model IDs in a string. Pass `strict: true` for source code,
 * where an ID only counts inside a string literal.
 */
export function scanText(text: string, feed: Feed, options: ScanOptions = {}): Finding[] {
  return scanLines(text, feed, { ...options, today: options.today ?? todayIso(), cache: new Map() });
}

function scanLines(text: string, feed: Feed, options: LineOptions): Finding[] {
  const findings: Finding[] = [];
  const deferred: Finding[] = [];
  const lines = text.split('\n');
  let offset = 0;
  // Indent of the open "models:" key, while the lines below it are its list items.
  let listIndent = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    let inModelList = false;
    if (!options.strict) {
      const indent = line.length - line.trimStart().length;
      const item = /^\s*-\s/.test(line);
      if (listIndent !== -1 && line.trim() !== '' && !(item && indent >= listIndent) && indent <= listIndent) listIndent = -1;
      inModelList = listIndent !== -1 && item;
      if (MODEL_LIST_KEY.test(line)) listIndent = indent;
    }
    scanLine(line, i + 1, feed, { ...options, inModelList, deferred }, findings, offset);
    offset += line.length + 1;
  }
  if (deferred.length) {
    const clear = findings.filter((f) => !isAmbiguous(f.result.modelId!.toLowerCase())).map((f) => f.line);
    for (const f of deferred) if (clear.some((line) => Math.abs(line - f.line) <= NEIGHBOR_LINES)) findings.push(f);
    findings.sort((a, b) => a.line - b.line || a.column - b.column);
  }
  return findings;
}

/**
 * Notebooks: only code cells are scanned. Markdown cells are prose and outputs
 * are whatever the last run printed, so neither is code that calls a model.
 */
function scanNotebook(raw: string, feed: Feed, options: LineOptions): Finding[] {
  let cells: unknown;
  try {
    const parsed = JSON.parse(raw) as { cells?: unknown; worksheets?: Array<{ cells?: unknown }> };
    cells = parsed.cells ?? parsed.worksheets?.[0]?.cells;
  } catch {
    return [];
  }
  if (!Array.isArray(cells)) return [];
  const rawLines = raw.split('\n');
  const findings: Finding[] = [];
  // Source lines appear in the file in order, one JSON string per line, so a
  // cursor that only moves forward maps each one back to its line in the .ipynb.
  let cursor = 0;
  let mappable = true;
  const cellOptions: LineOptions = { ...options, strict: true, backtickStrings: false };
  for (const cell of cells as Array<{ cell_type?: unknown; source?: unknown; input?: unknown }>) {
    if (!cell || cell.cell_type !== 'code') continue;
    const source = cell.source ?? cell.input;
    const lines = Array.isArray(source) ? source : typeof source === 'string' ? source.split(/(?<=\n)/) : [];
    for (const line of lines) {
      if (typeof line !== 'string') continue;
      let at = -1;
      if (mappable) {
        const encoded = JSON.stringify(line).slice(1, -1);
        for (let i = cursor; i < rawLines.length; i++) {
          if (rawLines[i]!.includes(encoded)) {
            at = i;
            break;
          }
        }
        // A notebook saved on one line cannot be mapped; report line 1 from here on.
        if (at === -1) mappable = false;
        else cursor = at + 1;
      }
      const found: Finding[] = [];
      scanLine(line.replace(/\r?\n$/, ''), 0, feed, cellOptions, found);
      for (const f of found) {
        const column = at === -1 ? 1 : Math.max(rawLines[at]!.indexOf(f.text), 0) + 1;
        findings.push({ ...f, line: at === -1 ? 1 : at + 1, column });
      }
    }
  }
  return findings;
}

// ---- .gitignore -----------------------------------------------------------

interface IgnoreRule {
  /** Directory the .gitignore lives in; patterns are relative to it. */
  base: string;
  regex: RegExp;
  negated: boolean;
  dirOnly: boolean;
}

export function globToRegex(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        // "**/" spans any number of directories, a trailing "**" spans everything below.
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else if (c === '[') {
      const end = glob.indexOf(']', i + 1);
      if (end === -1) out += '\\[';
      else {
        const body = glob.slice(i + 1, end).replace(/\\/g, '\\\\').replace(/^!/, '^');
        out += `[${body}]`;
        i = end;
      }
    } else out += c.replace(/[.+^${}()|\\/]/g, '\\$&');
  }
  return out;
}

/** Parses one .gitignore. Covers the everyday syntax: comments, "!", "/", "*", "**", "?", "[a-z]". */
export function parseGitignore(content: string, base: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (let line of content.split(/\r?\n/)) {
    line = line.replace(/(?<!\\)\s+$/, '');
    if (!line || line.startsWith('#')) continue;
    const negated = line.startsWith('!');
    if (negated) line = line.slice(1);
    if (line.startsWith('\\')) line = line.slice(1);
    const dirOnly = line.endsWith('/');
    if (dirOnly) line = line.slice(0, -1);
    if (!line) continue;
    // A slash anywhere but the end anchors the pattern to the .gitignore's directory.
    const anchored = line.includes('/');
    if (line.startsWith('/')) line = line.slice(1);
    try {
      rules.push({ base, negated, dirOnly, regex: new RegExp(`^${anchored ? '' : '(?:.*/)?'}${globToRegex(line)}$`) });
    } catch {
      // A pattern this parser cannot express is skipped rather than failing the scan.
    }
  }
  return rules;
}

function readIgnore(dir: string): IgnoreRule[] {
  try {
    return parseGitignore(readFileSync(join(dir, '.gitignore'), 'utf8'), dir);
  } catch {
    return [];
  }
}

/** Last matching rule wins, as in git. Every rule's base is an ancestor of `full`. */
function isIgnored(full: string, isDir: boolean, rules: IgnoreRule[]): boolean {
  let ignored = false;
  let base = '';
  let rel = '';
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    if (rule.base !== base) {
      base = rule.base;
      rel = full.slice(base.endsWith(sep) ? base.length : base.length + 1);
      if (sep !== '/') rel = rel.split(sep).join('/');
    }
    if (rule.regex.test(rel)) ignored = !rule.negated;
  }
  return ignored;
}

/** .gitignore files above the scan root, up to the repository root. None outside a git repo. */
function inheritedIgnores(root: string): IgnoreRule[] {
  const chain: string[] = [];
  let dir = root;
  for (let depth = 0; depth < 40; depth++) {
    let isRepoRoot = false;
    try {
      statSync(join(dir, '.git'));
      isRepoRoot = true;
    } catch {
      // keep climbing
    }
    if (isRepoRoot) return chain.reverse().flatMap(readIgnore);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
    chain.push(dir);
  }
  return [];
}

// ---- walking --------------------------------------------------------------

function wanted(name: string, extensions: Set<string>): boolean {
  if (SKIP_FILES.has(name) || SKIP_SUFFIXES.some((s) => name.endsWith(s))) return false;
  if (name.startsWith('.env') || name === 'Dockerfile' || name.startsWith('Dockerfile.')) return true;
  return extensions.has(extname(name).slice(1).toLowerCase());
}

function walk(dir: string, extensions: Set<string>, rules: IgnoreRule[] | null, out: string[]): void {
  let items;
  try {
    items = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  if (rules) {
    const own = readIgnore(dir);
    if (own.length) rules = [...rules, ...own];
  }
  items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const item of items) {
    const full = join(dir, item.name);
    if (item.isDirectory()) {
      if (SKIP_DIRS.has(item.name)) continue;
      if (rules?.length && isIgnored(full, true, rules)) continue;
      walk(full, extensions, rules, out);
    } else if (item.isFile() && wanted(item.name, extensions)) {
      if (rules?.length && isIgnored(full, false, rules)) continue;
      out.push(full);
    }
  }
}

export function isConfigFile(file: string): boolean {
  const name = basename(file);
  if (name.startsWith('.env') || name === 'Dockerfile' || name.startsWith('Dockerfile.') || name.endsWith('.example')) return true;
  return CONFIG_EXTENSIONS.has(extname(name).slice(1).toLowerCase());
}

/**
 * Bundles and minified files: most lines are very long. A source file with a few
 * huge lines (an inlined image, say) is not minified, and those lines are skipped
 * one by one instead.
 */
function looksMinified(content: string): boolean {
  if (content.length < 20_000) return false;
  const end = Math.min(content.length, 200_000);
  let lines = 0;
  let long = 0;
  let start = 0;
  while (start < end) {
    let next = content.indexOf('\n', start);
    if (next === -1 || next > end) next = end;
    lines++;
    if (next - start > 500) long++;
    start = next + 1;
  }
  return long * 2 >= lines;
}

/**
 * Scans the text of one file, choosing the rules by file name: notebooks are
 * parsed, config formats accept bare IDs, source code needs the ID in a string.
 */
export function scanFileText(file: string, content: string, feed: Feed, options: ScanOptions = {}): Finding[] {
  return scanFile(file, content, feed, { ...options, today: options.today ?? todayIso(), cache: new Map() });
}

function scanFile(file: string, content: string, feed: Feed, options: LineOptions): Finding[] {
  if (extname(file).toLowerCase() === '.ipynb') return scanNotebook(content, feed, options);
  const ext = extname(file).slice(1).toLowerCase();
  return scanLines(content, feed, {
    ...options,
    strict: options.strict ?? !isConfigFile(file),
    backtickStrings: BACKTICK_STRINGS.has(ext),
    inTriple: PYTHON.has(ext) ? insideAny(tripleQuoted(content)) : undefined,
  });
}

/** One scanned file: where it is, what was read, and what was found in it. */
export interface ScannedFile {
  /** Absolute path. */
  path: string;
  /** Path relative to the working directory, as shown in reports. */
  display: string;
  content: string;
  findings: Finding[];
}

/**
 * Walks the paths and scans each file, one at a time. scanPaths collects the
 * findings; the fixer also needs the text they were found in.
 */
export function* scanFiles(paths: string[], feed: Feed, options: ScanOptions = {}): Generator<ScannedFile> {
  const today = options.today ?? todayIso();
  const extensions = new Set((options.extensions ?? DEFAULT_EXTENSIONS).map((e) => e.replace(/^\./, '').toLowerCase()));
  const files: string[] = [];
  for (const p of paths) {
    const full = resolve(p);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      throw new Error(`No such file or directory: ${p}`);
    }
    if (stat.isDirectory()) walk(full, extensions, options.gitignore === false ? null : inheritedIgnores(full), files);
    else files.push(full);
  }

  const lineOptions: LineOptions = { ...options, today, cache: new Map() };
  for (const file of new Set(files)) {
    let content: string;
    try {
      if (statSync(file).size > MAX_FILE_BYTES) continue;
      content = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (content.includes('\u0000')) continue;
    const isNotebook = file.toLowerCase().endsWith('.ipynb');
    if (!isNotebook && looksMinified(content)) continue;
    const display = relative(process.cwd(), file) || basename(file);
    yield { path: file, display, content, findings: scanFile(file, content, feed, lineOptions) };
  }
}

/**
 * Scans files and directories. Directories are walked with the extension
 * filter and .gitignore; a path that points at a file is always scanned.
 */
export function scanPaths(paths: string[], feed: Feed, options: ScanOptions = {}): ScanReport {
  const today = options.today ?? todayIso();
  const findings: FileFinding[] = [];
  let filesScanned = 0;
  for (const scanned of scanFiles(paths, feed, { ...options, today })) {
    filesScanned++;
    for (const finding of scanned.findings) findings.push({ file: scanned.display, ...finding });
  }
  return { today, filesScanned, findings };
}
