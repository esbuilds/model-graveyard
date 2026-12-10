import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bundledFeed, checkModel, loadFeed, normalizeFeed, recoverModelId } from '../src/index';

const tmp = () => mkdtempSync(join(tmpdir(), 'mg-feed-'));

describe('loadFeed', () => {
  it('uses the bundled snapshot when offline with no cache', async () => {
    const feed = await loadFeed({ offline: true, cacheDir: tmp() });
    expect(feed.origin).toBe('bundled');
    expect(feed.entries.length).toBe(bundledFeed().entries.length);
  });

  it('falls back to the bundled snapshot when the network fails', async () => {
    const failing = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    expect((await loadFeed({ cacheDir: tmp(), fetch: failing })).origin).toBe('bundled');
  });

  it('rejects a response that is not the feed', async () => {
    const wrong = (async () => new Response(JSON.stringify([{ hello: 'world' }]))) as unknown as typeof fetch;
    const dir = tmp();
    expect((await loadFeed({ cacheDir: dir, fetch: wrong })).origin).toBe('bundled');
    expect(existsSync(join(dir, 'feed.json'))).toBe(false);
  });

  // Hits the real upstream feed. Set MODEL_GRAVEYARD_SKIP_NETWORK=1 to skip.
  it.skipIf(process.env.MODEL_GRAVEYARD_SKIP_NETWORK === '1')(
    'fetches the live feed, caches it, and reuses the cache',
    async () => {
      const dir = tmp();
      const live = await loadFeed({ cacheDir: dir, timeoutMs: 15_000 });
      expect(live.origin).toBe('live');
      expect(live.entries.length).toBeGreaterThan(400);
      // A long-retired model stays retired in the live data.
      expect(checkModel(live, 'gpt-4-32k', { today: '2026-12-05' }).status).toBe('retired');
      expect(checkModel(live, 'claude-3-opus-20240229', { today: '2026-12-05' }).status).toBe('retired');

      const cached = JSON.parse(readFileSync(join(dir, 'feed.json'), 'utf8'));
      expect(cached.entries.length).toBeGreaterThan(400);

      const neverCalled = (async () => {
        throw new Error('should not fetch while the cache is fresh');
      }) as unknown as typeof fetch;
      const again = await loadFeed({ cacheDir: dir, fetch: neverCalled });
      expect(again.origin).toBe('cache');
      expect(again.entries.length).toBe(live.entries.length);
    },
    20_000,
  );
});

