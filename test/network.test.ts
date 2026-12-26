import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import snapshot from '../data/snapshot.json';
import { bundledFeed, feedLine, loadFeed } from '../src/index';

const snapshotDay = snapshot.fetchedAt.slice(0, 10);
const tmp = () => mkdtempSync(join(tmpdir(), 'mg-net-'));
const hang: typeof fetch = () => new Promise(() => {});
const ok: typeof fetch = async () => new Response(JSON.stringify(snapshot.entries), { status: 200 });
const timed = async <T>(run: () => Promise<T>) => {
  const started = performance.now();
  const value = await run();
  return { value, ms: performance.now() - started };
};

describe('loadFeed on a bad network', () => {
  it('gives up on a hanging request after timeoutMs, even when the fetch ignores its abort signal', async () => {
    const { value, ms } = await timed(() => loadFeed({ cacheDir: tmp(), fetch: hang, timeoutMs: 150 }));
    expect(ms).toBeLessThan(1000);
    expect(value.origin).toBe('bundled');
    expect(value.refresh).toBe('timeout');
    expect(feedLine(value)).toContain(`bundled snapshot from ${snapshotDay} (live refresh timed out)`);
  });

  it('waits no longer than 1.5s by default', async () => {
    const { value, ms } = await timed(() => loadFeed({ cacheDir: tmp(), fetch: hang }));
    expect(ms).toBeGreaterThan(1300);
    expect(ms).toBeLessThan(2200);
    expect(value.refresh).toBe('timeout');
  });

  it('gives up on a response whose body never arrives', async () => {
    const stalled: typeof fetch = async () => new Response(new ReadableStream({ start() {} }), { status: 200 });
    const { value, ms } = await timed(() => loadFeed({ cacheDir: tmp(), fetch: stalled, timeoutMs: 150 }));
    expect(ms).toBeLessThan(1000);
    expect(value.refresh).toBe('timeout');
  });

  it('does not touch the network again right after a failure', async () => {
    const dir = tmp();
    let calls = 0;
    const down: typeof fetch = async () => {
      calls++;
      throw new TypeError('fetch failed');
    };
    const first = await loadFeed({ cacheDir: dir, fetch: down });
    expect(first.refresh).toBe('failed');
    expect(feedLine(first)).toContain('(live refresh failed)');
    const { value: second, ms } = await timed(() => loadFeed({ cacheDir: dir, fetch: down }));
    expect(calls).toBe(1);
    expect(ms).toBeLessThan(200);
    expect(second.refresh).toBe('backoff');
    expect(feedLine(second)).toContain('not retried');
    // Once the backoff window has passed it tries again, and a success clears it.
    const third = await loadFeed({ cacheDir: dir, fetch: ok, retryAfterMs: 0 });
    expect(third.refresh).toBe('fresh');
    expect(existsSync(join(dir, 'refresh-failed'))).toBe(false);
    expect((await loadFeed({ cacheDir: dir, fetch: down })).refresh).toBe('cached');
    expect(calls).toBe(1);
  });

  it('treats an HTTP error and a non-JSON body as a failed refresh', async () => {
    const http500: typeof fetch = async () => new Response('oops', { status: 500 });
    const html: typeof fetch = async () => new Response('<html>captive portal</html>', { status: 200 });
    expect((await loadFeed({ cacheDir: tmp(), fetch: http500 })).refresh).toBe('failed');
    const portal = await loadFeed({ cacheDir: tmp(), fetch: html });
    expect(portal.refresh).toBe('failed');
    expect(portal.origin).toBe('bundled');
  });

  it('says so when it runs offline, and never calls fetch', async () => {
    let calls = 0;
    const counting: typeof fetch = async () => {
      calls++;
      return ok('');
    };
    const feed = await loadFeed({ cacheDir: tmp(), offline: true, fetch: counting });
    expect(calls).toBe(0);
    expect(feed.refresh).toBe('offline');
    expect(feedLine(feed)).toContain(`bundled snapshot from ${snapshotDay} (offline)`);
  });

  it('works when the cache directory cannot be created', async () => {
    const file = join(tmp(), 'not-a-dir');
    writeFileSync(file, 'x');
    expect((await loadFeed({ cacheDir: join(file, 'cache'), fetch: ok })).refresh).toBe('fresh');
    expect((await loadFeed({ cacheDir: join(file, 'cache'), fetch: hang, timeoutMs: 50 })).refresh).toBe('timeout');
  });

  it('ignores a corrupt or truncated cache file', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'feed.json'), '{"fetchedAt":"2099-01-01T00:00:00.000Z","entries":[{"provider":"OpenAI","mod');
    const feed = await loadFeed({ cacheDir: dir, offline: true });
    expect(feed.origin).toBe('bundled');
  });

  it('keeps the cache intact when several runs refresh at once', async () => {
    const dir = tmp();
    const feeds = await Promise.all(Array.from({ length: 8 }, () => loadFeed({ cacheDir: dir, fetch: ok })));
    expect(feeds.every((f) => f.entries.length === bundledFeed().entries.length)).toBe(true);
    expect(readdirSync(dir)).toEqual(['feed.json']);
    expect((await loadFeed({ cacheDir: dir, offline: true })).origin).toBe('cache');
  });

  it('flags data that has gone stale', () => {
    const day = 86_400_000;
    const fetched = Date.parse(bundledFeed().fetchedAt);
    const now = fetched + 85 * day;
    expect(feedLine({ ...bundledFeed(), refresh: 'offline' }, now)).toContain('85 days old, run online to refresh');
    expect(feedLine(bundledFeed(), fetched + 15 * day)).not.toContain('days old');
  });
});
