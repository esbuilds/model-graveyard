// Together AI: serverless inference deprecations and redirects.
// Usage: node scripts/data/together.mjs
//
// Read: "Active model redirects" (rerouted, already routing), "Scheduled deprecations" and the
// "Deprecation history > Inference" table. Not read: "Deprecation history > Fine-tuning", which lists
// models removed as fine-tuning bases; those can still serve inference, so they are not retirements.
// Removal here means removal from serverless inference; dedicated endpoints can still run the model.
//
// When a model is in both the scheduled table and the history table with different dates, the
// history date (when it was actually removed) is used and the difference is listed in `skipped`.
import { backticked, expect, isModelId, mdTables, parseDate, reroute, row, runIfMain, section, today } from './lib.mjs';

const PAGE = 'https://docs.together.ai/docs/deprecations.md';
const CITE = 'https://docs.together.ai/docs/deprecations';

export default async function generate(fetchText) {
  const provider = 'Together AI';
  const md = await fetchText(PAGE);
  const tables = mdTables(md);
  const find = (heading, headers) => {
    const t = tables.find((x) => x.heading === heading);
    if (!t || t.headers.join('|') !== headers) throw new Error(`page changed: table under "${heading}" (${t?.headers.join('|')})`);
    return t;
  };
  const redirects = find('Active model redirects', 'Original model|Redirects to|Notes');
  const scheduled = find('Scheduled deprecations', 'Removal date|Model|Recommended replacement|Supported by on-demand dedicated endpoints');
  const history = find('Inference', 'Removal date|Model|Supported by on-demand dedicated endpoints');
  expect(md, '### Fine-tuning', 'fine-tuning history heading');

  const skipped = [];
  const byId = new Map();
  for (const [date, model, repl] of scheduled.rows) {
    const id = backticked(model)[0];
    const shutdown = parseDate(date);
    if (!isModelId(id) || !shutdown) {
      skipped.push({ row: `${date} | ${model}`, why: 'scheduled row without a model ID or date' });
      continue;
    }
    byId.set(id, { id, shutdown, replacement: backticked(repl).filter(isModelId), from: 'scheduled' });
  }
  for (const [date, model] of history.rows) {
    const id = backticked(model)[0];
    const shutdown = parseDate(date);
    if (!isModelId(id) || !shutdown) {
      if (/\d{4}-\d{2}-\d{2}/.test(date)) skipped.push({ row: `${date} | ${model}`, why: 'history row without a model ID' });
      continue;
    }
    const prev = byId.get(id);
    if (prev && prev.from === 'history') {
      // Listed twice in history (removed, restored, removed again): the later removal stands.
      if (shutdown > prev.shutdown) prev.shutdown = shutdown;
      continue;
    }
    if (prev && prev.shutdown !== shutdown) skipped.push({ model_id: id, why: `scheduled for ${prev.shutdown}, history says removed ${shutdown}; using ${shutdown}` });
    byId.set(id, { id, shutdown, replacement: prev?.replacement ?? [], from: 'history' });
  }

  // A scheduled date that has passed with no matching removal in the history table: the removal may
  // have been postponed. Left out rather than reported as retired.
  for (const m of byId.values()) {
    if (m.from === 'scheduled' && m.shutdown < today()) {
      skipped.push({ model_id: m.id, why: `scheduled for ${m.shutdown}, which has passed, but not in the removal history` });
      byId.delete(m.id);
    }
  }
  const entries = [...byId.values()].map((m) =>
    row({ provider, model_id: m.id, shutdown_date: m.shutdown, replacement_models: m.replacement, url: `${CITE}#${m.from === 'history' ? 'deprecation-history' : 'scheduled-deprecations'}` }),
  );
  const rerouted = [];
  for (const [from, to, notes] of redirects.rows) {
    const [a] = backticked(from);
    const [b] = backticked(to);
    if (!isModelId(a) || !isModelId(b)) {
      skipped.push({ row: `${from} -> ${to}`, why: 'redirect without model IDs' });
      continue;
    }
    rerouted.push(reroute({ provider, model_id: a, to: b, date: null, url: `${CITE}#active-model-redirects`, note: notes || undefined }));
  }
  if (entries.length < 10) throw new Error(`only ${entries.length} Together rows parsed; page layout changed?`);
  return section(provider, [CITE], { entries, rerouted, skipped });
}

await runIfMain(import.meta.url, generate);
