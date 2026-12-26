// Mistral: the "Deprecated & retired models" table on the models overview (llms.txt form).
// Usage: node scripts/data/mistral.mjs
//
// Each table row lists one or more API names. Pinned names (mistral-large-2512, open-mistral-nemo)
// get the row's retirement date. `-latest` aliases are reported as deprecated with no date: an alias
// can be repointed to a newer model, and the page does not say the alias itself stops working (a
// false "retired" would fail CI on working code). The Alternative column links to a model page; it is mapped to that model's
// first API name, read from the same page (active list items or the deprecated table).
import { backticked, expect, isModelId, mdTables, parseDate, row, runIfMain, section } from './lib.mjs';

const PAGE = 'https://docs.mistral.ai/llms/models/llms.txt';
const CITE = PAGE;

export default async function generate(fetchText) {
  const provider = 'Mistral';
  const md = await fetchText(PAGE);
  expect(md, '## Deprecated & retired models', 'deprecated table heading');

  // Model page path -> first API name. Active models are bullet items:
  // "- [Mistral Large 4](/models/mistral-large-4-0.md) (v26.10 · `mistral-large-4`, ...)".
  const apiByPath = new Map();
  for (const m of md.matchAll(/^- \[[^\]]+\]\((\/models\/[^)]+)\) \(([^)]*)\)/gm)) {
    const ids = backticked(m[2]).filter(isModelId);
    if (ids.length && !apiByPath.has(m[1])) apiByPath.set(m[1], ids[0]);
  }
  const table = mdTables(md).find((t) => t.heading === 'Deprecated & retired models');
  if (!table || table.headers.join('|') !== 'Model|Version|API|Deprecation|Retirement|Alternative') throw new Error('page changed: deprecated table columns');
  const pathOf = (cell) => /\]\((\/models\/[^)]+)\)/.exec(cell)?.[1] ?? null;
  for (const [model, , api] of table.rows) {
    const path = pathOf(model);
    const ids = backticked(api).filter(isModelId);
    if (path && ids.length && !apiByPath.has(path)) apiByPath.set(path, ids[0]);
  }

  const entries = [];
  const skipped = [];
  const seen = new Set();
  for (const [model, , api, deprecation, retirement, alternative] of table.rows) {
    const name = /\[([^\]]+)\]/.exec(model)?.[1] ?? model;
    const ids = backticked(api).filter(isModelId);
    if (!ids.length) {
      skipped.push({ model: name, why: 'no API name on the page' });
      continue;
    }
    const shutdown = parseDate(retirement);
    const deprecated = parseDate(deprecation);
    if (!shutdown) {
      skipped.push({ model: name, why: `no retirement date (${retirement})` });
      continue;
    }
    const altPath = pathOf(alternative);
    const replacement = altPath ? apiByPath.get(altPath) : undefined;
    if (altPath && !replacement) skipped.push({ model: name, why: `alternative ${alternative} has no API name on the page; left without a replacement` });
    for (const id of ids) {
      if (seen.has(id.toLowerCase())) throw new Error(`${id} listed twice in the deprecated table`);
      seen.add(id.toLowerCase());
      const pinned = ids.find((x) => !x.endsWith('-latest')) ?? ids[0];
      if (id.endsWith('-latest')) {
        entries.push(
          row({
            provider,
            model_id: id,
            shutdown_date: null,
            deprecation_date: deprecated,
            replacement_models: replacement ? [replacement] : null,
            url: CITE,
            note: `Alias of ${pinned} (${name}), which retires ${shutdown}. The alias may be repointed to a newer model rather than shut off.`,
          }),
        );
      } else {
        entries.push(row({ provider, model_id: id, shutdown_date: shutdown, deprecation_date: deprecated, replacement_models: replacement ? [replacement] : null, url: CITE, note: name }));
      }
    }
  }
  // A changed link format would otherwise drop every replacement without failing.
  if (!entries.some((e) => e.replacement_models)) throw new Error('page changed: no alternative could be read');
  if (entries.length < 30) throw new Error(`only ${entries.length} Mistral rows parsed; page layout changed?`);
  return section(provider, [CITE, PAGE], { entries, skipped });
}

await runIfMain(import.meta.url, generate);
