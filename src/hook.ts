// Claude Code PreToolUse hook. Reads the hook payload on stdin and, when a Write
// or Edit is about to put a retired model ID into a file, hands Claude a note
// with the replacement. It never denies the tool call and never exits non-zero:
// a broken hook must not get in the agent's way.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import pkg from '../package.json';
import { loadFeed } from './feed';
import { describeDate, describeReplacement, groupFindings } from './report';
import { scanFileText } from './scan';
import type { Feed, FileFinding } from './types';

/**
 * Fallback command, used when nothing better is known. It runs through npx, so it
 * is slow on every edit (see the latency table in the README). Pinned to this
 * version so the hook keeps matching the code that wrote it.
 */
export const HOOK_COMMAND = `npx -y model-graveyard@${pkg.version} hook`;
const HOOK_MATCHER = 'Write|Edit|MultiEdit|NotebookEdit';
// Recognises every form chooseHookCommand can write: "model-graveyard hook", "model-graveyard@x hook",
// "npx -y model-graveyard@x hook", and "node \"…/cli.js\" hook".
const HOOK_PATTERN = /(model-graveyard(@\S+)?|model-graveyard[\\/]dist[\\/]cli\.js"?)\s+hook\b/;

/**
 * Picks the hook command for the CLI that is running `install-hook`.
 *
 * - Running from the npx cache: pin that version through npx, because npx is the
 *   only way the cached copy can be reached again.
 * - Project dependency (node_modules inside the project): call its entry point
 *   through $CLAUDE_PROJECT_DIR, which Claude Code sets, so the file is portable.
 * - Anything else (global install, local build): call the entry point directly
 *   with node. No npx resolution and no shim, so it is the fastest form.
 *
 * `runningFile` is process.argv[1]. Pure apart from the realpath lookups.
 */
export function chooseHookCommand(runningFile: string, scope: 'project' | 'global', projectDir: string, version: string = pkg.version): string {
  const entry = realpathOr(runningFile);
  if (/[\\/]_npx[\\/]/.test(entry)) return `npx -y model-graveyard@${version} hook`;
  if (scope === 'project') {
    const depDir = join(realpathOr(projectDir), 'node_modules', 'model-graveyard');
    if (entry === depDir || entry.startsWith(depDir + '/') || entry.startsWith(depDir + '\\')) {
      const relative = entry.slice(depDir.length).replace(/\\/g, '/');
      return `node "$CLAUDE_PROJECT_DIR/node_modules/model-graveyard${relative}" hook`;
    }
  }
  return `node "${entry}" hook`;
}

function realpathOr(path: string): string {
  try {
    return realpathSync(resolve(path));
  } catch {
    return resolve(path);
  }
}
const MAX_STDIN_BYTES = 5 * 1024 * 1024;

interface HookPayload {
  tool_name?: unknown;
  tool_input?: {
    file_path?: unknown;
    notebook_path?: unknown;
    content?: unknown;
    new_string?: unknown;
    new_source?: unknown;
    edits?: unknown;
  };
}

/** The text a Write, Edit, MultiEdit or NotebookEdit call is about to add. */
function incomingText(input: NonNullable<HookPayload['tool_input']>): string {
  const parts: string[] = [];
  for (const value of [input.content, input.new_string, input.new_source]) if (typeof value === 'string') parts.push(value);
  if (Array.isArray(input.edits)) {
    for (const edit of input.edits as Array<{ new_string?: unknown }>) if (typeof edit?.new_string === 'string') parts.push(edit.new_string);
  }
  return parts.join('\n');
}

/**
 * Builds the hook's stdout for one payload. Returns an empty string when there
 * is nothing to say, which Claude Code treats as "carry on".
 */
export function hookResponse(payloadJson: string, feed: Feed, today?: string): string {
  let payload: HookPayload;
  try {
    payload = JSON.parse(payloadJson) as HookPayload;
  } catch {
    return '';
  }
  const input = payload?.tool_input;
  if (!input || typeof input !== 'object') return '';
  const text = incomingText(input);
  if (!text) return '';
  const path = typeof input.file_path === 'string' ? input.file_path : typeof input.notebook_path === 'string' ? input.notebook_path : 'file';
  // A NotebookEdit carries one cell's source, not a whole .ipynb, so it is scanned as plain code.
  const scanAs = path.toLowerCase().endsWith('.ipynb') ? 'cell.py' : path;
  const findings: FileFinding[] = scanFileText(scanAs, text, feed, { today }).map((f) => ({ file: path, ...f }));
  // Deprecated without a date is too soft to interrupt an agent for.
  const groups = groupFindings(findings).filter((g) => g.status !== 'deprecated');
  if (groups.length === 0) return '';

  const lines = groups.slice(0, 10).map((g) => {
    const written = g.locations[0]!.text;
    const name = written.toLowerCase() === g.modelId.toLowerCase() ? g.modelId : `${written} (${g.modelId})`;
    return `- ${name}, ${g.provider}: ${describeDate(g.status, g.shutdownDate, g.daysUntilShutdown, g.reroutedTo)}; ${describeReplacement(g)}`;
  });
  const dead = groups.some((g) => g.status === 'retired');
  const additionalContext =
    `model-graveyard: this edit to ${path} writes ${dead ? 'a model ID that has been shut down' : 'a model ID with a shutdown date'}.\n` +
    `${lines.join('\n')}\n` +
    `Model names from training data are often retired. Unless the user asked for this exact ID, switch to the replacement. ` +
    `Data as of ${feed.fetchedAt.slice(0, 10)}. To keep an ID on purpose, add a "model-graveyard-ignore" comment on its line.`;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext } });
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += (chunk as Buffer).length;
    if (size > MAX_STDIN_BYTES) return '';
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Entry point for `model-graveyard hook`. Always resolves; the caller exits 0. */
export async function runHook(): Promise<void> {
  try {
    const payload = await readStdin();
    if (!payload.trim()) return;
    // Cache or bundled data only. A hook runs on every edit and must not wait on the network.
    const feed = await loadFeed({ offline: true });
    const out = hookResponse(payload, feed);
    if (out) process.stdout.write(out + '\n');
  } catch (error) {
    // Say nothing on stdout. The edit goes ahead as if the hook were not installed.
    if (process.env.MODEL_GRAVEYARD_DEBUG) process.stderr.write(`model-graveyard hook: ${String(error)}\n`);
  }
}

