// Runs the per-provider generators and prints the result, or writes it to data/supplement-generated.json.
// Usage:
//   node scripts/data/generate.mjs                 print every section
//   node scripts/data/generate.mjs mistral azure   print some sections
//   node scripts/data/generate.mjs --write [names] regenerate those sections (default: all) in the file
// Review the diff before committing: a generator reads a live page, and pages change.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generators } from './generators.mjs';
import { fetchText, repoRoot } from './lib.mjs';

export const GENERATED = join(repoRoot, 'data', 'supplement-generated.json');
const NOTE =
  'Written by scripts/data/generate.mjs from the official pages listed in each section. Do not edit by hand: change the generator and rerun it. Each row cites the page it came from and the day it was read (verified_at). Entries add rows the upstream feed lacks; overrides correct upstream rows; rerouted lists IDs a provider still answers with a newer model.';

/** One row per line, so a diff shows exactly which rows changed. */
function format(doc) {
  const rows = (list) => (list.length ? `[\n${list.map((r) => `    ${JSON.stringify(r)}`).join(',\n')}\n   ]` : '[]');
  const sections = Object.entries(doc.sections).map(([name, s]) => {
    const fields = Object.entries(s).map(([k, v]) => `   ${JSON.stringify(k)}: ${Array.isArray(v) && k !== 'sources' ? rows(v) : JSON.stringify(v)}`);
    return `  ${JSON.stringify(name)}: {\n${fields.join(',\n')}\n  }`;
  });
  return `{\n "note": ${JSON.stringify(doc.note)},\n "sections": {\n${sections.join(',\n')}\n }\n}\n`;
}

const args = process.argv.slice(2);
const write = args.includes('--write');
const names = args.filter((a) => !a.startsWith('--'));
for (const n of names) if (!generators[n]) throw new Error(`unknown generator ${n}; known: ${Object.keys(generators).join(', ')}`);
const run = names.length ? names : Object.keys(generators);

const out = {};
for (const name of run) out[name] = await generators[name](fetchText);

if (write) {
  let current = { note: NOTE, sections: {} };
  try {
    current = JSON.parse(await readFile(GENERATED, 'utf8'));
  } catch {
    // First run.
  }
  const sections = { ...current.sections, ...out };
  const ordered = Object.fromEntries(Object.keys(sections).sort().map((k) => [k, sections[k]]));
  await writeFile(GENERATED, format({ note: NOTE, sections: ordered }));
  for (const [k, s] of Object.entries(out)) console.log(`${k}: ${s.entries.length} entries, ${s.rerouted.length} rerouted, ${s.overrides.length} overrides, ${s.replacement_notes.length} notes, ${s.skipped.length} skipped`);
} else {
  console.log(JSON.stringify(out, null, 2));
}
