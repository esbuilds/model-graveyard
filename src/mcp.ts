// A small MCP server over stdio, written against the spec directly. Two tools and
// four methods do not justify the SDK, which would add about 90 packages to every
// `npx model-graveyard` run, including runs that never start the server.
import { createInterface } from 'node:readline';
import { loadFeed } from './feed';
import { checkModel } from './lookup';
import { describeDate, describeReplacement } from './report';
import type { CheckResult, Feed, LoadFeedOptions } from './types';

const REFRESH_MS = 12 * 60 * 60 * 1000;

const CHECK_MODEL_TOOL = {
  name: 'check_model',
  description:
    'Check an LLM model ID against provider deprecation lists before writing it into code or config. ' +
    'Model names from training data are often already shut down. Returns status ' +
    '(retired, retiring, deprecated, or not_listed), the shutdown date, and the replacement to use. ' +
    'not_listed means no deprecation is on record; it does not confirm the ID exists.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      id: { type: 'string', description: 'Model ID as it would appear in code, for example "gpt-4-turbo" or "claude-3-5-sonnet-20241022".' },
      provider: {
        type: 'string',
        description:
          'Optional. Limit the lookup to one platform: openai, anthropic, google, azure, vertex, groq, cohere, xai, fireworks. ' +
          'Azure and Vertex retire models on their own dates and are only used when named here.',
      },
    },
    required: ['id'],
  },
  outputSchema: {
    type: 'object' as const,
    properties: {
      id: { type: 'string' },
      status: { type: 'string', enum: ['retired', 'retiring', 'deprecated', 'rerouted', 'not_listed'] },
      matched: { type: ['string', 'null'] },
      modelId: { type: ['string', 'null'] },
      provider: { type: ['string', 'null'] },
      shutdownDate: { type: ['string', 'null'] },
      daysUntilShutdown: { type: ['number', 'null'] },
      replacements: { type: 'array', items: { type: 'string' } },
      currentReplacement: { type: ['string', 'null'] },
      url: { type: ['string', 'null'] },
      alsoListed: { type: 'array', items: { type: 'object' } },
      summary: { type: 'string' },
      dataAsOf: { type: 'string' },
    },
    required: ['id', 'status', 'summary'],
  },
};

const SUGGEST_FIX_TOOL = {
  name: 'suggest_fix',
  description:
    'Propose replacements for retired LLM model IDs in code or config, as a unified diff. Read-only: it never writes files. ' +
    'Pass either "path" (a file or directory on disk) or "text" with a "filename" (the filename picks the rules: ' +
    'IDs in source code only count inside strings, config formats accept bare values). ' +
    'It changes only IDs with exactly one listed replacement. Everything else comes back in "skipped" with a reason: ' +
    'no replacement or several (choose one), Bedrock, Vertex and gateway forms, and strings that are keys, comparisons or regexes. ' +
    'Edits with non-empty "notes" are not drop-in (for example a replacement that also needs a request parameter); read the notes before applying.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      path: { type: 'string', description: 'File or directory to scan, absolute or relative to the server\'s working directory.' },
      text: { type: 'string', description: 'File content to fix, instead of path.' },
      filename: { type: 'string', description: 'Name of the file the text belongs to, for example "app.py" or "config.yaml". Required with text.' },
      provider: { type: 'string', description: 'Optional. Limit to one platform, as in check_model.' },
      include_strings: {
        type: 'boolean',
        description:
          'Optional. By default only IDs set on a model field (model="...", "model": "...", models = [...]) and config values are changed. ' +
          'True also changes IDs in other strings (list items, positional arguments); some of those are labels or test inputs.',
      },
      fix_within_days: {
        type: 'number',
        description: 'Optional. Also fix models that still work but shut down within this many days. Default: only retired models.',
      },
    },
  },
  outputSchema: {
    type: 'object' as const,
    properties: {
      summary: { type: 'string' },
      diff: { type: 'string' },
      edits: { type: 'array', items: { type: 'object' } },
      skipped: { type: 'array', items: { type: 'object' } },
      fixedText: { type: 'string' },
      written: { type: 'boolean' },
      dataAsOf: { type: 'string' },
    },
    required: ['summary', 'diff', 'edits', 'skipped', 'written'],
  },
};

