#!/usr/bin/env node
// Step 5 of the census: the hand-review decisions, applied to the drawn samples.
// Every class below was assigned by reading the flagged line (and its neighbours) on 2026-12-09.
// Usage: node review.mjs <census-dir>   (reads the review-*-sample.json files, writes review.json)
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
const load = (f) => JSON.parse(readFileSync(join(dir, f), 'utf8'));
const slim = (x, cls, note) => ({ n: x.n, repo: x.repo, modelId: x.modelId, status: x.status, file: x.file, line: x.line, text: x.text, class: cls, ...(note ? { note } : {}) });
const expand = (map) => { const out = {}; for (const [cls, ns] of Object.entries(map)) for (const n of ns) out[n] = cls; return out; };

// 1. Precision sample: 60 findings, one from each of 60 random repos.
const P = expand({
  'real call or default': [2, 4, 6, 9, 10, 15, 26, 27, 31, 40, 43, 45, 50, 57, 60],
  config: [7],
  'model list or catalog': [5, 11, 14, 16, 32, 34, 39, 42, 49, 59],
  test: [1, 3, 8, 13, 17, 18, 19, 20, 22, 23, 24, 25, 28, 29, 30, 33, 35, 36, 38, 41, 44, 46, 47, 48, 51, 52, 53, 55, 58],
  'false positive': [12, 21, 37, 54, 56],
});
const P_NOTES = {
  12: 'ID quoted inside a Python docstring that lists deprecated models; prose, not code',
  21: 'ID inside the prose of a JSON schema "description" value, in a test corpus',
  37: 'Default for an Azure deployment name (AZURE_AI_MODEL_DEPLOYMENT_NAME); Azure has its own dates and is off by default',
  54: 'model="tts-1-hd" quoted inside a module docstring of a test file; prose, not code',
  56: "Example value 'openai-like:gpt-4' inside a function docstring; prose, not code",
  46: 'Not counted as a false positive (it is a test), but the text is a Bedrock foundation-model ARN matched to the Anthropic first-party date',
  1: 'A test that lists shut-down models on purpose, to assert the defaults avoid them',
};
const precision = load('review-precision-sample.json').map((x) => slim(x, P[x.n], P_NOTES[x.n]));

// 2. Friday review, pass 1: first drawn location per repo, for repos with a 2026-12-11 ID
//    outside test, docs and model-list paths (102 repos).
const F1 = expand({
  'shipped default, direct to OpenAI': [65, 74, 82, 112, 120, 139, 151],
  'shipped default, via a gateway': [46, 84, 99, 126],
  'example, script or sample app': [3, 9, 13, 16, 32, 44, 57, 60, 129, 141],
  'false positive: prefix or substring check': [17, 19, 21, 23, 25, 34, 37, 38, 50, 53, 78, 80, 89, 123],
  'false positive: prose, docstring, help text or template': [5, 7, 28, 40, 48, 52, 68, 72, 73, 90, 105, 114, 117, 121, 124, 134, 143, 145, 149, 161],
  'Azure deployment name': [36, 107, 109],
});
const fridaySample = load('review-friday-sample.json');
const firstPerRepo = []; { const seen = new Set(); for (const x of fridaySample) if (!seen.has(x.repo)) { seen.add(x.repo); firstPerRepo.push(x); } }
const fridayPass1 = firstPerRepo.map((x) => slim(x, F1[x.n] ?? 'other: model list, membership check, test-like or unclear'));

// 3. Friday review, pass 2: repos not confirmed in pass 1, up to 2 call-shaped lines each
//    (any path except tests). Only the confirmed ones are listed.
const F2 = expand({
  'shipped default, direct to OpenAI': [5, 31, 61, 69, 86],
  'shipped default, via a gateway': [20, 25],
  'example, script or sample app': [4, 12, 17, 22, 29, 37, 46, 57, 59, 64, 67, 73, 77, 91, 93, 95],
});
const pass2 = load('review-friday-pass2-sample.json');
const fridayPass2 = pass2.filter((x) => F2[x.n]).map((x) => slim(x, F2[x.n]));

const fridayConfirmed = [...fridayPass1.filter((x) => /^(shipped|example)/.test(x.class)), ...fridayPass2];
const fridayByClass = {};
for (const x of fridayConfirmed) fridayByClass[x.class] = (fridayByClass[x.class] ?? 0) + 1;

// 4. Retired review: one call-shaped line per repo, outside test, example and script paths (102 repos).
const R_NOT_A_CALL = new Set([25, 28, 32, 39, 42, 49, 58, 59, 62, 69, 76, 78, 82, 84, 87, 88, 95, 97]);
const R_REROUTED = new Set([22, 30, 36, 54, 55, 56, 72, 73, 81, 83, 86, 91, 94, 102]);
const retired = load('review-retired-sample.json').map((x) => slim(x, R_NOT_A_CALL.has(x.n) ? 'not confirmed: docstring, storybook, tokenizer name or unclear' : R_REROUTED.has(x.n) ? 'hardcoded call or default, but Google reroutes this ID' : 'hardcoded call or default to a retired ID'));
const retiredByClass = {};
for (const x of retired) retiredByClass[x.class] = (retiredByClass[x.class] ?? 0) + 1;

const tally = (arr) => { const t = {}; for (const x of arr) t[x.class] = (t[x.class] ?? 0) + 1; return t; };
const summary = {
  precisionSample: { size: precision.length, byClass: tally(precision), falsePositives: precision.filter((x) => x.class === 'false positive').length },
  fridayPass1: { reposReviewed: fridayPass1.length, byClass: tally(fridayPass1) },
  fridayConfirmedRepos: { total: new Set(fridayConfirmed.map((x) => x.repo)).size, byClass: fridayByClass },
  retiredPass: { reposReviewed: retired.length, byClass: retiredByClass },
};
writeFileSync(join(dir, 'review.json'), JSON.stringify({ reviewed: '2026-12-09', summary, precision, fridayPass1, fridayPass2Confirmed: fridayPass2, retired }, null, 1));
console.log(JSON.stringify(summary, null, 1));
