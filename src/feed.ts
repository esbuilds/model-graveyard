import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import snapshot from '../data/snapshot.json';
import supplement from '../data/supplement.json';
import generated from '../data/supplement-generated.json';
import type { Entry, Feed, FeedOrigin, LoadFeedOptions, RawEntry, RefreshOutcome } from './types';

export const FEED_URL = 'https://raw.githubusercontent.com/deprecations/deprecations-rss/main/data.json';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
// Real model IDs have no spaces or commas. The feed sometimes carries product names
// ("Agent Builder") scraped from the same tables, and those are dropped here.
const VALID_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;

function isoOrNull(value: unknown): string | null {
  return typeof value === 'string' && ISO_DATE.test(value) ? value : null;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The model ID of an upstream row. Some rows carry a display name as model_id
 * ("Claude Sonnet 4.5 on Google Cloud") with the real ID in the context right after
 * it: "Claude Sonnet 4.5 on Google Cloud ( claude-sonnet-4-5 ) was deprecated ...".
 * The ID is only taken from that exact spot, so product names ("Agent Builder") stay
 * invalid and are dropped.
 */
export function recoverModelId(modelId: unknown, context: unknown): string | null {
  if (typeof modelId !== 'string') return null;
  const id = modelId.trim();
  if (VALID_ID.test(id)) return id;
  if (typeof context !== 'string' || !id) return null;
  const name = escapeRegExp(id).replace(/\s+/g, '\\s+');
  const match = new RegExp(`${name}\\s*\\(\\s*([A-Za-z0-9][A-Za-z0-9._:/@+-]*)\\s*\\)`).exec(context);
  return match && VALID_ID.test(match[1]!) ? match[1]! : null;
}

const NOTE_MAX = 240;

/**
 * Pulls the provider's replacement wording out of an upstream context string,
 * but only when it says more than the replacement IDs themselves. OpenAI and
 * Google rows end with "Recommended replacement: ...". "gpt-5.6-sol" alone is a
 * plain swap and gives null; "gpt-6.2-sol (reasoning.mode: pro) in the Responses API"
 * is kept, because changing the ID alone would not do what the provider recommends.
 */
export function replacementNote(context: unknown, replacements: unknown): string | null {
  if (typeof context !== 'string') return null;
  const match = /Recommended replacement:\s*(.+?)\s*$/s.exec(context);
  if (!match) return null;
  const said = cleanNote(match[1]!.replace(/\.$/, ''));
  let rest = said;
  if (Array.isArray(replacements)) for (const id of replacements) if (typeof id === 'string' && id) rest = rest.split(id).join('');
  rest = rest.replace(/\b(or|and)\b|[\s,.`]/g, '');
  return rest ? said : null;
}

/** Notes come from scraped pages and end up in terminals and agent prompts: one line, no control characters, capped. */
function cleanNote(text: string): string {
  const flat = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/`/g, '').replace(/\s+/g, ' ').trim();
  return flat.length > NOTE_MAX ? `${flat.slice(0, NOTE_MAX - 3)}...` : flat;
}

function toEntry(raw: RawEntry, source: Entry['source']): Entry | null {
  if (!raw || typeof raw.model_id !== 'string' || typeof raw.provider !== 'string') return null;
  const id = recoverModelId(raw.model_id, raw.deprecation_context);
  if (!id) return null;
  const replacements = Array.isArray(raw.replacement_models)
    ? raw.replacement_models.filter((r): r is string => typeof r === 'string' && VALID_ID.test(r))
    : [];
  return {
    provider: raw.provider.trim(),
    id,
    key: id.toLowerCase(),
    shutdownDate: isoOrNull(raw.shutdown_date),
    deprecationDate: isoOrNull(raw.deprecation_date),
    replacements,
    replacementNote:
      typeof raw.replacement_note === 'string' && raw.replacement_note.trim()
        ? cleanNote(raw.replacement_note)
        : replacementNote(raw.deprecation_context, raw.replacement_models),
    reroutedTo: null,
    url: typeof raw.url === 'string' ? raw.url : null,
    source,
    ...(typeof raw.inferred === 'string' && raw.inferred ? { inferred: raw.inferred } : {}),
  };
}

/**
 * Corrects one row, whichever source it came from. `drop` removes it; otherwise each field
 * that is present replaces the row's value, and the row then cites the override's url.
 */
export interface SupplementOverride {
  provider: string;
  model_id: string;
  drop?: boolean;
  shutdown_date?: string | null;
  deprecation_date?: string | null;
  replacement_models?: string[] | null;
  replacement_note?: string | null;
  reason: string;
  url: string;
  verified_at?: string;
}

interface SupplementReroute {
  provider: string;
  model_id: string;
  to: string;
  date: string | null;
  url: string;
}

interface SupplementNote {
  provider: string;
  model_ids: string[];
  note: string;
  url: string;
}

/** The shape shared by data/supplement.json and each section of data/supplement-generated.json. */
interface SupplementDoc {
  entries?: RawEntry[];
  replacement_notes?: SupplementNote[];
  rerouted?: SupplementReroute[];
  overrides?: SupplementOverride[];
}

/** Hand-written supplement first, then the generated sections in file order. */
const SUPPLEMENTS: SupplementDoc[] = [supplement as SupplementDoc, ...Object.values((generated as { sections: Record<string, SupplementDoc> }).sections)];

const overrideKey = (provider: string, id: string) => `${provider.trim()}\u0000${id.trim().toLowerCase()}`;

function applyOverride(entry: Entry, o: SupplementOverride): void {
  if (o.shutdown_date !== undefined) entry.shutdownDate = isoOrNull(o.shutdown_date);
  if (o.deprecation_date !== undefined) entry.deprecationDate = isoOrNull(o.deprecation_date);
  if (o.replacement_models !== undefined) {
    const next = (o.replacement_models ?? []).filter((r) => typeof r === 'string' && VALID_ID.test(r));
    // A note derived from the old replacement no longer describes the new one.
    if (next.join('\u0000') !== entry.replacements.join('\u0000')) entry.replacementNote = null;
    entry.replacements = next;
  }
  if (o.replacement_note !== undefined) entry.replacementNote = o.replacement_note ? cleanNote(o.replacement_note) : null;
  entry.url = o.url;
}

/**
 * Turns raw feed rows into a Feed. Drops rows that are not model IDs, merges the
 * bundled supplement, applies overrides, and builds the lookup index.
 */
export function normalizeFeed(raw: RawEntry[], meta: { fetchedAt?: string; origin?: FeedOrigin } = {}): Feed {
  const entries: Entry[] = [];
  const index = new Map<string, Entry[]>();
  const seen = new Set<string>();
  const overrides = new Map<string, SupplementOverride>();
  for (const doc of SUPPLEMENTS) for (const o of doc.overrides ?? []) overrides.set(overrideKey(o.provider, o.model_id), o);
  const add = (row: RawEntry, source: Entry['source']) => {
    const entry = toEntry(row, source);
    if (!entry) return;
    const dedupe = `${entry.provider}\u0000${entry.key}`;
    if (seen.has(dedupe)) return;
    seen.add(dedupe);
    const override = overrides.get(dedupe);
    if (override?.drop) return;
    if (override) applyOverride(entry, override);
    entries.push(entry);
    const bucket = index.get(entry.key);
    if (bucket) bucket.push(entry);
    else index.set(entry.key, [entry]);
  };
  for (const row of raw) add(row, 'feed');
  for (const doc of SUPPLEMENTS) for (const row of doc.entries ?? []) add(row, 'supplement');
  // Endpoints the provider answers with a newer model instead of failing (Google's "automatically routes").
  for (const doc of SUPPLEMENTS) {
    for (const r of doc.rerouted ?? []) {
      let listed = (index.get(r.model_id.toLowerCase()) ?? []).filter((e) => e.provider === r.provider);
      if (listed.length === 0) {
        add({ provider: r.provider, model_id: r.model_id, shutdown_date: r.date, deprecation_date: null, replacement_models: [r.to], url: r.url }, 'supplement');
        listed = (index.get(r.model_id.toLowerCase()) ?? []).filter((e) => e.provider === r.provider);
      }
      for (const entry of listed) {
        entry.reroutedTo = r.to;
        entry.shutdownDate = isoOrNull(r.date);
        if (!entry.replacements.length) entry.replacements = [r.to];
      }
    }
  }
  // Hand-written notes for replacements the feed lists as a bare ID but that are not a plain swap.
  for (const doc of SUPPLEMENTS) {
    for (const extra of doc.replacement_notes ?? []) {
      for (const id of extra.model_ids) {
        for (const entry of index.get(id.toLowerCase()) ?? []) {
          if (entry.provider !== extra.provider) continue;
          entry.replacementNote = entry.replacementNote ? `${entry.replacementNote}. ${extra.note}` : extra.note;
        }
      }
    }
  }
  return {
    entries,
    index,
    fetchedAt: meta.fetchedAt ?? new Date().toISOString(),
    origin: meta.origin ?? 'live',
  };
}

let bundled: Feed | undefined;

/** The snapshot shipped inside the package. Always available, no network. */
export function bundledFeed(): Feed {
  bundled ??= normalizeFeed(snapshot.entries as RawEntry[], { fetchedAt: snapshot.fetchedAt, origin: 'bundled' });
  return bundled;
}

function looksLikeFeed(data: unknown): data is RawEntry[] {
  if (!Array.isArray(data) || data.length < 100) return false;
  const valid = data.filter((e) => e && typeof e.model_id === 'string' && typeof e.provider === 'string').length;
  return valid / data.length > 0.9;
}

export function defaultCacheDir(): string {
  if (process.env.MODEL_GRAVEYARD_CACHE_DIR) return process.env.MODEL_GRAVEYARD_CACHE_DIR;
  const base = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  return join(base, 'model-graveyard');
}

interface CacheFile {
  fetchedAt: string;
  entries: RawEntry[];
}

async function readCache(file: string): Promise<CacheFile | null> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as CacheFile;
    if (typeof parsed.fetchedAt === 'string' && looksLikeFeed(parsed.entries)) return parsed;
  } catch {
    // Missing or corrupt cache is the same as no cache.
  }
  return null;
}

