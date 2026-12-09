// Packs the package, checks the tarball contents, installs it into a fresh
// consumer project, and runs it from ESM, CJS and the CLI. Uses only Node and
// the shell (execSync), so it runs the same on Linux, macOS and Windows.
// Usage: npm run build && node scripts/pack-smoke.mjs
import { execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

function fail(message) {
  console.error(`pack-smoke: ${message}`);
  process.exit(1);
}

// 1. Pack. --ignore-scripts skips prepack, whose build output would corrupt the JSON on stdout.
if (!existsSync(join(root, 'dist', 'cli.js'))) fail('dist/ is missing, run npm run build first');
const packDir = mkdtempSync(join(tmpdir(), 'mg-pack-'));
const [packed] = JSON.parse(execSync(`npm pack --json --ignore-scripts --pack-destination "${packDir}"`, { cwd: root, encoding: 'utf8' }));
const tarball = join(packDir, packed.filename);
const paths = packed.files.map((f) => f.path.replace(/\\/g, '/'));
console.log(`packed ${packed.filename}: ${paths.length} files, ${(packed.size / 1024).toFixed(0)} KB`);

// 2. Contents: what ships, and nothing that should not.
for (const required of ['package.json', 'README.md', 'llms.txt', 'dist/cli.js', 'dist/index.js', 'dist/index.cjs', 'dist/index.d.ts']) {
  if (!paths.includes(required)) fail(`tarball is missing ${required}`);
}
const leaked = paths.filter((p) => /^(src|test|scripts|docs|node_modules)\//.test(p) || p.startsWith('.'));
if (leaked.length) fail(`tarball contains files that should not ship: ${leaked.join(', ')}`);

// 3. Install into a fresh consumer. Nothing from this repo is linked in.
const consumer = mkdtempSync(join(tmpdir(), 'mg-consumer-'));
writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'consumer', private: true, type: 'module' }));
const env = { ...process.env, MODEL_GRAVEYARD_CACHE_DIR: join(consumer, 'cache') };
execSync(`npm install --no-audit --no-fund "${tarball}"`, { cwd: consumer, stdio: 'inherit', env });

// 4. ESM import.
writeFileSync(
  join(consumer, 'esm.mjs'),
  `import { checkModel, bundledFeed } from 'model-graveyard';
const result = checkModel(bundledFeed(), 'gpt-4-turbo', { today: '2026-12-05' });
if (result.status !== 'retired') { console.error('ESM: expected retired, got ' + result.status); process.exit(1); }
console.log('ESM ok: ' + result.id + ' is ' + result.status);
`,
);
execSync('node esm.mjs', { cwd: consumer, stdio: 'inherit', env });

// 5. CJS require.
writeFileSync(
  join(consumer, 'cjs.cjs'),
  `const { checkModel, bundledFeed } = require('model-graveyard');
const result = checkModel(bundledFeed(), 'gpt-4-turbo', { today: '2026-12-05' });
if (result.status !== 'retired') { console.error('CJS: expected retired, got ' + result.status); process.exit(1); }
console.log('CJS ok: ' + result.id + ' is ' + result.status);
`,
);
execSync('node cjs.cjs', { cwd: consumer, stdio: 'inherit', env });

// 6. The installed CLI: version, and exit code 1 for a retired ID.
const version = execSync('npx --no-install model-graveyard --version', { cwd: consumer, encoding: 'utf8', env }).trim();
if (version !== pkg.version) fail(`CLI reports ${version}, expected ${pkg.version}`);
let code = 0;
try {
  execSync('npx --no-install model-graveyard check gpt-4-turbo --offline', { cwd: consumer, encoding: 'utf8', env, stdio: 'pipe' });
} catch (error) {
  code = error.status;
}
if (code !== 1) fail(`CLI check of a retired ID should exit 1, exited ${code}`);
console.log(`CLI ok: version ${version}, retired ID exits 1`);
console.log('pack-smoke: all checks passed');
