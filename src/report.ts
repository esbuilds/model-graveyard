import { platformOf } from './lookup';
import type { CheckResult, Feed, FileFinding, ScanReport, Status } from './types';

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
  locations: Array<{ file: string; line: number; column: number; text: string }>;
}

export interface Summary {
  filesScanned: number;
  retired: number;
  retiring: number;
  deprecated: number;
  rerouted: number;
  locations: number;
}

const ORDER: Record<string, number> = { retired: 0, retiring: 1, rerouted: 2, deprecated: 3 };

/** Collapses per-location findings into one group per model. */
export function groupFindings(findings: FileFinding[]): ModelGroup[] {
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
        locations: [],
      };
      groups.set(key, group);
    }
    group.locations.push({ file: f.file, line: f.line, column: f.column, text: f.text });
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

export function toJson(report: ScanReport, feed: Feed, failWithinDays: number | null = null) {
  const groups = groupFindings(report.findings);
  return {
    today: report.today,
    feed: { origin: feed.origin, refresh: feed.refresh ?? null, fetchedAt: feed.fetchedAt, models: feed.entries.length },
    summary: summarize(report, groups),
    failed: exitCode(groups, failWithinDays) === 1,
    models: groups,
  };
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
  lines.push(`${p.bold('model-graveyard')}  ${p.dim(`${plural(s.filesScanned, 'file')} scanned${took}`)}`);
  lines.push('');

  if (groups.length === 0) {
    lines.push(p.green('No retired or retiring model IDs found.'));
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
    lines.push(`  ${tint(mark)} ${p.bold(g.modelId.padEnd(idWidth))}  ${p.dim(g.provider.padEnd(providerWidth))}  ${tint(when)}`);
    lines.push(`      ${arrow}${g.currentReplacement ? p.green(describeReplacement(g)) : describeReplacement(g)}`);
    for (const loc of g.locations.slice(0, MAX_LOCATIONS)) {
      const written = loc.text.toLowerCase() === g.modelId.toLowerCase() ? '' : `  (written as ${loc.text})`;
      lines.push(p.dim(`      ${loc.file}:${loc.line}:${loc.column}${written}`));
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
  if (exitCode(groups, opts.failWithinDays ?? null) === 0) {
    const soon = groups.filter((g) => g.status === 'retiring' && g.daysUntilShutdown !== null && g.daysUntilShutdown <= WARN_WITHIN_DAYS).length;
    if (soon) {
      lines.push(p.yellow(`${plural(soon, 'model')} shut down within ${WARN_WITHIN_DAYS} days. Warning only, so the exit code is 0. Pass --fail-within ${WARN_WITHIN_DAYS} to fail on them.`));
    } else {
      lines.push(p.dim('Nothing has retired, so the exit code is 0.'));
    }
  }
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
  const inferred = result.inferred ? p.dim(` (inferred: ${INFERRED[result.inferred] ?? result.inferred})`) : '';
  return `${tint(mark)} ${p.bold(result.id)}${via}  ${p.dim(result.provider ?? '')}  ${describeDate(result.status, result.shutdownDate, result.daysUntilShutdown, result.reroutedTo)}, ${describeReplacement(result)}${inferred}`;
}

const PLATFORM_NAMES: Record<string, string> = { awsbedrock: 'AWS Bedrock', azure: 'Azure', googlevertex: 'Google Vertex' };

/** Plain wording for CheckResult.inferred reasons. */
export const INFERRED: Record<string, string> = {
  'snapshot-of-retired-model': 'a dated snapshot of a model that is shut down',
  'alias-of-retired-model': 'an old alias of a model that is shut down',
  'all-snapshots-listed': 'the provider lists every snapshot of this model for shutdown, so the undated ID has nothing left to point to',
};
