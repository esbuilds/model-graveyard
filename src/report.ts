import { platformOf } from './lookup';
import { relativeTo, type Waiver, type WaiverMark, type WaivedFinding } from './config';
import type { CheckResult, Feed, FileFinding, ScanReport, Status } from './types';

export interface Location {
  file: string;
  line: number;
  column: number;
  text: string;
  /** Set when a waiver in the config file covers this location. */
  waived?: WaiverMark;
}

export interface ModelGroup {
  modelId: string;
  provider: string;
  status: Exclude<Status, 'not_listed'>;
  shutdownDate: string | null;
  daysUntilShutdown: number | null;
  replacements: string[];
  currentReplacement: string | null;
  reroutedTo: string | null;
  url: string | null;
  /** Why the status was inferred rather than published by the provider, or null. */
  inferred: string | null;
  locations: Location[];
}

export interface Summary {
  filesScanned: number;
  retired: number;
  retiring: number;
  deprecated: number;
  rerouted: number;
  locations: number;
  /** Locations covered by a waiver that is still in force. */
  waived: number;
}

const ORDER: Record<string, number> = { retired: 0, retiring: 1, rerouted: 2, deprecated: 3 };

/**
 * The reason a status was inferred, when the data says so. Read defensively:
 * older data and hand-built results don't carry the field.
 */
