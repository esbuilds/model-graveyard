import { parseArgs } from 'node:util';
import pkg from '../package.json';
import { loadFeed } from './feed';
import { checkModel, todayIso } from './lookup';
import { exitCode, feedLine, formatCheck, formatPretty, groupFindings, toJson } from './report';
import { scanPaths } from './scan';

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
  npx model-graveyard --fix .                       (show the diff, change nothing)
  npx model-graveyard --fix --write .               (apply it)

Options
  --json                 Machine-readable output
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

Exit codes
  0  nothing retired or about to retire
  1  at least one retired model, or (with --fail-within) one shutting down within that many days
  2  usage or runtime error
  With --fix: 0 when no retired model is left in the code, 1 when some were left for you

Data
  https://github.com/deprecations/deprecations-rss, refreshed at most every 12 hours
  (waits 1.5s at most). A snapshot ships in the package, so it works offline.
  The last line of the report says which data was used.
`;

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

  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: 'boolean', default: false },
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

  const failWithin = values['fail-within'] === undefined ? null : Number(values['fail-within']);
  if (failWithin !== null && (!Number.isFinite(failWithin) || failWithin < 0)) throw new UsageError('--fail-within needs a number of days, 0 or more');
  if (values.today && !/^\d{4}-\d{2}-\d{2}$/.test(values.today)) throw new UsageError('--today needs a date like 2026-12-05');
  const today = values.today ?? todayIso();
  const providers = list(values.provider);
  // https://no-color.org and https://force-color.org: NO_COLOR wins, FORCE_COLOR turns color on in pipes and CI.
  const forced = Boolean(process.env.FORCE_COLOR) && process.env.FORCE_COLOR !== '0';
  const color = !values['no-color'] && !values.json && !process.env.NO_COLOR && (process.stdout.isTTY === true || forced);

  const feed = await loadFeed({ offline: values.offline });

  if (command === 'check') {
    const ids = positionals.slice(1);
    if (ids.length === 0) throw new UsageError('check needs at least one model ID, for example: model-graveyard check gpt-4-turbo');
    const results = ids.map((id) => checkModel(feed, id, { today, providers }));
    if (values.json) {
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
    if (values.json) {
      process.stdout.write(JSON.stringify(fixToJson(plan, feed, written), null, 2) + '\n');
    } else {
      // The diff alone goes to stdout so it can be piped or saved; the summary goes to stderr.
      process.stdout.write(color ? colorDiff(plan.diff) : plan.diff);
      const errColor = !values['no-color'] && !process.env.NO_COLOR && (process.stderr.isTTY === true || forced);
      process.stderr.write((plan.diff ? '\n' : '') + formatFix(plan, feed, { write: written, color: errColor }));
    }
    return fixExitCode(plan, written);
  }

  const started = performance.now();
  const report = scanPaths(paths, feed, { today, providers, extensions, gitignore });
  const elapsedMs = performance.now() - started;
  if (values.json) {
    process.stdout.write(JSON.stringify(toJson(report, feed, failWithin), null, 2) + '\n');
  } else {
    process.stdout.write(formatPretty(report, feed, { color, failWithinDays: failWithin, elapsedMs }));
  }
  return exitCode(groupFindings(report.findings), failWithin);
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
    if (error instanceof UsageError || (error as { code?: string })?.code?.startsWith?.('ERR_PARSE_ARGS')) {
      process.stderr.write('Run "model-graveyard --help" for usage.\n');
    }
    process.exitCode = 2;
  },
);
