// Anthropic: rows the upstream feed misses, from the model deprecations page.
// Usage: node scripts/data/anthropic.mjs
//
// - claude-mythos-preview: "Deprecated" in the model status table, retirement "To be announced".
// - claude-2 and claude-instant-1: the old undated aliases. The page names the families ("Claude 2,
//   Claude 2.1", "Claude 1 and Instant models") and every version it lists for each family retired
//   on the same day, so the alias gets that day whichever version it pointed to. Hand-curated.
// - claude-1 and claude-v1 are left out: the page does not name them.
import { expect, mdTables, parseDate, row, runIfMain, section } from './lib.mjs';

const PAGE = 'https://platform.claude.com/docs/en/about-claude/model-deprecations.md';
const CITE = 'https://platform.claude.com/docs/en/about-claude/model-deprecations';

export default async function generate(fetchText) {
  const provider = 'Anthropic';
  const md = await fetchText(PAGE);
  const entries = [];

  const status = mdTables(md).find((t) => t.headers.join('|') === 'API model name|Current state|Deprecated|Tentative retirement date');
  if (!status) throw new Error('page changed: model status table');
  const mythos = status.rows.find((r) => r[0] === 'claude-mythos-preview');
  if (!mythos) throw new Error('page changed: claude-mythos-preview row');
  if (mythos[1] !== 'Deprecated') throw new Error(`claude-mythos-preview is now "${mythos[1]}": update anthropic.mjs`);
  if (parseDate(mythos[3])) throw new Error(`claude-mythos-preview now has a retirement date (${mythos[3]}): update anthropic.mjs`);
  entries.push(row({ provider, model_id: 'claude-mythos-preview', shutdown_date: null, deprecation_date: parseDate(mythos[2]), url: `${CITE}#model-status` }));

  // Alias -> the section anchor and the versions the page lists for that family.
  const families = [
    { alias: 'claude-2', anchor: '2025-01-21-claude-2-claude-2-1-and-claude-sonnet-3-models', heading: '### 2025-01-21: Claude 2, Claude 2.1, and Claude Sonnet 3 models', versions: ['claude-2.0', 'claude-2.1'] },
    { alias: 'claude-instant-1', anchor: '2024-09-04-claude-1-and-instant-models', heading: '### 2024-09-04: Claude 1 and Instant models', versions: ['claude-instant-1.0', 'claude-instant-1.1', 'claude-instant-1.2'] },
  ];
  for (const f of families) {
    const at = md.indexOf(f.heading);
    if (at < 0) throw new Error(`page changed: ${f.heading}`);
    const table = mdTables(md.slice(at))[0];
    const rows = f.versions.map((v) => table.rows.find((r) => r[1] === `\`${v}\``));
    if (rows.some((r) => !r)) throw new Error(`page changed: ${f.alias} versions missing under ${f.heading}`);
    const dates = new Set(rows.map((r) => parseDate(r[0])));
    const repls = new Set(rows.map((r) => r[2]));
    if (dates.size !== 1 || repls.size !== 1) throw new Error(`${f.alias}: versions retire on different dates or to different models; the alias needs a decision`);
    const deprecated = parseDate(f.heading);
    entries.push(
      row({
        provider,
        model_id: f.alias,
        shutdown_date: [...dates][0],
        deprecation_date: deprecated,
        replacement_models: [[...repls][0].replace(/`/g, '')],
        url: `${CITE}#${f.anchor}`,
        note: `Undated alias; every listed version (${f.versions.join(', ')}) retired the same day.`,
      }),
    );
  }
  return section(provider, [CITE], { entries });
}

await runIfMain(import.meta.url, generate);
