import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HOOK_COMMAND, chooseHookCommand, hookResponse, installHook } from '../src/hook';
import { bundledFeed } from '../src/index';

const feed = bundledFeed();
const today = '2026-12-05';
const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'dist/cli.js');
const tmp = () => mkdtempSync(join(tmpdir(), 'mg-hook-'));
const payload = (tool_name: string, tool_input: object) => JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', tool_name, tool_input });
const context = (out: string): string => JSON.parse(out).hookSpecificOutput.additionalContext;

describe('hookResponse', () => {
  it('warns about a retired ID in a Write, with the replacement', () => {
    const out = hookResponse(payload('Write', { file_path: '/repo/src/chat.ts', content: 'const model = "gpt-4-turbo";\n' }), feed, today);
    const parsed = JSON.parse(out);
    expect(parsed.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    // It informs. It must not take a permission decision, which would override the user's own settings.
    expect(parsed.hookSpecificOutput.permissionDecision).toBeUndefined();
    expect(parsed.decision).toBeUndefined();
    expect(context(out)).toContain('/repo/src/chat.ts');
    expect(context(out)).toContain('gpt-4-turbo, OpenAI: shut down 2026-10-23 (43 days ago); use gpt-5.6-sol');
  });

  it('reads Edit, MultiEdit and NotebookEdit inputs', () => {
    expect(context(hookResponse(payload('Edit', { file_path: '/r/a.py', old_string: 'x', new_string: 'm = "claude-3-5-sonnet-latest"' }), feed, today))).toContain(
      'claude-3-5-sonnet-latest (claude-3-5-sonnet-20241022)',
    );
    const multi = payload('MultiEdit', { file_path: '/r/a.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'm = "gemini-1.5-flash"' }] });
    expect(context(hookResponse(multi, feed, today))).toContain('gemini-1.5-flash');
    const nb = payload('NotebookEdit', { notebook_path: '/r/demo.ipynb', new_source: 'llm = OpenAI(model="gpt-4")' });
    expect(context(hookResponse(nb, feed, today))).toContain('gpt-4, OpenAI');
  });

  it('applies the same rules as the scanner: config files, comments, the ignore marker', () => {
    expect(hookResponse(payload('Write', { file_path: '/r/config.yaml', content: 'model: gpt-4-turbo\n' }), feed, today)).not.toBe('');
    expect(hookResponse(payload('Write', { file_path: '/r/a.ts', content: '// we moved off "gpt-4-turbo" last year\n' }), feed, today)).toBe('');
    expect(hookResponse(payload('Write', { file_path: '/r/a.ts', content: 'const legacy = "gpt-4-turbo"; // model-graveyard-ignore\n' }), feed, today)).toBe('');
  });

  it('stays silent for current models and for models that are only deprecated', () => {
    expect(hookResponse(payload('Write', { file_path: '/r/a.ts', content: 'const model = "gpt-5.6-sol";' }), feed, today)).toBe('');
    expect(hookResponse(payload('Write', { file_path: '/r/a.ts', content: 'const model = "command-r-plus";' }), feed, today)).toBe('');
  });

  it('describes a model with a future shutdown date differently from a dead one', () => {
    const out = context(hookResponse(payload('Write', { file_path: '/r/a.ts', content: 'const model = "gpt-5";' }), feed, today));
    expect(out).toContain('a model ID with a shutdown date');
    expect(out).toContain('shuts down 2026-12-11 (in 6 days)');
  });

  it('returns nothing for input it does not understand', () => {
    for (const bad of ['', 'not json', 'null', '[]', '42', '{}', '{"tool_input":null}', '{"tool_input":"x"}', '{"tool_input":{"content":42}}', '{"tool_input":{"edits":[null,1,{}]}}', payload('Bash', { command: 'echo gpt-4' })]) {
      expect(hookResponse(bad, feed, today), bad).toBe('');
    }
  });
});

describe('model-graveyard hook (built CLI)', () => {
  const env = { ...process.env, MODEL_GRAVEYARD_CACHE_DIR: tmp() };
  const run = (input: string | Buffer) => spawnSync(process.execPath, [cli, 'hook'], { input, env, encoding: 'utf8' });

  it('prints the note as hook JSON and exits 0', () => {
    const r = run(payload('Write', { file_path: '/repo/app.py', content: 'client.chat(model="gpt-4-turbo")\n' }));
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    expect(context(r.stdout)).toContain('use gpt-5.6-sol');
  });

  it('exits 0 with no output on garbage, empty, binary or huge input', () => {
    for (const input of ['garbage{', '', Buffer.from([0, 255, 254, 1, 2]), `{"tool_input":{"content":"${'a'.repeat(6 * 1024 * 1024)}"}}`]) {
      const r = run(input);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
      expect(r.stderr).toBe('');
    }
  });

  it('never exits 2, which Claude Code would read as "block the edit"', () => {
    const input = payload('Write', { file_path: '/repo/app.py', content: 'm = "gpt-4-turbo"\n' });
    for (const args of [['hook', '--bogus-flag'], ['hook', 'extra', '--json'], ['hook', '--fail-within', 'x']]) {
      const r = spawnSync(process.execPath, [cli, ...args], { input, env, encoding: 'utf8' });
      expect(r.status, args.join(' ')).toBe(0);
    }
    // An unwritable, unreadable cache directory is not a reason to fail either.
    const r = spawnSync(process.execPath, [cli, 'hook'], { input, env: { ...env, MODEL_GRAVEYARD_CACHE_DIR: '/dev/null/nope' }, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(context(r.stdout)).toContain('gpt-4-turbo');
  });

  it('answers well inside the hook timeout', () => {
    const started = performance.now();
    run(payload('Write', { file_path: '/repo/app.py', content: 'x = "gpt-4"\n'.repeat(2000) }));
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

describe('chooseHookCommand', () => {
  // Paths that do not exist on disk are returned as given (resolved), so these run anywhere.
  const project = join(tmpdir(), 'mg-choose-project');
  it('pins the version through npx when running from the npx cache', () => {
    const entry = join(tmpdir(), '.npm', '_npx', 'abc123', 'node_modules', 'model-graveyard', 'dist', 'cli.js');
    expect(chooseHookCommand(entry, 'project', project, '0.1.0')).toBe('npx -y model-graveyard@0.1.0 hook');
    expect(chooseHookCommand(entry, 'global', project, '0.1.0')).toBe('npx -y model-graveyard@0.1.0 hook');
  });
  it('recognises the Windows npx cache too', () => {
    expect(chooseHookCommand('C:\\Users\\me\\AppData\\Local\\npm-cache\\_npx\\9f\\node_modules\\model-graveyard\\dist\\cli.js', 'global', project, '0.1.0')).toBe(
      'npx -y model-graveyard@0.1.0 hook',
    );
  });
  it('uses $CLAUDE_PROJECT_DIR for a project dependency, so the settings file is portable', () => {
    const entry = join(project, 'node_modules', 'model-graveyard', 'dist', 'cli.js');
    expect(chooseHookCommand(entry, 'project', project, '0.1.0')).toBe('node "$CLAUDE_PROJECT_DIR/node_modules/model-graveyard/dist/cli.js" hook');
  });
  it('calls a global install or a local build directly with node', () => {
    const entry = join(tmpdir(), 'lib', 'node_modules', 'model-graveyard', 'dist', 'cli.js');
    expect(chooseHookCommand(entry, 'global', project, '0.1.0')).toBe(`node "${resolve(entry)}" hook`);
    expect(chooseHookCommand(cli, 'project', project, '0.1.0')).toBe(`node "${resolve(cli)}" hook`);
  });
  it('prefers the npx cache over a node_modules match', () => {
    const entry = join(project, 'node_modules', '.cache', '_npx', 'x', 'node_modules', 'model-graveyard', 'dist', 'cli.js');
    expect(chooseHookCommand(entry, 'project', project, '0.1.0')).toBe('npx -y model-graveyard@0.1.0 hook');
  });
  it('defaults to the pinned npx command for the fallback constant', () => {
    expect(HOOK_COMMAND).toMatch(/^npx -y model-graveyard@\d+\.\d+\.\d+ hook$/);
  });
});

describe('install-hook', () => {
  it('recognises every command form that chooseHookCommand writes', () => {
    const forms = [
      'npx -y model-graveyard@0.1.0 hook',
      'node "$CLAUDE_PROJECT_DIR/node_modules/model-graveyard/dist/cli.js" hook',
      'node "/usr/local/lib/node_modules/model-graveyard/dist/cli.js" hook',
      'node "C:\\Program Files\\nodejs\\node_modules\\model-graveyard\\dist\\cli.js" hook',
      'model-graveyard hook',
    ];
    for (const command of forms) {
      const file = join(tmp(), 'settings.json');
      writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command }] }] } }));
      expect(installHook(file, 'node "/elsewhere/cli.js" hook').status, command).toBe('already-installed');
    }
  });
  it('writes the command it is given, and does not match another tool\'s cli.js', () => {
    const file = join(tmp(), 'settings.json');
    const command = 'node "/abs/model-graveyard/dist/cli.js" hook';
    installHook(file, command);
    expect(JSON.parse(readFileSync(file, 'utf8')).hooks.PreToolUse[0].hooks[0].command).toBe(command);
    const other = join(tmp(), 'settings.json');
    writeFileSync(other, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'node /x/other-tool/cli.js hook' }] }] } }));
    expect(installHook(other, command).status).toBe('installed');
  });
  it('creates .claude/settings.json and is idempotent', () => {
    const file = join(tmp(), '.claude', 'settings.json');
    expect(installHook(file).status).toBe('installed');
    const first = readFileSync(file, 'utf8');
    const settings = JSON.parse(first);
    expect(settings.hooks.PreToolUse).toEqual([{ matcher: 'Write|Edit|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: HOOK_COMMAND, timeout: 10 }] }]);
    expect(installHook(file).status).toBe('already-installed');
    expect(readFileSync(file, 'utf8')).toBe(first);
  });

  it('keeps existing settings and hooks', () => {
    const file = join(tmp(), 'settings.json');
    const existing = {
      permissions: { allow: ['Bash(npm test)'] },
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }], Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] },
    };
    writeFileSync(file, JSON.stringify(existing));
    installHook(file);
    const after = JSON.parse(readFileSync(file, 'utf8'));
    expect(after.permissions).toEqual(existing.permissions);
    expect(after.hooks.Stop).toEqual(existing.hooks.Stop);
    expect(after.hooks.PreToolUse).toHaveLength(2);
    expect(after.hooks.PreToolUse[0]).toEqual(existing.hooks.PreToolUse[0]);
  });

  it('recognises a hook that was added by hand with a pinned version or a global install', () => {
    for (const command of ['npx -y model-graveyard@0.2.0 hook', 'model-graveyard hook', '/usr/local/bin/model-graveyard hook']) {
      const file = join(tmp(), 'settings.json');
      writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command }] }] } }));
      expect(installHook(file).status, command).toBe('already-installed');
    }
  });

  it('refuses to touch a settings file it cannot parse', () => {
    const file = join(tmp(), 'settings.json');
    for (const broken of ['{ "hooks": { // comment\n }', '[]', '"text"']) {
      writeFileSync(file, broken);
      expect(() => installHook(file)).toThrow(/left untouched[\s\S]*"PreToolUse"/);
      expect(readFileSync(file, 'utf8')).toBe(broken);
    }
  });

  it('copes with odd shapes under "hooks"', () => {
    const file = join(tmp(), 'settings.json');
    writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [null, 'x', { hooks: 'nope' }, { matcher: 'Bash' }] } }));
    expect(installHook(file).status).toBe('installed');
    expect(JSON.parse(readFileSync(file, 'utf8')).hooks.PreToolUse).toHaveLength(5);
    for (const odd of [{ hooks: 'text' }, { hooks: [] }, { hooks: { PreToolUse: { matcher: 'Write' } } }]) {
      writeFileSync(file, JSON.stringify(odd));
      expect(() => installHook(file)).toThrow('left untouched');
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(odd);
    }
  });

  it('writes to the project by default and to the user settings with --global', () => {
    const project = tmp();
    const home = tmp();
    const env = { ...process.env, CLAUDE_CONFIG_DIR: join(home, '.claude') };
    const local = spawnSync(process.execPath, [cli, 'install-hook'], { cwd: project, env, encoding: 'utf8' });
    expect(local.status).toBe(0);
    expect(local.stdout).toContain('Added the model-graveyard hook');
    expect(existsSync(join(project, '.claude', 'settings.json'))).toBe(true);
    expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(false);
    const global = spawnSync(process.execPath, [cli, 'install-hook', '--global'], { cwd: project, env, encoding: 'utf8' });
    expect(global.status).toBe(0);
    expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(true);

    mkdirSync(join(project, 'bad', '.claude'), { recursive: true });
    writeFileSync(join(project, 'bad', '.claude', 'settings.json'), '{oops');
    const bad = spawnSync(process.execPath, [cli, 'install-hook'], { cwd: join(project, 'bad'), env, encoding: 'utf8' });
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain('left untouched');
  });
});