export interface InstallResult {
  file: string;
  status: 'installed' | 'already-installed';
}

interface HookEntry {
  matcher?: string;
  hooks?: Array<{ type?: string; command?: string; timeout?: number }>;
}

export function settingsPath(global: boolean, cwd: string = process.cwd()): string {
  if (!global) return join(cwd, '.claude', 'settings.json');
  return join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json');
}

export const HOOK_SNIPPET = JSON.stringify(
  { hooks: { PreToolUse: [{ matcher: HOOK_MATCHER, hooks: [{ type: 'command', command: HOOK_COMMAND, timeout: 10 }] }] } },
  null,
  2,
);

/**
 * Adds the hook to a Claude Code settings file, keeping everything already in
 * it. Throws with a message that includes the manual snippet when the file
 * exists but cannot be parsed, so nothing is overwritten on a guess.
 */
export function installHook(file: string, command: string = HOOK_COMMAND): InstallResult {
  let settings: Record<string, unknown> = {};
  if (existsSync(file)) {
    const raw = readFileSync(file, 'utf8');
    try {
      const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      settings = parsed as Record<string, unknown>;
    } catch {
      throw new Error(`${file} is not valid JSON, so it was left untouched. Fix it, or add this by hand:\n${HOOK_SNIPPET}`);
    }
  }
  const untouched = (what: string) => new Error(`${what} in ${file} has an unexpected shape, so the file was left untouched. Add this by hand:\n${HOOK_SNIPPET}`);
  if (settings.hooks !== undefined && (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks))) throw untouched('"hooks"');
  const hooks = (settings.hooks ?? {}) as Record<string, unknown>;
  if (hooks.PreToolUse !== undefined && !Array.isArray(hooks.PreToolUse)) throw untouched('"hooks.PreToolUse"');
  const pre = (hooks.PreToolUse ?? []) as HookEntry[];
  const present = pre.some(
    (entry) => Array.isArray(entry?.hooks) && entry.hooks.some((h) => typeof h?.command === 'string' && HOOK_PATTERN.test(h.command)),
  );
  if (present) return { file, status: 'already-installed' };
  pre.push({ matcher: HOOK_MATCHER, hooks: [{ type: 'command', command, timeout: 10 }] });
  hooks.PreToolUse = pre;
  settings.hooks = hooks;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
  return { file, status: 'installed' };
}
