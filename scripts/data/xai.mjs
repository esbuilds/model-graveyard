// xAI: retired API slugs from the migration guides. Every retired slug keeps resolving and is
// answered by a newer model, so they are `rerouted`, not hard-retired.
// Usage: node scripts/data/xai.mjs
//
// The upstream feed lists display-style names (grok-4-1-fast, grok-4-fast, grok-4) scraped from the
// models page; the real API slugs are the ones below. grok-code-fast-1 is in the feed with
// replacement grok-4.3, but the guide routes it to grok-build-0.1, so that row gets an override.
import { backticked, expect, mdTables, reroute, runIfMain, section, today } from './lib.mjs';

const MAY15 = 'https://docs.grok.com/developers/migration/may-15-retirement.md';
const NOV2 = 'https://docs.grok.com/developers/migration/imagine-image-quality-nov-2.md';
const cite = (u) => u.replace(/\.md$/, '');

export default async function generate(fetchText) {
  const provider = 'xAI';
  const may = await fetchText(MAY15);
  expect(may, 'Effective May 15, 2026 at 12:00 PM PT', 'May 15 effective date');
  expect(may, 'requests to the retired model slugs above will automatically redirect', 'redirect sentence');
  const table = mdTables(may).find((t) => t.headers.join('|') === 'Model being retired|Redirect target after May 15');
  if (!table) throw new Error('page changed: May 15 redirect table');

  const rerouted = [];
  const replacement_notes = [];
  const overrides = [];
  for (const [from, target] of table.rows) {
    const [id] = backticked(from);
    const [to] = backticked(target);
    // "`grok-4.3` with `low` reasoning effort": the effort is part of what the redirect does.
    const effort = /with `(\w+)` reasoning effort/.exec(target)?.[1];
    let dest = to;
    let note;
    if (id === 'grok-imagine-image-pro') {
      // Redirected to grok-imagine-image-quality, which the November 2 guide retires in favour of
      // grok-imagine-image-2.0; "Requests to grok-imagine-image-pro ... follow it to grok-imagine-image-2.0 at low."
      dest = 'grok-imagine-image-2.0';
      note = 'Redirected to grok-imagine-image-quality on 2026-05-15, and with it to grok-imagine-image-2.0 (quality: low) from 2026-11-02.';
    }
    rerouted.push(reroute({ provider, model_id: id, to: dest, date: '2026-05-15', url: cite(MAY15), note }));
    if (effort) replacement_notes.push({ provider, model_ids: [id], note: `grok-4.3 with reasoning_effort "${effort}" (what the redirect uses)`, url: cite(MAY15), verified_at: today() });
    if (id === 'grok-code-fast-1') {
      expect(may, 'After May 15, requests to `grok-code-fast-1` are routed to `grok-build-0.1`', 'grok-code-fast-1 route');
      overrides.push({ provider, model_id: id, replacement_models: [to], reason: 'The feed lists grok-4.3; the guide routes grok-code-fast-1 to grok-build-0.1.', url: cite(MAY15), verified_at: today() });
    }
  }
  if (rerouted.length !== 8) throw new Error(`expected 8 May 15 slugs, got ${rerouted.length}`);

  const nov = await fetchText(NOV2);
  expect(nov, '**Effective November 2, 2026**, the `grok-imagine-image-quality` model slug is retired', 'Nov 2 retirement sentence');
  expect(nov, 'requests to `grok-imagine-image-quality` are served by `grok-imagine-image-2.0` with `quality` set to `low`', 'Nov 2 redirect sentence');
  rerouted.push(reroute({ provider, model_id: 'grok-imagine-image-quality', to: 'grok-imagine-image-2.0', date: '2026-11-02', url: cite(NOV2) }));
  replacement_notes.push({ provider, model_ids: ['grok-imagine-image-quality', 'grok-imagine-image-pro'], note: 'grok-imagine-image-2.0 with quality "low" (what the redirect uses)', url: cite(NOV2), verified_at: today() });

  return section(provider, [cite(MAY15), cite(NOV2)], { rerouted, replacement_notes, overrides });
}

await runIfMain(import.meta.url, generate);
