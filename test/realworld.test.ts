import { describe, expect, it } from 'vitest';
import { bundledFeed, checkModel, exitCode, formatPretty, scanFileText, scanText } from '../src/index';

// Every case here is a line the v1 scanner got wrong on a real public repo
// (langchainjs, vercel/ai, llama_index, openai-cookbook), checked by hand.
const feed = bundledFeed();
const today = '2026-12-05';
const code = (text: string, file = 'src/app.ts') => scanFileText(file, text, feed, { today }).map((f) => f.text);

describe('false positives found on real repos', () => {
  it('ignores capitalised model names in prose', () => {
    // vercel/ai examples: description: 'Uses OpenAI GPT-4, AI SDK, and Next.js.'
    expect(code(`description: 'Uses OpenAI GPT-4, AI SDK, and Next.js.',`)).toEqual([]);
    expect(code(`const title = "GPT-4";`)).toEqual([]);
    expect(scanText('Correlation with GPT-4: 0.92', feed, { today })).toEqual([]);
    expect(scanText('Generate the response using the LLM (Gemini-1.5-flash)', feed, { today })).toEqual([]);
    // The lowercase ID is still found.
    expect(code(`const model = "gpt-4";`)).toEqual(['gpt-4']);
  });

  it('needs "model" near an ambiguous ID, not anywhere on the line', () => {
    // NVlabs/ToolOrchestra ifeval/instructions_util.py: a 15k-char English word list that also contains "model".
    const words = `WORDS = ["board", "she", "key", "command", "party"${', "x"'.repeat(30)}, "model", "spring"]`;
    expect(code(words, 'util.py')).toEqual([]);
    expect(code(`client.responses.create(model="o3", input=x)`, 'a.py')).toEqual(['o3']);
    expect(code(`co.chat(message=m, model="command")`, 'a.py')).toEqual(['command']);
  });

  it('ignores prefix and substring tests', () => {
    // langchainjs chat_models/universal.ts
    expect(code(`modelName.startsWith("o1") ||`)).toEqual([]);
    expect(code(`} else if (modelName.startsWith("command")) {`)).toEqual([]);
    expect(code(`if (model.startsWith("gpt-5") && !model.startsWith("gpt-5-chat")) return true;`)).toEqual([]);
    expect(code(`if (modelName.startsWith("gpt-4-")) {`)).toEqual([]);
    expect(code(`if (id.includes('gpt-4')) return 8192;`)).toEqual([]);
    expect(code(`if strings.HasPrefix(model, "gpt-4") {`, 'main.go')).toEqual([]);
    // Only method calls count: a function whose name merely ends in "test" or "search" is a real use.
    expect(code(`const m = getLatest("gpt-4");`)).toEqual(['gpt-4']);
    expect(code(`research("gpt-4")`, 'x.py')).toEqual(['gpt-4']);
    // llama_index openai/utils.py and tests
    expect(code(`return not model.startswith("o1-mini") and any(`, 'utils.py')).toEqual([]);
    expect(code(`assert "claude-2.1" in caplog.text`, 'test_llm.py')).toEqual([]);
  });

  it('ignores regex and template fragments', () => {
    // vercel/ai anthropic-model-catalog.ts and xai-model-catalog.ts
    expect(code(`matches: modelId => /claude-opus-4(?:-|@)/.test(modelId),`)).toEqual([]);
    expect(code(`pattern: /^grok-4\\.20(-\\d{4})?-(non-)?reasoning/,`)).toEqual([]);
    expect(code('const id = `gpt-4-${suffix}`;')).toEqual([]);
    expect(code('const id = `gpt-4${suffix}`;')).toEqual([]);
    expect(code(`glob("gpt-4*")`)).toEqual([]);
  });

  it('ignores model names in links to docs and news, keeps API endpoints', () => {
    // llama_index examples/cookbooks/anthropic_haiku.ipynb
    expect(code(`const link = "https://www.anthropic.com/news/claude-3-haiku";`)).toEqual([]);
    expect(code(`const docs = "https://platform.openai.com/docs/models/gpt-4";`)).toEqual([]);
    // vercel/ai amazon-bedrock-anthropic-provider.test.ts
    const bedrock = `'https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-3-sonnet-20240229-v1%3A0/invoke',`;
    // The ID in the URL is read as a Bedrock ID, so Anthropic's own shutdown date is not applied to it.
    const found = scanFileText('provider.test.ts', bedrock, feed, { today });
    expect(found).toHaveLength(1);
    expect(found[0]!.result).toMatchObject({ provider: 'AWS Bedrock', modelId: 'anthropic.claude-3-sonnet-20240229-v1:0' });
    expect(code(`fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash")`)).toHaveLength(1);
    expect(code(`const ws = "wss://api.openai.com/v1/realtime?model=gpt-4o-realtime-preview";`)).toEqual(['gpt-4o-realtime-preview']);
  });

  it('ignores comments', () => {
    // langchainjs tests: "// gemini-1.5-flash-002: Test fails with nonsensical output"
    expect(code(`// gemini-1.5-flash-002: Test fails with nonsensical output`)).toEqual([]);
    expect(code(` *   model: "gpt-4",`)).toEqual([]);
    expect(code(`seed: 123, // causes warning with "gpt-5-nano"`)).toEqual([]);
    expect(code(`#model="o4-mini",`, 'pm.py')).toEqual([]);
    expect(code(`    # resolves to "gpt-4-0314" before 2023-06-27`, 'utils.py')).toEqual([]);
    expect(scanFileText('config.yaml', '# model: gpt-4-turbo\nmodel: gpt-4-turbo # main\n', feed, { today }).map((f) => f.line)).toEqual([2]);
    // A URL is not a comment.
    expect(code(`const u = "http://localhost:8787/v1/models/gpt-4";`)).toHaveLength(1);
  });

  it('in source code, only counts an ID that opens a string', () => {
    // vercel/ai open-telemetry.test.ts and openai-chat-language-model.ts
    expect(code(`const chatSpan = getExportedSpan(exporter, 'chat gpt-4');`)).toEqual([]);
    expect(code(`'priority processing is only available for supported models (gpt-4, gpt-5, gpt-5-mini, o3, o4-mini)',`)).toEqual([]);
    expect(code(`it('should include response_format for dall-e-3', async () => {`)).toEqual([]);
    // openai-cookbook: label='o4-mini medium simple prompt'
    expect(code(`plt.hist(scores, label='o4-mini medium simple prompt')`, 'plot.py')).toEqual([]);
    expect(code(`raise ValueError("gpt-4-turbo accepts up to 4 speakers")`, 'x.py')).toEqual([]);
    // llama_index test_markdown_element.py: a Markdown table inside a Python string
    expect(code(`| [gpt-3.5-turbo](https://colab.research.google.com/drive/1oVq) (openai) |`, 'test.py')).toEqual([]);
    // Real calls in the same files.
    expect(code(`model: openai('gpt-4'),`)).toEqual(['gpt-4']);
    expect(code(`llm = OpenAI(model="gpt-3.5-turbo", temperature=0)`, 'x.py')).toEqual(['gpt-3.5-turbo']);
    expect(code(`{ "model": "gpt-4" }`, 'config.json')).toEqual(['gpt-4']);
  });

  it('still accepts bare IDs in config formats and shell', () => {
    expect(code('model: gpt-4-turbo\n', 'config.yaml')).toEqual(['gpt-4-turbo']);
    expect(code('OPENAI_MODEL=gpt-4-turbo\n', '.env.production')).toEqual(['gpt-4-turbo']);
    expect(code('llm --model gpt-4-turbo "hi"\n', 'run.sh')).toEqual(['gpt-4-turbo']);
    expect(code('ENV MODEL=gpt-4-turbo\n', 'Dockerfile')).toEqual(['gpt-4-turbo']);
    expect(code('model = "gpt-4-turbo"\n', 'settings.toml')).toEqual(['gpt-4-turbo']);
  });

  it('does not report word-like IDs written in backticks', () => {
    // langchainjs examples/openai_openapi.yaml
    const line = 'description: ID of the model to use. You can select one of `ada`, `babbage`, `curie`, or `davinci`.';
    expect(scanFileText('openapi.yaml', line, feed, { today })).toEqual([]);
    expect(scanFileText('openapi.yaml', '"search_model": "ada",', feed, { today })).toHaveLength(1);
  });
});

