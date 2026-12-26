// Google Vertex AI (Gemini platform): first-party model retirement dates from "Model versions and
// lifecycle". The upstream feed only reads the partner-models page, so these are all new.
// Usage: node scripts/data/vertex.mjs
//
// Rows whose date is open-ended ("May 19, 2027 or later", "No sooner than ...", "No retirement date
// announced") are skipped: those are floors, not retirement dates. Replacement cells can hold
// several IDs ("gemini-3.8-flash or gemini-3.5-flash-lite or Gemma 4"); only the <code> IDs are kept.
import { expect, htmlTables, isModelId, parseDate, row, runIfMain, section } from './lib.mjs';

const CITE = 'https://docs.cloud.google.com/gemini/platform/models/model-versions';
// hl=en: without it the site sometimes redirects to a translated page, and the headings do not match.
const PAGE = `${CITE}?hl=en`;

export default async function generate(fetchText) {
  const provider = 'Google Vertex';
  const html = await fetchText(PAGE);
  expect(html, 'Model versions and lifecycle', 'page title');
  const tables = htmlTables(html).filter((t) => /^Model ID$/.test(t.headers[0] ?? '') && /Retirement date/.test(t.headers[2] ?? ''));
  if (tables.length < 5) throw new Error(`page changed: found ${tables.length} model tables`);
  const entries = [];
  const skipped = [];
  const seen = new Set();
  for (const t of tables) {
    const anchor = /retired/i.test(t.heading) ? '#retired-models' : '';
    for (const cells of t.rows) {
      const [idCell, , dateCell, replCell] = cells;
      // The ID cell can carry a footnote marker (textembedding-gecko@003<sup>*</sup>).
      const id = (idCell.codes[0] ?? idCell.plain).replace(/[\s*]+$/, '');
      const dateText = dateCell?.plain ?? '';
      if (!isModelId(id)) {
        skipped.push({ model_id: id, why: 'not a model ID' });
        continue;
      }
      if (/or later|no sooner|not sooner|no retirement/i.test(dateText) || !dateText) {
        continue;
      }
      const date = parseDate(dateText);
      if (!date) {
        skipped.push({ model_id: id, why: `unreadable retirement date "${dateText}"` });
        continue;
      }
      if (seen.has(id)) throw new Error(`${id} listed twice`);
      seen.add(id);
      const replacements = (replCell?.codes ?? []).filter(isModelId);
      const extra = replCell?.plain.replace(/\s+/g, ' ').trim();
      entries.push(
        row({
          provider,
          model_id: id,
          shutdown_date: date,
          replacement_models: replacements,
          url: `${CITE}${anchor}`,
          ...(replacements.length && extra && extra !== replacements.join(' or ') ? { note: `Recommended: ${extra}` } : {}),
        }),
      );
    }
  }
  if (entries.length < 20) throw new Error(`only ${entries.length} Vertex rows parsed; page layout changed?`);
  return section(provider, [CITE], { entries, skipped });
}

await runIfMain(import.meta.url, generate);
