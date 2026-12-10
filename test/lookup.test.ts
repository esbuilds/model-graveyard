import { describe, expect, it } from 'vitest';
import { bundledFeed, checkModel, idVariants, normalizeFeed } from '../src/index';
import { platformOf } from '../src/lookup';

// Every test runs against the real bundled feed snapshot, pinned to one date.
const feed = bundledFeed();
const today = '2026-12-05';
const check = (id: string, providers?: string[]) => checkModel(feed, id, { today, providers });

describe('bundled feed', () => {
  it('holds the real feed with junk rows removed', () => {
    expect(feed.origin).toBe('bundled');
    expect(feed.entries.length).toBeGreaterThan(400);
    for (const e of feed.entries) expect(e.id).not.toMatch(/[\s,]/);
    expect(feed.index.has('agent builder')).toBe(false);
    const providers = new Set(feed.entries.map((e) => e.provider));
    for (const p of ['OpenAI', 'Anthropic', 'Google']) expect(providers.has(p)).toBe(true);
  });

  it('turns empty shutdown dates into null', () => {
    const cohere = feed.index.get('command-r')?.[0];
    expect(cohere?.shutdownDate).toBeNull();
  });
});

describe('checkModel', () => {
  it('reports a retired OpenAI model with its replacement', () => {
    const r = check('gpt-4-turbo');
    expect(r).toMatchObject({
      status: 'retired',
      matched: 'exact',
      provider: 'OpenAI',
      shutdownDate: '2026-10-23',
      daysUntilShutdown: -43,
      replacements: ['gpt-5.6-sol'],
    });
  });

  it('reports a model with a future shutdown date as retiring', () => {
    const r = check('gpt-5');
    expect(r).toMatchObject({ status: 'retiring', provider: 'OpenAI', shutdownDate: '2026-12-11', daysUntilShutdown: 6 });
    expect(r.currentReplacement).toBe('gpt-6.2-sol');
  });

  it('flips to retired once the date arrives', () => {
    expect(checkModel(feed, 'gpt-5', { today: '2026-12-11' }).status).toBe('retired');
    expect(checkModel(feed, 'gpt-5', { today: '2026-12-10' }).status).toBe('retiring');
  });

  it('prefers the first-party listing and keeps Azure out unless asked', () => {
    const r = check('gpt-5');
    expect(r.provider).toBe('OpenAI');
    expect(r.alsoListed).toContainEqual(expect.objectContaining({ provider: 'Azure', shutdownDate: '2027-02-09' }));
    expect(check('gpt-5', ['azure'])).toMatchObject({ provider: 'Azure', shutdownDate: '2027-02-09' });
  });

  it('does not flag an ID that only a reseller lists', () => {
    const r = check('gpt-5.2');
    expect(r.status).toBe('not_listed');
    expect(r.alsoListed.map((o) => o.provider)).toEqual(['Azure']);
    expect(check('gpt-5.2', ['all']).provider).toBe('Azure');
  });

  it('returns not_listed for unknown and current IDs', () => {
    expect(check('claude-opus-5-5').status).toBe('not_listed');
    expect(check('definitely-not-a-model').status).toBe('not_listed');
  });

  it('is case-insensitive', () => {
    expect(check('GPT-4-Turbo').status).toBe('retired');
  });

  it('follows the replacement chain past retired replacements', () => {
    const r = check('text-davinci-003');
    expect(r.status).toBe('retired');
    expect(r.replacements).toEqual(['gpt-3.5-turbo-instruct']);
    // gpt-3.5-turbo-instruct was itself shut down on 2026-09-28.
    expect(check('gpt-3.5-turbo-instruct').status).toBe('retired');
    expect(r.currentReplacement).not.toBe('gpt-3.5-turbo-instruct');
    expect(check(r.currentReplacement!).status).not.toBe('retired');
  });

  it('marks dateless deprecations as deprecated', () => {
    expect(check('command-r')).toMatchObject({ status: 'deprecated', provider: 'Cohere', shutdownDate: null, daysUntilShutdown: null });
  });

  it('finds gemini-1.5-flash through the supplement', () => {
    expect(check('gemini-1.5-flash')).toMatchObject({ status: 'retired', provider: 'Google', shutdownDate: '2025-09-29' });
  });
});

