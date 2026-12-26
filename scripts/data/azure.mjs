// Azure (Microsoft Foundry): retirement schedule for Foundry Models. Fixes the upstream feed's Azure
// rows where they disagree with the page, and adds what the feed lacks.
// Usage: node scripts/data/azure.mjs
//
// The feed has one row per model name. The page has one row per model version, and versions can
// retire on different dates (gpt-4o 2024-05-13 on 2027-01-14, 2024-08-06 and 2024-11-20 on 2027-04-14).
// For those models this emits:
// - a `model@version` row per version, with that version's date, and
// - for the plain model name, the LATEST version date (the day every deployment of that name has
//   stopped working, the same rule as Bedrock's latest Region), with every version's date in the
//   override's reason. Switching to the earliest date is a one-line change below (EARLIEST).
// Output: `overrides` for rows in the live feed or the bundled snapshot whose date or replacement differs from the page, `entries` for
// names the snapshot lacks. Fine-tuning tables are not read (training/deployment of fine-tunes only).
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FEED_URL, expect, htmlTables, isModelId, parseDate, repoRoot, row, runIfMain, section, today } from './lib.mjs';

const PAGE = 'https://learn.microsoft.com/en-us/azure/foundry/openai/concepts/model-retirement-schedule';
/**
 * Plain model names with several version dates take the latest one: the day every deployment of
 * that name has stopped working. The earliest would fail builds whose deployment is still running.
 */
const EARLIEST = false;

/** Model IDs in a replacement cell; the full wording when the cell names more than IDs. */
export function parseReplacement(plain) {
  const text = plain.replace(/\s+/g, ' ').replace(/\s+,/g, ',').trim();
  if (!text || text === '—' || text === '-') return { ids: [], note: null };
  const ids = [];
  // "Global and Data Zone: gpt-6-luna (...) Regional: gpt-5.1 (...)": one ID per deployment type, so keep the wording.
  const byDeployment = /\b(?:Global and Data Zone|Regional):/g;
  let other = byDeployment.test(text);
  for (const part of text.replace(byDeployment, ',').split(/,|\bor\b|\band\b|(?:Transcription|Translation):/)) {
    const p = part.replace(/\([^)]*\)/g, '').trim();
    if (!p) continue;
    if (isModelId(p)) ids.push(p);
    else other = true;
  }
  // A parenthetical that is only a version date ("gpt-5.1 (2025-11-13)") adds nothing; anything else does.
  const extra = [...text.matchAll(/\(([^)]*)\)/g)].some((m) => !/^\d{4}-\d{2}-\d{2}$/.test(m[1].trim()));
  return { ids: [...new Set(ids)], note: other || extra ? text : null };
}

export default async function generate(fetchText) {
  const provider = 'Azure';
  const html = await fetchText(PAGE);
  expect(html, 'Foundry Models sold by Azure', 'sold-by-Azure heading');
  const feed = JSON.parse(await fetchText(FEED_URL));
  const azureRows = (rows) => new Map(rows.filter((e) => e.provider === 'Azure' && typeof e.model_id === 'string').map((e) => [e.model_id.trim().toLowerCase(), e]));
  const feedRows = azureRows(feed);
  // The bundled snapshot can lag the live feed; rows are corrected against both.
  const snapRows = azureRows(JSON.parse(await readFile(join(repoRoot, 'data', 'snapshot.json'), 'utf8')).entries);

  const byModel = new Map();
  const skipped = [];
  const tables = htmlTables(html).filter((t) => t.headers.join('|') === 'Model|Version|Lifecycle|Retirement date|Replacement');
  if (tables.length < 5) throw new Error(`page changed: ${tables.length} retirement tables`);
  for (const t of tables) {
    for (const [m, v, , d, r] of t.rows) {
      const model = m.plain.replace(/\([^)]*\)/g, '').trim();
      const date = parseDate(d.plain);
      if (!isModelId(model)) {
        skipped.push({ model_id: m.plain, why: 'not a model ID' });
        continue;
      }
      if (!date) {
        if (d.plain && !/^[—-]$/.test(d.plain)) skipped.push({ model_id: model, why: `unreadable date "${d.plain}"` });
        continue;
      }
      const list = byModel.get(model.toLowerCase()) ?? [];
      // Listed under both "sold by Azure" and "partners" with the same version: keep one.
      if (!list.some((x) => x.version === v.plain && x.date === date)) list.push({ model, version: v.plain, date, repl: parseReplacement(r.plain), section: t.path.join(' > ') });
      byModel.set(model.toLowerCase(), list);
    }
  }

  const entries = [];
  const overrides = [];
  for (const [key, versions] of byModel) {
    const dates = [...new Set(versions.map((x) => x.date))].sort();
    const date = EARLIEST ? dates[0] : dates.at(-1);
    const ids = [...new Set(versions.flatMap((x) => x.repl.ids))];
    const notes = [...new Set(versions.map((x) => x.repl.note).filter(Boolean))];
    const perVersion = dates.length > 1 ? `Retirement by version: ${versions.map((x) => `${x.version} on ${x.date}`).join('; ')}.` : undefined;
    const want = { shutdown_date: date, replacement_models: ids.length ? ids : null, replacement_note: notes.length === 1 ? notes[0] : null };
    const name = versions[0].model;
    // Not in the bundled snapshot: add the row, so offline users have it too.
    if (!snapRows.has(key)) entries.push(row({ provider, model_id: name, ...want, replacement_note: want.replacement_note ?? undefined, url: PAGE, note: perVersion }));
    const listed = [feedRows.get(key), snapRows.get(key)].filter(Boolean);
    if (listed.length) {
      const diffs = new Set();
      for (const f of listed) {
        const feedRepl = JSON.stringify(f.replacement_models?.length ? f.replacement_models : null);
        if ((f.shutdown_date || null) !== date) diffs.add(`date ${f.shutdown_date} -> ${date}`);
        if (feedRepl !== JSON.stringify(want.replacement_models)) diffs.add(`replacement ${feedRepl} -> ${JSON.stringify(want.replacement_models)}`);
      }
      if (diffs.size || want.replacement_note) {
        overrides.push({
          provider,
          model_id: listed[0].model_id,
          shutdown_date: date,
          replacement_models: want.replacement_models,
          ...(want.replacement_note ? { replacement_note: want.replacement_note } : {}),
          reason: diffs.size ? `Feed differs from the page: ${[...diffs].join(', ')}.${perVersion ? ` ${perVersion}` : ''}` : 'Adds the page wording for a replacement that is more than model IDs.',
          url: PAGE,
          verified_at: today(),
        });
      }
    }
    if (dates.length > 1) {
      for (const x of versions) {
        entries.push(row({ provider, model_id: `${x.model}@${x.version}`, shutdown_date: x.date, replacement_models: x.repl.ids, replacement_note: x.repl.note ?? undefined, url: PAGE }));
      }
    }
  }
  if (byModel.size < 100) throw new Error(`only ${byModel.size} Azure models parsed; page layout changed?`);
  return section(provider, [PAGE], { entries, overrides, skipped });
}

await runIfMain(import.meta.url, generate);
