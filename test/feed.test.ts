import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bundledFeed, checkModel, loadFeed } from '../src/index';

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