describe('replacement notes', () => {
  it('keeps the provider wording only when it says more than the IDs', async () => {
    const { replacementNote } = await import('../src/index');
    const row = (said: string) => `OpenAI deprecations table: Upcoming deprecations. Notice date: 2026-06-11. Shutdown date: 2026-12-11. Recommended replacement: ${said}`;
    expect(replacementNote(row('gpt-6.2-sol.'), ['gpt-6.2-sol'])).toBeNull();
    expect(replacementNote(row('gpt-image-2.6-sunburst or gpt-image-2.6-flare.'), ['gpt-image-2.6-sunburst', 'gpt-image-2.6-flare'])).toBeNull();
    expect(replacementNote(row('gpt-6.2-sol (reasoning.mode: pro) in the Responses API.'), ['gpt-6.2-sol'])).toBe(
      'gpt-6.2-sol (reasoning.mode: pro) in the Responses API',
    );
    expect(replacementNote(row('No one-to-one replacement.'), null)).toBe('No one-to-one replacement');
    expect(replacementNote('Anthropic notified developers of the retirement.', ['claude-opus-5-5'])).toBeNull();
    expect(replacementNote(undefined, undefined)).toBeNull();
    // Scraped text is flattened and capped before it reaches a terminal or an agent.
    const long = replacementNote(row(`gpt-6.2-sol\u001b[31m\nthen ${'x'.repeat(500)}`), ['gpt-6.2-sol'])!;
    expect(long.length).toBeLessThanOrEqual(240);
    expect(long).not.toMatch(/[\u0000-\u001f]/);
  });

  it('ships in the bundled snapshot and the supplement', () => {
    const feed = bundledFeed();
    expect(checkModel(feed, 'gpt-5-pro').replacementNote).toBe('gpt-6.2-sol (reasoning.mode: pro) in the Responses API');
    expect(checkModel(feed, 'o3-pro').replacementNote).toContain('reasoning.mode: pro');
    expect(checkModel(feed, 'gpt-4-turbo').replacementNote).toBeNull();
    // Hand-added in data/supplement.json: the feed lists a bare ID for these.
    expect(checkModel(feed, 'text-davinci-003').replacementNote).toContain('Completions endpoint');
    expect(checkModel(feed, 'gpt-5.6-sol').replacementNote).toBeNull();
  });

  it('survives a live refresh and the cache round trip', async () => {
    const rows = Array.from({ length: 120 }, (_, i) => ({
      provider: 'OpenAI',
      model_id: `test-model-${i}`,
      shutdown_date: '2026-01-01',
      deprecation_date: null,
      replacement_models: ['gpt-6.2-sol'],
      deprecation_context: i === 0 ? 'Table. Recommended replacement: gpt-6.2-sol (reasoning.mode: pro).' : 'Table. Recommended replacement: gpt-6.2-sol.',
      url: 'https://example.test',
    }));
    const cacheDir = tmp();
    const serve = (async () => new Response(JSON.stringify(rows))) as unknown as typeof fetch;
    const live = await loadFeed({ cacheDir, fetch: serve });
    expect(live.origin).toBe('live');
    expect(checkModel(live, 'test-model-0').replacementNote).toBe('gpt-6.2-sol (reasoning.mode: pro)');
    expect(checkModel(live, 'test-model-1').replacementNote).toBeNull();
    const cached = await loadFeed({ cacheDir, offline: true });
    expect(cached.origin).toBe('cache');
    expect(checkModel(cached, 'test-model-0').replacementNote).toBe('gpt-6.2-sol (reasoning.mode: pro)');
    // The long context strings are not written to the cache.
    expect(readFileSync(join(cacheDir, 'feed.json'), 'utf8')).not.toContain('deprecation_context');
  });
});

const VERTEX_SONNET = {
  provider: 'Google Vertex',
  model_id: 'Claude Sonnet 4.5 on Google Cloud',
  shutdown_date: '2026-12-08',
  deprecation_date: '2026-09-29',
  replacement_models: null,
  deprecation_context: 'Claude Sonnet 4.5 on Google Cloud ( claude-sonnet-4-5 ) was deprecated as of\nSeptember 29, 2026 and shut down on December 8, 2026 .',
  url: 'https://docs.cloud.google.com/vertex-ai/generative-ai/docs/deprecations/partner-models#sonnet-4-5',
};
const byProvider = (feed: ReturnType<typeof normalizeFeed>, provider: string, id: string) => (feed.index.get(id.toLowerCase()) ?? []).find((e) => e.provider === provider);

describe('model IDs written as display names', () => {
  it('recovers the ID from "Name ( id )" in the context, and nothing else', () => {
    expect(recoverModelId(VERTEX_SONNET.model_id, VERTEX_SONNET.deprecation_context)).toBe('claude-sonnet-4-5');
    expect(recoverModelId('gpt-4o', null)).toBe('gpt-4o');
    // A parenthesis somewhere else in the text is not the ID of this name.
    expect(recoverModelId('Agent Builder', 'Recommended replacement: Agents SDK (agents-sdk).')).toBeNull();
    expect(recoverModelId('Claude Sonnet 4.5 on Google Cloud', null)).toBeNull();
  });

  it('keeps the row in normalizeFeed and through the cache, which drops the context', async () => {
    expect(byProvider(normalizeFeed([VERTEX_SONNET]), 'Google Vertex', 'claude-sonnet-4-5')).toMatchObject({ shutdownDate: '2026-12-08' });
    const filler = Array.from({ length: 110 }, (_, i) => ({ provider: 'OpenAI', model_id: `filler-${i}`, shutdown_date: '2026-01-01' }));
    const cacheDir = tmp();
    await loadFeed({ cacheDir, fetch: (async () => new Response(JSON.stringify([...filler, VERTEX_SONNET]))) as unknown as typeof fetch });
    const cached = await loadFeed({ cacheDir, offline: true });
    expect(cached.origin).toBe('cache');
    expect(byProvider(cached, 'Google Vertex', 'claude-sonnet-4-5')).toMatchObject({ shutdownDate: '2026-12-08' });
  });
});

