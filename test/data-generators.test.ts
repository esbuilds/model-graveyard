import { describe, expect, it } from 'vitest';

// The generators are plain .mjs scripts (zero deps, no build); load them untyped.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const load = async (name: string): Promise<any> => import(new URL(`../scripts/data/${name}`, import.meta.url).href);
const fakeFetch = (pages: Record<string, string>) => async (url: string) => {
  if (!(url in pages)) throw new Error(`unexpected fetch ${url}`);
  return pages[url]!;
};

describe('generator helpers', () => {
  it('reads the date formats provider pages use', async () => {
    const { parseDate } = await load('lib.mjs');
    expect(parseDate('2027-04-14 3')).toBe('2027-04-14');
    expect(parseDate('November 13, 2026')).toBe('2026-11-13');
    expect(parseDate('Sept. 3, 2026')).toBe('2026-09-03');
    expect(parseDate('15 May 2026')).toBe('2026-05-15');
    expect(parseDate('May 2023')).toBeNull();
    expect(parseDate('To be announced')).toBeNull();
  });

  it('splits markdown tables, including :- separators', async () => {
    const { mdTables, backticked } = await load('lib.mjs');
    const [t] = mdTables('## Scheduled\n\n| Date | Model |\n| :- | :- |\n| 2026-12-18 | `a/b` or `c` |\n\ntext');
    expect(t.heading).toBe('Scheduled');
    expect(t.headers).toEqual(['Date', 'Model']);
    expect(t.rows).toEqual([['2026-12-18', '`a/b` or `c`']]);
    expect(backticked(t.rows[0][1])).toEqual(['a/b', 'c']);
  });

  it('reads HTML tables with headings, code IDs and footnotes', async () => {
    const { htmlTables } = await load('lib.mjs');
    const html = '<h2>Models</h2><h3>Retired</h3><table><tr><th>Model ID</th><th>Retirement date</th></tr><tr><td><code>gecko@003<sup>*</sup></code></td><td>2027-04-14<sup>3</sup></td></tr></table>';
    const [t] = htmlTables(html);
    expect(t.path).toEqual(['Models', 'Retired']);
    expect(t.headers).toEqual(['Model ID', 'Retirement date']);
    expect(t.rows[0][0].codes).toEqual(['gecko@003 *']);
    expect(t.rows[0][1].plain).toBe('2027-04-14');
  });

  it('refuses rows that would be dropped or misread later', async () => {
    const { row } = await load('lib.mjs');
    expect(() => row({ provider: 'X', model_id: 'Agent Builder', url: 'u' })).toThrow(/not a model ID/);
    expect(() => row({ provider: 'X', model_id: 'a', shutdown_date: 'May 2026', url: 'u' })).toThrow(/bad date/);
    expect(row({ provider: 'X', model_id: 'a', replacement_models: [], url: 'u' }).replacement_models).toBeNull();
  });
});

