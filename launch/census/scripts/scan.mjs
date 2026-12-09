#!/usr/bin/env node
// Step 2 of the census: shallow-clone each candidate, check that it depends on an
// OpenAI, Anthropic or Google GenAI SDK, run model-graveyard offline, save the result
// with the source lines around each finding, then delete the clone.
// Usage: node scan.mjs <scratch-dir> <path-to-dist/cli.js> [limit] [concurrency]
// Reads <scratch>/cache/candidates.json, writes <scratch>/results/<owner>__<repo>.json.
// Nothing from the cloned repos is executed. Resumable: finished repos are skipped.
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, basename } from 'node:path';

const [scratch, cli, limitArg, concArg] = process.argv.slice(2);
if (!scratch || !cli) throw new Error('usage: scan.mjs <scratch-dir> <cli.js> [limit] [concurrency]');
const LIMIT = Number(limitArg ?? 600);
const CONC = Number(concArg ?? 6);
const MAX_SIZE_KB = 8 * 1024 * 1024; // skip repos GitHub reports as larger than 8 GB
const TODAY = '2026-12-09';
const clones = join(scratch, 'clones');
const results = join(scratch, 'results');
mkdirSync(clones, { recursive: true });
mkdirSync(results, { recursive: true });

const run = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    execFile(cmd, args, { maxBuffer: 256 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code ?? 1) : 0, killed: !!err?.killed, stdout, stderr: String(stderr) });
    });
  });

// Dependency manifests we read, and the SDK package names we accept.
const MANIFEST = /(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml|setup\.py|setup\.cfg|Pipfile|environment\.ya?ml|go\.mod|Cargo\.toml|pom\.xml|build\.gradle(\.kts)?|Gemfile|[^/]+\.gemspec|[^/]+\.csproj|composer\.json|deno\.json|Package\.swift)$/;
const dep = (name) =>
  // the name as a whole token, followed by a version operator, quote, bracket or end of line
  new RegExp(`(^|["'\\s])${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(\\[[^\\]]*\\])?\\s*($|["',;:=<>~!^@\\s])`, 'm');
const SDKS = {
  openai: [dep('openai'), dep('github.com/openai/openai-go'), dep('github.com/sashabaranov/go-openai'), dep('async-openai'), dep('ruby-openai'), /<PackageReference Include="OpenAI"/i, dep('openai-php/client'), dep('com.openai:openai-java')],
  anthropic: [dep('anthropic'), dep('@anthropic-ai/sdk'), dep('@anthropic-ai/claude-agent-sdk'), dep('claude-agent-sdk'), dep('github.com/anthropics/anthropic-sdk-go'), /<PackageReference Include="Anthropic/i, dep('com.anthropic:anthropic-java')],
  google: [dep('google-generativeai'), dep('google-genai'), dep('@google/generative-ai'), dep('@google/genai'), dep('google.golang.org/genai'), dep('github.com/google/generative-ai-go'), dep('com.google.genai:google-genai')],
};

async function sdkCheck(dir) {
  const ls = await run('git', ['-C', dir, 'ls-files', '-z']);
  const files = ls.stdout.split('\0').filter((f) => MANIFEST.test(f) && !/(^|\/)(node_modules|vendor|third_party)\//.test(f));
  const found = { openai: [], anthropic: [], google: [] };
  for (const f of files.slice(0, 3000)) {
    let text;
    try { text = readFileSync(join(dir, f), 'utf8'); } catch { continue; }
    if (text.length > 2_000_000) continue;
    for (const [sdk, pats] of Object.entries(SDKS)) {
      if (found[sdk].length >= 3) continue;
      if (pats.some((p) => p.test(text))) found[sdk].push(f);
    }
  }
  return { manifests: files.length, trackedFiles: ls.stdout.split('\0').length - 1, found };
}

function context(dir, file, line) {
  try {
    const lines = readFileSync(join(dir, file), 'utf8').split('\n');
    const from = Math.max(0, line - 4);
    return lines.slice(from, line + 3).map((l, i) => `${from + i + 1}: ${l.slice(0, 300)}`).join('\n');
  } catch { return ''; }
}

async function one(repo) {
  const slug = repo.name.replace('/', '__');
  const outFile = join(results, `${slug}.json`);
  if (existsSync(outFile)) return;
  const rec = { ...repo, status: 'ok' };
  const dir = join(clones, slug);
  const done = () => { rmSync(dir, { recursive: true, force: true }); writeFileSync(outFile, JSON.stringify(rec)); };
  if (repo.sizeKb > MAX_SIZE_KB) { rec.status = 'skipped-too-large'; return done(); }
  rmSync(dir, { recursive: true, force: true });
  const clone = await run('git', ['-c', 'core.symlinks=false', 'clone', '--quiet', '--depth', '1', '--single-branch', '--no-tags', `https://github.com/${repo.name}.git`, dir],
    { timeout: 300_000, env: { ...process.env, GIT_LFS_SKIP_SMUDGE: '1', GIT_TERMINAL_PROMPT: '0' } });
  if (clone.code !== 0) { rec.status = clone.killed ? 'clone-timeout' : 'clone-failed'; rec.error = clone.stderr.slice(0, 300); return done(); }
  if (repo.commit) {
    // Rerun at the commit the first census scanned, so only the scanner changes.
    const head = (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim();
    if (head !== repo.commit) {
      await run('git', ['-C', dir, 'fetch', '--quiet', '--depth', '1', 'origin', repo.commit], { timeout: 300000 });
      await run('git', ['-C', dir, '-c', 'advice.detachedHead=false', 'checkout', '--quiet', repo.commit]);
    }
  }
  rec.commit = (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim();
  const sdk = await sdkCheck(dir);
  rec.sdk = sdk.found;
  rec.trackedFiles = sdk.trackedFiles;
  rec.usesSdk = Object.values(sdk.found).some((v) => v.length > 0);
  const scan = await run('node', [cli, '--offline', '--json', '--today', TODAY, '.'], { timeout: 600_000, cwd: dir });
  if (scan.code !== 0 && scan.code !== 1) { rec.status = scan.killed ? 'scan-timeout' : 'scan-failed'; rec.error = scan.stderr.slice(0, 300); return done(); }
  let report;
  try { report = JSON.parse(scan.stdout); } catch (e) { rec.status = 'scan-bad-json'; return done(); }
  rec.feed = report.feed;
  rec.summary = report.summary;
  rec.models = report.models.map((m) => ({
    modelId: m.modelId, provider: m.provider, status: m.status, shutdownDate: m.shutdownDate,
    locations: m.locations.map((l) => ({ ...l, context: context(dir, l.file, l.line) })),
  }));
  done();
}

const candidates = JSON.parse(readFileSync(join(scratch, 'cache', 'candidates.json'), 'utf8')).slice(0, LIMIT);
let next = 0, finished = 0;
await Promise.all(Array.from({ length: CONC }, async () => {
  while (next < candidates.length) {
    const repo = candidates[next++];
    try { await one(repo); } catch (e) { console.error(`${repo.name}: ${e.message}`); }
    finished++;
    if (finished % 25 === 0) console.log(`${finished}/${candidates.length} ${basename(repo.name)}`);
  }
}));
console.log('done');