describe('overrides', () => {
  const fireworks = (model: string, shutdown: string) => ({
    provider: 'Fireworks AI',
    model_id: `accounts/fireworks/models/${model}`,
    shutdown_date: shutdown,
    deprecation_date: '2026-10-19',
    replacement_models: null,
    url: 'https://docs.fireworks.ai/updates/changelog',
  });

  it('drops upstream rows the provider took back, and corrects moved dates', () => {
    const feed = normalizeFeed([fireworks('nemotron-3-ultra-nvfp4', '2026-11-07'), fireworks('nemotron-lightning-3p5-30b-a3b', '2026-11-07'), fireworks('gpt-oss-120b', '2026-11-07'), fireworks('kimi-k2p5', '2026-06-26')]);
    expect(byProvider(feed, 'Fireworks AI', 'accounts/fireworks/models/nemotron-3-ultra-nvfp4')).toBeUndefined();
    expect(byProvider(feed, 'Fireworks AI', 'accounts/fireworks/models/nemotron-lightning-3p5-30b-a3b')).toBeUndefined();
    const oss = byProvider(feed, 'Fireworks AI', 'accounts/fireworks/models/gpt-oss-120b');
    expect(oss).toMatchObject({ shutdownDate: '2026-11-20', deprecationDate: '2026-10-19', url: 'https://docs.fireworks.ai/updates/changelog' });
    expect(oss!.replacementNote).toContain('dedicated deployment');
    // Rows without an override are untouched.
    expect(byProvider(feed, 'Fireworks AI', 'accounts/fireworks/models/kimi-k2p5')).toMatchObject({ shutdownDate: '2026-06-26' });
    expect(checkModel(feed, 'accounts/fireworks/models/nemotron-3-ultra-nvfp4', { today: '2026-12-10' }).status).toBe('not_listed');
  });

  it('replaces a replacement and clears a note that described the old one', () => {
    const feed = normalizeFeed([
      { provider: 'xAI', model_id: 'grok-code-fast-1', shutdown_date: '2026-05-15', replacement_models: ['grok-4.3'], replacement_note: 'grok-4.3 with low effort', url: 'https://docs.x.ai/developers/models' },
    ]);
    const e = byProvider(feed, 'xAI', 'grok-code-fast-1')!;
    expect(e.replacements).toEqual(['grok-build-0.1']);
    expect(e.replacementNote).toBeNull();
    expect(e.reroutedTo).toBe('grok-build-0.1');
    expect(e.url).toBe('https://docs.grok.com/developers/migration/may-15-retirement');
  });

  it('fixes stale Azure rows in the bundled data', () => {
    const feed = bundledFeed();
    expect(byProvider(feed, 'Azure', 'tts')).toMatchObject({ shutdownDate: '2027-01-20' });
    expect(byProvider(feed, 'Azure', 'whisper')).toMatchObject({ shutdownDate: '2027-02-26' });
    expect(byProvider(feed, 'Azure', 'o3-mini')!.replacements).toEqual(['gpt-5.6-terra']);
    // Versions that retire on different days are listed separately; the plain name takes the latest,
    // the day every deployment of that name has stopped working.
    expect(byProvider(feed, 'Azure', 'gpt-4o@2024-05-13')).toMatchObject({ shutdownDate: '2027-01-14' });
    expect(byProvider(feed, 'Azure', 'gpt-4o@2024-11-20')).toMatchObject({ shutdownDate: '2027-04-14' });
    expect(byProvider(feed, 'Azure', 'gpt-4o')).toMatchObject({ shutdownDate: '2027-04-14' });
  });
});

