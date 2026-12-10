// npm "prepare" script: builds dist/ for `npm install` in a checkout, for `npm pack`
// and `npm publish`, and for installs straight from git.
//
// The git case is what pre-commit does for a `language: node` hook: it runs
// `npm install -g git+file://<repo>`. npm then prepares the clone with the global flag
// still set, so the devDependencies (tsup) never land in the clone and a plain
// `npm run build` fails with "tsup: command not found". When that happens, install
// the locked devDependencies into the clone first, with the global settings removed.
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

if (!existsSync(join(root, 'node_modules', 'tsup'))) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^npm_config_(global|location|prefix)$/i.test(key)) delete env[key];
  }
  execSync('npm ci --ignore-scripts --include=dev --no-audit --no-fund', { cwd: root, stdio: ['inherit', 2, 'inherit'], env });
}
// Build output goes to stderr: `npm pack --json` and `npm publish --json` print JSON on stdout,
// and npm runs prepare inside them.
execSync('npm run build', { cwd: root, stdio: ['inherit', 2, 'inherit'] });
