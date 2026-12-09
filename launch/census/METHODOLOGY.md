# Model ID census: methodology

Run date: 2026-12-09. Tool: model-graveyard 0.1.0, built from this branch. Data: the snapshot bundled with the tool, fetched 2026-12-05T18:12:54Z, 486 models tracked. Every scan ran with `--offline --json --today 2026-12-09`, so the same commit of each repo gives the same result.

## Question

How many popular public repos reference models that are already shut down, or that shut down on Friday 2026-12-11 (OpenAI gpt-5, gpt-5-mini, gpt-5-nano, gpt-5-pro, o3, o3-pro and their dated snapshots)?

## Sample selection

1. **Candidates.** GitHub repository search API, one query per topic, sorted by stars, first 200 results each:
   `topic:<t> stars:>=1000 pushed:>=2025-12-09 fork:false archived:false`
   Topics: openai, anthropic, claude, gemini, chatgpt, gpt, llm, llms, ai-agents, ai-agent, agents, rag, langchain, generative-ai, mcp. The union is 1,644 repos.
2. **Cut.** The 600 most starred candidates were processed. One was skipped because GitHub reports it as larger than 8 GB. The other 599 cloned (`git clone --depth 1`) and scanned without error.
3. **SDK check.** A repo stays in the sample when a dependency manifest in it (package.json, requirements*.txt, pyproject.toml, setup.py, go.mod, Cargo.toml, pom.xml, Gemfile, .csproj and a few more) names an official SDK: `openai`, `anthropic`, `@anthropic-ai/sdk`, `claude-agent-sdk`, `google-genai`, `google-generativeai`, `@google/genai`, `@google/generative-ai`, the Go, Java, .NET and PHP equivalents, plus `go-openai`, `async-openai` and `ruby-openai`. Wrapper packages such as `langchain-openai` or `@ai-sdk/openai` do not count on their own.
4. **Result.** 286 repos. Stars range from 10,362 to 320,122, median 27,193. 226 list an OpenAI SDK, 171 an Anthropic SDK, 111 a Google one.

No query used a model ID, so the sample is not selected for containing old IDs. No ID-targeted search was run.

Known bias: topic search favours AI tooling (agent frameworks, gateways, chat UIs). Those projects carry model catalogs and many tests, which is why most findings are in catalogs and tests. Products that call an LLM as a small feature are underrepresented.

## Scan

`scripts/scan.mjs` clones each repo, records the commit, runs the SDK check, runs `node dist/cli.js --offline --json --today 2026-12-09 .` inside the clone, stores the result with seven lines of source around each finding, and deletes the clone. Nothing from a cloned repo is executed. The tool's defaults apply: Markdown is skipped, `.gitignore` is respected, Azure and Vertex are off.

Totals for the 286 repos: 1,229,977 files scanned, 150,276 flagged locations.

## Counting

- **Contains an ID** (the large numbers): the tool reported at least one location for that model in the repo. This includes tests, fixtures, model catalogs and examples.
- **Path bucket**: each location is sorted by its file path into test, docs or example, model list (catalog-like file name, or four or more distinct flagged IDs in the file), or other source and config. This is a guess from the path. The regexes are in `scripts/aggregate.mjs`.
- **Rerouted IDs**: the tool lists `gemini-2.5-flash` and `gemini-2.5-pro` as retired (shutdown date 2026-12-01). Google's deprecation page says requests to both are routed to a newer model, so calls do not fail. They are left out of every "already shut down" count here and reported separately (168 repos contain one of them).

## Hand review

All reading was done on 2026-12-09 from the saved source context. Decisions are in `scripts/review.mjs`, results in `review.json`.

1. **Precision sample** (`review-precision-sample.json`). 60 findings: 60 repos drawn at random from the 263 with findings, then one location drawn at random in each (seeded generator, `scripts/sample.mjs`). One per repo, because a plain random draw over locations would come almost entirely from a few repos with huge test suites.

   | Class | Count |
   | --- | --- |
   | Test, fixture or recording | 29 |
   | Real call or default | 15 |
   | Config value | 1 |
   | Model list or catalog | 10 |
   | False positive | 5 |

   Precision: 55 of 60 (92%) are references to the model the tool named. The five false positives: three IDs quoted inside docstrings, one inside the prose of a JSON schema description, one default for an Azure deployment name.

2. **Friday review, pass 1** (`review-friday-sample.json`). 102 repos have a 2026-12-11 ID in the "other source and config" bucket. The first drawn location in each was read: 21 real defaults or calls, 34 false positives (14 prefix or substring checks, 20 prose, docstrings, help text, translations or issue templates), 3 Azure deployment names, 44 other (catalog entries, membership checks, test-like code, unclear).