// Census of 286 popular repos, 2026-12-09: lines that named gpt-5 or o3 without calling them.
describe('false positives from the 2026-12 census', () => {
  it('ignores prefix tests written with a tuple, a list, Rust, or a trailing dot', () => {
    expect(code(`if reasoning_effort and str(model).startswith(("o1", "o3", "o4", "gpt-5")):`, 'a.py')).toEqual([]);
    expect(code(`return normalized.startswith(("gpt-5", "gpt-6", "o1", "o3", "o4"))`, 'a.py')).toEqual([]);
    expect(code(`if family == 'openai' and normalized_name.startswith(('gpt-5', 'o1', 'o3', 'o4')):`, 'a.py')).toEqual([]);
    expect(code(`model.starts_with("o3") || model.starts_with("o4") || model.starts_with("gpt-5")`, 'a.rs')).toEqual([]);
    expect(code(`input.model.api.id.includes("gpt-5.") &&`)).toEqual([]);
    expect(code(`and any(token in model for token in ("gpt-5", "o1", "o3", "o4"))`, 'a.py')).toEqual([]);
    expect(code(`return any(x in model_lower for x in ["gpt-5", "gpt-6", "o1", "o3"])`, 'a.py')).toEqual([]);
    // A list of models to run is still a list of models.
    expect(code(`for model in ["gpt-5", "gpt-4.1"]:`, 'a.py')).toEqual(['gpt-5', 'gpt-4.1']);
  });

  it('ignores an ID quoted inside a longer string', () => {
    expect(code(`'Model-only (reuse current provider): { "mini": { "model": "gpt-5-mini" } }. ' +`)).toEqual([]);
    expect(code(`+ '  { "scope": { "modelId": "openai/gpt-5" }, "reasoning": { "level": "high" } },'`)).toEqual([]);
    expect(code(`'filter expression, e.g. \`metadata["model"] == "gpt-5" and repetitions > 1\`.'`, 'a.py')).toEqual([]);
    expect(code(`    brigade config set agents.defaults.model.fallbacks '["claude-sonnet-4-6", "gpt-5"]'`, 'a.sh')).toEqual([]);
    expect(code(`t016: "/model te permite cambiar de modelo; prueba /model sonnet o /model gpt-5."`, 'es.yaml')).toEqual([]);
    // The ID as the whole string still counts, in code, in config and inside a template expression.
    expect(code(`const model = "gpt-5";`)).toEqual(['gpt-5']);
    expect(code(`model: "gpt-5"`, 'c.yaml')).toEqual(['gpt-5']);
    expect(code('const url = `${base}/chat?model=${opts.model ?? "gpt-5"}`;')).toEqual(['gpt-5']);
    // A SQL default in a Drizzle snapshot: the inner string is the whole value, so it counts.
    expect(code(`          "default": "'claude-3-7-sonnet-latest'"`, '0079_snapshot.json')).toEqual(['claude-3-7-sonnet-latest']);
  });

  it('ignores placeholders and examples', () => {
    expect(code(`placeholder: claude-opus-4-1, gpt-5, or qwen3`, 'bug-report.yml')).toEqual([]);
    expect(code(`placeholder: "e.g. bu-1.0, gpt-5-mini, claude-4-5-sonnet, gemini-2.0-flash, etc."`, 'b.yml')).toEqual([]);
    expect(code(`modelIdPlaceholder: "على سبيل المثال أوبيناي /gpt-5",`)).toEqual([]);
  });

  it('ignores Python docstrings and backticked prose', () => {
    const doc = ['def rerank(q):', '    """Rerank.', '', '    model (str): LLM model to use. Defaults to "gpt-5-mini".', "    agent = Agent('openai:gpt-5')", '    """', '    return call(model="gpt-5")'].join('\n');
    const found = scanFileText('llm.py', doc, feed, { today });
    expect(found.map((f) => [f.text, f.line])).toEqual([['gpt-5', 7]]);
    expect(code('``claude-haiku-4.5``, ``gpt-5-mini``, ...), so a gateway-routed model id', 'a.py')).toEqual([]);
    expect(code('"evidence": "Report gives pricing for `gpt-5` ($1.25/$10.00)"', 'r.json')).toEqual([]);
  });
});