export function inferredOf(result: object): string | null {
  const value = (result as { inferred?: unknown }).inferred;
  if (typeof value === 'string' && value in INFERRED) return INFERRED[value]!;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Collapses per-location findings into one group per model. */
export function groupFindings(findings: Array<FileFinding & { waived?: WaiverMark }>): ModelGroup[] {
  const groups = new Map<string, ModelGroup>();
  for (const f of findings) {
    const r = f.result;
    if (r.status === 'not_listed' || !r.modelId || !r.provider) continue;
    const key = `${r.provider}\u0000${r.modelId}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        modelId: r.modelId,
        provider: r.provider,
        status: r.status,
        shutdownDate: r.shutdownDate,
        daysUntilShutdown: r.daysUntilShutdown,
        replacements: r.replacements,
        currentReplacement: r.currentReplacement,
        reroutedTo: r.reroutedTo,
        url: r.url,
        inferred: inferredOf(r),
        locations: [],
      };
      groups.set(key, group);
    }
    const loc: Location = { file: f.file, line: f.line, column: f.column, text: f.text };
    if (f.waived) loc.waived = f.waived;
    group.locations.push(loc);
  }
  return [...groups.values()].sort(
    (a, b) =>
      ORDER[a.status]! - ORDER[b.status]! ||
      (a.shutdownDate ?? '9999').localeCompare(b.shutdownDate ?? '9999') ||
      a.modelId.localeCompare(b.modelId),
  );
}

export function summarize(report: ScanReport, groups: ModelGroup[]): Summary {
  const count = (s: Status) => groups.filter((g) => g.status === s).length;
  return {
    filesScanned: report.filesScanned,
    retired: count('retired'),
    retiring: count('retiring'),
    deprecated: count('deprecated'),
    rerouted: count('rerouted'),
    locations: groups.reduce((n, g) => n + g.locations.length, 0),
    waived: groups.reduce((n, g) => n + g.locations.filter((l) => l.waived).length, 0),
  };
}

/** Models that shut down within this many days get a warning in the report. */
export const WARN_WITHIN_DAYS = 30;

/**
 * 1 when something is already retired. With `failWithinDays` set (the opt-in
 * `--fail-within` flag), also 1 when a model shuts down within that many days.
 * Everything else is reported but exits 0.
 */
export function exitCode(results: Array<Pick<CheckResult, 'status' | 'daysUntilShutdown'>>, failWithinDays: number | null = null): 0 | 1 {
  for (const r of results) {
    if (r.status === 'retired') return 1;
    if (failWithinDays !== null && r.status === 'retiring' && r.daysUntilShutdown !== null && r.daysUntilShutdown <= failWithinDays) return 1;
  }
  return 0;
}

/** Whether one finding fails the run on its own: retired, or retiring within --fail-within days. */
export function failsRun(r: Pick<CheckResult, 'status' | 'daysUntilShutdown'>, failWithinDays: number | null): boolean {
  return exitCode([r], failWithinDays) === 1;
}

/** The scan's exit code. Findings under a waiver that is still in force don't count. */
export function scanExitCode(findings: WaivedFinding[], failWithinDays: number | null = null): 0 | 1 {
  return exitCode(findings.filter((f) => !f.waived).map((f) => f.result), failWithinDays);
}

/** Extra context for a scan report: what the config file and --changed did. */
export interface ReportContext {
  /** Waivers whose date has passed. */
  expiredWaivers?: Waiver[];
  /** Set by --changed: the ref whose merge-base the scan compared against. */
  changedSince?: string;
}

export function toJson(report: ScanReport, feed: Feed, failWithinDays: number | null = null, context: ReportContext = {}) {
  const groups = groupFindings(report.findings);
  return {
    today: report.today,
    feed: { origin: feed.origin, refresh: feed.refresh ?? null, fetchedAt: feed.fetchedAt, models: feed.entries.length },
    summary: summarize(report, groups),
    failed: scanExitCode(report.findings, failWithinDays) === 1,
    changedSince: context.changedSince ?? null,
    expiredWaivers: context.expiredWaivers ?? [],
    models: groups,
  };
}

/** One line for an expired waiver. */
export function expiredLine(w: Waiver): string {
  return `Waiver for ${w.model} expired on ${w.expires} (${w.reason}). Its findings count again.`;
}

interface Paint {
  red(s: string): string;
  yellow(s: string): string;
  green(s: string): string;
  dim(s: string): string;
  bold(s: string): string;
}

function painter(color: boolean): Paint {
  const wrap = (code: number) => (s: string) => (color ? `\u001b[${code}m${s}\u001b[0m` : s);
  return { red: wrap(31), yellow: wrap(33), green: wrap(32), dim: wrap(2), bold: wrap(1) };
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

export function describeDate(status: Status, shutdownDate: string | null, days: number | null, reroutedTo: string | null = null): string {
  if (status === 'rerouted' && reroutedTo) {
    if (!shutdownDate || days === null) return `rerouted to ${reroutedTo}`;
    return days <= 0 ? `rerouted to ${reroutedTo} since ${shutdownDate}` : `reroutes to ${reroutedTo} on ${shutdownDate} (in ${plural(days, 'day')})`;
  }
  if (!shutdownDate || days === null) return 'deprecated, no shutdown date yet';
  if (status === 'retired') return days === 0 ? `shut down ${shutdownDate} (today)` : `shut down ${shutdownDate} (${plural(-days, 'day')} ago)`;
  return `shuts down ${shutdownDate} (in ${plural(days, 'day')})`;
}

export function describeReplacement(r: Pick<CheckResult, 'replacements' | 'currentReplacement'>): string {
  if (!r.currentReplacement) return 'no replacement listed';
  const first = r.replacements[0];
  if (first && first.toLowerCase() !== r.currentReplacement.toLowerCase()) {
    return `use ${r.currentReplacement} (the listed replacement ${first} is retired too)`;
  }
  return r.replacements.length > 1 ? `use ${r.replacements.join(' or ')}` : `use ${r.currentReplacement}`;
}

const DAY_MS = 86_400_000;

/** One line that says which data was used and why, for example "bundled snapshot from 2026-12-05 (offline)". */
export function feedLine(feed: Feed, now: number = Date.now()): string {
  const where = feed.origin === 'live' ? 'live feed' : feed.origin === 'cache' ? 'cached feed' : 'bundled snapshot';
  const why =
    feed.refresh === 'offline'
      ? ' (offline)'
      : feed.refresh === 'timeout'
        ? ' (live refresh timed out)'
        : feed.refresh === 'failed'
          ? ' (live refresh failed)'
          : feed.refresh === 'backoff'
            ? ' (live refresh failed a few minutes ago, not retried)'
            : '';
  const age = Math.floor((now - Date.parse(feed.fetchedAt)) / DAY_MS);
  const stale = age > 30 ? `, ${age} days old, run online to refresh` : '';
  return `${where} from ${feed.fetchedAt.slice(0, 10)}${why}, ${feed.entries.length} models tracked${stale}`;
}

const HEADINGS: Record<string, [string, string]> = {
  retired: ['RETIRED', 'requests to these fail today'],
  retiring: ['RETIRING', 'shutdown date announced'],
  rerouted: ['REROUTED', 'requests still work, but a newer model answers them'],
  deprecated: ['DEPRECATED', 'no shutdown date yet'],
};
const MAX_LOCATIONS = 8;
const MAX_ID_WIDTH = 44;

export interface PrettyOptions {
  color?: boolean;
  /** Set by --fail-within. Null (the default) means only retired models fail. */
  failWithinDays?: number | null;
  /** Scan time, shown in the header when given. */
  elapsedMs?: number;
  /** "Now" for the data-age note. Defaults to the current time. */
  now?: number;
  /** Waivers whose date has passed, from the config file. */
  expiredWaivers?: Waiver[];
  /** Set by --changed: the ref whose merge-base the scan compared against. */
  changedSince?: string;
}

/**
 * The terminal report. With `color` it uses ANSI colors and a few typographic
 * marks; without it the same layout is plain ASCII, for logs, pipes and NO_COLOR.
 */
export function formatPretty(report: ScanReport, feed: Feed, opts: PrettyOptions): string {
  const fancy = opts.color ?? false;
  const p = painter(fancy);
  const groups = groupFindings(report.findings);
  const s = summarize(report, groups);
  // Too fast to be worth a number on small projects.
  const took = opts.elapsedMs === undefined || opts.elapsedMs < 100 ? '' : ` in ${(opts.elapsedMs / 1000).toFixed(1)}s`;
  const data = `Data: ${feedLine(feed, opts.now)}`;
  const lines: string[] = [];
  const scope = opts.changedSince ? `, only lines changed since ${opts.changedSince}` : '';
  lines.push(`${p.bold('model-graveyard')}  ${p.dim(`${plural(s.filesScanned, 'file')} scanned${took}${scope}`)}`);
  lines.push('');
  const expired = (opts.expiredWaivers ?? []).map((w) => p.yellow(expiredLine(w)));

  if (groups.length === 0) {
    lines.push(p.green(opts.changedSince ? 'No retired or retiring model IDs on changed lines.' : 'No retired or retiring model IDs found.'));
    lines.push(...expired);
    lines.push(p.dim(data));
    return lines.join('\n') + '\n';
  }

  const idWidth = Math.min(MAX_ID_WIDTH, Math.max(...groups.map((g) => g.modelId.length)));
  const providerWidth = Math.max(...groups.map((g) => g.provider.length));
  const arrow = fancy ? '→ ' : '';
  let current = '';
  for (const g of groups) {
    const tint = g.status === 'retired' ? p.red : p.yellow;
    if (g.status !== current) {
      if (current) lines.push('');
      current = g.status;
      const [title, hint] = HEADINGS[g.status]!;
      lines.push(`${tint(p.bold(title))}  ${p.dim(hint)}`);
    }
    const mark = g.status === 'retired' ? (fancy ? '†' : 'x') : '!';
    const when = describeDate(g.status, g.shutdownDate, g.daysUntilShutdown, g.reroutedTo);
    const inferred = g.inferred ? p.dim(`  (inferred: ${g.inferred})`) : '';
    lines.push(`  ${tint(mark)} ${p.bold(g.modelId.padEnd(idWidth))}  ${p.dim(g.provider.padEnd(providerWidth))}  ${tint(when)}${inferred}`);
    lines.push(`      ${arrow}${g.currentReplacement ? p.green(describeReplacement(g)) : describeReplacement(g)}`);
    for (const loc of g.locations.slice(0, MAX_LOCATIONS)) {
      const written = loc.text.toLowerCase() === g.modelId.toLowerCase() ? '' : `  (written as ${loc.text})`;
      const waived = loc.waived ? `  waived until ${loc.waived.expires}: ${loc.waived.reason}` : '';
      lines.push(p.dim(`      ${loc.file}:${loc.line}:${loc.column}${written}${waived}`));
    }
    if (g.locations.length > MAX_LOCATIONS) lines.push(p.dim(`      and ${g.locations.length - MAX_LOCATIONS} more`));
  }

  lines.push('');
  const parts: string[] = [];
  if (s.retired) parts.push(p.red(p.bold(plural(s.retired, 'dead model'))));
  if (s.retiring) parts.push(p.yellow(`${s.retiring} with a shutdown date`));
  if (s.rerouted) parts.push(p.yellow(`${s.rerouted} rerouted to a newer model`));
  if (s.deprecated) parts.push(p.yellow(`${s.deprecated} deprecated`));
  const files = new Set(report.findings.map((f) => f.file)).size;
  lines.push(`Your code calls ${parts.join(', ')} (${plural(s.locations, 'reference')} in ${plural(files, 'file')}).`);
  if (s.waived) lines.push(p.dim(`${plural(s.waived, 'reference')} ${s.waived === 1 ? 'is' : 'are'} waived in the config file and ${s.waived === 1 ? "doesn't" : "don't"} affect the exit code.`));
  if (scanExitCode(report.findings, opts.failWithinDays ?? null) === 0) {
    const soon = groups.filter((g) => g.status === 'retiring' && g.daysUntilShutdown !== null && g.daysUntilShutdown <= WARN_WITHIN_DAYS && g.locations.some((l) => !l.waived)).length;
    if (soon) {
      lines.push(p.yellow(`${plural(soon, 'model')} shut down within ${WARN_WITHIN_DAYS} days. Warning only, so the exit code is 0. Pass --fail-within ${WARN_WITHIN_DAYS} to fail on them.`));
    } else if (s.retired) {
      lines.push(p.dim('Every retired reference is waived, so the exit code is 0.'));
    } else {
      lines.push(p.dim('Nothing has retired, so the exit code is 0.'));
    }
  }
  lines.push(...expired);
  lines.push(p.dim(data));
  return lines.join('\n') + '\n';
}

export function formatCheck(result: CheckResult, color = false): string {
  const p = painter(color);
  if (result.status === 'not_listed') {
    const listings = result.alsoListed.map((o) => `${o.provider} (${o.shutdownDate ?? 'no date'})`).join(', ');
    const platform = platformOf(result.id);
    const also = !result.alsoListed.length
      ? ''
      : platform
        ? ` ${PLATFORM_NAMES[platform]} has no listing for it. Listed under ${listings}, but ${PLATFORM_NAMES[platform]} retires models on its own dates.`
        : ` Listed under ${listings}; pass --provider to include it.`;
    return `${p.green('ok')} ${p.bold(result.id)}  no deprecation on record. This does not confirm the ID exists.${also}`;
  }
  const tint = result.status === 'retired' ? p.red : p.yellow;
  const mark = result.status === 'retired' ? 'x' : '!';
  const via = result.modelId && result.modelId.toLowerCase() !== result.id.toLowerCase() ? ` (matched ${result.modelId})` : '';
  const inferred = inferredOf(result);
  return `${tint(mark)} ${p.bold(result.id)}${via}  ${p.dim(result.provider ?? '')}  ${describeDate(result.status, result.shutdownDate, result.daysUntilShutdown, result.reroutedTo)}${inferred ? ` (inferred: ${inferred})` : ''}, ${describeReplacement(result)}`;
}

// ---- CI output -------------------------------------------------------------

function sentence(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * One finding in words, for annotations and SARIF: model, provider, date,
 * replacement, then why the status was inferred and any waiver.
 */
export function findingMessage(g: ModelGroup, loc?: Location): string {
  const parts = [`${g.modelId} (${g.provider}) ${describeDate(g.status, g.shutdownDate, g.daysUntilShutdown, g.reroutedTo)}.`];
  if (g.inferred) parts.push(`Inferred: ${g.inferred}.`);
  parts.push(`${sentence(describeReplacement(g))}.`);
  if (loc && loc.text.toLowerCase() !== g.modelId.toLowerCase()) parts.push(`Written as ${loc.text}.`);
  if (loc?.waived) parts.push(`Waived until ${loc.waived.expires}: ${loc.waived.reason}.`);
  if (g.url) parts.push(`Source: ${g.url}`);
  return parts.join(' ');
}

export type AnnotationLevel = 'error' | 'warning' | 'notice';

/**
 * error: the finding fails the run (retired, or retiring within --fail-within days).
 * warning: any other model with a shutdown date. notice: deprecated, rerouted, or waived.
 */
export function annotationLevel(g: ModelGroup, loc: Location, failWithinDays: number | null): AnnotationLevel {
  if (loc.waived) return 'notice';
  if (failsRun(g, failWithinDays)) return 'error';
  return g.status === 'retiring' ? 'warning' : 'notice';
}

const TITLES: Record<string, string> = {
  retired: 'Retired model',
  retiring: 'Model shutting down',
  rerouted: 'Rerouted model',
  deprecated: 'Deprecated model',
};

/** Escapes the message of a GitHub workflow command. */
export function escapeData(s: string): string {
  return s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

/** Escapes a property value (file, title) of a GitHub workflow command. */
export function escapeProperty(s: string): string {
  return escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

function command(level: AnnotationLevel, props: Array<[string, string | number]>, message: string): string {
  return `::${level} ${props.map(([k, v]) => `${k}=${escapeProperty(String(v))}`).join(',')}::${escapeData(message)}`;
}

export interface GithubOptions extends ReportContext {
  failWithinDays?: number | null;
  /** Directory annotation paths are relative to. Default: $GITHUB_WORKSPACE, else the working directory. */
  root?: string;
  /** Config file the waivers came from, so an expired-waiver annotation can point at it. */
  configFile?: string | null;
}

function rootOf(opts: GithubOptions): string {
  return opts.root ?? process.env.GITHUB_WORKSPACE ?? process.cwd();
}

/**
 * GitHub workflow commands, one per location: ::error, ::warning or ::notice with
 * file, line, col and title. Most severe first, since GitHub shows a limited
 * number of annotations per step.
 */
export function formatAnnotations(report: ScanReport, opts: GithubOptions = {}): string {
  const root = rootOf(opts);
  const failWithin = opts.failWithinDays ?? null;
  const rank: Record<AnnotationLevel, number> = { error: 0, warning: 1, notice: 2 };
  const items: Array<{ level: AnnotationLevel; line: string }> = [];
  for (const g of groupFindings(report.findings)) {
    for (const loc of g.locations) {
      const level = annotationLevel(g, loc, failWithin);
      const title = `${TITLES[g.status]}: ${g.modelId}${loc.waived ? ' (waived)' : ''}`;
      const props: Array<[string, string | number]> = [
        ['file', relativeTo(root, loc.file)],
        ['line', loc.line],
        ['col', loc.column],
        ['endColumn', loc.column + loc.text.length],
        ['title', title],
      ];
      items.push({ level, line: command(level, props, findingMessage(g, loc)) });
    }
  }
  items.sort((a, b) => rank[a.level] - rank[b.level]);
  for (const w of opts.expiredWaivers ?? []) {
    const props: Array<[string, string]> = opts.configFile ? [['file', relativeTo(root, opts.configFile)]] : [];
    props.push(['title', 'Waiver expired']);
    items.push({ level: 'warning', line: command('warning', props, expiredLine(w)) });
  }
  return items.map((i) => i.line + '\n').join('');
}

/** The `--format github` output: annotations, then a short plain summary for the log. */
export function formatGithub(report: ScanReport, feed: Feed, opts: GithubOptions = {}): string {
  const groups = groupFindings(report.findings);
  const s = summarize(report, groups);
  const code = scanExitCode(report.findings, opts.failWithinDays ?? null);
  const scope = opts.changedSince ? ` on lines changed since ${opts.changedSince}` : '';
  const counts = `${s.retired} retired, ${s.retiring} retiring, ${s.deprecated + s.rerouted} deprecated or rerouted`;
  const waived = s.waived ? `, ${s.waived} waived` : '';
  const head = groups.length
    ? `model-graveyard: ${counts} (${plural(s.locations, 'reference')}${waived})${scope}. Exit code ${code}.`
    : `model-graveyard: no retired or retiring model IDs${scope} in ${plural(s.filesScanned, 'file')}.`;
  return formatAnnotations(report, opts) + `${head}\nData: ${feedLine(feed)}\n`;
}

function cell(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

const MAX_SUMMARY_ROWS = 100;

/** Markdown for $GITHUB_STEP_SUMMARY: one table row per model. */
export function formatStepSummary(report: ScanReport, feed: Feed, opts: GithubOptions = {}): string {
  const root = rootOf(opts);
  const groups = groupFindings(report.findings);
  const code = scanExitCode(report.findings, opts.failWithinDays ?? null);
  const out: string[] = ['### model-graveyard', ''];
  if (opts.changedSince) out.push(`Only lines changed since \`${opts.changedSince}\` were checked.`, '');
  if (groups.length === 0) {
    out.push('No retired or retiring model IDs found.');
  } else {
    out.push(code === 1 ? '**This fails the run.**' : 'Nothing here fails the run.', '');
    out.push('| Status | Model | Provider | When | Replacement | Where |', '| --- | --- | --- | --- | --- | --- |');
    for (const g of groups.slice(0, MAX_SUMMARY_ROWS)) {
      const allWaived = g.locations.every((l) => l.waived);
      const status = `${sentence(g.status)}${allWaived ? ' (waived)' : ''}${g.inferred ? ' (inferred)' : ''}`;
      const first = g.locations[0]!;
      const more = g.locations.length > 1 ? ` and ${g.locations.length - 1} more` : '';
      const where = `\`${relativeTo(root, first.file)}:${first.line}\`${more}`;
      const model = g.url ? `[\`${g.modelId}\`](${g.url})` : `\`${g.modelId}\``;
      const when = describeDate(g.status, g.shutdownDate, g.daysUntilShutdown, g.reroutedTo);
      out.push(`| ${cell(status)} | ${cell(model)} | ${cell(g.provider)} | ${cell(when)} | ${cell(describeReplacement(g))} | ${cell(where)} |`);
    }
    if (groups.length > MAX_SUMMARY_ROWS) out.push('', `And ${groups.length - MAX_SUMMARY_ROWS} more models. Run model-graveyard locally for the full list.`);
  }
  for (const w of opts.expiredWaivers ?? []) out.push('', expiredLine(w));
  out.push('', `Data: ${feedLine(feed)}`, '');
  return out.join('\n');
}

const PLATFORM_NAMES: Record<string, string> = {
  awsbedrock: 'AWS Bedrock',
  azure: 'Azure',
  googlevertex: 'Google Vertex',
  fireworksai: 'Fireworks AI',
  togetherai: 'Together AI',
  groq: 'Groq',
  deepinfra: 'DeepInfra',
};

/** Plain wording for CheckResult.inferred reasons. */
export const INFERRED: Record<string, string> = {
  'snapshot-of-retired-model': 'a dated snapshot of a model that is shut down',
  'alias-of-retired-model': 'an old alias of a model that is shut down',
  'all-snapshots-listed': 'the provider lists every snapshot of this model for shutdown, so the undated ID has nothing left to point to',
};
