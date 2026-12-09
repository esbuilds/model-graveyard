#!/usr/bin/env node
// Step 4b of the census: two targeted draws for the hand review. Not random: these pick the
// lines most likely to be real calls, so a reviewer can confirm or reject them per repo.
// Usage: node sample2.mjs <scratch-dir> <out-dir>
//   review-friday-pass2-sample.json  repos with a 2026-12-11 ID that pass 1 did not confirm:
//                                    up to 2 call-shaped lines each, any path except tests
//   review-retired-sample.json       one call-shaped line per repo for retired IDs, outside
//                                    test, example and script paths
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [scratch, out] = process.argv.slice(2);
const f = JSON.parse(readFileSync(join(scratch, 'findings.json'), 'utf8'));
const lineOf = (x) => { const l = x.context.split('\n').find((l) => l.startsWith(x.line + ':')); return l ? l.slice(String(x.line).length + 2) : ''; };
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
const trim = (x) => ({ ...x, context: x.context });

// Repos confirmed in pass 1 (see review.mjs, classes "shipped ..." and "example ...").
const confirmed = new Set(['Arindam200/awesome-ai-apps', 'Budibase/budibase', 'ComposioHQ/composio', 'CopilotKit/OpenBot', 'QuantumNous/new-api', 'Shubhamsaboo/awesome-llm-apps', 'ag-ui-protocol/ag-ui', 'agno-agi/agno', 'chroma-core/chroma', 'comet-ml/opik', 'datalab-to/marker', 'google/adk-python', 'humanlayer/humanlayer', 'kestra-io/kestra', 'lobehub/lobehub', 'mlflow/mlflow', 'novuhq/novu', 'openchamber/openchamber', 'patchy631/ai-engineering-hub', 'simstudioai/sim', 'simular-ai/Agent-S', 'triggerdotdev/trigger.dev', 'yetone/magpie']);
// Note: QuantumNous/new-api and yetone/magpie were dropped from the confirmed list after a
// second look at their context, so they are in neither pass. They stay here so the draw matches.

{
  const fr = f.filter((x) => x.shutdownDate === '2026-12-11' && x.bucket !== 'test' && !confirmed.has(x.repo));
  const byRepo = {};
  for (const x of fr) {
    const l = lineOf(x);
    if (/startswith|starts_with|startsWith|includes\(|HasPrefix|\bin \[|\bin \(|azure|deployment|test|mock|fixture|expect|assert/i.test(l + x.file)) continue;
    const re = new RegExp('(model\\w*["\']?\\s*[:=]\\s*|model\\w*\\s*=\\s*\\w+\\(|\\bid\\s*[:=]\\s*|openai\\(|OpenAI\\w*\\((model=|id=)?|\\|\\|\\s*|\\?\\?\\s*|getenv\\([^)]*,\\s*|get\\([^)]*,\\s*|--model[ =]|Agent\\()\\\\?["\'`]?' + esc(x.text) + '\\\\?["\'`]?\\s*[,;)}\\\\]?', 'i');
    if (!re.test(l)) continue;
    (byRepo[x.repo] = byRepo[x.repo] || []).push({ x, l });
  }
  const order = { 'code-or-config': 0, 'docs-or-example': 1, 'model-list': 2 };
  const res = []; let n = 0;
  for (const r of Object.keys(byRepo).sort()) {
    const c = byRepo[r].sort((a, b) => order[a.x.bucket] - order[b.x.bucket]);
    const seen = new Set(); let k = 0;
    for (const { x } of c) { if (seen.has(x.file)) continue; seen.add(x.file); n++; res.push({ n, ...trim(x) }); if (++k >= 2) break; }
  }
  writeFileSync(join(out, 'review-friday-pass2-sample.json'), JSON.stringify(res, null, 1));
  console.log('friday pass 2:', res.length, 'lines in', Object.keys(byRepo).length, 'repos');
}

{
  const fr = f.filter((x) => x.status === 'retired' && x.bucket === 'code-or-config');
  const byRepo = {};
  for (const x of fr) {
    const l = lineOf(x);
    if (/startswith|starts_with|startsWith|includes\(|HasPrefix|\bin \[|\bin \(|azure|deployment|test|mock|fixture|expect|assert|stories|bedrock|vertex|e2e|script|i18n|locale|example|sample|demo|bench|eval/i.test(l + x.file)) continue;
    const re = new RegExp('(default\\w*["\']?\\s*[:=]\\s*|DEFAULT\\w*\\s*[:=]\\s*|model\\w*\\s*(:\\s*\\w+\\s*)?=\\s*|model:\\s*|openai\\(|anthropic\\(|google\\(|\\|\\|\\s*|\\?\\?\\s*|getenv\\([^)]*,\\s*|get\\([^)]*,\\s*)["\'`]' + esc(x.text) + '["\'`]\\s*[,;)]?\\s*(//.*|#.*)?$', 'i');
    if (!re.test(l.trim())) continue;
    (byRepo[x.repo] = byRepo[x.repo] || []).push({ x, l });
  }
  const dflt = (l) => (/default|\|\||\?\?|getenv/i.test(l) ? 1 : 0);
  const res = []; let n = 0;
  for (const r of Object.keys(byRepo).sort()) {
    const c = byRepo[r].sort((a, b) => dflt(b.l) - dflt(a.l));
    n++; res.push({ n, ...trim(c[0].x) });
  }
  writeFileSync(join(out, 'review-retired-sample.json'), JSON.stringify(res, null, 1));
  console.log('retired pass:', res.length, 'repos');
}