3. **Friday review, pass 2** (`review-friday-pass2-sample.json`). For repos not confirmed in pass 1, up to two lines shaped like an assignment or call (`model: "gpt-5"`, `?? "gpt-5-mini"`, `openai("gpt-5")` and similar) were read, from any path except tests. 23 more repos confirmed.

   Friday total: **44 repos** with a hand-confirmed default or hardcoded call to a model that shuts down on 2026-12-11. 12 are shipped defaults sent straight to OpenAI, 6 are shipped defaults sent through a gateway (OpenRouter, CometAPI and similar), 26 are examples, scripts or sample apps. This is a floor: at most four lines were read per repo, and 90 repos with Friday IDs only in test, catalog or docs paths were looked at in pass 2 only.

4. **Retired review** (`review-retired-sample.json`). For retired IDs, one line shaped like a default or call was read per repo, outside test, example, script and eval paths. 102 repos had such a line. 70 are a hardcoded call or default to an ID that is shut down, 14 are a call or default to one of the two rerouted Gemini IDs, 18 were not confirmed (docstrings, storybook data, tokenizer names, unclear). Again a floor.

## Checks against the providers' pages

Fetched 2026-12-09:

- https://developers.openai.com/api/docs/deprecations.md : the six 2026-12-11 families and their snapshots, and the 2026-10-23 rows for gpt-4, gpt-3.5-turbo, gpt-4-turbo, o4-mini and o3-mini, match the snapshot. dall-e-3 is listed for 2026-05-12.
- https://platform.claude.com/docs/en/about-claude/model-deprecations.md : claude-sonnet-4-5-20250929 (2026-11-30), claude-sonnet-4-20250514 (2026-06-15), claude-3-haiku-20240307 (2026-04-20), claude-3-5-sonnet-20241022 (2025-10-28) and claude-opus-4-5-20251101 (2027-01-22) match.
- https://ai.google.dev/gemini-api/docs/deprecations : gemini-2.0-flash (2026-06-01) and text-embedding-004 (2026-01-14) match. gemini-2.5-flash and gemini-2.5-pro are rerouted, as described above.

Not checked: Groq, xAI, Fireworks and Cohere dates, and every ID not named above. Those come from the snapshot as is.

## Limits

- "Contains an ID" is not "will break". A catalog entry or a test fixture can name a dead model without any request being sent.
- An ID sent to a gateway or a compatible server may keep working if that service maps it to something else.
- Repos were scanned at the default branch head on 2026-12-09. Commits are in `data.json`.
- The SDK check reads manifests only. A repo that calls a provider over raw HTTP is not in the sample.
- One reviewer, one pass. No second reader.

## Reproduce

```sh
npm run build
export GH_TOKEN=...                      # read-only is enough
S=/tmp/census                            # scratch folder
node launch/census/scripts/select.mjs $S/cache
node launch/census/scripts/scan.mjs $S "$PWD/dist/cli.js" 600 8
node launch/census/scripts/aggregate.mjs $S launch/census   # data.json, data.csv, stats.json
node launch/census/scripts/sample.mjs $S launch/census
node launch/census/scripts/sample2.mjs $S launch/census
node launch/census/scripts/review.mjs launch/census         # review.json
```

Stars and the candidate list change daily, so a rerun will not give the same 286 repos. To recheck these exact results, use the names and commits in `data.json`.

## Files

| File | Contents |
| --- | --- |
| `data.json`, `data.csv` | One row per repo: name, stars, last push, commit, SDKs, files scanned, retired and retiring counts, IDs found |
| `stats.json` | The aggregate numbers used on the page |
| `review-*.json` | The findings that were read, with source context |
| `review.json` | The class given to each reviewed finding |
| `index.html` | The report page. Aggregates only, no repo names |
| `posts.md` | Draft launch posts |

## Rerun after the scanner fixes (2026-12-09)

The first run showed two scanner problems: short IDs (`gpt-5`, `o3`) matching prefix checks, docstrings and help text, and two Gemini IDs reported as retired that Google reroutes to a newer model. Both were fixed in model-graveyard (commit a50d799 and the follow-up for SQL defaults such as `"'claude-3-7-sonnet-latest'"`). The tool now has a `rerouted` status, which warns and exits 0.

All 286 repos were then scanned again at the commits recorded in the first run (`scripts/scan.mjs` checks out `commit` when the candidate list has one), so only the scanner changed. `scripts/compare-runs.py <review.json> <results-dir>` maps every hand-reviewed location from the first run onto the rerun:

- Of 34 Friday findings read as not references, 26 are no longer reported. The 8 left are plain prefix lists such as `["o", "gpt-5"]` and two prose lines.
- In the 60-finding random sample, misses went from 5 to 1 (an Azure deployment named after an OpenAI model). No finding classed as a real call, default, config value, test or catalog dropped out.
- Every location confirmed as a Friday default or call (the 44 repos) is still reported.
- 3 locations from the retired pass that had been classed as hardcoded calls dropped out. Python's tokenizer shows all three are inside docstrings, so they were misclassified in the first review. The retired floor is 67 repos, down from 70.

The rerouted Gemini IDs are counted separately (`reroutedIds` in `stats.json`) and are no longer in the retired numbers.