async function failedRecently(file: string, withinMs: number): Promise<boolean> {
  if (withinMs <= 0) return false;
  try {
    return Date.now() - (await stat(file)).mtimeMs < withinMs;
  } catch {
    return false;
  }
}

/**
 * Loads the freshest feed available: a recent cache, then the live feed, then
 * whichever of the stale cache or the bundled snapshot is newer. Never throws
 * for network or cache problems, and never waits longer than `timeoutMs`.
 * `feed.refresh` says which of those happened.
 */
export async function loadFeed(options: LoadFeedOptions = {}): Promise<Feed> {
  const offline = options.offline ?? process.env.MODEL_GRAVEYARD_OFFLINE === '1';
  const maxAgeMs = options.maxAgeMs ?? 12 * 60 * 60 * 1000;
  const timeoutMs = options.timeoutMs ?? 1500;
  const cacheDir = options.cacheDir ?? defaultCacheDir();
  const cacheFile = join(cacheDir, 'feed.json');
  const failFile = join(cacheDir, 'refresh-failed');
  const cache = await readCache(cacheFile);
  const fromCache = () => normalizeFeed(cache!.entries, { fetchedAt: cache!.fetchedAt, origin: 'cache' });
  const fallback = (refresh: RefreshOutcome): Feed => ({
    ...(cache && cache.fetchedAt > bundledFeed().fetchedAt ? fromCache() : bundledFeed()),
    refresh,
  });

  if (cache && Date.now() - Date.parse(cache.fetchedAt) < maxAgeMs) return { ...fromCache(), refresh: 'cached' };
  if (offline) return fallback('offline');
  // Offline or behind a broken proxy: one slow attempt, then leave the network alone for a while.
  if (await failedRecently(failFile, options.retryAfterMs ?? 10 * 60 * 1000)) return fallback('backoff');

  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'timeout'>((done) => {
    timer = setTimeout(() => {
      controller.abort();
      done('timeout');
    }, timeoutMs);
  });
  const attempt = (async (): Promise<RawEntry[] | 'failed'> => {
    const doFetch = options.fetch ?? globalThis.fetch;
    const res = await doFetch(options.url ?? process.env.MODEL_GRAVEYARD_FEED_URL ?? FEED_URL, { signal: controller.signal });
    if (!res.ok) return 'failed';
    const data: unknown = await res.json();
    return looksLikeFeed(data) ? data : 'failed';
  })().catch(() => 'failed' as const);
  // The race, not the abort signal, is what bounds the wait: a fetch that ignores its signal still loses.
  const outcome = await Promise.race([attempt, deadline]);
  clearTimeout(timer);

  if (typeof outcome === 'string') {
    try {
      await mkdir(cacheDir, { recursive: true });
      await writeFile(failFile, new Date().toISOString());
    } catch {
      // No writable cache directory: the next run simply tries again.
    }
    return fallback(outcome);
  }

  const fetchedAt = new Date().toISOString();
  const slim: RawEntry[] = outcome.map((e) => ({
    provider: e.provider,
    // The context is not cached, so an ID that can only be read from it is recovered now.
    model_id: recoverModelId(e.model_id, e.deprecation_context) ?? e.model_id,
    shutdown_date: e.shutdown_date || null,
    deprecation_date: e.deprecation_date || null,
    replacement_models: e.replacement_models ?? null,
    url: e.url ?? null,
    // The long context string is not cached, only the note derived from it.
    replacement_note: e.replacement_note ?? replacementNote(e.deprecation_context, e.replacement_models),
  }));
  try {
    await mkdir(cacheDir, { recursive: true });
    // Write then rename, so two runs at once never leave a half-written cache.
    const tmp = `${cacheFile}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify({ fetchedAt, entries: slim } satisfies CacheFile));
    await rename(tmp, cacheFile);
    await rm(failFile, { force: true });
  } catch {
    // A read-only home directory should not break the scan.
  }
  return { ...normalizeFeed(slim, { fetchedAt, origin: 'live' }), refresh: 'fresh' };
}
