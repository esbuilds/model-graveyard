import type { CheckOptions, CheckResult, Entry, Feed, OtherListing, Status } from './types';

/**
 * Resellers whose model IDs overlap with first-party IDs (Azure lists "gpt-5",
 * Vertex lists "claude-3-haiku") but which retire on their own schedule.
 * Excluded unless asked for, so an OpenAI user is not shown Azure dates.
 */
const RESELLERS = new Set(['azure', 'googlevertex', 'awsbedrock']);
/**
 * Hosts that serve other labs' open-weight models under their own IDs and
 * retire them on their own schedule. Groq dropping "deepseek-r1-distill-llama-70b"
 * says nothing about "deepseek-ai/DeepSeek-R1-Distill-Llama-70B" on another host,
 * so these only match as written, or behind the host's own prefix ("groq/...").
 */
const HOSTS = new Set(['groq', 'fireworksai', 'togetherai', 'together', 'deepinfra', 'cerebras', 'perplexity', 'openrouter']);
const PREFIX_ONLY_HOSTS = new Set(['togetherai']);
const PROVIDER_ALIASES: Record<string, string> = {
  together: 'togetherai',
  togetherai: 'togetherai',
  vertex: 'googlevertex',
  vertexai: 'googlevertex',
  bedrock: 'awsbedrock',
  amazonbedrock: 'awsbedrock',
  fireworks: 'fireworksai',
  gemini: 'google',
  claude: 'anthropic',
  grok: 'xai',
};

export function providerSlug(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return PROVIDER_ALIASES[slug] ?? slug;
}

function providerFilter(providers: string[] | undefined): (entry: Entry) => boolean {
  if (!providers || providers.length === 0) return (e) => !RESELLERS.has(providerSlug(e.provider));
  const wanted = new Set(providers.map(providerSlug));
  if (wanted.has('all')) return () => true;
  return (e) => wanted.has(providerSlug(e.provider));
}

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

function statusOf(entry: Entry, today: string): Status {
  if (entry.reroutedTo) return 'rerouted';
  if (!entry.shutdownDate) return 'deprecated';
  return entry.shutdownDate <= today ? 'retired' : 'retiring';
}

const OPENROUTER_SUFFIX = /:(beta|free|thinking|online|nitro|floor|extended|exacto)$/;
const BEDROCK_REGION =/^(us|eu|apac|au|jp|global|us-gov)\./;
const BEDROCK_VENDOR = /^(anthropic|cohere|meta|mistral|amazon|ai21|openai|deepseek)\./;

/**
 * Spellings of the same model that different SDKs and gateways use, most
 * specific first. All lowercase.
 */
export function idVariants(rawId: string): string[] {
  const out: string[] = [];
  const push = (v: string) => {
    if (v.length > 1 && !out.includes(v)) out.push(v);
  };
  const base = rawId.trim().toLowerCase();
  push(base);

  // Gateway paths: "models/gemini-2.0-flash", "openai/gpt-4", "openrouter/anthropic/claude-2.1".
  const paths = [base];
  let rest = base;
  while (rest.includes('/')) {
    rest = rest.slice(rest.indexOf('/') + 1);
    paths.push(rest);
  }
  // OpenRouter variant suffixes: "anthropic/claude-3.5-sonnet:beta", "meta-llama/llama-3-8b-instruct:free".
  for (const p of [...paths]) {
    const plain = p.replace(OPENROUTER_SUFFIX, '');
    if (plain !== p) paths.push(plain);
  }
  // Fine-tunes and tags: "ft:gpt-3.5-turbo-0125:org::id".
  if (base.includes(':')) for (const part of base.split(':')) if (part.length > 2) paths.push(part);

  for (const p of paths) {
    push(p);
    // Bedrock lists IDs without the cross-region prefix: "anthropic.claude-3-haiku-20240307-v1:0".
    const unregioned = p.replace(BEDROCK_REGION, '').replace('%3a', ':');
    push(unregioned);
    // In a URL the scanner stops at "%3A0", leaving "...-v1". Bedrock's own ID is almost always ":0".
    if (BEDROCK_VENDOR.test(unregioned) && /-v\d+$/.test(unregioned)) push(`${unregioned}:0`);
    // Bedrock: "us.anthropic.claude-3-haiku-20240307-v1:0" (the colon is %3A inside URLs).
    const bedrock = p.replace(BEDROCK_REGION, '').replace(BEDROCK_VENDOR, '').replace(/-v\d+((:|%3a)\d+)?$/, '');
    push(bedrock);
    // Vertex: "claude-3-5-sonnet@20240620", "gemini-1.5-pro@001".
    if (bedrock.includes('@')) {
      push(bedrock.replace('@', '-'));
      push(bedrock.slice(0, bedrock.indexOf('@')));
    }
  }
  // Gateways such as OpenRouter write Claude versions with a dot: "anthropic/claude-3.5-sonnet".
  for (const v of [...out]) if (v.startsWith('claude-')) push(v.replace(/(\d)\.(\d)/g, '$1-$2'));
  // Vertex named the October 2024 Sonnet "claude-3-5-sonnet-v2"; Anthropic's ID for it is dated.
  for (const v of [...out]) if (/^claude-3-5-sonnet-v2(-\d{8})?$/.test(v)) push('claude-3-5-sonnet-20241022');
  return out;
}