// Neither tool writes anything. openWorld because the feed comes from the public
// internet, and MODEL_GRAVEYARD_FEED_URL can point it anywhere.
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const TOOLS = [CHECK_MODEL_TOOL, SUGGEST_FIX_TOOL].map((tool) => ({ ...tool, annotations }));

function summaryOf(r: CheckResult): string {
  if (r.status === 'not_listed') {
    const also = r.alsoListed.length ? ` It is listed under ${r.alsoListed.map((o) => o.provider).join(', ')}; pass provider to check there.` : '';
    return `${r.id}: no deprecation on record. This does not confirm the ID exists.${also}`;
  }
  const verdict =
    r.status === 'retired'
      ? 'Do not use it.'
      : r.status === 'rerouted'
        ? `Requests still work, but ${r.reroutedTo} answers them. Write that ID instead so the code says what runs.`
        : 'Avoid it in new code.';
  return `${r.id} (${r.provider}): ${describeDate(r.status, r.shutdownDate, r.daysUntilShutdown, r.reroutedTo)}. ${verdict} Replacement: ${describeReplacement(r)}.`;
}

/** Protocol revisions this server can speak, newest first. */
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

interface RpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: Record<string, unknown>;
}
type RpcResponse =
  | { jsonrpc: '2.0'; id: string | number | null; result: unknown }
  | { jsonrpc: '2.0'; id: string | number | null; error: { code: number; message: string } };

export interface McpHandler {
  /** Handles one JSON-RPC message. Resolves to the response, or null for notifications. */
  handle(message: unknown): Promise<RpcResponse | null>;
}

