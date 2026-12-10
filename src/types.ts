/** One row of the upstream feed, limited to the fields this package reads. */
export interface RawEntry {
  provider: string;
  model_id: string;
  shutdown_date?: string | null;
  deprecation_date?: string | null;
  replacement_models?: string[] | null;
  url?: string | null;
  /** Upstream's free-text row. Only read to derive `replacement_note`; not kept. */
  deprecation_context?: string | null;
  /** What the provider wrote about the replacement when it is more than a list of IDs. */
  replacement_note?: string | null;
  /** Supplement only: why this row is a reading of the provider's page, not a row it lists as written. */
  inferred?: string | null;
}

export interface Entry {
  provider: string;
  /** Model ID as the provider writes it. */
  id: string;
  /** Lowercased ID used for lookups. */
  key: string;
  /** ISO date (YYYY-MM-DD), or null when the provider has not announced one. */
  shutdownDate: string | null;
  deprecationDate: string | null;
  replacements: string[];
  /**
   * The provider's wording for the replacement when it says more than the IDs, for
   * example "gpt-6.2-sol (reasoning.mode: pro) in the Responses API". Null for a plain swap.
   */
  replacementNote: string | null;
  /** The model the provider routes requests to instead of failing them, or null. */
  reroutedTo: string | null;
  url: string | null;
  source: 'feed' | 'supplement';
  /** See RawEntry.inferred. */
  inferred?: string;
}

export type FeedOrigin = 'live' | 'cache' | 'bundled';

/**
 * What happened to the live refresh on this load.
 * fresh: fetched just now. cached: a recent cache made a fetch unnecessary.
 * offline: skipped on request. timeout / failed: tried and fell back.
 * backoff: a refresh failed moments ago, so this run did not try again.
 */
export type RefreshOutcome = 'fresh' | 'cached' | 'offline' | 'timeout' | 'failed' | 'backoff';

export interface Feed {
  entries: Entry[];
  /** When the underlying data was fetched from upstream (ISO timestamp). */
  fetchedAt: string;
  origin: FeedOrigin;
  /** How the live refresh went. Absent on feeds built by hand with normalizeFeed. */
  refresh?: RefreshOutcome;
  /** Lowercased model ID to every entry with that ID (one per provider). */
  index: Map<string, Entry[]>;
}

/**
 * retired: the shutdown date has passed, calls fail.
 * retiring: a shutdown date is announced and still ahead.
 * deprecated: the provider marked it deprecated without a shutdown date.
 * rerouted: requests are (or, from the date, will be) answered by a newer model instead of failing.
 * not_listed: no deprecation on record. This does not prove the ID exists.
 */
export type Status = 'retired' | 'retiring' | 'deprecated' | 'rerouted' | 'not_listed';

export interface OtherListing {
  provider: string;
  modelId: string;
  status: Status;
  shutdownDate: string | null;
}

export interface CheckResult {
  /** The ID exactly as it was asked about. */
  id: string;
  status: Status;
  /**
   * exact: the ID is in the feed as written.
   * normalized: matched after stripping a routing prefix or suffix (models/, openai/, Bedrock, Vertex @date).
   * alias: an undated Anthropic alias resolved to its dated snapshot.
   */
  matched: 'exact' | 'normalized' | 'alias' | null;
  /** The feed's model ID that matched, or null. */
  modelId: string | null;
  provider: string | null;
  shutdownDate: string | null;
  /** Days from today to shutdown. Negative once retired. Null without a date. */
  daysUntilShutdown: number | null;
  /** Replacements the provider recommends, as published. */
  replacements: string[];
  /**
   * First recommended replacement that is not itself deprecated, found by following the chain.
   * Null when the provider gave no replacement.
   */
  currentReplacement: string | null;
  /** The provider's own wording when the replacement is not a plain ID swap. Null otherwise. */
  replacementNote: string | null;
  /** Status "rerouted": the model that answers requests sent to this ID. Null otherwise. */
  reroutedTo: string | null;
  url: string | null;
  /** Same ID listed under providers that were not selected (Azure and Google Vertex by default). */
  alsoListed: OtherListing[];
  /**
   * Set when the status is a reading of what the provider published rather than a row it
   * published for this exact ID, with the reason. For example "snapshot-of-retired-model":
   * "o1-mini-2024-09-12" is a snapshot of "o1-mini", which is shut down.
   */
  inferred?: string;
}

export interface CheckOptions {
  /** ISO date used as "today". Defaults to the current UTC date. */
  today?: string;
  /**
   * Providers to consider, for example ["openai", "azure"]. Use ["all"] for every provider.
   * Default: every provider except the resellers Azure and Google Vertex, whose IDs
   * collide with first-party IDs but retire on different dates.
   */
  providers?: string[];
}

export interface Finding {
  /** The matched text as written in the file. */
  text: string;
  line: number;
  column: number;
  result: CheckResult;
}

export interface FileFinding extends Finding {
  file: string;
}

export interface ScanOptions extends CheckOptions {
  /** File extensions to scan, without the dot. Replaces the default list. */
  extensions?: string[];
  /**
   * Source-code rules: an ID only counts when it starts a string literal (or follows
   * "=" or "/" inside one). scanPaths and scanFileText pick this per file; scanText
   * defaults to false, which also accepts bare IDs such as "model: gpt-4" in YAML.
   */
  strict?: boolean;
  /** Set to false to scan files that .gitignore excludes. Default true. */
  gitignore?: boolean;
}

export interface ScanReport {
  today: string;
  filesScanned: number;
  findings: FileFinding[];
}

export interface LoadFeedOptions {
  /** Skip the network and use the cache or the bundled snapshot. */
  offline?: boolean;
  /** Where the refreshed feed is cached. Default: $XDG_CACHE_HOME/model-graveyard or ~/.cache/model-graveyard. */
  cacheDir?: string;
  /** Reuse a cached feed younger than this. Default 12 hours. */
  maxAgeMs?: number;
  /** How long to wait for the live feed before falling back. Default 1500 ms. */
  timeoutMs?: number;
  /** After a failed refresh, skip the network for this long. Default 10 minutes. */
  retryAfterMs?: number;
  url?: string;
  fetch?: typeof globalThis.fetch;
}