describe('generated supplement', () => {
  const feed = bundledFeed();
  const today = '2026-12-10';

  it('adds DeepSeek: legacy names retired, V4 Flash names rerouted', () => {
    expect(checkModel(feed, 'deepseek-chat', { today })).toMatchObject({ status: 'retired', provider: 'DeepSeek', shutdownDate: '2026-07-24', currentReplacement: 'deepseek-flash' });
    expect(checkModel(feed, 'deepseek-reasoner', { today }).status).toBe('retired');
    expect(checkModel(feed, 'deepseek-v4-flash', { today })).toMatchObject({ status: 'rerouted', reroutedTo: 'deepseek-flash' });
  });

  it('adds Mistral, with -latest aliases deprecated rather than retired', () => {
    expect(checkModel(feed, 'mistral-large-2402', { today })).toMatchObject({ status: 'retired', provider: 'Mistral', shutdownDate: '2025-06-16' });
    expect(checkModel(feed, 'codestral-2508', { today })).toMatchObject({ status: 'retiring', shutdownDate: '2026-12-31' });
    expect(checkModel(feed, 'codestral-latest', { today })).toMatchObject({ status: 'deprecated', shutdownDate: null });
  });

  it('adds xAI API slugs as rerouted, with the reasoning effort the redirect uses', () => {
    const r = checkModel(feed, 'grok-4-1-fast-reasoning', { today });
    expect(r).toMatchObject({ status: 'rerouted', provider: 'xAI', reroutedTo: 'grok-4.3' });
    expect(r.replacementNote).toContain('low');
    expect(checkModel(feed, 'grok-imagine-image-quality', { today })).toMatchObject({ status: 'rerouted', reroutedTo: 'grok-imagine-image-2.0' });
  });

  it('adds Gemini API, Perplexity and Anthropic rows the feed misses', () => {
    expect(checkModel(feed, 'gemini-pro', { today })).toMatchObject({ status: 'retired', provider: 'Google', shutdownDate: '2025-02-18' });
    expect(checkModel(feed, 'gemini-pro-vision', { today })).toMatchObject({ status: 'retired', shutdownDate: '2024-07-12' });
    expect(checkModel(feed, 'gemini-pro-latest', { today }).status).toBe('not_listed');
    expect(checkModel(feed, 'sonar-reasoning', { today })).toMatchObject({ status: 'retired', provider: 'Perplexity', currentReplacement: 'sonar-reasoning-pro' });
    expect(checkModel(feed, 'claude-2', { today })).toMatchObject({ status: 'retired', shutdownDate: '2025-07-21' });
    expect(checkModel(feed, 'claude-instant-1', { today })).toMatchObject({ status: 'retired', shutdownDate: '2024-11-06' });
    expect(checkModel(feed, 'claude-mythos-preview', { today })).toMatchObject({ status: 'deprecated', shutdownDate: null });
  });

  it('adds Bedrock, Vertex and Together rows under their own provider names', () => {
    const bedrock = byProvider(feed, 'AWS Bedrock', 'anthropic.claude-opus-4-1-20250805-v1:0');
    expect(bedrock).toMatchObject({ shutdownDate: '2027-01-08' });
    expect(byProvider(feed, 'Google Vertex', 'gemini-2.5-pro')).toMatchObject({ shutdownDate: '2026-10-20', replacements: ['gemini-3.8-flash', 'gemini-3.5-flash'] });
    expect(byProvider(feed, 'Together AI', 'openai/gpt-oss-120b')).toMatchObject({ shutdownDate: '2026-12-09' });
    expect(byProvider(feed, 'Together AI', 'DeepSeek-V3')).toMatchObject({ reroutedTo: 'DeepSeek-V3.1' });
  });
});