export function createServer(version: string, feedOptions: LoadFeedOptions = {}): McpHandler {
  let feed: Promise<Feed> | undefined;
  let loadedAt = 0;
  const getFeed = () => {
    if (!feed || Date.now() - loadedAt > REFRESH_MS) {
      loadedAt = Date.now();
      feed = loadFeed(feedOptions);
    }
    return feed;
  };

  const toolError = (text: string) => ({ isError: true, content: [{ type: 'text', text }] });

  async function suggestFix(args: { path?: unknown; text?: unknown; filename?: unknown; provider?: unknown; fix_within_days?: unknown; include_strings?: unknown }) {
    const hasPath = typeof args.path === 'string' && args.path.trim() !== '';
    const hasText = typeof args.text === 'string';
    if (hasPath === hasText) return toolError('suggest_fix needs either "path", or "text" with "filename", for example {"path": "src"}.');
    if (hasText && (typeof args.filename !== 'string' || args.filename.trim() === '')) {
      return toolError('suggest_fix needs "filename" with "text", for example {"text": "...", "filename": "app.py"}. The name picks the scanning rules.');
    }
    const days = args.fix_within_days;
    if (days !== undefined && days !== null && (typeof days !== 'number' || !Number.isFinite(days) || days < 0)) {
      return toolError('fix_within_days must be a number of days, 0 or more.');
    }
    const data = await getFeed();
    // Loaded on first use: a session that only checks IDs never pays for the fixer.
    const { fixFileText, fixPaths, unifiedDiff } = await import('./fix');
    const options = {
      providers: typeof args.provider === 'string' && args.provider.trim() ? [args.provider] : undefined,
      fixWithinDays: typeof days === 'number' ? days : null,
      strings: args.include_strings === true,
    };
    let edits, skipped, diff: string, fixedText: string | undefined;
    if (hasPath) {
      let plan;
      try {
        plan = fixPaths([(args.path as string).trim()], data, options);
      } catch (error) {
        return toolError(error instanceof Error ? error.message : String(error));
      }
      ({ edits, skipped, diff } = plan);
    } else {
      const name = (args.filename as string).trim();
      const done = fixFileText(name, args.text as string, data, options);
      ({ edits, skipped } = done);
      fixedText = done.output;
      diff = unifiedDiff(name, args.text as string, done.output);
    }
    const review = edits.filter((e) => e.notes.length > 0).length;
    const left = skipped.filter((s) => s.reason !== 'not-due').length;
    const summary =
      `${edits.length} proposed ${edits.length === 1 ? 'change' : 'changes'}` +
      (review ? `, ${review} of them not drop-in (see notes)` : '') +
      `. ${left} left for a person (see skipped). Nothing was written.`;
    const payload = { summary, diff, edits, skipped, ...(fixedText === undefined ? {} : { fixedText }), written: false, dataAsOf: data.fetchedAt };
    return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
  }

  async function callTool(params: Record<string, unknown>) {
    if (params.name === SUGGEST_FIX_TOOL.name) return suggestFix((params.arguments ?? {}) as Record<string, unknown>);
    if (params.name !== CHECK_MODEL_TOOL.name) return toolError(`Unknown tool: ${String(params.name)}. The tools are check_model and suggest_fix.`);
    const args = (params.arguments ?? {}) as { id?: unknown; provider?: unknown };
    if (typeof args.id !== 'string' || args.id.trim() === '') {
      return toolError('check_model needs a non-empty string "id", for example {"id": "gpt-4-turbo"}.');
    }
    const data = await getFeed();
    const providers = typeof args.provider === 'string' && args.provider.trim() ? [args.provider] : undefined;
    const result = checkModel(data, args.id.trim(), { providers });
    const payload = { ...result, id: args.id, summary: summaryOf(result), dataAsOf: data.fetchedAt };
    return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
  }

  return {
    async handle(message) {
      const req = message as RpcRequest;
      if (!req || typeof req !== 'object' || Array.isArray(req) || typeof req.method !== 'string') {
        // Responses to requests this server never sent, and other noise, are dropped.
        if (req && typeof req === 'object' && !Array.isArray(req) && ('result' in req || 'error' in req)) return null;
        return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } };
      }
      const isNotification = req.id === undefined || req.id === null;
      if (isNotification) return null;
      const id = req.id as string | number;
      const params = req.params && typeof req.params === 'object' ? req.params : {};
      try {
        switch (req.method) {
          case 'initialize': {
            const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
            return {
              jsonrpc: '2.0',
              id,
              result: {
                protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
                capabilities: { tools: {} },
                serverInfo: { name: 'model-graveyard', version },
                instructions:
                  'Call check_model with a model ID before writing it into code or config. ' +
                  'Call suggest_fix to get a diff that replaces retired IDs in existing files; it never writes.',
              },
            };
          }
          case 'ping':
            return { jsonrpc: '2.0', id, result: {} };
          case 'tools/list':
            return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
          case 'tools/call':
            return { jsonrpc: '2.0', id, result: await callTool(params) };
          default:
            return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${req.method}` } };
        }
      } catch (error) {
        return { jsonrpc: '2.0', id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } };
      }
    },
  };
}

/** Serves MCP on stdin/stdout (newline-delimited JSON-RPC) until stdin closes. */
export function runMcp(version: string, feedOptions: LoadFeedOptions = {}): Promise<void> {
  const server = createServer(version, feedOptions);
  const send = (response: unknown) => process.stdout.write(JSON.stringify(response) + '\n');
  const pending = new Set<Promise<void>>();
  // The client went away mid-write. Nothing left to serve.
  process.stdout.on('error', () => process.exit(0));
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const work = (async () => {
      if (Array.isArray(message)) {
        const replies = (await Promise.all(message.map((m) => server.handle(m)))).filter((r) => r !== null);
        if (replies.length) send(replies);
      } else {
        const reply = await server.handle(message);
        if (reply) send(reply);
      }
    })();
    pending.add(work);
    void work.finally(() => pending.delete(work));
  });
  return new Promise((resolve) => {
    lines.on('close', () => {
      void Promise.allSettled([...pending]).then(() => resolve());
    });
  });
}
