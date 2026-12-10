// Refreshes data/snapshot.json from the deprecations-rss feed.
// Usage: node scripts/update-snapshot.mjs
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
// The note is derived by the package's own code, so the snapshot and a live refresh agree.
// Needs a build first: `npm run update-snapshot` does that.
import { recoverModelId, replacementNote } from '../dist/index.js';

const FEED_URL = 'https://raw.githubusercontent.com/deprecations/deprecations-rss/main/data.json';
const out = fileURLToPath(new URL('../data/snapshot.json', import.meta.url));

const res = await fetch(FEED_URL);
if (!res.ok) throw new Error(`Feed fetch failed: HTTP ${res.status}`);
const raw = await res.json();
if (!Array.isArray(raw) || raw.length < 100) throw new Error('Feed looks wrong, refusing to overwrite the snapshot');

// Keep only the fields the package reads. Drops the long context strings, except for
// the provider's replacement wording when it says more than the IDs ("... (reasoning.mode: pro)").
const entries = raw.map((e) => {
  const note = replacementNote(e.deprecation_context, e.replacement_models);
  return {
    provider: e.provider,
    model_id: recoverModelId(e.model_id, e.deprecation_context) ?? e.model_id,
    shutdown_date: e.shutdown_date || null,
    deprecation_date: e.deprecation_date || null,
    replacement_models: e.replacement_models ?? null,
    url: e.url,
    ...(note ? { replacement_note: note } : {}),
  };
});

const snapshot = { source: FEED_URL, fetchedAt: new Date().toISOString(), entries };
await writeFile(out, JSON.stringify(snapshot) + '\n');
console.log(`Wrote ${entries.length} entries to ${out}`);