const ANTHROPIC_DATED = /-\d{8}$/;

/**
 * Anthropic lists dated snapshots ("claude-sonnet-4-5-20250929"). Code often
 * uses the undated alias ("claude-sonnet-4-5", "claude-3-5-sonnet-latest").
 * The alias follows the newest snapshot, so it is judged by the snapshot with
 * the latest shutdown date. If any snapshot has no date yet, that one wins.
 */
function anthropicAlias(feed: Feed, candidate: string, allowed: (e: Entry) => boolean): Entry | null {
  const alias = candidate.replace(/-latest$/, '');
  if (!alias.startsWith('claude-') || ANTHROPIC_DATED.test(alias)) return null;
  const prefix = `${alias}-`;
  let best: Entry | null = null;
  for (const entry of feed.entries) {
    if (providerSlug(entry.provider) !== 'anthropic' || !allowed(entry)) continue;
    if (!entry.key.startsWith(prefix) || !/^\d{8}$/.test(entry.key.slice(prefix.length))) continue;
    if (!best) best = entry;
    else if (best.shutdownDate && (!entry.shutdownDate || entry.shutdownDate > best.shutdownDate)) best = entry;
    // Same shutdown date: the alias points at the newer snapshot.
    else if (entry.shutdownDate === best.shutdownDate && entry.key > best.key) best = entry;
  }
  return best;
}

function pickEntry(entries: Entry[]): Entry {
  // First-party listings outrank resellers when both are selected.
  return entries.find((e) => !RESELLERS.has(providerSlug(e.provider))) ?? entries[0]!;
}

function currentReplacement(feed: Feed, entry: Entry, today: string, allowed: (e: Entry) => boolean): string | null {
  const first = entry.replacements[0];
  if (!first) return null;
  let next: string = first;
  const visited = new Set<string>([entry.key]);
  for (let hop = 0; hop < 10; hop++) {
    const key: string = next.toLowerCase();
    if (visited.has(key)) break;
    visited.add(key);
    const listed: Entry[] = (feed.index.get(key) ?? []).filter(allowed);
    const successor: Entry | null = listed.length > 0 ? pickEntry(listed) : null;
    // A replacement that is merely scheduled to retire later is still usable, so only
    // hop past ones that are already gone.
    const after: string | undefined = successor?.replacements[0];
    if (!successor || statusOf(successor, today) !== 'retired' || !after) break;
    next = after;
  }
  return next;
}

/**
 * The cloud platform an ID is written for, or null. Bedrock, Azure and Vertex retire
 * models on their own dates, so an ID in one of these forms is judged by that
 * platform's listing and never by the first-party date.
 */
