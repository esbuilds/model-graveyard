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

  it('keys by the Bedrock ID and takes the latest EOL across Regions, including the reached-EOL list', async () => {
    const { default: generate } = await load('bedrock.mjs');
    const padding = Array.from({ length: 20 }, (_, i) => `\n- **Meta**\n  - **Model name:** M${i}\n  - **Model ID:** meta.m${i}-v1:0\n  - **Regions:** us-east-1\n  - **Legacy date:** January 7, 2026\n  - **EOL date:** July 7, 2026\n`).join('');
    const out = await generate(
      fakeFetch({
        'https://docs.aws.amazon.com/bedrock/latest/userguide/model-lifecycle-legacy.md': page + padding,
        'https://docs.aws.amazon.com/bedrock/latest/userguide/model-lifecycle.md': '# Model lifecycle\n\nNo models yet.',
      }),
    );
    const haiku = out.entries.find((e: { model_id: string }) => e.model_id === 'anthropic.claude-3-haiku-20240307-v1:0');
    expect(haiku).toMatchObject({ provider: 'AWS Bedrock', shutdown_date: '2026-11-27', deprecation_date: '2026-03-10' });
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
    '- [Mistral Large 4](/models/mistral-large-4-0.md) (v26.10 · `mistral-large-4`, `mistral-large-latest` · 1M context): Big.',
    '## Deprecated & retired models',
    '',
    '| Model | Version | API | Deprecation | Retirement | Alternative |',
    '| --- | --- | --- | --- | --- | --- |',
    '| [Codestral](/models/codestral-25-08.md) | `25.08` | `codestral-2508`, `codestral-latest` | 2026-11-30 | 2026-12-31 | - |',
    '| [Mistral Large 3](/models/mistral-large-3-25-12.md) | `25.12` | `mistral-large-2512` | 2026-10-31 | 2027-04-30 | [Mistral Large 4](/models/mistral-large-4-0.md) |',
    '| [Mistral Large 1.0](/models/mistral-large-1-0-24-02.md) | `24.02` | `mistral-large-2402` | 2024-11-30 | 2025-06-16 | [Mistral Large 3](/models/mistral-large-3-25-12.md) |',
    '| [Mathstral 7B](/models/mathstral-7b-0-1.md) | `0.1` | - | - | - | [Mistral Large 4](/models/mistral-large-4-0.md) |',
  ].join('\n');

  it('dates pinned names, leaves -latest aliases undated, and maps alternatives to API names', async () => {
    const { default: generate } = await load('mistral.mjs');
    // Pad past the "page changed" floor with distinct rows.
    const pad = Array.from({ length: 30 }, (_, i) => `| [M${i}](/models/m${i}.md) | \`1\` | \`m-${i}\` | 2025-01-01 | 2025-02-01 | - |`).join('\n');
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
    const split = 'Global and Data Zone: gpt-6-luna (2026-09-22) Regional: gpt-5.1 (2025-11-13)';
    expect(parseReplacement(split)).toEqual({ ids: ['gpt-6-luna', 'gpt-5.1'], note: split });
    expect(parseReplacement('microsoft--phi-4 (Foundry Managed Compute)').note).toContain('Managed Compute');
  });
});

describe('google', () => {
  const changelog = [
    '## October 6, 2026 {#10-06-2026}',
    'The `gemini-3.1-flash-image` model is',
    '    deprecated (no shutdown date announced).',
    '## February 18, 2025 {#02-18-2025}',
    '*   Gemini 1.0 Pro is no longer supported.',
    '## July 12, 2024 {#07-12-24}',
    '*   Support for Gemini 1.0 Pro Vision removed from Google AI services and tools.',
    '## June 12, 2024 {#06-12-204}',
    '*   Gemini 1.0 Pro Vision deprecated.',
    '## December 13 2023 {#12-13-23}',
    '*   gemini-pro: New text model',
    '*   gemini-pro-vision: New multimodal model',
  ].join('\n');
  const tr = (tag: string, cells: string[]) => `<tr>${cells.map((c) => `<${tag}>\n\n${c}\n\n</${tag}>`).join('')}</tr>`;
  const table = (...rows: string[][]) => `<table>${tr('th', ['Model', 'Release date', 'Shutdown date', 'Recommended replacement'])}${rows.map((r, i) => tr(i ? 'td' : 'th', r)).join('')}</table>`;
  const pages = (deprecations: string) =>
    fakeFetch({
      'https://ai.google.dev/gemini-api/docs/changelog.md.txt': changelog,
      'https://ai.google.dev/gemini-api/docs/deprecations.md.txt': deprecations,
    });
  const nano = `## Nano Banana models {#nano-banana-models}\n\n${table(['`gemini-nano-banana-3`', 'December 8, 2026', 'No shutdown date announced', ''], ['`gemini-3.1-flash-image`', 'May 28, 2026', 'No shutdown date announced', '`gemini-nano-banana-3`'])}\n`;

  it('reads {#id} headings and HTML tables whose first body row is all <th>', async () => {
    const { default: generate } = await load('gemini.mjs');
    const agents = `### Deprecated agents {#agents}\n\n${table(['`agent-a`', 'May 1, 2026', 'October 5, 2026', '`agent-b`'])}\n`;
    const out = await generate(pages(`${nano}\n${agents}`));
    const by = (id: string) => out.entries.find((e: { model_id: string }) => e.model_id === id);
    expect(by('gemini-pro')).toMatchObject({ shutdown_date: '2025-02-18', url: 'https://ai.google.dev/gemini-api/docs/changelog#02-18-2025' });
    expect(by('agent-a')).toMatchObject({ shutdown_date: '2026-10-05', replacement_models: ['agent-b'] });
    expect(by('gemini-3.1-flash-image')).toMatchObject({ shutdown_date: null, replacement_models: ['gemini-nano-banana-3'] });
  });

  it('fails when a table is gone, instead of reading the next section', async () => {
    const { default: generate } = await load('gemini.mjs');
    await expect(generate(pages(`### Deprecated agents {#agents}\n\nNone.\n\n${nano}`))).rejects.toThrow('no table under ### Deprecated agents');
  });
});