// Google's deprecation page, 2026-12-09: these endpoints route requests to a newer model
// instead of failing. Calling them "retired, requests fail today" was wrong.
describe('models a provider reroutes instead of shutting down', () => {
  const on = (id: string) => checkModel(feed, id, { today: '2026-12-09' });

  it('reports them as rerouted, with the model that now serves the request', () => {
    const flash = on('gemini-2.5-flash');
    expect([flash.status, flash.reroutedTo]).toEqual(['rerouted', 'gemini-3.5-flash-lite']);
    expect([on('gemini-2.5-pro').status, on('gemini-2.5-pro').reroutedTo]).toEqual(['rerouted', 'gemini-3.8-flash']);
    expect(on('models/gemini-2.5-pro').status).toBe('rerouted');
    expect(on('gemini-embedding-2-preview').reroutedTo).toBe('gemini-embedding-2');
    // Announced, not yet in effect.
    expect([on('gemini-4-argon').status, on('gemini-4-argon').daysUntilShutdown]).toEqual(['rerouted', 6]);
    // A real shutdown is unaffected.
    expect(on('gemini-1.5-flash').status).toBe('retired');
  });

  it('warns without failing the build, in its own section', () => {
    expect(exitCode([on('gemini-2.5-flash'), on('gemini-4-argon')])).toBe(0);
    const findings = scanFileText('a.py', 'm1 = genai.GenerativeModel("gemini-2.5-flash")\nm2 = GenerativeModel("gemini-4-argon")', feed, { today: '2026-12-09' });
    const out = formatPretty({ today: '2026-12-09', filesScanned: 1, findings: findings.map((f) => ({ ...f, file: 'a.py' })) }, feed, { color: false });
    expect(out).toContain('REROUTED  requests still work, but a newer model answers them');
    expect(out).toContain('rerouted to gemini-3.5-flash-lite since 2026-12-01');
    expect(out).toContain('reroutes to gemini-4-carbon on 2026-12-15 (in 6 days)');
    expect(out).not.toContain('RETIRED');
  });
});

