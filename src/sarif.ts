import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { relativeTo } from './config';
import { expiredLine, failsRun, feedLine, findingMessage, groupFindings, type ReportContext } from './report';
import type { Feed, ScanReport, Status } from './types';

const INFO_URI = 'https://github.com/esbuilds/model-graveyard';

type Level = 'error' | 'warning' | 'note';

interface RuleSpec {
  id: string;
  name: string;
  level: Level;
  short: string;
  full: string;
}

/** One rule per status. The level is the rule's default; a result can raise it. */
export const RULES: Record<Exclude<Status, 'not_listed'>, RuleSpec> = {
  retired: {
    id: 'retired-model',
    name: 'RetiredModel',
    level: 'error',
    short: 'Retired LLM model ID',
    full: 'The provider has shut this model down. Requests that name it fail.',
  },
  retiring: {
    id: 'retiring-model',
    name: 'RetiringModel',
    level: 'warning',
    short: 'LLM model ID with a shutdown date',
    full: 'The provider has announced a date after which requests that name this model fail.',
  },
  deprecated: {
    id: 'deprecated-model',
    name: 'DeprecatedModel',
    level: 'note',
    short: 'Deprecated LLM model ID',
    full: 'The provider marked this model deprecated but has not announced a shutdown date.',
  },
  rerouted: {
    id: 'rerouted-model',
    name: 'ReroutedModel',
    level: 'note',
    short: 'Rerouted LLM model ID',
    full: 'Requests that name this model still succeed, but a newer model answers them.',
  },
};

const ORDER = ['retired', 'retiring', 'deprecated', 'rerouted'] as const;

export interface SarifOptions extends ReportContext {
  failWithinDays?: number | null;
  /** Tool version for the driver block. */
  version: string;
  /** Directory result URIs are relative to, normally the repository root. Default: the working directory. */
  root?: string;
  /** Config file the waivers came from, for the expired-waiver notifications. */
  configFile?: string | null;
}

function fingerprint(...parts: string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 32);
}

/**
 * A SARIF 2.1.0 log for code scanning. Results carry a relative URI, start line
 * and column; the message names model, provider, date and replacement, and
 * `properties.url` is the provider's notice. Waived findings are kept with an
 * external suppression, so a viewer can show them as accepted.
 */
export function toSarif(report: ScanReport, feed: Feed, opts: SarifOptions) {
  const root = opts.root ?? process.cwd();
  const failWithin = opts.failWithinDays ?? null;
  const groups = groupFindings(report.findings);
  const results = [];
  const seen = new Map<string, number>();
  for (const g of groups) {
    const rule = RULES[g.status];
    for (const loc of g.locations) {
      const uri = relativeTo(root, loc.file);
      // Stable across line moves: the file, the model and which occurrence in that file it is.
      const key = `${uri}\u0000${g.provider}\u0000${g.modelId}`;
      const nth = (seen.get(key) ?? 0) + 1;
      seen.set(key, nth);
      const level: Level = failsRun(g, failWithin) ? 'error' : rule.level;
      const message = findingMessage(g, loc);
      results.push({
        ruleId: rule.id,
        ruleIndex: ORDER.indexOf(g.status),
        level,
        message: { text: message },
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri, uriBaseId: '%SRCROOT%' },
              region: { startLine: loc.line, startColumn: loc.column, endColumn: loc.column + loc.text.length },
            },
          },
        ],
        partialFingerprints: { 'modelGraveyard/v1': fingerprint(uri, g.provider, g.modelId, String(nth)) },
        ...(loc.waived
          ? { suppressions: [{ kind: 'external', status: 'accepted', justification: `${loc.waived.reason} (waived until ${loc.waived.expires})` }] }
          : {}),
        properties: {
          modelId: g.modelId,
          provider: g.provider,
          status: g.status,
          shutdownDate: g.shutdownDate,
          replacement: g.currentReplacement,
          url: g.url,
          ...(g.inferred ? { inferred: g.inferred } : {}),
        },
      });
    }
  }

  const notifications = (opts.expiredWaivers ?? []).map((w) => ({
    level: 'warning',
    message: { text: expiredLine(w) },
    ...(opts.configFile
      ? { locations: [{ physicalLocation: { artifactLocation: { uri: relativeTo(root, opts.configFile), uriBaseId: '%SRCROOT%' } } }] }
      : {}),
  }));

  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'model-graveyard',
            version: opts.version,
            semanticVersion: opts.version,
            informationUri: INFO_URI,
            rules: ORDER.map((status) => {
              const r = RULES[status];
              return {
                id: r.id,
                name: r.name,
                shortDescription: { text: r.short },
                fullDescription: { text: r.full },
                helpUri: `${INFO_URI}#readme`,
                help: { text: `${r.full} Each result names the replacement the provider lists and links the provider's notice.` },
                defaultConfiguration: { level: r.level },
                properties: { tags: ['llm', 'deprecation', 'maintainability'] },
              };
            }),
          },
        },
        originalUriBaseIds: { '%SRCROOT%': { uri: pathToFileURL(root).href.replace(/\/?$/, '/') } },
        invocations: [{ executionSuccessful: true, toolExecutionNotifications: notifications }],
        results,
        properties: { today: report.today, data: feedLine(feed), changedSince: opts.changedSince ?? null },
      },
    ],
  };
}
