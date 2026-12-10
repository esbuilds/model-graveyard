// Distribution files: the pre-commit hook, the Claude Code plugin and marketplace,
// the MCP registry entry, and the Python wrapper. These check that each one agrees
// with the code it wraps, and run the plugin's hook and MCP server for real.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { describe, expect, it } from 'vitest';
import { HOOK_SNIPPET } from '../src/hook';
import { DEFAULT_EXTENSIONS } from '../src/scan';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const json = (path: string) => JSON.parse(read(path));
const pkg = json('package.json');

describe('pre-commit hook', () => {
  // A flat reader for the one-hook manifest: "key: value" lines, comments skipped.
  const manifest: Record<string, string> = {};
  for (const line of read('.pre-commit-hooks.yaml').split('\n')) {
    const m = /^(?:- |  )(\w+): (.*)$/.exec(line);
    if (m) manifest[m[1]!] = m[2]!.replace(/^'(.*)'$/, '$1');
  }
  // pre-commit uses Python's re.search. The patterns stick to syntax JS reads the same way.
  const pyRegex = (pattern: string) => (pattern.startsWith('(?i)') ? new RegExp(pattern.slice(4), 'i') : new RegExp(pattern));
  const files = pyRegex(manifest.files!);
  const exclude = pyRegex(manifest.exclude!);
  const selected = (path: string) => files.test(path) && !exclude.test(path);

  it('runs the package bin with node and passes file names', () => {
    expect(manifest.id).toBe('model-graveyard');
    expect(manifest.language).toBe('node');
    expect(manifest.pass_filenames).toBe('true');
    expect(Object.keys(pkg.bin)).toContain(manifest.entry);
  });

  it('selects every extension the scanner reads by default, plus .env files and Dockerfiles', () => {
    for (const ext of DEFAULT_EXTENSIONS) {
      expect(selected(`src/app.${ext}`), ext).toBe(true);
      expect(selected(`app.${ext.toUpperCase()}`), ext).toBe(true);
    }
    for (const name of ['.env', '.env.local', 'deploy/.env.production', 'Dockerfile', 'docker/Dockerfile.prod']) {
      expect(selected(name), name).toBe(true);
    }
  });

  it('leaves out what the scanner skips when it walks a tree', () => {
    for (const path of [
      'README.md', 'notes.txt', 'image.png', 'src/app.pyc', 'environment.md',
      'package-lock.json', 'web/pnpm-lock.yaml', 'Pipfile.lock', 'go.sum', 'poetry.lock', 'Cargo.lock',
      'static/app.min.js', 'out.bundle.js', 'app.js.map', 'test/__snapshots__/a.snap',
      'node_modules/x/index.js', 'vendor/lib.go', '.venv/lib/site.py', 'build/out.js', 'dist/cli.js', 'a/__pycache__/m.py',
    ]) {
      expect(selected(path), path).toBe(false);
    }
  });

  it('builds dist in prepare, so a git install (what pre-commit does) has the CLI', () => {
    expect(pkg.scripts.prepare).toBe('node scripts/prepare.mjs');
    expect(read('scripts/prepare.mjs')).toContain('npm run build');
  });
});

describe('Claude Code plugin', () => {
  const marketplace = json('.claude-plugin/marketplace.json');
  const entry = marketplace.plugins[0];
  const pluginDir = join(root, entry.source);
  const plugin = json(join(entry.source, '.claude-plugin/plugin.json'));
  const hooks = json(join(entry.source, 'hooks/hooks.json'));
  const mcp = json(join(entry.source, '.mcp.json'));
  const pluginPkg = json(join(entry.source, 'package.json'));
  const lock = json(join(entry.source, 'package-lock.json'));

  it('is listed in the repository marketplace under its own name', () => {
    expect(marketplace.plugins).toHaveLength(1);
    expect(entry.source).toMatch(/^\.\/[^.]/);
    expect(entry.name).toBe(plugin.name);
    expect(existsSync(join(pluginDir, '.claude-plugin/plugin.json'))).toBe(true);
  });

  it('pins one CLI version in plugin.json, package.json and the lockfile', () => {
    const pinned = pluginPkg.dependencies['model-graveyard'];
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    expect(plugin.version).toBe(pinned);
    expect([2, 3]).toContain(lock.lockfileVersion);
    expect(lock.packages['node_modules/model-graveyard'].version).toBe(pinned);
  });

  it('uses the same hook event and matcher as install-hook', () => {
    const installed = JSON.parse(HOOK_SNIPPET).hooks.PreToolUse[0];
    const [group] = hooks.hooks.PreToolUse;
    expect(Object.keys(hooks.hooks)).toEqual(['PreToolUse']);
    expect(group.matcher).toBe(installed.matcher);
    expect(group.hooks[0].timeout).toBe(installed.hooks[0].timeout);
    expect(group.hooks[0].command).toBe('node "${CLAUDE_PLUGIN_ROOT}/scripts/run.mjs" hook');
    expect(mcp.mcpServers['model-graveyard']).toEqual({ command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/scripts/run.mjs', 'mcp'] });
  });

  // A copy of the plugin as Claude Code caches it, with this build standing in for
  // the node_modules copy that Claude Code installs from the lockfile.
  function installedCopy(): string {
    const dir = join(mkdtempSync(join(tmpdir(), 'mg-plugin-')), 'model-graveyard');
    cpSync(pluginDir, dir, { recursive: true, filter: (src) => !src.includes('node_modules') });
    mkdirSync(join(dir, 'node_modules'));
    symlinkSync(root, join(dir, 'node_modules', 'model-graveyard'), 'junction');
    return dir;
  }
  const env = { ...(process.env as Record<string, string>), MODEL_GRAVEYARD_CACHE_DIR: mkdtempSync(join(tmpdir(), 'mg-plugin-cache-')) };

  it('hook: tells Claude about a retired ID, and says nothing for a clean edit', () => {
    const dir = installedCopy();
    const run = (content: string) =>
      spawnSync(process.execPath, [join(dir, 'scripts/run.mjs'), 'hook'], {
        input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: '/r/app.py', content } }),
        env,
        encoding: 'utf8',
      });
    const hit = run('MODEL = "gpt-4-turbo"\n');
    expect(hit.status).toBe(0);
    const context = JSON.parse(hit.stdout).hookSpecificOutput.additionalContext as string;
    expect(context).toContain('gpt-4-turbo, OpenAI: shut down');
    const clean = run('x = 1\n');
    expect(clean.status).toBe(0);
    expect(clean.stdout).toBe('');
  });

  it('MCP server: starts from the plugin and answers check_model', async () => {
    const dir = installedCopy();
    const client = new Client({ name: 'model-graveyard-plugin-test', version: '0.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(dir, 'scripts/run.mjs'), 'mcp', '--offline'], env }));
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(['check_model', 'suggest_fix']);
      const res = await client.callTool({ name: 'check_model', arguments: { id: 'gpt-4-turbo' } });
      const text = (res.content as Array<{ text: string }>)[0]!.text;
      expect(JSON.parse(text).status).toBe('retired');
    } finally {
      await client.close();
    }
  });
});

