import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { globToRegex } from './scan';
import type { FileFinding } from './types';

export const CONFIG_FILE = '.model-graveyard.json';

export interface Waiver {
  /** Model ID as the feed writes it, or as it is written in the code. Case-insensitive. */
  model: string;
  /** Globs relative to the config file's directory. Absent means every path. */
  paths?: string[];
  reason: string;
  /** Last day the waiver applies (YYYY-MM-DD). From the next day on, it no longer does. */
  expires: string;
}

export interface Config {
  ignore?: string[];
  providers?: string[];
  failWithin?: number;
  waivers?: Waiver[];
}

export interface LoadedConfig {
  config: Config;
  /** Absolute path of the file it came from. */
  file: string;
  /** Directory the globs are relative to. */
  dir: string;
}

export class ConfigError extends Error {}

const TOP_KEYS = ['$schema', 'ignore', 'providers', 'failWithin', 'waivers'];
const WAIVER_KEYS = ['model', 'paths', 'reason', 'expires'];

/** True for a real calendar date written as YYYY-MM-DD. */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

function stringList(value: unknown, where: string, name: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v.trim() === '')) {
    throw new ConfigError(`${where}: "${name}" must be a list of non-empty strings`);
  }
  return value as string[];
}

/** Checks a parsed config and returns it typed. `where` names the file in error messages. */
export function validateConfig(raw: unknown, where: string): Config {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError(`${where}: expected a JSON object`);
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!TOP_KEYS.includes(key)) {
      throw new ConfigError(`${where}: unknown key "${key}". Allowed: ${TOP_KEYS.filter((k) => k !== '$schema').join(', ')}`);
    }
  }
  const config: Config = {};
  if (obj.ignore !== undefined) config.ignore = stringList(obj.ignore, where, 'ignore');
  if (obj.providers !== undefined) config.providers = stringList(obj.providers, where, 'providers');
  if (obj.failWithin !== undefined) {
    if (typeof obj.failWithin !== 'number' || !Number.isFinite(obj.failWithin) || obj.failWithin < 0) {
      throw new ConfigError(`${where}: "failWithin" must be a number of days, 0 or more`);
    }
    config.failWithin = obj.failWithin;
  }
  if (obj.waivers !== undefined) {
    if (!Array.isArray(obj.waivers)) throw new ConfigError(`${where}: "waivers" must be a list`);
    config.waivers = obj.waivers.map((w, i) => {
      const at = `${where}: waivers[${i}]`;
      if (w === null || typeof w !== 'object' || Array.isArray(w)) throw new ConfigError(`${at} must be an object`);
      const waiver = w as Record<string, unknown>;
      for (const key of Object.keys(waiver)) {
        if (!WAIVER_KEYS.includes(key)) throw new ConfigError(`${at}: unknown key "${key}". Allowed: ${WAIVER_KEYS.join(', ')}`);
      }
      if (typeof waiver.model !== 'string' || waiver.model.trim() === '') throw new ConfigError(`${at}: "model" is required, for example "gpt-4-turbo"`);
      if (typeof waiver.reason !== 'string' || waiver.reason.trim() === '') throw new ConfigError(`${at}: "reason" is required, so the next person knows why`);
      if (waiver.expires === undefined) throw new ConfigError(`${at}: "expires" is required, a date like 2027-03-31`);
      if (!isIsoDate(waiver.expires)) throw new ConfigError(`${at}: "expires" must be a date like 2027-03-31, got ${JSON.stringify(waiver.expires)}`);
      const out: Waiver = { model: waiver.model.trim(), reason: waiver.reason.trim(), expires: waiver.expires };
      if (waiver.paths !== undefined) out.paths = stringList(waiver.paths, at, 'paths');
      return out;
    });
  }
  return config;
}

/** The nearest directory at or above `start` that holds .git (a directory, or a file in worktrees). */
export function findGitRoot(start: string): string | null {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/**
 * Looks for .model-graveyard.json in `cwd` and each parent up to the git root.
 * Outside a git repository only `cwd` is checked, so a stray file in a home
 * directory never applies by accident.
 */
export function findConfig(cwd: string): string | null {
  const stop = findGitRoot(cwd);
  let dir = resolve(cwd);
  for (;;) {
    const candidate = join(dir, CONFIG_FILE);
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    if (!stop || dir === stop) return null;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

export function loadConfig(file: string): LoadedConfig {
  const full = resolve(file);
  let text: string;
  try {
    text = readFileSync(full, 'utf8');
  } catch {
    throw new ConfigError(`Cannot read config file ${file}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`${file} is not valid JSON: ${(error as Error).message}`);
  }
  return { config: validateConfig(raw, file), file: full, dir: dirname(full) };
}

/**
 * Compiles a list of globs into a path test. Paths are relative to the config
 * file's directory, with forward slashes. Like .gitignore: a glob without a "/"
 * matches at any depth, a leading "/" anchors it, and a glob that matches a
 * directory covers everything inside it.
 */
export function pathMatcher(globs: string[]): (relPath: string) => boolean {
  const regexes = globs.map((glob) => {
    let g = glob.trim().replace(/\\/g, '/');
    if (g.startsWith('./')) g = g.slice(2);
    const anchored = g.startsWith('/') || g.replace(/\/+$/, '').includes('/');
    g = g.replace(/^\/+/, '').replace(/\/+$/, '');
    return new RegExp(`^${anchored ? '' : '(?:.*/)?'}${globToRegex(g)}(?:/.*)?$`);
  });
  return (relPath) => regexes.some((r) => r.test(relPath));
}

/** `file` (absolute or relative to the working directory) relative to `dir`, with forward slashes. */
export function relativeTo(dir: string, file: string): string {
  return relative(dir, resolve(file)).split(sep).join('/');
}

export interface WaiverMark {
  reason: string;
  expires: string;
}

export interface WaivedFinding extends FileFinding {
  waived?: WaiverMark;
}

export interface WaiverOutcome {
  findings: WaivedFinding[];
  /** Waivers whose date has passed. Their findings count again. */
  expired: Waiver[];
}

/**
 * Marks each finding covered by a waiver that is still in force on `today`.
 * A waiver is in force through its `expires` date.
 */
export function applyWaivers(findings: FileFinding[], waivers: Waiver[], today: string, dir: string): WaiverOutcome {
  const active = waivers.filter((w) => w.expires >= today).map((w) => ({ w, inPath: w.paths ? pathMatcher(w.paths) : () => true }));
  const expired = waivers.filter((w) => w.expires < today);
  const out = findings.map((f): WaivedFinding => {
    const ids = [f.text.toLowerCase(), (f.result.modelId ?? '').toLowerCase()];
    const hit = active.find(({ w, inPath }) => ids.includes(w.model.toLowerCase()) && inPath(relativeTo(dir, f.file)));
    return hit ? { ...f, waived: { reason: hit.w.reason, expires: hit.w.expires } } : f;
  });
  return { findings: out, expired };
}
