import { describe, expect, it } from 'vitest';
import { recoverModelId } from '../src/index';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const load = async (name: string): Promise<any> => import(new URL(`../scripts/data/${name}`, import.meta.url).href);

const rows = (provider: string, n: number, extra: Record<string, unknown> = {}) =>
  Array.from({ length: n }, (_, i) => ({ provider, model_id: `${provider.toLowerCase()}-m${i}`, shutdown_date: '2026-01-01', last_observed: '2026-12-09', ...extra }));

describe('data check: feed vs snapshot', () => {
  it('passes when nothing changed', async () => {
    const { diffFeed } = await load('check.mjs');
    const snap = rows('OpenAI', 20);
    expect(diffFeed(snap, snap, '2026-12-10').problems).toEqual([]);
  });

  it('fails on a row that disappeared', async () => {
    const { diffFeed } = await load('check.mjs');
    const snap = rows('OpenAI', 20);
    const { problems } = diffFeed(snap, snap.slice(1), '2026-12-10');
    expect(problems).toEqual(['Row disappeared from the feed: OpenAI: openai-m0 (shutdown 2026-01-01)']);
  });

  it('does not count a display-name row it can recover as disappeared or invalid', async () => {
    const { diffFeed } = await load('check.mjs');
    const snap = [...rows('OpenAI', 20), { provider: 'Google Vertex', model_id: 'claude-sonnet-4-5', shutdown_date: '2026-12-08' }];
    const live = [
      ...rows('OpenAI', 20),
      { provider: 'Google Vertex', model_id: 'Claude Sonnet 4.5 on Google Cloud', deprecation_context: 'Claude Sonnet 4.5 on Google Cloud ( claude-sonnet-4-5 ) was deprecated', shutdown_date: '2026-12-08' },
    ];
    expect(diffFeed(snap, live, '2026-12-10').problems).toEqual([]);
  });

  it('fails on a new row whose ID is not an ID, but not on ones already in the snapshot', async () => {
    const { diffFeed } = await load('check.mjs');
    const known = { provider: 'OpenAI', model_id: 'Agent Builder' };
    const snap = [...rows('OpenAI', 20), known];
    const live = [...snap, { provider: 'OpenAI', model_id: 'graders for eval workflows' }];
    expect(diffFeed(snap, live, '2026-12-10').problems).toEqual(['New row with an invalid model ID: OpenAI: graders for eval workflows']);
  });

  it('fails when a provider loses more than 10% of its rows, or vanishes', async () => {
    const { diffFeed } = await load('check.mjs');
    const snap = [...rows('Groq', 20), ...rows('Cohere', 10)];
    const live = [...rows('Groq', 17)];
    const { problems } = diffFeed(snap, live, '2026-12-10');
    expect(problems).toContain('Provider lost more than 10% of its rows: Groq 20 -> 17');
    expect(problems).toContain('Provider missing from the feed: Cohere (had 10 rows)');
    // 18 of 20 is exactly 10%: not a failure on its own.
    expect(diffFeed(rows('Groq', 20), rows('Groq', 18), '2026-12-10').problems.filter((p: string) => p.startsWith('Provider'))).toEqual([]);
  });

  it('fails when the feed has not changed for more than 14 days', async () => {
    const { diffFeed } = await load('check.mjs');
    const old = rows('OpenAI', 20, { last_observed: '2026-11-20' });
    expect(diffFeed(old, old, '2026-12-04').problems).toEqual([]);
    expect(diffFeed(old, old, '2026-12-10').problems).toEqual(['The feed has not changed for 20 days (newest last_observed 2026-11-20)']);
  });
});

