#!/usr/bin/env node
// Step 1 of the census: build the candidate list from GitHub repository search.
// Usage: GH_TOKEN=... node select.mjs <out-dir>
// Writes <out-dir>/candidates.json. Read-only GitHub API calls.
import { writeFileSync, existsSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const out = process.argv[2];
if (!out) throw new Error('usage: select.mjs <out-dir>');
mkdirSync(out, { recursive: true });
const token = process.env.GH_TOKEN;
if (!token) throw new Error('GH_TOKEN is required');

export const TOPICS = [
  'openai', 'anthropic', 'claude', 'gemini', 'chatgpt', 'gpt', 'llm', 'llms',
  'ai-agents', 'ai-agent', 'agents', 'rag', 'langchain', 'generative-ai', 'mcp',
];
export const MIN_STARS = 1000;
export const PUSHED_SINCE = '2025-12-09'; // 12 months before the run date
const PAGES = 2; // 2 x 100 results per topic, sorted by stars

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const seen = new Map();
for (const topic of TOPICS) {
  for (let page = 1; page <= PAGES; page++) {
    const cache = join(out, `search-${topic}-${page}.json`);
    let body;
    if (existsSync(cache)) {
      body = JSON.parse(readFileSync(cache, 'utf8'));
    } else {
      const q = `topic:${topic} stars:>=${MIN_STARS} pushed:>=${PUSHED_SINCE} fork:false archived:false`;
      const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=100&page=${page}`;
      const res = await fetch(url, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'census-script' },
      });
      if (!res.ok) throw new Error(`${topic} p${page}: HTTP ${res.status} ${await res.text()}`);
      body = await res.json();
      writeFileSync(cache, JSON.stringify(body));
      await sleep(2500); // search API allows 30 requests a minute
    }
    for (const r of body.items ?? []) {
      const prev = seen.get(r.full_name);
      if (prev) { prev.matchedTopics.push(topic); continue; }
      seen.set(r.full_name, {
        name: r.full_name,
        stars: r.stargazers_count,
        pushedAt: r.pushed_at,
        sizeKb: r.size,
        language: r.language,
        defaultBranch: r.default_branch,
        matchedTopics: [topic],
      });
    }
    if ((body.items ?? []).length < 100) break;
  }
}
const list = [...seen.values()].sort((a, b) => b.stars - a.stars);
writeFileSync(join(out, 'candidates.json'), JSON.stringify(list, null, 2));
console.log(`candidates: ${list.length}`);
