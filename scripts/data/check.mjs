// Daily data check. Never writes data: it reports, and with --issue opens or updates one GitHub issue.
//
// Usage: node scripts/data/check.mjs [--issue] [--no-pages] [--feed file.json] [--today YYYY-MM-DD]
//
// 1. Upstream feed vs data/snapshot.json (both normalized the way the package reads them). Fails on:
//    - rows that disappeared (a scraper that broke, or a parse that turned an ID into a display name),
//    - new rows whose model_id is not an ID and cannot be recovered from the context text,
//    - a provider losing more than 10% of its rows,
//    - a provider missing from the feed, or the feed as a whole not updated for more than 14 days.
//      (A per-provider age is not measurable: upstream only moves last_observed when a row changes.)
// 2. Every generator in scripts/data/ against data/supplement-generated.json: rows added, removed or
//    changed on the provider pages since the file was written, and generators that fail because a
//    page changed shape.
// 3. Overrides whose upstream row is gone or now agrees with the override.
// Exit code 1 when anything is found.
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FEED_URL, fetchText, isModelId, recoverId, repoRoot, today as todayUtc } from './lib.mjs';

export const ISSUE_TITLE = 'Data check: provider data needs attention';

const key = (provider, id) => `${String(provider).trim()}\u0000${String(id).trim().toLowerCase()}`;
const days = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
const show = (k) => k.replace('\u0000', ': ');

/** Upstream rows keyed by provider + model ID, with display-name IDs recovered from the context. */
export function normalizeRows(rows) {
  const out = new Map();
  for (const r of rows) {
    if (!r || typeof r.provider !== 'string' || typeof r.model_id !== 'string') continue;
    const id = recoverId(r.model_id, r.deprecation_context) ?? r.model_id.trim();
    out.set(key(r.provider, id), { provider: r.provider.trim(), id, valid: isModelId(id), shutdown: r.shutdown_date || null, lastObserved: r.last_observed || null });
  }
  return out;
}

/** Problems in the live feed compared with the bundled snapshot. */
export function diffFeed(snapshotRows, liveRows, today) {
  const snap = normalizeRows(snapshotRows);
  const live = normalizeRows(liveRows);
  const problems = [];
  const notes = [];
  for (const [k, row] of snap) if (!live.has(k) && row.valid) problems.push(`Row disappeared from the feed: ${show(k)} (shutdown ${row.shutdown ?? 'none'})`);
  for (const [k, row] of live) if (!row.valid && !snap.has(k)) problems.push(`New row with an invalid model ID: ${show(k)}`);
  const count = (m) => {
    const c = new Map();
    for (const r of m.values()) c.set(r.provider, (c.get(r.provider) ?? 0) + 1);
    return c;
  };
  const before = count(snap);
  const after = count(live);
  for (const [provider, n] of before) {
    const m = after.get(provider) ?? 0;
    if (m === 0) problems.push(`Provider missing from the feed: ${provider} (had ${n} rows)`);
    else if (m < n * 0.9) problems.push(`Provider lost more than 10% of its rows: ${provider} ${n} -> ${m}`);
  }
  for (const [provider, n] of after) if (!before.has(provider)) notes.push(`New provider in the feed: ${provider} (${n} rows)`);
  const observed = [...live.values()].map((r) => r.lastObserved).filter(Boolean).sort();
  const newest = observed.at(-1);
  if (!newest) problems.push('The feed has no last_observed dates');
  else if (days(newest.slice(0, 10), today) > 14) problems.push(`The feed has not changed for ${days(newest.slice(0, 10), today)} days (newest last_observed ${newest.slice(0, 10)})`);
  for (const [k, row] of live) {
    const s = snap.get(k);
    if (s && s.shutdown !== row.shutdown) notes.push(`Upstream changed ${show(k)}: ${s.shutdown ?? 'none'} -> ${row.shutdown ?? 'none'}`);
  }
  return { problems, notes };
}

const SINGULAR = { entries: 'entry', rerouted: 'reroute', overrides: 'override' };
const rowKey = (r) => key(r.provider, r.model_id);
const rowSig = (r) => JSON.stringify([r.shutdown_date ?? null, r.deprecation_date ?? null, r.replacement_models ?? null, r.to ?? null, r.date ?? null, r.drop ?? null, r.replacement_note ?? null]);

/** What changed between the stored section and a fresh run of its generator. */
export function diffSection(name, stored, fresh) {
  const changes = [];
  for (const field of ['entries', 'rerouted', 'overrides']) {
    const a = new Map((stored?.[field] ?? []).map((r) => [rowKey(r), r]));
    const b = new Map((fresh?.[field] ?? []).map((r) => [rowKey(r), r]));
    for (const [k, r] of b) {
      const old = a.get(k);
      if (!old) changes.push(`${name}: new ${SINGULAR[field]} from the page: ${show(k)} ${describe(r)}`);
      else if (rowSig(old) !== rowSig(r)) changes.push(`${name}: ${show(k)} changed on the page: ${describe(old)} -> ${describe(r)}`);
    }
    for (const [k, r] of a) if (!b.has(k)) changes.push(`${name}: ${SINGULAR[field]} no longer produced by the generator: ${show(k)} ${describe(r)}`);
  }
  return changes;
}

