import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import pkg from '../package.json';
import { ChangedError, changedLines, onChangedLine } from './changed';
import { applyWaivers, CONFIG_FILE, ConfigError, findConfig, findGitRoot, loadConfig, pathMatcher, relativeTo, type LoadedConfig } from './config';
import { loadFeed } from './feed';
import { checkModel, todayIso } from './lookup';
import { exitCode, expiredLine, feedLine, formatAnnotations, formatCheck, formatGithub, formatPretty, formatStepSummary, scanExitCode, toJson } from './report';
import { toSarif } from './sarif';
import { scanFiles } from './scan';
import type { FileFinding } from './types';

const HELP = `model-graveyard ${pkg.version}
Find retired and soon-to-retire LLM model IDs in your code.

Usage
  model-graveyard [paths...]        Scan files and directories (default: .)
  model-graveyard --fix [paths...]  Print a diff that replaces retired IDs with their replacement
                                    (add --write to change the files)
  model-graveyard check <id...>     Look up one or more model IDs
  model-graveyard mcp               Run the MCP server on stdio (tools: check_model, suggest_fix)
  model-graveyard install-hook      Add a Claude Code hook that warns the agent when
                                    it writes a retired model ID (--global for all projects)

Examples
  npx model-graveyard .
  npx model-graveyard src config --fail-within 90   (also fail on models shutting down in 90 days)
  npx model-graveyard check gpt-4-turbo claude-3-opus-20240229
  npx model-graveyard . --json > report.json
  npx model-graveyard . --format sarif > model-graveyard.sarif
  npx model-graveyard . --changed                   (only lines changed on this branch)
  npx model-graveyard --fix .                       (show the diff, change nothing)
  npx model-graveyard --fix --write .               (apply it)

Options
  --format <name>        text (default), json, sarif (SARIF 2.1.0 for code scanning), or
                         github (workflow-command annotations plus a one-line summary).
                         The exit code is the same for every format.
  --json                 Same as --format json
  --sarif-file <path>    Also write SARIF to this file, whatever --format prints
  --no-annotations       In GitHub Actions (GITHUB_ACTIONS=true) the text format also
                         prints annotations after the report and adds a table to the
                         job summary. This turns both off. --format github still prints
                         annotations, but no job summary.
  --changed [ref]        Only report findings on lines added or changed since the
                         merge-base with ref (default origin/HEAD, then origin/main,
                         then main). Uncommitted edits and untracked files count.
                         --changed=<ref> always reads the value as a ref.
  --config <path>        Read this config file instead of looking for .model-graveyard.json
  --no-config            Ignore any config file
  --fail-within <days>   Also exit 1 when a model shuts down within this many days.
                         Off by default: only already-retired models fail the run.
                         Models shutting down within 30 days are always listed as warnings.
  --fix                  Print a unified diff that swaps each retired ID for its listed
                         replacement. Writes nothing. The diff goes to stdout and the
                         summary to stderr, so "--fix | git apply" works.
                         Fixed: IDs set on a model field (model="...", "model": "...",
                         MODEL = "...", models = [...]) and values in config files.
                         Left for you: models with no replacement or several, Bedrock,
                         Vertex and gateway forms, keys, comparisons, docstrings.
  --write                With --fix: change the files instead of only printing the diff
  --fix-strings          With --fix: also fix IDs in other strings (list items, positional
                         arguments, return values). Some of those are labels or test
                         inputs, so read that diff line by line.
  --fix-within <days>    With --fix: also fix models that shut down within this many days.
                         Off by default: only already-retired models are fixed.
  --provider <list>      Comma-separated providers to check, or "all".
                         Default: everything except Azure and Google Vertex,
                         which reuse OpenAI and Anthropic IDs with other dates
  --ext <list>           Comma-separated file extensions to scan (replaces the default list)
  --no-gitignore         Also scan files that .gitignore excludes
  --offline              Skip the feed refresh and use the cache or bundled snapshot
  --today <YYYY-MM-DD>   Evaluate as of this date
  --no-color             Plain output (also: NO_COLOR=1, or any non-terminal output)
  -h, --help             Show this help
  -v, --version          Show the version

What gets scanned
  Source and config files. Skipped: node_modules, .git, build output, lockfiles,
  minified files, anything in .gitignore, and Markdown (add it with --ext).
  In notebooks only code cells count. A path that names a file is always scanned.
  Put "model-graveyard-ignore" in a comment on a line to skip that line.

Config file
  .model-graveyard.json in the working directory or a parent, up to the git root:
    { "ignore": ["tests/**"], "providers": ["openai"], "failWithin": 30,
      "waivers": [{ "model": "gpt-4-turbo", "paths": ["legacy/**"],
                    "reason": "migrating in JIRA-123", "expires": "2027-03-31" }] }
  Flags beat the file. A waived finding still prints but doesn't affect the exit
  code through its expires date. After that it counts again and a line says so.

Exit codes
  0  nothing retired or about to retire (waived findings don't count)
  1  at least one retired model, or (with --fail-within) one shutting down within that many days
  2  usage, config or runtime error
  With --fix: 0 when no retired model is left in the code, 1 when some were left for you

Data
  https://github.com/deprecations/deprecations-rss, refreshed at most every 12 hours
  (waits 1.5s at most). A snapshot ships in the package, so it works offline.
  The last line of the report says which data was used.
`;