describe("hosts of other labs' models", () => {
  it('does not apply Groq retirements to the same weights on another host', () => {
    // vercel/ai huggingface and deepinfra catalogs, llama_index nvidia/utils.py, langchainjs openrouter profiles
    for (const id of [
      'deepseek-ai/DeepSeek-R1-Distill-Llama-70B',
      'deepseek-ai/deepseek-r1-distill-qwen-32b',
      'deepseek/deepseek-r1-distill-llama-70b',
      'qwen/qwen3-32b:free',
      'together/llama3-70b-8192',
    ]) {
      // Together AI lists deepseek-ai/DeepSeek-R1-Distill-Llama-70B under that exact ID, so it can match
      // there; what must not happen is a Groq date on it.
      const r = checkModel(feed, id, { today });
      expect(r.provider, id).not.toBe('Groq');
      if (r.provider !== 'Together AI') expect(r.status, id).toBe('not_listed');
    }
    const groq = scanFileText('src/app.ts', `'deepseek-ai/DeepSeek-R1-Distill-Llama-70B': {`, feed, { today }).filter((f) => f.result.provider === 'Groq');
    expect(groq).toEqual([]);
  });

  it('still matches the host ID as written, and behind its own prefix', () => {
    expect(checkModel(feed, 'deepseek-r1-distill-llama-70b', { today })).toMatchObject({ status: 'retired', provider: 'Groq', matched: 'exact' });
    expect(checkModel(feed, 'qwen/qwen3-32b', { today })).toMatchObject({ status: 'retired', provider: 'Groq' });
    expect(checkModel(feed, 'groq/llama3-70b-8192', { today })).toMatchObject({ status: 'retired', provider: 'Groq', matched: 'normalized' });
    // vercel/ai registry example: registry.languageModel('groq:llama-3.1-8b-instant')
    expect(checkModel(feed, 'groq:llama-3.1-8b-instant', { today })).toMatchObject({ status: 'retired', provider: 'Groq' });
  });

  it('keeps resolving first-party IDs behind gateway prefixes', () => {
    expect(checkModel(feed, 'openrouter/anthropic/claude-2.1', { today }).status).toBe('retired');
    expect(checkModel(feed, 'openai:gpt-4', { today }).status).toBe('retired');
  });
});

