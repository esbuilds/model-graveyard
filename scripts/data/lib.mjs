// Shared helpers for the per-provider generators in this folder. Zero dependencies, Node >= 20.
//
// Every generator default-exports `async function generate(fetchText)` and returns a section:
//   { provider, sources: [url, ...], entries: [], rerouted: [], overrides: [], replacement_notes: [], skipped: [] }
// shaped like data/supplement.json. Running a generator file directly prints its section as JSON.
// `node scripts/data/generate.mjs --write` writes every section to data/supplement-generated.json.
//
// Generators throw when a page no longer has the shape they expect, so a redesigned page shows up
// as a failed check instead of a quietly empty section.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const FEED_URL = 'https://raw.githubusercontent.com/deprecations/deprecations-rss/main/data.json';

export const today = () => new Date().toISOString().slice(0, 10);

/** The file name a page is saved under when MG_PAGES_DIR is used. */
export function pageFileName(url) {
  return url.replace(/^https?:\/\//, '').replace(/[^A-Za-z0-9._-]+/g, '_');
}

/**
 * Fetches a page as text. With MG_PAGES_DIR set, reads the saved copy instead
 * (file name from pageFileName), which keeps tests and reruns off the network.
 */
export async function fetchText(url) {
  if (process.env.MG_PAGES_DIR) return readFile(join(process.env.MG_PAGES_DIR, pageFileName(url)), 'utf8');
  const res = await fetch(url, {
    headers: { 'user-agent': 'model-graveyard-data-check (+https://github.com/esbuilds/model-graveyard)' },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

/**
 * The first date in a string as YYYY-MM-DD, or null. Reads "2026-05-15", "May 15, 2026",
 * "May 15 2026", "15 May 2026" and "Sept. 3, 2026". Month-only dates ("May 2023") give null.
 */
export function parseDate(text) {
  if (typeof text !== 'string') return null;
  let m = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(text);
  if (m) return m[0];
  const pad = (n) => String(n).padStart(2, '0');
  m = /\b([A-Z][a-z]{2,8})\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})\b/.exec(text);
  if (m && MONTHS[m[1].slice(0, 3).toLowerCase()]) return `${m[3]}-${pad(MONTHS[m[1].slice(0, 3).toLowerCase()])}-${pad(m[2])}`;
  m = /\b(\d{1,2}) ([A-Z][a-z]{2,8}),? (\d{4})\b/.exec(text);
  if (m && MONTHS[m[2].slice(0, 3).toLowerCase()]) return `${m[3]}-${pad(MONTHS[m[2].slice(0, 3).toLowerCase()])}-${pad(m[1])}`;
  return null;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", '#x27': "'", mdash: '-', ndash: '-' };
export function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z0-9#]+);/gi, (all, name) => ENTITIES[name.toLowerCase()] ?? all);
}

/** Visible text of an HTML fragment, whitespace collapsed. */
export function htmlText(fragment) {
  return decodeEntities(fragment.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/**
 * Every <table> in an HTML page: { heading, headers, rows }. heading is the text of the
 * nearest h2-h4 before the table. Each cell is { text, codes } where codes lists the
 * text of the <code> elements in it (model IDs are usually marked up that way).
 * path lists the enclosing headings from h2 down.
 */
export function htmlTables(html) {
  const clean = html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '');
  const tables = [];
  const headingAt = [];
  for (const m of clean.matchAll(/<h([2-4])[^>]*>([\s\S]*?)<\/h\1>/gi)) headingAt.push([m.index, htmlText(m[2]), Number(m[1])]);
  for (const m of clean.matchAll(/<table[\s\S]*?<\/table>/gi)) {
    let heading = '';
    const headings = [];
    for (const [at, text, level] of headingAt) {
      if (at > m.index) break;
      heading = text;
      while (headings.length && headings.at(-1)[1] >= level) headings.pop();
      headings.push([text, level]);
    }
    const rows = [];
    let headers = [];
    for (const tr of m[0].matchAll(/<tr[\s\S]*?<\/tr>/gi)) {
      const cells = [...tr[0].matchAll(/<(t[hd])[^>]*>([\s\S]*?)<\/\1>/gi)].map((c) => ({
        tag: c[1].toLowerCase(),
        html: c[2],
        text: htmlText(c[2]),
        /** Text without footnote markers (<sup>). */
        plain: htmlText(c[2].replace(/<sup[\s\S]*?<\/sup>/gi, '')),
        codes: [...c[2].matchAll(/<code[^>]*>([\s\S]*?)<\/code>/gi)].map((x) => htmlText(x[1])),
      }));
      if (!cells.length) continue;
      if (!headers.length && cells.every((c) => c.tag === 'th')) headers = cells.map((c) => c.text);
      else rows.push(cells);
    }
    tables.push({ heading, path: headings.map((h) => h[0]), headers, rows });
  }
  return tables;
}

/** Markdown pipe tables: { heading, headers, rows } with rows as arrays of cell strings. */
export function mdTables(md) {
  const tables = [];
  let heading = '';
  let current = null;
  for (const line of md.split('\n')) {
    if (/^#{1,6} /.test(line)) heading = line.replace(/^#+ /, '').trim();
    if (!line.trim().startsWith('|')) {
      current = null;
      continue;
    }
    const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
    if (!current) {
      current = { heading, headers: cells, rows: [] };
      tables.push(current);
    } else current.rows.push(cells);
  }
  return tables;
}

/** Backticked IDs in a markdown cell, e.g. "`a` or `b`" gives ["a", "b"]. */
export const backticked = (cell) => [...String(cell).matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());

const VALID_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;
export const isModelId = (s) => typeof s === 'string' && VALID_ID.test(s);

/**
 * Same rule as recoverModelId in src/feed.ts (kept in step by test/data-check.test.ts), so these
 * scripts run without a build: a display-name model_id followed by "( id )" in the context.
 */
export function recoverId(modelId, context) {
  if (typeof modelId !== 'string') return null;
  const id = modelId.trim();
  if (VALID_ID.test(id)) return id;
  if (typeof context !== 'string' || !id) return null;
  const name = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  const m = new RegExp(`${name}\\s*\\(\\s*([A-Za-z0-9][A-Za-z0-9._:/@+-]*)\\s*\\)`).exec(context);
  return m && VALID_ID.test(m[1]) ? m[1] : null;
}

/** One supplement row. Throws on anything that would be dropped or misread later. */
export function row({ provider, model_id, shutdown_date = null, deprecation_date = null, replacement_models = null, replacement_note, url, note }) {
  if (!isModelId(model_id)) throw new Error(`${provider}: not a model ID: ${JSON.stringify(model_id)}`);
  for (const d of [shutdown_date, deprecation_date]) if (d !== null && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(`${provider} ${model_id}: bad date ${d}`);
  const repl = replacement_models?.filter(isModelId);
  return {
    provider,
    model_id,
    shutdown_date,
    deprecation_date,
    replacement_models: repl?.length ? repl : null,
    ...(replacement_note ? { replacement_note } : {}),
    url,
    ...(note ? { note } : {}),
    verified_at: today(),
  };
}

export function reroute({ provider, model_id, to, date, url, note }) {
  if (!isModelId(model_id) || !isModelId(to)) throw new Error(`${provider}: bad reroute ${model_id} -> ${to}`);
  return { provider, model_id, to, date, url, ...(note ? { note } : {}), verified_at: today() };
}

export function section(provider, sources, parts) {
  return { provider, sources, entries: [], rerouted: [], overrides: [], replacement_notes: [], skipped: [], ...parts };
}

/** Fails loudly when a page lost the text a generator relies on. */
export function expect(text, needle, what) {
  if (!(typeof needle === 'string' ? text.includes(needle) : needle.test(text))) throw new Error(`page changed: ${what} not found`);
}

/** Prints the section when the generator file is run directly. */
export async function runIfMain(metaUrl, generate) {
  if (process.argv[1] && pathToFileURL(process.argv[1]).href === metaUrl) {
    const out = await generate(fetchText);
    console.log(JSON.stringify(out, null, 2));
  }
}

export const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