const FORMATS = ['text', 'json', 'sarif', 'github'] as const;
type Format = (typeof FORMATS)[number];

/**
 * Pulls --changed out of argv, since its value is optional. "--changed=ref" is
 * always a ref. "--changed ref" takes the next word when it isn't a flag and
 * isn't an existing path, so "--changed src" still scans src.
 */
function takeChanged(argv: string[]): { argv: string[]; changed: { ref?: string } | null } {
  const rest: string[] = [];
  let changed: { ref?: string } | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      rest.push(...argv.slice(i));
      break;
    }
    if (arg.startsWith('--changed=')) {
      const ref = arg.slice('--changed='.length);
      if (!ref) throw new UsageError('--changed= needs a ref, for example --changed=origin/main');
      changed = { ref };
    } else if (arg === '--changed') {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-') && !existsSync(next)) {
        changed = { ref: next };
        i++;
      } else changed = {};
    } else rest.push(arg);
  }
  return { argv: rest, changed };
}

function list(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  const items = value.split(',').map((s) => s.trim()).filter(Boolean);
  return items.length ? items : undefined;
}

async function main(argv: string[]): Promise<number> {
  // The hook is handled before anything that can fail. Claude Code reads exit code 2
  // from a PreToolUse hook as "block this edit", so this path may only ever exit 0.
  if (argv[0] === 'hook') {
    try {
      const { runHook } = await import('./hook');
      await runHook();
    } catch {
      // Stay out of the agent's way.
    }
    return 0;
  }

  const taken = takeChanged(argv);
  const { values, positionals } = parseArgs({
    args: taken.argv,
    allowPositionals: true,
    options: {
      json: { type: 'boolean', default: false },
      format: { type: 'string' },
      'sarif-file': { type: 'string' },
      'no-annotations': { type: 'boolean', default: false },
      config: { type: 'string' },
      'no-config': { type: 'boolean', default: false },
      offline: { type: 'boolean', default: false },
      'no-color': { type: 'boolean', default: false },
      'no-gitignore': { type: 'boolean', default: false },
      global: { type: 'boolean', default: false },
      fix: { type: 'boolean', default: false },
      write: { type: 'boolean', default: false },
      'fix-within': { type: 'string' },
      'fix-strings': { type: 'boolean', default: false },
      'fail-within': { type: 'string' },
      provider: { type: 'string' },
      ext: { type: 'string' },
      today: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'v', default: false },
    },
  });

  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (values.version) {
    process.stdout.write(`${pkg.version}\n`);
    return 0;
  }

  const command = positionals[0];
  if (command === 'mcp') {
    const { runMcp } = await import('./mcp');
    await runMcp(pkg.version, { offline: values.offline });
    return 0; // stdin closed, the client is gone.
  }
  if (command === 'install-hook') {
    const { chooseHookCommand, installHook, settingsPath } = await import('./hook');
    const scope = values.global ? 'global' : 'project';
    const hookCommand = chooseHookCommand(process.argv[1] ?? '', scope, process.cwd());
    const { file, status } = installHook(settingsPath(values.global), hookCommand);
    const machineSpecific = scope === 'project' && /^node ".*"/.test(hookCommand) && !hookCommand.includes('$CLAUDE_PROJECT_DIR');
    process.stdout.write(
      status === 'installed'
        ? `Added the model-graveyard hook to ${file}\nCommand: ${hookCommand}\nClaude Code will now get a note when a Write or Edit contains a retired model ID. It never blocks the edit.\n` +
            (machineSpecific ? 'That command points at this machine. For a project that others work on, add model-graveyard as a dev dependency and run install-hook again.\n' : '') +
            'Restart Claude Code or open /hooks to load it.\n'
        : `The model-graveyard hook is already in ${file}\n`,
    );
    return 0;
  }

  if (values.json && values.format !== undefined && values.format !== 'json') throw new UsageError(`--json and --format ${values.format} disagree; pick one`);
  const format = (values.format ?? (values.json ? 'json' : 'text')) as Format;
  if (!FORMATS.includes(format)) throw new UsageError(`--format must be one of ${FORMATS.join(', ')}`);
  const json = format === 'json';
  const isScan = command !== 'check' && !values.fix;
  if (!isScan) {
    const what = command === 'check' ? 'check' : '--fix';
    if (format === 'sarif' || format === 'github') throw new UsageError(`--format ${format} works with scans, not ${what}. Use text or json`);
    if (values['sarif-file'] !== undefined) throw new UsageError(`--sarif-file works with scans, not ${what}`);
    if (taken.changed) throw new UsageError(`--changed works with scans, not ${what}`);
  }
  if (values.config !== undefined && values['no-config']) throw new UsageError('--config and --no-config disagree; pick one');

  // Flags beat the config file.
  let loaded: LoadedConfig | null = null;
  if (values.config !== undefined) loaded = loadConfig(values.config);
  else if (!values['no-config']) {
    const found = findConfig(process.cwd());
    if (found) loaded = loadConfig(found);
  }
  const config = loaded?.config ?? {};

  const failWithin = values['fail-within'] === undefined ? (config.failWithin ?? null) : Number(values['fail-within']);
  if (failWithin !== null && (!Number.isFinite(failWithin) || failWithin < 0)) throw new UsageError('--fail-within needs a number of days, 0 or more');
  if (values.today && !/^\d{4}-\d{2}-\d{2}$/.test(values.today)) throw new UsageError('--today needs a date like 2026-12-05');
  const today = values.today ?? todayIso();
  const providers = list(values.provider) ?? config.providers;
  // https://no-color.org and https://force-color.org: NO_COLOR wins, FORCE_COLOR turns color on in pipes and CI.
  const forced = Boolean(process.env.FORCE_COLOR) && process.env.FORCE_COLOR !== '0';
  const color = !values['no-color'] && format === 'text' && !process.env.NO_COLOR && (process.stdout.isTTY === true || forced);

  const feed = await loadFeed({ offline: values.offline });

  if (command === 'check') {
    const ids = positionals.slice(1);
    if (ids.length === 0) throw new UsageError('check needs at least one model ID, for example: model-graveyard check gpt-4-turbo');
    const results = ids.map((id) => checkModel(feed, id, { today, providers }));
    if (json) {
      const meta = { origin: feed.origin, refresh: feed.refresh ?? null, fetchedAt: feed.fetchedAt, models: feed.entries.length };
      process.stdout.write(JSON.stringify({ today, feed: meta, results }, null, 2) + '\n');
    } else {
      for (const r of results) process.stdout.write(formatCheck(r, color) + '\n');
      process.stdout.write(`\nData: ${feedLine(feed)}\n`);
    }
    return exitCode(results, failWithin);
  }

  const paths = positionals.length ? positionals : ['.'];
  const extensions = list(values.ext);
  const gitignore = !values['no-gitignore'];

  if (!values.fix && values.write) throw new UsageError('--write only works with --fix');
  if (!values.fix && values['fix-within'] !== undefined) throw new UsageError('--fix-within only works with --fix');
  if (!values.fix && values['fix-strings']) throw new UsageError('--fix-strings only works with --fix');
  if (values.fix) {
    const fixWithinDays = values['fix-within'] === undefined ? null : Number(values['fix-within']);
    if (fixWithinDays !== null && (values['fix-within']!.trim() === '' || !Number.isFinite(fixWithinDays) || fixWithinDays < 0)) {
      throw new UsageError('--fix-within needs a number of days, 0 or more');
    }
    const { colorDiff, fixExitCode, fixPaths, fixToJson, formatFix, writeFixes } = await import('./fix');
    const plan = fixPaths(paths, feed, { today, providers, extensions, gitignore, fixWithinDays, strings: values['fix-strings'] });
    const written = values.write ? writeFixes(plan) : undefined;
    if (json) {
      process.stdout.write(JSON.stringify(fixToJson(plan, feed, written), null, 2) + '\n');
    } else {
      // The diff alone goes to stdout so it can be piped or saved; the summary goes to stderr.
      process.stdout.write(color ? colorDiff(plan.diff) : plan.diff);
      const errColor = !values['no-color'] && !process.env.NO_COLOR && (process.stderr.isTTY === true || forced);
      process.stderr.write((plan.diff ? '\n' : '') + formatFix(plan, feed, { write: written, color: errColor }));
    }
    return fixExitCode(plan, written);
  }

  const changed = taken.changed ? changedLines(taken.changed.ref) : null;
  const onChanged = changed ? onChangedLine(changed) : null;
  const ignored = loaded && config.ignore?.length ? pathMatcher(config.ignore) : null;

  const started = performance.now();
  let filesScanned = 0;
  const found: FileFinding[] = [];
  for (const scanned of scanFiles(paths, feed, { today, providers, extensions, gitignore })) {
    // The config file names models in its waivers; those are not calls.
    if (basename(scanned.path) === CONFIG_FILE) continue;
    if (ignored && ignored(relativeTo(loaded!.dir, scanned.path))) continue;
    filesScanned++;
    for (const finding of scanned.findings) {
      if (onChanged && !onChanged(scanned.path, finding.line)) continue;
      found.push({ file: scanned.display, ...finding });
    }
  }
  const elapsedMs = performance.now() - started;
  const waivers = applyWaivers(found, config.waivers ?? [], today, loaded?.dir ?? process.cwd());
  const report = { today, filesScanned, findings: waivers.findings };
  const context = { expiredWaivers: waivers.expired, changedSince: changed?.base };
  const repoRoot = findGitRoot(process.cwd()) ?? process.cwd();
  const configFile = loaded?.file ?? null;
  const github = { ...context, failWithinDays: failWithin, configFile, root: process.env.GITHUB_WORKSPACE ?? repoRoot };
  const sarif = () => JSON.stringify(toSarif(report, feed, { ...context, failWithinDays: failWithin, version: pkg.version, root: repoRoot, configFile }), null, 2) + '\n';
  const inActions = process.env.GITHUB_ACTIONS === 'true' && !values['no-annotations'];

  if (format === 'json') process.stdout.write(JSON.stringify(toJson(report, feed, failWithin, context), null, 2) + '\n');
  else if (format === 'sarif') process.stdout.write(sarif());
  else if (format === 'github') process.stdout.write(formatGithub(report, feed, github));
  else {
    process.stdout.write(formatPretty(report, feed, { color, failWithinDays: failWithin, elapsedMs, ...context }));
    if (inActions) process.stdout.write(formatAnnotations(report, github));
  }
  // Machine formats keep stdout parseable, so an expired waiver is reported on stderr as well.
  if (format === 'json' || format === 'sarif') for (const w of waivers.expired) process.stderr.write(`model-graveyard: ${expiredLine(w)}\n`);
  if (values['sarif-file'] !== undefined) writeFileSync(values['sarif-file'], sarif());
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile && inActions && (format === 'text' || format === 'github')) {
    try {
      appendFileSync(summaryFile, formatStepSummary(report, feed, github));
    } catch {
      // The job summary is a nicety; never fail the run over it.
    }
  }
  return scanExitCode(report.findings, failWithin);
}

class UsageError extends Error {}

main(process.argv.slice(2)).then(
  (code) => {
    // Exit once stdout has flushed, so a slow or timed-out feed request can't hold the process open.
    process.stdout.write('', () => process.exit(code));
  },
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`model-graveyard: ${message}\n`);
    if (error instanceof ConfigError || error instanceof ChangedError) {
      // The message already says what to fix.
    } else if (error instanceof UsageError || (error as { code?: string })?.code?.startsWith?.('ERR_PARSE_ARGS')) {
      process.stderr.write('Run "model-graveyard --help" for usage.\n');
    }
    process.exitCode = 2;
  },
);