describe('MCP registry entry', () => {
  const server = json('server.json');

  it('matches package.json', () => {
    expect(server.name).toBe(pkg.mcpName);
    expect(server.name).toBe('io.github.esbuilds/model-graveyard');
    expect(server.version).toBe(pkg.version);
    expect(server.description.length).toBeLessThanOrEqual(100);
    const [npm] = server.packages;
    expect(npm).toMatchObject({ registryType: 'npm', identifier: pkg.name, version: pkg.version, transport: { type: 'stdio' } });
    expect(npm.packageArguments).toEqual([{ type: 'positional', value: 'mcp' }]);
  });
});

describe('Python package', () => {
  const pyproject = read('python/pyproject.toml');
  const field = (name: string) => new RegExp(`^${name} = "([^"]*)"`, 'm').exec(pyproject)?.[1];

  it('has the npm version and a model-graveyard console script', () => {
    expect(field('name')).toBe('model-graveyard');
    expect(field('version')).toBe(pkg.version);
    expect(pyproject).toContain('model-graveyard = "model_graveyard.__main__:main"');
    expect(pyproject).toContain('"nodejs-wheel-binaries>=20"');
  });

  it('names the MCP server in its README, which the registry reads for PyPI packages', () => {
    expect(read('python/README.md')).toContain(`<!-- mcp-name: ${pkg.mcpName} -->`);
  });

  // The wheel build (hatch_build.py) copies dist/*.js into model_graveyard/_cli. This lays
  // out the same tree by hand and runs the entry point. Without nodejs-wheel-binaries
  // installed, it falls back to the node on PATH, which is the one running these tests.
  const python = ['python3', 'python'].find((cmd) => spawnSync(cmd, ['--version']).status === 0);
  it.skipIf(!python)('runs the bundled CLI through the Python entry point', () => {
    const site = mkdtempSync(join(tmpdir(), 'mg-py-'));
    cpSync(join(root, 'python/src/model_graveyard'), join(site, 'model_graveyard'), { recursive: true });
    const cliDir = join(site, 'model_graveyard', '_cli');
    mkdirSync(cliDir, { recursive: true });
    for (const file of readdirSync(join(root, 'dist'))) {
      if (file.endsWith('.js') && !file.startsWith('index.')) cpSync(join(root, 'dist', file), join(cliDir, file));
    }
    writeFileSync(join(cliDir, 'package.json'), JSON.stringify({ type: 'module' }));
    const run = (args: string[]) =>
      spawnSync(python!, ['-c', `import sys; from model_graveyard import main; sys.exit(main(${JSON.stringify(args)}))`], {
        cwd: site,
        env: { ...process.env, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`, MODEL_GRAVEYARD_CACHE_DIR: join(site, 'cache') },
        encoding: 'utf8',
      });
    const version = run(['--version']);
    expect(version.stdout.trim()).toBe(pkg.version);
    expect(version.status).toBe(0);
    const check = run(['check', 'gpt-4-turbo', '--offline']);
    expect(check.stdout).toContain('gpt-4-turbo');
    expect(check.status).toBe(1);
  });
});

describe('agent instructions', () => {
  // The "Tell your agent" text in the README and llms.txt must stay the same.
  const block = (text: string) => /<!-- agent-instructions:start -->\n```(?:md|markdown)?\n([\s\S]*?)```/.exec(text)?.[1];

  it('says the same thing in README.md and llms.txt', () => {
    const fromReadme = block(read('README.md'));
    expect(fromReadme).toBeTruthy();
    expect(read('llms.txt')).toContain(fromReadme!.trim());
    expect(fromReadme).toContain('npx -y model-graveyard check');
  });
});