describe('misses found on real repos', () => {
  it('resolves OpenRouter-style Claude IDs written with a dot', () => {
    expect(checkModel(feed, 'anthropic/claude-3.5-sonnet', { today })).toMatchObject({ status: 'retired', provider: 'Anthropic', matched: 'alias' });
    expect(checkModel(feed, 'anthropic/claude-3.7-sonnet', { today }).modelId).toBe('claude-3-7-sonnet-20250219');
    // Real dotted IDs keep matching exactly.
    expect(checkModel(feed, 'claude-2.1', { today })).toMatchObject({ modelId: 'claude-2.1', matched: 'exact' });
  });
});

describe('notebooks', () => {
  const cell = (cell_type: string, source: string[], extra: object = {}) => ({ cell_type, metadata: {}, source, ...extra });
  const notebook = (cells: object[], indent: number | undefined = 1) => JSON.stringify({ cells, metadata: {}, nbformat: 4, nbformat_minor: 5 }, null, indent);

  it('scans code cells only, not markdown or outputs', () => {
    // openai-cookbook and llama_index notebooks: prose and printed tables dominated the v1 report.
    const nb = notebook([
      cell('markdown', ['## 3. Tips for instructing gpt-3.5-turbo-0301\n', 'We compare "gpt-4" with others.']),
      cell('code', ['from openai import OpenAI\n', 'client.chat.completions.create(\n', '    model="gpt-3.5-turbo",\n', ')'], {
        outputs: [{ output_type: 'stream', text: ['"model": "gpt-4-0613",\n', 'gpt-4             1204\n'] }],
      }),
    ]);
    const found = scanFileText('demo.ipynb', nb, feed, { today });
    expect(found.map((f) => f.text)).toEqual(['gpt-3.5-turbo']);
    // The location points into the .ipynb file itself.
    const line = nb.split('\n')[found[0]!.line - 1]!;
    expect(line).toContain('model=\\"gpt-3.5-turbo\\"');
    expect(line.slice(found[0]!.column - 1)).toMatch(/^gpt-3\.5-turbo/);
  });

  it('gives identical lines in different cells their own location', () => {
    // openai-cookbook o1/Using_chained_calls_for_o1_structured_outputs.ipynb repeated one line in two cells.
    const nb = notebook([cell('code', ['    model="o1-preview",\n']), cell('markdown', ['text']), cell('code', ['x = 1\n', '    model="o1-preview",\n'])]);
    const lines = scanFileText('a.ipynb', nb, feed, { today }).map((f) => f.line);
    expect(lines).toHaveLength(2);
    expect(new Set(lines).size).toBe(2);
  });

  it('handles a notebook saved on one line, string sources, and broken JSON', () => {
    const compact = notebook([cell('code', ['m = "gpt-4"\n'])], undefined);
    expect(scanFileText('a.ipynb', compact, feed, { today }).map((f) => f.text)).toEqual(['gpt-4']);
    const stringSource = JSON.stringify({ cells: [{ cell_type: 'code', source: 'a = 1\nm = "gpt-4"\n' }] }, null, 1);
    expect(scanFileText('a.ipynb', stringSource, feed, { today })).toHaveLength(1);
    expect(scanFileText('a.ipynb', '{"cells": [', feed, { today })).toEqual([]);
    expect(scanFileText('a.ipynb', '{"cells": "nope"}', feed, { today })).toEqual([]);
  });
});