describe('bedrock', () => {
  const page = [
    '**Models with a scheduled EOL date**',
    '',
    '- **Anthropic**',
    '  - **Model name:** Claude 3 Haiku',
    '  - **Model ID:** anthropic.claude-3-haiku-20240307-v1:0',
    '  - **Regions:** ap-south-1 / **Legacy date:** October 10, 2026 / **EOL date:** November 13, 2026 / **Public extended access start date:** October 10, 2026',
    '  - **Regions:** ca-central-1 / **Legacy date:** October 15, 2026 / **EOL date:** November 27, 2026 / **Public extended access start date:** October 15, 2026',
    '',
    '- **Cohere**',
    '  - **Model name:** Command R\\+',
    '  - **Model ID:** cohere.command-r-plus-v1:0',
    '  - **Regions:** us-east-1, us-west-2',
    '  - **Legacy date:** February 19, 2026',
    '  - **EOL date:** August 19, 2026',
    '',
    '**Models that have reached EOL**',
    '',
    '- **Anthropic**',
    '  - **Model name:** Claude 3 Haiku',
    '  - **Model ID:** anthropic.claude-3-haiku-20240307-v1:0',
    '  - **Regions:** us-east-1 / **Legacy date:** March 10, 2026 / **EOL date:** September 10, 2026 / **Public extended access start date:** June 10, 2026',
    '',
    'For Amazon Bedrock usage, only the dates on this page apply.',
  ].join('\n');

  it('reads every Region group of a model', async () => {
    const { parseLifecycle } = await load('bedrock.mjs');
    const models = parseLifecycle(page);
    expect(models.map((m: { id: string }) => m.id)).toEqual(['anthropic.claude-3-haiku-20240307-v1:0', 'cohere.command-r-plus-v1:0', 'anthropic.claude-3-haiku-20240307-v1:0']);
    expect(models[0].groups.map((g: { eol: string }) => g.eol)).toEqual(['2026-11-13', '2026-11-27']);
    expect(models[1].groups).toEqual([{ regions: 'us-east-1, us-west-2', legacy: '2026-02-19', eol: '2026-08-19', eolText: 'August 19, 2026' }]);
  });

  it('keys by the Bedrock ID and takes the earliest EOL across Regions, including the reached-EOL list', async () => {
    const { default: generate } = await load('bedrock.mjs');
    const padding = Array.from({ length: 20 }, (_, i) => `\n- **Meta**\n  - **Model name:** M${i}\n  - **Model ID:** meta.m${i}-v1:0\n  - **Regions:** us-east-1\n  - **Legacy date:** January 7, 2026\n  - **EOL date:** July 7, 2026\n`).join('');
    const out = await generate(
      fakeFetch({
        'https://docs.aws.amazon.com/bedrock/latest/userguide/model-lifecycle-legacy.md': page + padding,
        'https://docs.aws.amazon.com/bedrock/latest/userguide/model-lifecycle.md': '# Model lifecycle\n\nNo models yet.',
      }),
    );
    const haiku = out.entries.find((e: { model_id: string }) => e.model_id === 'anthropic.claude-3-haiku-20240307-v1:0');
    expect(haiku).toMatchObject({ provider: 'AWS Bedrock', shutdown_date: '2026-09-10', deprecation_date: '2026-03-10' });
    expect(haiku.note).toContain('2026-11-27 (ca-central-1)');
    expect(out.entries.find((e: { model_id: string }) => e.model_id === 'cohere.command-r-plus-v1:0').note).toMatch(/^Command R\+\./);
  });

  it('fails loudly when the newer lifecycle page starts listing models', async () => {
    const { default: generate } = await load('bedrock.mjs');
    const pages = fakeFetch({
      'https://docs.aws.amazon.com/bedrock/latest/userguide/model-lifecycle-legacy.md': page,
      'https://docs.aws.amazon.com/bedrock/latest/userguide/model-lifecycle.md': '# Model lifecycle\n  - **Model ID:** x.y-v1:0',
    });
    await expect(generate(pages)).rejects.toThrow(/extend bedrock\.mjs/);
  });
});

