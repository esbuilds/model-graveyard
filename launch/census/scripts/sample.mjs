#!/usr/bin/env node
// Step 4 of the census: draw the findings that get read by hand.
// Usage: node sample.mjs <scratch-dir> <out-dir>
// Writes two files to <out-dir>:
//   review-precision-sample.json  60 findings, one from each of 60 randomly chosen repos
//   review-friday-sample.json     for every repo with a 2026-12-11 model outside test, docs and
//                                 model-list paths: up to 2 such locations
// The generator is seeded, so the same findings.json gives the same draw.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [scratch, out] = process.argv.slice(2);
const findings = JSON.parse(readFileSync(join(scratch, 'findings.json'), 'utf8'));

function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(20261209);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const shuffle = (arr) => { const a = [...arr]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

const byRepo = new Map();
for (const f of findings) { if (!byRepo.has(f.repo)) byRepo.set(f.repo, []); byRepo.get(f.repo).push(f); }
const repos = [...byRepo.keys()].sort();

const precision = shuffle(repos).slice(0, 60).map((r, i) => ({ n: i + 1, ...pick(byRepo.get(r)) }));
writeFileSync(join(out, 'review-precision-sample.json'), JSON.stringify(precision, null, 1));

const friday = [];
for (const r of repos) {
  const c = byRepo.get(r).filter((f) => f.shutdownDate === '2026-12-11' && f.bucket === 'code-or-config');
  if (!c.length) continue;
  // one location per file, so the two picks are not neighbours in the same list
  const seenFiles = new Set();
  const perFile = shuffle(c).filter((f) => !seenFiles.has(f.file) && seenFiles.add(f.file));
  for (const f of perFile.slice(0, 2)) friday.push({ n: friday.length + 1, ...f });
}
writeFileSync(join(out, 'review-friday-sample.json'), JSON.stringify(friday, null, 1));
console.log(`precision sample: ${precision.length}, friday sample: ${friday.length} locations in ${new Set(friday.map((f) => f.repo)).size} repos`);
