#!/usr/bin/env node
// Step 3 of the census: pick the final sample and write data.json, data.csv and
// findings.json (every location, with a path-based bucket, for the hand review).
// Usage: node aggregate.mjs <scratch-dir> <out-dir>
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const [scratch, out] = process.argv.slice(2);
if (!scratch || !out) throw new Error('usage: aggregate.mjs <scratch-dir> <out-dir>');
const SAMPLE_SIZE = 300;
const FRIDAY = '2026-12-11';
// Checked on 2026-12-09 against https://ai.google.dev/gemini-api/docs/deprecations :
// these two passed their shutdown date (2026-12-01) but the endpoint reroutes requests
// to a newer model, so calls do not fail. The tool lists them as retired.
const REROUTED = new Set(['gemini-2.5-flash', 'gemini-2.5-pro']);

const all = readdirSync(join(scratch, 'results')).map((f) => JSON.parse(readFileSync(join(scratch, 'results', f), 'utf8')));
all.sort((a, b) => b.stars - a.stars);
const byStatus = {};
for (const r of all) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
const ok = all.filter((r) => r.status === 'ok');
const withSdk = ok.filter((r) => r.usesSdk);
const sample = withSdk.slice(0, SAMPLE_SIZE);

// Path-based bucket. A guess from the file path only; the hand review checks it.
const TEST = /(^|\/)(tests?|__tests__|specs?|e2e|fixtures?|__fixtures__|testdata|test_data|mocks?|__mocks__|cassettes|__snapshots__|snapshots|evals?|benchmarks?)\/|\.(test|spec)\.[a-z]+$|_test\.[a-z]+$|(^|\/)test_[^/]*$|(^|\/)conftest\.py$|\.snap$/i;
const DOCS = /(^|\/)(docs?|documentation|examples?|cookbooks?|samples?|tutorials?|notebooks?|demos?|website|blog|guides?|templates?|skills?|prompts?)\/|\.ipynb$|\.mdx?$/i;
const CATALOG_PATH = /(model[-_]?(s|list|prices|pricing|catalog|registry|info|map|config|configs|definitions|metadata|capabilities|costs?)|pricing|prices|costs?|catalog|registry|providers?|llm[-_]?(models|config|info)|tokens?|context[-_]?(window|length)s?)[^/]*\.[a-z]+$/i;

function bucket(file, distinctIdsInFile) {
  if (TEST.test(file)) return 'test';
  if (DOCS.test(file)) return 'docs-or-example';
  if (distinctIdsInFile >= 4 || CATALOG_PATH.test(file)) return 'model-list';
  return 'code-or-config';
}

const findings = [];
const rows = sample.map((r) => {
  const idsPerFile = new Map();
  for (const m of r.models) {
    if (m.status === 'deprecated') continue;
    for (const l of m.locations) {
      if (!idsPerFile.has(l.file)) idsPerFile.set(l.file, new Set());
      idsPerFile.get(l.file).add(m.modelId);
    }
  }
  const retired = r.models.filter((m) => m.status === 'retired');
  const retiring = r.models.filter((m) => m.status === 'retiring');
  const buckets = { 'code-or-config': 0, 'model-list': 0, 'docs-or-example': 0, test: 0 };
  const idsInCode = new Set();
  for (const m of [...retired, ...retiring]) {
    for (const l of m.locations) {
      const b = bucket(l.file, idsPerFile.get(l.file).size);
      buckets[b]++;
      if (b === 'code-or-config') idsInCode.add(m.modelId);
      findings.push({ repo: r.name, modelId: m.modelId, provider: m.provider, status: m.status, shutdownDate: m.shutdownDate, file: l.file, line: l.line, column: l.column, text: l.text, bucket: b, context: l.context });
    }
  }
  const friday = retiring.filter((m) => m.shutdownDate === FRIDAY);
  return {
    name: r.name,
    stars: r.stars,
    lastPush: r.pushedAt,
    commit: r.commit,
    language: r.language,
    sdks: Object.entries(r.sdk).filter(([, v]) => v.length).map(([k]) => k),
    filesScanned: r.summary.filesScanned,
    retiredModels: retired.length,
    retiringModels: retiring.length,
    fridayModels: friday.length,
    locations: retired.concat(retiring).reduce((a, m) => a + m.locations.length, 0),
    locationsByPathBucket: buckets,
    retiredIds: retired.map((m) => m.modelId),
    retiringIds: retiring.map((m) => m.modelId),
    fridayIds: friday.map((m) => m.modelId),
    // IDs the tool reports as retired that Google reroutes to a newer model instead of failing
    reroutedIds: r.models.filter((m) => m.status === 'rerouted').map((m) => m.modelId),
    retiredModelsExclRerouted: retired.filter((m) => !REROUTED.has(m.modelId)).length,
    idsInCodeOrConfig: [...idsInCode],
    models: [...retired, ...retiring].map((m) => ({ id: m.modelId, provider: m.provider, status: m.status, shutdownDate: m.shutdownDate, locations: m.locations.length })),
  };
});

