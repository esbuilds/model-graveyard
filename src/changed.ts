import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';

export class ChangedError extends Error {}

/** Absolute file path (real path) to the line numbers added or changed in it. */
export type ChangedLines = Map<string, Set<number>>;

function git(args: string[], cwd: string) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    throw new ChangedError(code === 'ENOENT' ? '--changed needs git on the PATH' : `git failed: ${res.error.message}`);
  }
  return { ok: res.status === 0, out: res.stdout, err: res.stderr.trim() };
}

/**
 * One spelling per file, so git's paths and the scanner's paths compare equal. The native
 * realpath expands Windows 8.3 names (C:\\Users\\RUNNER~1) that git never prints, and Windows
 * paths compare without case.
 */
function real(path: string): string {
  let out: string;
  try {
    out = realpathSync.native(path);
  } catch {
    out = resolve(path);
  }
  return process.platform === 'win32' ? out.toLowerCase() : out;
}

/** Undoes git's C-style quoting of unusual paths, for example "b/caf\303\251.ts". */
export function unquotePath(raw: string): string {
  if (!raw.startsWith('"')) return raw;
  const bytes: number[] = [];
  const simple: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 1; i < raw.length - 1; i++) {
    const c = raw[i]!;
    if (c !== '\\') {
      bytes.push(...Buffer.from(c, 'utf8'));
      continue;
    }
    const next = raw[i + 1]!;
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(raw.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(simple[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Reads `git diff -U0` output into new-side line numbers per file. Paths are
 * relative to the repository root, as git prints them.
 */
export function parseUnifiedZero(diff: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  let current: Set<number> | null = null;
  // File headers sit between "diff --git" and the first hunk. Checking that keeps an
  // added line that itself starts with "++ " from being read as a header.
  let inHeader = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHeader = true;
      current = null;
      continue;
    }
    if (inHeader && line.startsWith('@@')) inHeader = false;
    if (inHeader && line.startsWith('+++ ')) {
      const target = line.slice(4).replace(/\t$/, '');
      if (target === '/dev/null') {
        current = null;
        continue;
      }
      const path = unquotePath(target).replace(/^b\//, '');
      current = out.get(path) ?? new Set();
      out.set(path, current);
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && current) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      for (let n = start; n < start + count; n++) current.add(n);
    }
  }
  return out;
}

function refExists(ref: string, cwd: string): boolean {
  return git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd).ok;
}

/** The ref to compare against when none is given: origin/HEAD, then origin/main, then main. */
export function defaultBase(cwd: string): string {
  for (const ref of ['origin/HEAD', 'origin/main', 'main']) if (refExists(ref, cwd)) return ref;
  throw new ChangedError('--changed found no origin/HEAD, origin/main or main to compare with. Name one: --changed=<ref>');
}

/**
 * Lines added or changed since the merge-base of `ref` and HEAD, including
 * uncommitted edits. Files git does not track yet count as changed throughout.
 */
export function changedLines(ref: string | undefined, cwd: string = process.cwd()): { base: string; lines: ChangedLines; untracked: Set<string> } {
  const top = git(['rev-parse', '--show-toplevel'], cwd);
  if (!top.ok) throw new ChangedError(`--changed needs a git repository, and ${resolve(cwd)} is not inside one`);
  const root = top.out.trim();
  const base = ref ?? defaultBase(cwd);
  if (!refExists(base, cwd)) throw new ChangedError(`--changed: git does not know the ref "${base}". In CI, fetch it first (actions/checkout with fetch-depth: 0)`);
  const diff = git(['-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', '--no-ext-diff', '--merge-base', base, '--'], root);
  if (!diff.ok) {
    throw new ChangedError(
      `--changed: git diff against the merge-base with ${base} failed: ${diff.err || 'no output'}. A shallow clone has no merge-base; fetch full history (fetch-depth: 0)`,
    );
  }
  const lines: ChangedLines = new Map();
  for (const [path, set] of parseUnifiedZero(diff.out)) lines.set(real(join(root, path)), set);
  const untracked = new Set<string>();
  const others = git(['-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard', '-z'], root);
  if (others.ok) for (const path of others.out.split('\0').filter(Boolean)) untracked.add(real(join(root, path)));
  return { base, lines, untracked };
}

/** A filter for findings: keeps only those on changed lines. `file` is absolute or relative to the working directory. */
export function onChangedLine(changed: { lines: ChangedLines; untracked: Set<string> }): (file: string, line: number) => boolean {
  const cache = new Map<string, string>();
  return (file, line) => {
    let key = cache.get(file);
    if (key === undefined) {
      key = real(resolve(file));
      cache.set(file, key);
    }
    return changed.untracked.has(key) || (changed.lines.get(key)?.has(line) ?? false);
  };
}
