import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Starts the built server as a child process and talks to it over stdio with the
// official MCP client, the same way an agent host would.
const root = fileURLToPath(new URL('..', import.meta.url));
let client: Client;

beforeAll(async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(root, 'dist/cli.js'), 'mcp', '--offline'],
    env: { ...(process.env as Record<string, string>), MODEL_GRAVEYARD_CACHE_DIR: mkdtempSync(join(tmpdir(), 'mg-mcp-')) },
  });
  client = new Client({ name: 'model-graveyard-test', version: '0.0.0' });
  await client.connect(transport);
});

afterAll(async () => {
  await client?.close();
});

describe('mcp server', () => {
  it('advertises check_model and suggest_fix', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['check_model', 'suggest_fix']);
    expect(tools[0]!.inputSchema.required).toEqual(['id']);
    for (const tool of tools) {
      expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
    }
  });

  it('suggest_fix returns a diff for text and writes nothing', async () => {
    const text = '# "gpt-4-turbo" was the default\nMODEL = "gpt-4-turbo"\nIMAGE = "gpt-image-1"\nPRO_MODEL = "o1-pro"\nLABEL = "gpt-4-turbo"\n';
    const res = await client.callTool({ name: 'suggest_fix', arguments: { text, filename: 'app.py' } });
    expect(res.isError).toBeFalsy();
    const data = res.structuredContent as { diff: string; fixedText: string; written: boolean; summary: string; edits: Array<{ from: string; to: string; notes: string[] }>; skipped: Array<{ text: string; reason: string; choices: string[] }> };
    expect(data.written).toBe(false);
    expect(data.fixedText).toBe('# "gpt-4-turbo" was the default\nMODEL = "gpt-5.6-sol"\nIMAGE = "gpt-image-1"\nPRO_MODEL = "gpt-5.6-sol"\nLABEL = "gpt-4-turbo"\n');
    expect(data.diff).toContain('--- a/app.py');
    expect(data.diff).toContain('+MODEL = "gpt-5.6-sol"');
    expect(data.edits.map((e) => [e.from, e.to])).toEqual([['gpt-4-turbo', 'gpt-5.6-sol'], ['o1-pro', 'gpt-5.6-sol']]);
    expect(data.edits[1]!.notes.join(' ')).toContain('reasoning.mode: pro');
    expect(data.skipped).toMatchObject([
      { text: 'gpt-image-1', reason: 'multiple-replacements', choices: ['gpt-image-2.5-sunburst', 'gpt-image-2.5-flare'] },
      { text: 'gpt-4-turbo', reason: 'unassigned-string', choices: ['gpt-5.6-sol'] },
    ]);
    const loose = await client.callTool({ name: 'suggest_fix', arguments: { text, filename: 'app.py', include_strings: true } });
    expect((loose.structuredContent as { fixedText: string }).fixedText).toContain('LABEL = "gpt-5.6-sol"');
    expect(data.summary).toContain('Nothing was written');
  });

  it('suggest_fix reads a path and leaves the files alone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mg-mcp-fix-'));
    cpSync(join(root, 'test/fixtures/fix/crlf'), dir, { recursive: true });
    const before = readFileSync(join(dir, 'client.py'));
    const res = await client.callTool({ name: 'suggest_fix', arguments: { path: dir, include_strings: true } });
    const data = res.structuredContent as { diff: string; edits: unknown[] };
    expect(data.edits).toHaveLength(3);
    expect(data.diff).toContain('+MODEL = "gpt-5.6-sol"');
    expect(readFileSync(join(dir, 'client.py')).equals(before)).toBe(true);
  });

  it('suggest_fix rejects bad arguments', async () => {
    for (const args of [{}, { text: 'x' }, { path: 'a', text: 'b', filename: 'c.py' }, { path: '/no/such/dir/anywhere' }, { text: 'x', filename: 'a.py', fix_within_days: 'soon' }]) {
      const res = await client.callTool({ name: 'suggest_fix', arguments: args });
      expect(res.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('returns status and replacement for a retired model', async () => {
    const res = await client.callTool({ name: 'check_model', arguments: { id: 'gpt-4-turbo' } });
    expect(res.isError).toBeFalsy();
    const data = res.structuredContent as Record<string, unknown>;
    expect(data).toMatchObject({ status: 'retired', provider: 'OpenAI', shutdownDate: '2026-10-23', currentReplacement: 'gpt-5.6-sol' });
    expect(data.summary).toContain('Do not use it.');
    const text = (res.content as Array<{ type: string; text: string }>)[0]!.text;
    expect(JSON.parse(text).status).toBe('retired');
  });

  it('returns not_listed for a current model', async () => {
    const res = await client.callTool({ name: 'check_model', arguments: { id: 'claude-opus-5-5' } });
    expect((res.structuredContent as { status: string }).status).toBe('not_listed');
  });

  it('uses the provider argument', async () => {
    const res = await client.callTool({ name: 'check_model', arguments: { id: 'gpt-4o', provider: 'azure' } });
    expect(res.structuredContent).toMatchObject({ provider: 'Azure', shutdownDate: '2027-04-14' });
  });

  it('rejects a missing id', async () => {
    const res = await client.callTool({ name: 'check_model', arguments: {} });
    expect(res.isError).toBe(true);
  });
});

describe('mcp server, raw protocol', () => {
  // The server is hand-written against the spec, so these talk JSON-RPC to it directly.
  function session(lines: string[]) {
    const res = spawnSync(process.execPath, [join(root, 'dist/cli.js'), 'mcp', '--offline'], {
      input: lines.join('\n') + '\n',
      encoding: 'utf8',
      env: { ...process.env, MODEL_GRAVEYARD_CACHE_DIR: mkdtempSync(join(tmpdir(), 'mg-mcp-raw-')) },
    });
    return { code: res.status, replies: res.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l)), stderr: res.stderr };
  }
  const init = (protocolVersion: string) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name: 't', version: '0' } } });

  it('negotiates the protocol version', () => {
    expect(session([init('2024-11-05')]).replies[0].result.protocolVersion).toBe('2024-11-05');
    expect(session([init('2025-06-18')]).replies[0].result.protocolVersion).toBe('2025-06-18');
    // An unknown version gets the newest one this server speaks.
    expect(session([init('1999-01-01')]).replies[0].result.protocolVersion).toBe('2025-11-25');
  });

  it('answers ping, rejects unknown methods, and stays quiet on notifications', () => {
    const { replies, code } = session([
      init('2025-06-18'),
      '{"jsonrpc":"2.0","method":"notifications/initialized"}',
      '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":9}}',
      '{"jsonrpc":"2.0","id":"p","method":"ping"}',
      '{"jsonrpc":"2.0","id":3,"method":"resources/list"}',
    ]);
    expect(code).toBe(0);
    expect(replies).toHaveLength(3);
    expect(replies.find((r) => r.id === 'p')).toEqual({ jsonrpc: '2.0', id: 'p', result: {} });
    expect(replies.find((r) => r.id === 3).error.code).toBe(-32601);
  });

  it('survives malformed input and keeps serving', () => {
    const { replies, code, stderr } = session([
      'not json at all',
      '[]',
      '42',
      '{"jsonrpc":"2.0","id":7,"result":{}}',
      '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"check_model","arguments":{"id":["gpt-4"]}}}',
      '{"jsonrpc":"2.0","id":6,"method":"tools/call","params":"nope"}',
      '{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"check_model","arguments":{"id":"gpt-4-turbo"}}}',
    ]);
    expect(code).toBe(0);
    expect(stderr).toBe('');
    expect(replies.filter((r) => r.error).map((r) => r.error.code).sort()).toEqual([-32700, -32600].sort());
    expect(replies.find((r) => r.id === 5).result.isError).toBe(true);
    expect(replies.find((r) => r.id === 6).result.isError).toBe(true);
    expect(replies.find((r) => r.id === 8).result.structuredContent.status).toBe('retired');
    expect(replies.some((r) => r.id === 7)).toBe(false);
  });

  it('answers a burst of concurrent calls, each with its own id', () => {
    const calls = Array.from({ length: 200 }, (_, i) =>
      JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'check_model', arguments: { id: i % 2 ? 'gpt-4-turbo' : 'gpt-5.6-sol' } } }),
    );
    const { replies } = session(calls);
    expect(replies).toHaveLength(200);
    for (const r of replies) expect(r.result.structuredContent.status).toBe(r.id % 2 ? 'retired' : 'not_listed');
  });
});

describe('install weight', () => {
  it('has no runtime dependencies and the CLI bundle imports only Node built-ins', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    expect(pkg.dependencies ?? {}).toEqual({});
    expect(pkg.optionalDependencies ?? {}).toEqual({});
    for (const file of readdirSync(join(root, 'dist')).filter((f) => f.endsWith('.js') || f.endsWith('.cjs'))) {
      const source = readFileSync(join(root, 'dist', file), 'utf8');
      const imported = [...source.matchAll(/(?:from\s*|import\s*\(\s*|require\s*\(\s*)["']([^"'.][^"']*)["']/g)].map((m) => m[1]!);
      // tsup writes built-ins without the node: prefix.
      expect(imported.filter((name) => !builtinModules.includes(name.replace(/^node:/, ''))), file).toEqual([]);
    }
  });
});
