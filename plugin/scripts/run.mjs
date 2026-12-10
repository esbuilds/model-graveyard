// Runs the model-graveyard CLI for the plugin's hook and MCP server.
//
// Claude Code installs the CLI into this plugin's node_modules from package-lock.json
// when it caches the plugin. That copy runs in-process here, so a hook call costs one
// Node start (about 40 ms). When it is missing (a plugin loaded in place from a local
// marketplace, or a dependency install that did not finish), this falls back to npx
// with the same pinned version, which is slower but works.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(root, 'node_modules', 'model-graveyard', 'dist', 'cli.js');
const isHook = process.argv[2] === 'hook';

if (existsSync(cli)) {
  // The CLI reads process.argv.slice(2), which is already "hook" or "mcp".
  await import(pathToFileURL(cli).href);
} else {
  let version = 'latest';
  try {
    version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).dependencies['model-graveyard'] ?? version;
  } catch {
    // Keep "latest".
  }
  const result = spawnSync('npx', ['-y', `model-graveyard@${version}`, ...process.argv.slice(2)], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  // Exit code 2 from a PreToolUse hook blocks the edit, so the hook path always exits 0.
  process.exitCode = isHook ? 0 : (result.status ?? 1);
}
