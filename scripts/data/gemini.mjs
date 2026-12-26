// Gemini API (provider "Google"): models the upstream feed misses, from the release notes and the
// managed-agents tables of the deprecations page.
// Usage: node scripts/data/gemini.mjs
//
// Hand-curated where the release notes use display names:
// - "Gemini 1.0 Pro is no longer supported" (February 18, 2025) covers gemini-1.0-pro and its
//   versions, and gemini-pro, the name the December 13, 2023 notes introduced for it.
//   gemini-pro-latest is NOT included: the notes say it was switched to gemini-3-pro-preview.
// - "Support for Gemini 1.0 Pro Vision removed" (July 12, 2024; deprecated June 12, 2024) covers
//   gemini-1.0-pro-vision, its -latest alias and gemini-pro-vision (also introduced December 13, 2023).
import { backticked, expect, htmlTables, parseDate, row, runIfMain, section } from './lib.mjs';

const CHANGELOG = 'https://ai.google.dev/gemini-api/docs/changelog.md.txt';
const DEPRECATIONS = 'https://ai.google.dev/gemini-api/docs/deprecations.md.txt';
const CL = 'https://ai.google.dev/gemini-api/docs/changelog';
const DP = 'https://ai.google.dev/gemini-api/docs/deprecations';

/** Text of the release-notes entry under "## <date> {#id}". */
function notes(md, date) {
  const m = new RegExp(`^## ${date}\\s+\\{#([^}]+)\\}`, 'm').exec(md);
  if (!m) throw new Error(`page changed: no release notes entry for ${date}`);
  const next = md.indexOf('\n## ', m.index + 4);
  return { id: m[1], text: md.slice(m.index, next < 0 ? undefined : next) };
}

/** Rows of the first HTML table after a markdown heading, as arrays of cell text (backticks kept). */
function tableRows(md, heading) {
  const at = md.indexOf(heading);
  if (at < 0) throw new Error(`page changed: ${heading}`);
  const next = md.indexOf('\n#', at + heading.length);
  const [table] = htmlTables(md.slice(at, next < 0 ? undefined : next));
  if (!table?.rows.length) throw new Error(`page changed: no table under ${heading}`);
  return table.rows.map((cells) => cells.map((c) => c.text));
}

export default async function generate(fetchText) {
  const provider = 'Google';
  const md = await fetchText(CHANGELOG);
  const entries = [];

  const pro = notes(md, 'February 18, 2025');
  expect(pro.text, 'Gemini 1.0 Pro is no longer supported', 'Gemini 1.0 Pro end of support');
  const intro = notes(md, 'December 13 2023');
  expect(intro.text, 'gemini-pro: New text model', 'gemini-pro introduction');
  expect(intro.text, 'gemini-pro-vision: New multimodal model', 'gemini-pro-vision introduction');
  for (const id of ['gemini-pro', 'gemini-1.0-pro', 'gemini-1.0-pro-001', 'gemini-1.0-pro-latest']) {
    entries.push(row({ provider, model_id: id, shutdown_date: '2025-02-18', url: `${CL}#${pro.id}`, note: 'Gemini 1.0 Pro' }));
  }

  const vision = notes(md, 'July 12, 2024');
  expect(vision.text, 'Support for Gemini 1.0 Pro Vision removed from Google AI services and tools', 'Gemini 1.0 Pro Vision removal');
  const visionDep = notes(md, 'June 12, 2024');
  expect(visionDep.text, 'Gemini 1.0 Pro Vision deprecated', 'Gemini 1.0 Pro Vision deprecation');
  for (const id of ['gemini-pro-vision', 'gemini-1.0-pro-vision', 'gemini-1.0-pro-vision-latest']) {
    entries.push(row({ provider, model_id: id, shutdown_date: '2024-07-12', deprecation_date: '2024-06-12', url: `${CL}#${vision.id}`, note: 'Gemini 1.0 Pro Vision' }));
  }

  // Managed agents: the deprecations page has a "Deprecated agents" table the feed does not read.
  const dep = await fetchText(DEPRECATIONS);
  for (const cells of tableRows(dep, '### Deprecated agents')) {
    const [agent, , shutdown, replacement] = cells;
    const [id] = backticked(agent);
    const date = parseDate(shutdown);
    if (!id || !date) throw new Error(`page changed: deprecated agents row ${cells.join(' | ')}`);
    entries.push(row({ provider, model_id: id, shutdown_date: date, replacement_models: backticked(replacement ?? ''), url: `${DP}#managed-agents-deprecated-agents` }));
  }

  // gemini-3.1-flash-image: the October 6, 2026 notes say "deprecated (no shutdown date announced)".
  // The deprecations page still lists it in the active Nano Banana table, with gemini-nano-banana-3 as the
  // recommended replacement (the notes named gemini-nano-banana-2.1, which came first). Deprecated, no date.
  const oct6 = notes(md, 'October 6, 2026');
  expect(oct6.text, /`gemini-3\.1-flash-image` model is\s+deprecated \(no shutdown date announced\)/, 'gemini-3.1-flash-image deprecation');
  const nano = tableRows(dep, '## Nano Banana models').find((c) => backticked(c[0])[0] === 'gemini-3.1-flash-image');
  if (!nano) throw new Error('page changed: gemini-3.1-flash-image row');
  if (parseDate(nano[2] ?? '')) throw new Error('gemini-3.1-flash-image now has a shutdown date: update gemini.mjs');
  entries.push(row({ provider, model_id: 'gemini-3.1-flash-image', shutdown_date: null, deprecation_date: '2026-10-06', replacement_models: backticked(nano[3] ?? ''), url: `${CL}#${oct6.id}` }));

  return section(provider, [CL, DP], { entries });
}

await runIfMain(import.meta.url, generate);