const feed = sample[0]?.feed;
const meta = {
  generated: '2026-12-09',
  evaluatedAsOf: '2026-12-09',
  tool: 'model-graveyard 0.1.0 (--offline --json --today 2026-12-09)',
  snapshot: feed,
  candidatesProcessed: all.length,
  candidatesByStatus: byStatus,
  cloneAndScanOk: ok.length,
  passedSdkCheck: withSdk.length,
  sampleSize: sample.length,
  minStarsInSample: sample.at(-1)?.stars,
  reroutedNotFailing: [...REROUTED],
};

// Aggregate numbers used by index.html and posts.md.
const count = (fn) => rows.filter(fn).length;
const tally = (items) => { const t = {}; for (const i of items) t[i] = (t[i] ?? 0) + 1; return Object.entries(t).sort((a, b) => b[1] - a[1]); };
const allModels = rows.flatMap((r) => r.models.map((m) => ({ ...m, repo: r.name })));
const r_all = ok.flatMap((r) => r.models ?? []);
const dead = allModels.filter((m) => m.status === 'retired' && !REROUTED.has(m.id));
const stats = {
  sampleSize: rows.length,
  medianStars: [...rows].sort((a, b) => a.stars - b.stars)[Math.floor(rows.length / 2)].stars,
  minStars: meta.minStarsInSample,
  filesScanned: rows.reduce((a, r) => a + r.filesScanned, 0),
  locations: findings.length,
  reposAnyRetiredOrRetiring: count((r) => r.retiredModels + r.retiringModels > 0),
  reposAnyRetiredRaw: count((r) => r.retiredModels > 0),
  reposAnyRetiredExclRerouted: count((r) => r.retiredModelsExclRerouted > 0),
  reposAnyRerouted: count((r) => r.reroutedIds.length > 0),
  reposAnyRetiring: count((r) => r.retiringModels > 0),
  reposFriday: count((r) => r.fridayModels > 0),
  reposClean: count((r) => r.retiredModels + r.retiringModels === 0),
  locationsByPathBucket: Object.fromEntries(tally(findings.map((f) => f.bucket))),
  reposByProviderRetired: tally(dead.map((m) => `${m.provider}|${m.repo}`).filter((v, i, a) => a.indexOf(v) === i).map((s) => s.split('|')[0])),
  reposByProviderRetiring: tally(allModels.filter((m) => m.status === 'retiring').map((m) => `${m.provider}|${m.repo}`).filter((v, i, a) => a.indexOf(v) === i).map((s) => s.split('|')[0])),
  reposByShutdownDateRetiring: tally(allModels.filter((m) => m.status === 'retiring').map((m) => `${m.shutdownDate}|${m.repo}`).filter((v, i, a) => a.indexOf(v) === i).map((s) => s.split('|')[0])).sort((a, b) => a[0].localeCompare(b[0])),
  reposByRetiredYear: tally(dead.map((m) => `${m.shutdownDate.slice(0, 4)}|${m.repo}`).filter((v, i, a) => a.indexOf(v) === i).map((s) => s.split('|')[0])).sort((a, b) => a[0].localeCompare(b[0])),
  topRetiredIds: tally(dead.map((m) => `${m.id}|${m.provider}|${m.shutdownDate}`)).slice(0, 15),
  topRetiringIds: tally(allModels.filter((m) => m.status === 'retiring').map((m) => `${m.id}|${m.provider}|${m.shutdownDate}`)).slice(0, 15),
  fridayIds: tally(allModels.filter((m) => m.shutdownDate === FRIDAY).map((m) => m.id)),
  reroutedIds: tally(r_all.filter((m) => m.status === 'rerouted').map((m) => m.modelId)),
};
writeFileSync(join(out, 'stats.json'), JSON.stringify(stats, null, 1));
writeFileSync(join(out, 'data.json'), JSON.stringify({ meta, repos: rows }, null, 1));
const esc = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const header = ['name', 'stars', 'last_push', 'commit', 'language', 'sdks', 'files_scanned', 'retired_models', 'retiring_models', 'friday_models', 'locations', 'loc_code_or_config', 'loc_model_list', 'loc_docs_or_example', 'loc_test', 'retired_ids', 'retiring_ids'];
const csv = [header.join(',')].concat(rows.map((r) => [r.name, r.stars, r.lastPush, r.commit, r.language, r.sdks.join(' '), r.filesScanned, r.retiredModels, r.retiringModels, r.fridayModels, r.locations, r.locationsByPathBucket['code-or-config'], r.locationsByPathBucket['model-list'], r.locationsByPathBucket['docs-or-example'], r.locationsByPathBucket.test, r.retiredIds.join(' '), r.retiringIds.join(' ')].map(esc).join(',')));
writeFileSync(join(out, 'data.csv'), csv.join('\n') + '\n');
writeFileSync(join(scratch, 'findings.json'), JSON.stringify(findings));
console.log(JSON.stringify(meta, null, 1));
console.log('findings:', findings.length);