export function platformOf(id: string): string | null {
  const base = id.trim().toLowerCase();
  if (/^(azure|azure_ai)\//.test(base)) return 'azure';
  if (/^(vertex_ai|vertex_ai_beta|vertex)\//.test(base) || base.includes('publishers/')) return 'googlevertex';
  if (/^bedrock\//.test(base) || base.startsWith('arn:aws:bedrock')) return 'awsbedrock';
  // Hosts that run their own copies of open-weight models and retire them on their own schedule.
  if (/^(accounts\/fireworks\/|fireworks_ai\/|fireworks\/)/.test(base)) return 'fireworksai';
  if (/^(together_ai|together)\//.test(base)) return 'togetherai';
  if (/^groq\//.test(base)) return 'groq';
  if (/^deepinfra\//.test(base)) return 'deepinfra';
  const last = base.slice(base.lastIndexOf('/') + 1);
  if (BEDROCK_VENDOR.test(last.replace(BEDROCK_REGION, ''))) return 'awsbedrock';
  if (/^[a-z][a-z0-9.-]*@[a-z0-9.-]+$/.test(last)) return 'googlevertex';
  return null;
}

const DATED_SNAPSHOT = /^(.+)-\d{4}-\d{2}-\d{2}$/;

/** Looks up one model ID. Never throws; unknown IDs come back as "not_listed". */
export function checkModel(feed: Feed, id: string, options: CheckOptions = {}): CheckResult {
  const today = options.today ?? todayIso();
  const providerAllowed = providerFilter(options.providers);
  const variants = idVariants(id);
  const base = variants[0] ?? '';
  const platform = platformOf(id);
  // A host's listing counts when the ID is written exactly, or behind that host's own prefix.
  const hostPrefix = providerSlug(base.split(/[/:]/)[0] ?? '');
  const usable = (e: Entry, i: number) => {
    const slug = providerSlug(e.provider);
    // Together writes IDs as Hugging Face names ("openai/gpt-oss-120b") that OpenRouter, Groq and
    // others serve too, so its listing only counts behind its own prefix ("together_ai/...").
    if (PREFIX_ONLY_HOSTS.has(slug)) return hostPrefix === slug;
    return i === 0 || !HOSTS.has(slug) || hostPrefix === slug;
  };

  let entry: Entry | null = null;
  let matched: CheckResult['matched'] = null;
  let inferred: string | undefined;
  const others: Entry[] = [];

  const find = (allowed: (e: Entry) => boolean, extra: string[] = []) => {
    for (const [i, variant] of [...variants, ...extra].entries()) {
      const listed = feed.index.get(variant);
      if (!listed) continue;
      const selected = listed.filter((e) => allowed(e) && usable(e, i));
      for (const e of listed) if (!allowed(e) && usable(e, i) && !others.includes(e)) others.push(e);
      if (selected.length > 0) {
        entry = pickEntry(selected);
        matched = i === 0 ? 'exact' : 'normalized';
        for (const e of selected) if (e !== entry && !others.includes(e)) others.push(e);
        return;
      }
    }
    for (const variant of variants) {
      const alias = anthropicAlias(feed, variant, allowed);
      if (alias) {
        entry = alias;
        matched = 'alias';
        return;
      }
    }
    // "o1-mini-2024-09-12" is a snapshot of "o1-mini". Once the model is shut down, so is the snapshot.
    for (const variant of variants) {
      const undated = DATED_SNAPSHOT.exec(variant)?.[1];
      const listed = undated ? (feed.index.get(undated) ?? []).filter(allowed) : [];
      const parent = listed.length ? pickEntry(listed) : null;
      if (parent && statusOf(parent, today) === 'retired') {
        entry = parent;
        matched = 'normalized';
        inferred = 'snapshot-of-retired-model';
        return;
      }
    }
  };

  if (platform) {
    // Azure lists versions as "gpt-4o@2024-05-13"; code writes "gpt-4o-2024-05-13".
    const versioned = variants.map((v) => v.replace(/-(\d{4}-\d{2}-\d{2})$/, '@$1')).filter((v) => !variants.includes(v));
    find((e) => providerSlug(e.provider) === platform, versioned);
    if (!entry) {
      // Not listed on that platform: the first-party date does not apply there. Show it, don't judge by it.
      find(providerAllowed);
      const demoted = entry as Entry | null;
      if (demoted && !others.includes(demoted)) others.unshift(demoted);
      entry = null;
      matched = null;
      inferred = undefined;
    }
  } else find(providerAllowed);
  const allowed = platform ? (e: Entry) => providerSlug(e.provider) === platform || providerAllowed(e) : providerAllowed;
  const found = entry as Entry | null;
  if (found?.inferred) inferred ??= found.inferred;

  const alsoListed: OtherListing[] = others.map((e) => ({
    provider: e.provider,
    modelId: e.id,
    status: statusOf(e, today),
    shutdownDate: e.shutdownDate,
  }));

  if (!found) {
    return {
      id,
      status: 'not_listed',
      matched: null,
      modelId: null,
      provider: null,
      shutdownDate: null,
      daysUntilShutdown: null,
      replacements: [],
      currentReplacement: null,
      replacementNote: null,
      reroutedTo: null,
      url: null,
      alsoListed,
    };
  }
  return {
    id,
    status: statusOf(found, today),
    matched,
    modelId: found.id,
    provider: found.provider,
    shutdownDate: found.shutdownDate,
    daysUntilShutdown: found.shutdownDate ? daysBetween(today, found.shutdownDate) : null,
    replacements: found.replacements,
    currentReplacement: currentReplacement(feed, found, today, allowed),
    replacementNote: found.replacementNote,
    reroutedTo: found.reroutedTo,
    url: found.url,
    alsoListed,
    ...(inferred ? { inferred } : {}),
  };
}