describe('ID normalization', () => {
  it('strips gateway prefixes', () => {
    expect(check('models/gemini-2.0-flash')).toMatchObject({ status: 'retired', matched: 'normalized', modelId: 'gemini-2.0-flash' });
    expect(check('openai/gpt-4-turbo')).toMatchObject({ status: 'retired', matched: 'normalized' });
    expect(check('openrouter/openai/gpt-4-turbo').modelId).toBe('gpt-4-turbo');
  });

  it('keeps provider IDs that contain slashes intact', () => {
    expect(check('meta-llama/llama-4-scout-17b-16e-instruct')).toMatchObject({ matched: 'exact', provider: 'Groq' });
    expect(check('accounts/fireworks/models/gpt-oss-120b')).toMatchObject({ matched: 'exact', provider: 'Fireworks AI' });
  });

  it('reads Bedrock and Vertex spellings of Anthropic IDs without borrowing Anthropic dates', () => {
    // Bedrock lists its own date for claude-3-haiku (2026-11-27, last Region), not Anthropic's.
    expect(check('us.anthropic.claude-3-haiku-20240307-v1:0')).toMatchObject({ provider: 'AWS Bedrock', shutdownDate: '2026-11-27' });
    // Bedrock does not list claude-3-opus: no finding, with Anthropic's date shown as context.
    const unlisted = check('us.anthropic.claude-3-opus-20240229-v1:0');
    expect(unlisted.status).toBe('not_listed');
    expect(unlisted.alsoListed).toContainEqual(expect.objectContaining({ provider: 'Anthropic', modelId: 'claude-3-opus-20240229' }));
    expect(check('claude-3-5-sonnet@20240620')).toMatchObject({ provider: 'Google Vertex', matched: 'normalized' });
  });

  it('reads fine-tune IDs', () => {
    expect(check('ft:gpt-3.5-turbo-0125:acme::abc123')).toMatchObject({ status: 'retired', modelId: 'gpt-3.5-turbo-0125' });
  });

  it('resolves undated Anthropic aliases to the dated snapshot', () => {
    expect(check('claude-3-5-sonnet-latest')).toMatchObject({ status: 'retired', matched: 'alias', provider: 'Anthropic' });
    expect(check('claude-sonnet-4-5')).toMatchObject({ status: 'retired', matched: 'alias', modelId: 'claude-sonnet-4-5-20250929' });
    expect(check('claude-opus-4-5')).toMatchObject({ status: 'retiring', modelId: 'claude-opus-4-5-20251101', shutdownDate: '2027-01-22' });
    // claude-opus-4 must not swallow claude-opus-4-1 or claude-opus-4-5.
    expect(check('claude-opus-4').modelId).toBe('claude-opus-4-20250514');
    expect(check('claude-opus-4-8').status).toBe('not_listed');
  });

  it('never applies a first-party date to a Bedrock, Azure or Vertex ID', () => {
    // Anthropic shut claude-opus-4-1 down on 2026-08-05; Bedrock serves it into 2027.
    for (const id of [
      'us.anthropic.claude-opus-4-1-20250805-v1:0',
      'bedrock/anthropic.claude-opus-4-1-20250805-v1:0',
      'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-opus-4-1-20250805-v1:0',
    ]) {
      expect(check(id), id).toMatchObject({ provider: 'AWS Bedrock', status: 'retiring', shutdownDate: '2027-01-08' });
    }
    // Vertex retired gemini-2.5-pro on its own date; Google's API reroutes it instead.
    expect(check('vertex_ai/gemini-2.5-pro')).toMatchObject({ provider: 'Google Vertex', shutdownDate: '2026-10-20' });
    expect(check('gemini-2.5-pro')).toMatchObject({ provider: 'Google', status: 'rerouted' });
    // A platform form with no listing on that platform: not_listed, first-party date as context.
    expect(check('vertex_ai/gemini-1.5-pro-002')).toMatchObject({ provider: 'Google Vertex', status: 'retired' });
    expect(check('azure/gpt-4-turbo')).toMatchObject({ status: 'not_listed' });
    // Azure lists gpt-5 itself, on its own date.
    expect(check('azure/gpt-5')).toMatchObject({ provider: 'Azure', shutdownDate: '2027-02-09' });
    // Vertex lists partner models with @versions.
    expect(check('claude-3-5-sonnet@20240620')).toMatchObject({ provider: 'Google Vertex', status: 'retired' });
    // Gateway prefixes that are not platforms keep the first-party date.
    expect(check('openai/gpt-5')).toMatchObject({ provider: 'OpenAI', shutdownDate: '2026-12-11' });
  });

  it('detects the platform an ID is written for', () => {
    expect(platformOf('us.anthropic.claude-3-haiku-20240307-v1:0')).toBe('awsbedrock');
    expect(platformOf('meta.llama3-70b-instruct-v1:0')).toBe('awsbedrock');
    expect(platformOf('azure_ai/gpt-4o')).toBe('azure');
    expect(platformOf('publishers/anthropic/models/claude-3-haiku@20240307')).toBe('googlevertex');
    expect(platformOf('gemini-1.5-pro@002')).toBe('googlevertex');
    expect(platformOf('accounts/fireworks/models/devstral-small-2505')).toBe('fireworksai');
    expect(platformOf('together_ai/openai/gpt-oss-120b')).toBe('togetherai');
    expect(platformOf('groq/llama3-70b-8192')).toBe('groq');
    for (const id of ['gpt-5', 'openai/gpt-5', 'anthropic/claude-3.5-sonnet', 'models/gemini-pro', 'ft:gpt-4o-mini-2024-07-18:acme::x']) {
      expect(platformOf(id)).toBeNull();
    }
  });

  it('judges host-prefixed IDs by the host, never by the model maker', () => {
    // Mistral retired its own devstral-small-2505; that says nothing about Fireworks' copy.
    expect(check('devstral-small-2505', ['all']).provider).toBe('Mistral');
    expect(check('accounts/fireworks/models/devstral-small-2505').status).toBe('not_listed');
    expect(check('groq/gpt-4-turbo').status).toBe('not_listed');
    expect(check('groq/llama3-70b-8192').provider).toBe('Groq');
    // Together writes Hugging Face names that other hosts serve too: only its own prefix counts.
    expect(check('openai/gpt-oss-120b').provider).not.toBe('Together AI');
    expect(check('together_ai/openai/gpt-oss-120b').provider).toBe('Together AI');
  });

  it('reads OpenRouter variant suffixes and Vertex v2 naming', () => {
    expect(check('anthropic/claude-3.5-sonnet:beta')).toMatchObject({ modelId: 'claude-3-5-sonnet-20241022', status: 'retired' });
    expect(idVariants('claude-3-5-sonnet-v2')).toContain('claude-3-5-sonnet-20241022');
    expect(idVariants('anthropic.claude-3-sonnet-20240229-v1')).toContain('anthropic.claude-3-sonnet-20240229-v1:0');
  });

  it('marks a dated snapshot of a shut-down model as shut down, and says it inferred that', () => {
    expect(check('o1-mini-2024-09-12')).toMatchObject({ status: 'retired', modelId: 'o1-mini', inferred: 'snapshot-of-retired-model' });
    // A snapshot of a model that is only retiring is left alone: the snapshot may have its own row.
    expect(check('gpt-5-2099-01-01').status).toBe('not_listed');
    expect(check('gpt-5').inferred).toBeUndefined();
  });

  it('covers long-dead and newly announced IDs from the supplement', () => {
    expect(check('gemini-pro')).toMatchObject({ status: 'retired', shutdownDate: '2025-02-18' });
    expect(check('gemini-pro-vision')).toMatchObject({ status: 'retired', shutdownDate: '2024-07-12' });
    expect(check('claude-instant-1')).toMatchObject({ status: 'retired', inferred: 'alias-of-retired-model' });
    expect(check('deepseek-chat')).toMatchObject({ status: 'retired', provider: 'DeepSeek', currentReplacement: 'deepseek-flash' });
    expect(check('gpt-4o')).toMatchObject({ status: 'retiring', shutdownDate: '2027-01-14', inferred: 'all-snapshots-listed' });
    expect(check('gpt-4.1-mini')).toMatchObject({ status: 'retiring', currentReplacement: 'gpt-6-luna' });
  });

  it('lists variants most specific first', () => {
    expect(idVariants('Models/Gemini-2.0-Flash')).toEqual(['models/gemini-2.0-flash', 'gemini-2.0-flash']);
  });
});

describe('normalizeFeed', () => {
  it('drops rows that are not model IDs and bad dates', () => {
    const f = normalizeFeed([
      { provider: 'OpenAI', model_id: 'Agent Builder', shutdown_date: '2026-11-30' },
      { provider: 'OpenAI', model_id: 'fake-model-1', shutdown_date: 'soon', replacement_models: ['ok-model', 'see the docs'] },
      { provider: 'OpenAI', model_id: 'fake-model-1', shutdown_date: '2026-01-01' },
    ]);
    expect(f.index.has('agent builder')).toBe(false);
    const rows = f.index.get('fake-model-1')!;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ shutdownDate: null, replacements: ['ok-model'] });
  });
});