function describe(r) {
  if (r.drop) return '(drop)';
  if ('to' in r) return `(reroutes to ${r.to}${r.date ? ` from ${r.date}` : ''})`;
  const parts = [`shutdown ${r.shutdown_date ?? 'none'}`];
  if (r.replacement_models?.length) parts.push(`replacement ${r.replacement_models.join(', ')}`);
  return `(${parts.join(', ')})`;
}

/**
 * Overrides that no longer do anything: their row is gone from both the live feed and the bundled
 * snapshot, or both now say what the override says.
 */
export function staleOverrides(overrides, liveRows, snapshotRows = []) {
  const index = (rows) => {
    const m = new Map();
    for (const r of rows) {
      if (!r || typeof r.model_id !== 'string') continue;
      m.set(key(r.provider, recoverId(r.model_id, r.deprecation_context) ?? r.model_id.trim()), r);
    }
    return m;
  };
  const live = index(liveRows);
  const snap = index(snapshotRows);
  const agrees = (o, r) =>
    (o.shutdown_date === undefined || (r.shutdown_date || null) === o.shutdown_date) &&
    (o.deprecation_date === undefined || (r.deprecation_date || null) === o.deprecation_date) &&
    (o.replacement_models === undefined || JSON.stringify(r.replacement_models?.length ? r.replacement_models : null) === JSON.stringify(o.replacement_models)) &&
    o.replacement_note === undefined;
  const out = [];
  for (const o of overrides) {
    const k = key(o.provider, o.model_id);
    const rows = [live.get(k), snap.get(k)].filter(Boolean);
    if (!rows.length) {
      out.push(`Override for ${o.provider}: ${o.model_id} matches no upstream row (removed upstream, or an entry the supplement adds)`);
      continue;
    }
    if (o.drop) continue;
    if (rows.every((r) => agrees(o, r))) out.push(`Override for ${o.provider}: ${o.model_id} now agrees with upstream and can be removed`);
  }
  return out;
}

/** Runs every generator; returns page changes and generator failures. */
export async function checkPages(stored, generators, fetch = fetchText, retryDelayMs = 5000) {
  const changes = [];
  const failures = [];
  for (const [name, generate] of Object.entries(generators)) {
    // One retry: docs sites occasionally serve an interstitial or a partial page.
    let lastError;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        changes.push(...diffSection(name, stored.sections?.[name], await generate(fetch)));
        lastError = undefined;
        break;
      } catch (e) {
        lastError = e;
        if (attempt === 0 && retryDelayMs) await new Promise((r) => setTimeout(r, retryDelayMs));
      }
    }
    if (lastError) failures.push(`${name}: generator failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
  }
  return { changes, failures };
}

export function report({ today, feed, pages, overrides }) {
  const lines = [`Data check for ${today}.`, ''];
  const section = (title, items) => {
    if (!items.length) return;
    lines.push(`## ${title}`, '', ...items.map((i) => `- ${i}`), '');
  };
  section('Feed problems', feed.problems);
  section('Generators that failed (page changed shape)', pages.failures);
  section('Provider pages differ from data/supplement-generated.json', pages.changes);
  section('Overrides to review', overrides);
  section('For information', feed.notes);
  lines.push('Rerun `node scripts/data/generate.mjs --write`, review the diff against the cited pages, and commit. This job never writes data.');
  return lines.join('\n');
}

function gh(args, input) {
  return execFileSync('gh', args, { input, encoding: 'utf8', stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'inherit'] });
}

/** Opens the issue, or updates the open one. Closes it when a later run finds nothing. */
export function syncIssue(body, failed) {
  const open = JSON.parse(gh(['issue', 'list', '--state', 'open', '--search', `in:title "${ISSUE_TITLE}"`, '--json', 'number,title']));
  const existing = open.find((i) => i.title === ISSUE_TITLE);
  if (failed && existing) gh(['issue', 'edit', String(existing.number), '--body-file', '-'], body);
  else if (failed) gh(['issue', 'create', '--title', ISSUE_TITLE, '--body-file', '-'], body);
  else if (existing) gh(['issue', 'close', String(existing.number), '--comment', 'The latest data check found nothing.']);
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const today = opt('--today') ?? todayUtc();
  const snapshot = JSON.parse(await readFile(join(repoRoot, 'data', 'snapshot.json'), 'utf8'));
  const liveText = opt('--feed') ? await readFile(opt('--feed'), 'utf8') : await fetchText(FEED_URL);
  const live = JSON.parse(liveText);
  const feed = diffFeed(snapshot.entries, live, today);

  const stored = JSON.parse(await readFile(join(repoRoot, 'data', 'supplement-generated.json'), 'utf8'));
  const supplement = JSON.parse(await readFile(join(repoRoot, 'data', 'supplement.json'), 'utf8'));
  let pages = { changes: [], failures: [] };
  if (!args.includes('--no-pages')) {
    const { generators } = await import('./generators.mjs');
    pages = await checkPages(stored, generators);
  }
  const allOverrides = [...(supplement.overrides ?? []), ...Object.values(stored.sections ?? {}).flatMap((s) => s.overrides ?? [])];
  const overrides = staleOverrides(allOverrides, live, snapshot.entries);

  const failed = feed.problems.length + pages.failures.length + pages.changes.length + overrides.length > 0;
  const body = report({ today, feed, pages, overrides });
  console.log(body);
  if (args.includes('--issue')) syncIssue(body, failed);
  process.exitCode = failed ? 1 : 0;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