describe('mistral', () => {
  const md = [
    '## Generalist models',
    '- [Mistral Large 4](/llms/models/mistral-large-4-0/llms.txt) (v26.10 · `mistral-large-4`, `mistral-large-latest` · 1M context): Big.',
    '## Deprecated & retired models',
    '',
    '| Model | Version | API | Deprecation | Retirement | Alternative |',
    '| --- | --- | --- | --- | --- | --- |',
    '| [Codestral](/llms/models/codestral-25-08/llms.txt) | `25.08` | `codestral-2508`, `codestral-latest` | 2026-11-30 | 2026-12-31 | - |',
    '| [Mistral Large 3](/llms/models/mistral-large-3-25-12/llms.txt) | `25.12` | `mistral-large-2512` | 2026-10-31 | 2027-04-30 | [Mistral Large 4](/llms/models/mistral-large-4-0/llms.txt) |',
    '| [Mistral Large 1.0](/llms/models/mistral-large-1-0-24-02/llms.txt) | `24.02` | `mistral-large-2402` | 2024-11-30 | 2025-06-16 | [Mistral Large 3](/llms/models/mistral-large-3-25-12/llms.txt) |',
    '| [Mathstral 7B](/llms/models/mathstral-7b-0-1/llms.txt) | `0.1` | - | - | - | [Mistral Large 4](/llms/models/mistral-large-4-0/llms.txt) |',
  ].join('\n');

  it('dates pinned names, leaves -latest aliases undated, and maps alternatives to API names', async () => {
    const { default: generate } = await load('mistral.mjs');
    // Pad past the "page changed" floor with distinct rows.
    const pad = Array.from({ length: 30 }, (_, i) => `| [M${i}](/llms/models/m${i}/llms.txt) | \`1\` | \`m-${i}\` | 2025-01-01 | 2025-02-01 | - |`).join('\n');
    const out = await generate(fakeFetch({ 'https://docs.mistral.ai/llms/models/llms.txt': `${md}\n${pad}` }));
    const by = (id: string) => out.entries.find((e: { model_id: string }) => e.model_id === id);
    expect(by('codestral-2508')).toMatchObject({ shutdown_date: '2026-12-31', deprecation_date: '2026-11-30', replacement_models: null });
    expect(by('codestral-latest')).toMatchObject({ shutdown_date: null, deprecation_date: '2026-11-30' });
    expect(by('codestral-latest').note).toContain('codestral-2508');
    expect(by('mistral-large-2512').replacement_models).toEqual(['mistral-large-4']);
    expect(by('mistral-large-2402').replacement_models).toEqual(['mistral-large-2512']);
    expect(out.skipped).toContainEqual({ model: 'Mathstral 7B', why: 'no API name on the page' });
  });
});

describe('deepseek', () => {
  it('reads the discontinuation and reroute entries, and fails when the wording is gone', async () => {
    const { default: generate } = await load('deepseek.mjs');
    const page = [
      '## Date: 2026-09-10',
      'Change the model name to `deepseek-flash` to call the latest V4.1 Flash model. The previous-generation models V4 Flash and V4 Flash Vision Exp have been retired; for compatibility, the model names `deepseek-v4-flash` and `deepseek-v4-flash-vision-exp` are temporarily routed to V4.1 Flash.',
      '## Date: 2026-04-24',
      'The two legacy API model names, `deepseek-chat` and `deepseek-reasoner`, will be discontinued in three months (2026-07-24).',
      '## Date: 2025-12-01',
    ].join('\n');
    const out = await generate(fakeFetch({ 'https://api-docs.deepseek.com/updates.md': page }));
    expect(out.entries.map((e: { model_id: string; shutdown_date: string }) => [e.model_id, e.shutdown_date])).toEqual([
      ['deepseek-chat', '2026-07-24'],
      ['deepseek-reasoner', '2026-07-24'],
    ]);
    expect(out.rerouted.map((r: { model_id: string; to: string }) => `${r.model_id}>${r.to}`)).toEqual(['deepseek-v4-flash>deepseek-flash', 'deepseek-v4-flash-vision-exp>deepseek-flash']);
    await expect(generate(fakeFetch({ 'https://api-docs.deepseek.com/updates.md': page.replace('(2026-07-24)', '(2026-08-24)') }))).rejects.toThrow(/page changed/);
  });
});

describe('azure', () => {
  it('keeps model IDs from a replacement cell and the wording when it names more', async () => {
    const { parseReplacement } = await load('azure.mjs');
    expect(parseReplacement('—')).toEqual({ ids: [], note: null });
    expect(parseReplacement('gpt-5.1 (2025-11-13)')).toEqual({ ids: ['gpt-5.1'], note: null });
    expect(parseReplacement('Cohere-embed-v5-fast, Cohere-embed-v5-pro')).toEqual({ ids: ['Cohere-embed-v5-fast', 'Cohere-embed-v5-pro'], note: null });
    const tts = parseReplacement('Azure Text to speech , MAI-Voice-2.1');
    expect(tts.ids).toEqual(['MAI-Voice-2.1']);
    expect(tts.note).toBe('Azure Text to speech, MAI-Voice-2.1');
    expect(parseReplacement('microsoft--phi-4 (Foundry Managed Compute)').note).toContain('Managed Compute');
  });
});
