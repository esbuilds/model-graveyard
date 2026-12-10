// Amazon Bedrock: EOL dates from the model lifecycle pages. Bedrock dates are Bedrock's own and
// can differ from the model vendor's ("For Amazon Bedrock usage, only the dates on this page apply").
// Usage: node scripts/data/bedrock.mjs
//
// Rows are keyed by the full Bedrock model ID without a cross-region prefix
// (anthropic.claude-3-haiku-20240307-v1:0, not us.anthropic...). When a model has different EOL dates
// per Region, the row carries the latest one and lists every Region group in `note`. The page says a
// model "can remain Active in other Regions", so only the latest date is the day calls fail everywhere.
// A shutdown date here can fail a build, so it has to be true for every Region.
import { expect, isModelId, parseDate, row, runIfMain, section } from './lib.mjs';

const LEGACY = 'https://docs.aws.amazon.com/bedrock/latest/userguide/model-lifecycle-legacy.md';
const CURRENT = 'https://docs.aws.amazon.com/bedrock/latest/userguide/model-lifecycle.md';
const CITE = 'https://docs.aws.amazon.com/bedrock/latest/userguide/model-lifecycle-legacy.html';

/** Parses the bulleted model list into { id, name, groups: [{ regions, legacy, eol }] }. */
export function parseLifecycle(md) {
  const models = [];
  for (const block of md.split(/\n- \*\*(?=[^*\n]+\*\*\s*\n)/).slice(1)) {
    const id = /\*\*Model ID:\*\*\s*(\S+)/.exec(block)?.[1];
    if (!id) continue;
    const name = (/\*\*Model name:\*\*\s*(.+)/.exec(block)?.[1]?.trim() ?? '').replace(/\\(.)/g, '$1');
    const groups = [];
    for (const chunk of block.split('**Regions:**').slice(1)) {
      const regions = chunk.split(/\n|\/ \*\*/)[0].trim();
      const legacyText = /\*\*Legacy date:\*\*\s*([^/\n]+)/.exec(chunk)?.[1] ?? '';
      const eolText = /\*\*EOL date:\*\*\s*([^/\n]+)/.exec(chunk)?.[1] ?? '';
      groups.push({ regions, legacy: parseDate(legacyText), eol: parseDate(eolText), eolText: eolText.trim() });
    }
    models.push({ id, name, groups });
  }
  return models;
}

export default async function generate(fetchText) {
  const provider = 'AWS Bedrock';
  const md = await fetchText(LEGACY);
  expect(md, '**Models with a scheduled EOL date**', 'scheduled EOL heading');
  expect(md, '**Models that have reached EOL**', 'reached-EOL heading');
  expect(md, 'only the dates on this page apply', 'Bedrock-specific dates note');

  // The newer lifecycle page (models launched on or after 2026-09-07) keeps EOL dates on model
  // cards. Today it lists no models; if it starts listing them, this generator needs extending.
  const current = await fetchText(CURRENT);
  expect(current, 'Model lifecycle', 'current lifecycle page title');
  if (/\*\*Model ID:\*\*/.test(current)) throw new Error('model-lifecycle.md now lists model IDs: extend bedrock.mjs to read them');

  // A model can be listed twice (some Regions scheduled, others already past EOL): merge its Region groups.
  const byId = new Map();
  for (const m of parseLifecycle(md)) {
    const prev = byId.get(m.id);
    if (prev) prev.groups.push(...m.groups);
    else byId.set(m.id, m);
  }
  const entries = [];
  const skipped = [];
  for (const m of byId.values()) {
    if (!isModelId(m.id)) {
      skipped.push({ model_id: m.id, why: 'not a model ID' });
      continue;
    }
    if (!m.groups.length || m.groups.some((g) => !g.eol)) {
      skipped.push({ model_id: m.id, why: `EOL date unreadable: ${m.groups.map((g) => g.eolText).join('; ')}` });
      continue;
    }
    const groups = [...m.groups].sort((a, b) => a.eol.localeCompare(b.eol));
    const legacy = groups.map((g) => g.legacy).filter(Boolean).sort()[0] ?? null;
    const note = `${m.name}. EOL by Region: ${groups.map((g) => `${g.eol} (${g.regions})`).join('; ')}.`;
    entries.push(row({ provider, model_id: m.id, shutdown_date: groups.at(-1).eol, deprecation_date: legacy, url: CITE, note }));
  }
  if (entries.length < 20) throw new Error(`only ${entries.length} Bedrock rows parsed; page layout changed?`);
  return section(provider, [CITE, CURRENT.replace(/\.md$/, '.html')], { entries, skipped });
}

await runIfMain(import.meta.url, generate);