describe('data check: provider pages', () => {
  it('reports rows added, removed and changed since the file was written', async () => {
    const { diffSection } = await load('check.mjs');
    const stored = {
      entries: [
        { provider: 'Mistral', model_id: 'a', shutdown_date: '2026-12-31' },
        { provider: 'Mistral', model_id: 'b', shutdown_date: '2026-12-31' },
      ],
      rerouted: [{ provider: 'xAI', model_id: 'grok-3', to: 'grok-4.3', date: '2026-05-15' }],
    };
    const fresh = {
      entries: [
        { provider: 'Mistral', model_id: 'a', shutdown_date: '2027-01-31' },
        { provider: 'Mistral', model_id: 'c', shutdown_date: '2026-12-31', replacement_models: ['d'] },
      ],
      rerouted: [{ provider: 'xAI', model_id: 'grok-3', to: 'grok-4.3', date: '2026-05-15' }],
    };
    expect(diffSection('mistral', stored, fresh)).toEqual([
      'mistral: Mistral: a changed on the page: (shutdown 2026-12-31) -> (shutdown 2027-01-31)',
      'mistral: new entry from the page: Mistral: c (shutdown 2026-12-31, replacement d)',
      'mistral: entry no longer produced by the generator: Mistral: b (shutdown 2026-12-31)',
    ]);
  });

  it('reports a generator that fails, after one retry', async () => {
    const { checkPages } = await load('check.mjs');
    let calls = 0;
    const broken = async () => {
      calls++;
      throw new Error('page changed: table');
    };
    const flaky = async () => {
      if (calls++ < 3) throw new Error('interstitial');
      return { entries: [], rerouted: [], overrides: [] };
    };
    const out = await checkPages({ sections: {} }, { broken }, undefined, 0);
    expect(out.failures).toEqual(['broken: generator failed: page changed: table']);
    expect(calls).toBe(2);
    expect((await checkPages({ sections: {} }, { flaky }, undefined, 0)).failures).toEqual([]);
  });

  it('flags overrides that no longer do anything', async () => {
    const { staleOverrides } = await load('check.mjs');
    const live = [
      { provider: 'Azure', model_id: 'tts', shutdown_date: '2027-01-20', replacement_models: null },
      { provider: 'Azure', model_id: 'whisper', shutdown_date: '2026-12-15', replacement_models: null },
    ];
    expect(
      staleOverrides(
        [
          { provider: 'Azure', model_id: 'tts', shutdown_date: '2027-01-20' },
          { provider: 'Azure', model_id: 'whisper', shutdown_date: '2027-02-26' },
          { provider: 'Fireworks AI', model_id: 'gone', drop: true },
        ],
        live,
      ),
    ).toEqual(['Override for Azure: tts now agrees with upstream and can be removed', 'Override for Fireworks AI: gone matches no upstream row (removed upstream, or an entry the supplement adds)']);
  });

  it('keeps an override the live feed agrees with while the bundled snapshot still needs it', async () => {
    const { staleOverrides } = await load('check.mjs');
    const o = { provider: 'Azure', model_id: 'Cohere-Embed-V5-Fast', shutdown_date: '2027-08-10' };
    const live = [{ provider: 'Azure', model_id: 'Cohere-Embed-V5-Fast', shutdown_date: '2027-08-10' }];
    expect(staleOverrides([o], live, [{ ...live[0], shutdown_date: '2027-01-23' }])).toEqual([]);
    expect(staleOverrides([o], live, live)).toHaveLength(1);
  });

  it('writes a report that names each kind of finding', async () => {
    const { report } = await load('check.mjs');
    const text = report({ today: '2026-12-10', feed: { problems: ['p'], notes: [] }, pages: { changes: ['c'], failures: [] }, overrides: [] });
    expect(text).toContain('## Feed problems\n\n- p');
    expect(text).toContain('## Provider pages differ from data/supplement-generated.json\n\n- c');
    expect(text).not.toContain('Generators that failed');
  });
});

describe('ID recovery is the same in the scripts and the package', () => {
  it('agrees on every case', async () => {
    const { recoverId } = await load('lib.mjs');
    const cases: Array<[string, string | undefined]> = [
      ['gpt-4o', undefined],
      ['Claude Sonnet 4.5 on Google Cloud', 'Claude Sonnet 4.5 on Google Cloud ( claude-sonnet-4-5 ) was deprecated as of\nSeptember 29, 2026'],
      ['Claude Sonnet 4.5 on Google Cloud', 'Something else (claude-sonnet-4-5) entirely'],
      ['Agent Builder', 'Recommended replacement: [Agents SDK](https://x) (beta)'],
      ['A (b)', 'A (b) ( real-id ) text'],
      ['', 'x'],
    ];
    for (const [id, ctx] of cases) expect(recoverId(id, ctx), id).toBe(recoverModelId(id, ctx));
    expect(recoverModelId(cases[1]![0], cases[1]![1])).toBe('claude-sonnet-4-5');
    expect(recoverModelId(cases[2]![0], cases[2]![1])).toBeNull();
    expect(recoverModelId(cases[3]![0], cases[3]![1])).toBeNull();
  });
});
