# model-graveyard

Find retired and soon-to-retire LLM model IDs in your code.

Providers shut down model IDs all the time. A hardcoded `gemini-1.5-flash` or `gpt-4-turbo` works until the day it returns a 404. Coding agents make this worse, because they write model names from training data that is often a year or more old.

`model-graveyard` scans a project for model IDs that are already shut down or have a shutdown date, and tells you what to use instead. The same lookup is available as an MCP tool so an agent can check an ID before writing it.

```
$ npx model-graveyard .

model-graveyard  3 files scanned

RETIRED  requests to these fail today
  x gemini-1.5-flash            Google     shut down 2025-09-29 (432 days ago)
      no replacement listed
      agent.py:7:33  (written as models/gemini-1.5-flash)
  x claude-3-5-sonnet-20241022  Anthropic  shut down 2025-10-28 (403 days ago)
      use claude-sonnet-5-5
      agent.py:5:41  (written as claude-3-5-sonnet-latest)
  x gpt-4-turbo                 OpenAI     shut down 2026-10-23 (43 days ago)
      use gpt-5.6-sol
      config.yaml:4:9  (written as openai/gpt-4-turbo)
      src/chat.ts:8:13

RETIRING  shutdown date announced
  ! gpt-5                       OpenAI     shuts down 2026-12-11 (in 6 days)
      use gpt-6.2-sol
      config.yaml:2:9
      src/chat.ts:13:28

Your code calls 3 dead models, 1 with a shutdown date (6 references in 3 files).
Data: live feed from 2026-12-05, 486 models tracked
```

That is the output in a pipe or a CI log. In a terminal it is colored. No install, no config, no API key, and no dependencies. It exits 1 when your code calls a model that is already shut down, so it can gate a build. Models with a shutdown date only warn, unless you pass `--fail-within <days>`.

Three ways to use it:

- [Scan a codebase](#cli) from the command line or in [CI](#ci), with annotations, SARIF and waivers
- [Warn Claude Code](#claude-code-hook) the moment it writes a retired ID
- [Let any agent check an ID](#mcp-server) before it writes it, over MCP

## Install

Nothing to install for a one-off scan:

```sh
npx model-graveyard .
```

Or add it to a project:

```sh
npm install --save-dev model-graveyard
```

The npm package needs Node 22 or newer. The pre-commit hook and the Python package below bring their own Node, so a Python project doesn't need Node installed.

**pre-commit.** Add this to `.pre-commit-config.yaml`:

```yaml
repos:
  - repo: https://github.com/esbuilds/model-graveyard
    rev: v0.1.1
    hooks:
      - id: model-graveyard
```

pre-commit downloads Node and builds the CLI the first time it runs, which takes about 20 seconds, then reuses it. The hook checks staged source and config files (the same types a scan reads, not Markdown) and fails the commit when one calls a retired model. Models with a shutdown date only warn. To make those fail too, add `args: [--fail-within, '30']` under the hook.

**Python (uvx, pipx, pip).** The PyPI package is not published yet. Once it is:

```sh
uvx model-graveyard .
pipx run model-graveyard check gpt-4-turbo
pip install model-graveyard
```

It runs the same CLI with a Node runtime from the `nodejs-wheel-binaries` wheel.

**CI.** See [CI](#ci).

**Claude Code plugin.** The hook and the MCP server in one install. See [Claude Code plugin](#claude-code-plugin).

**Other agents and editors.** Cursor, Codex, VS Code, Claude Desktop and any other MCP client: see [MCP clients](#mcp-clients). To make any agent check IDs before it writes them, see [Tell your agent](#tell-your-agent).

## CLI

```sh
model-graveyard [paths...]        # scan files and directories, default "."
model-graveyard --fix [paths...]  # print a diff that replaces retired IDs (see "Fixing what it finds")
model-graveyard check <id...>     # look up one or more model IDs
model-graveyard mcp               # run the MCP server on stdio
model-graveyard install-hook      # add the Claude Code hook (see below)
```

| Flag | What it does |
| --- | --- |
| `--format <name>` | `text` (default), `json`, `sarif` or `github`. See "CI" below |
| `--json` | Same as `--format json` |
| `--sarif-file <path>` | Also write SARIF to this file, whatever `--format` prints |
| `--no-annotations` | In GitHub Actions, don't add annotations or a job summary to the text report |
| `--changed [ref]` | Only report lines added or changed since the merge-base with `ref` |
| `--config <path>` / `--no-config` | Read another config file, or none |
| `--fail-within <days>` | Also exit 1 when a model shuts down within this many days. Off by default, so only already-retired models fail the run |
| `--fix` | Print a unified diff that swaps retired IDs for their listed replacement. Writes nothing |
| `--write` | With `--fix`: change the files |
| `--fix-strings` | With `--fix`: also change IDs in strings that are not set on a model field |
| `--fix-within <days>` | With `--fix`: also fix models that shut down within this many days |
| `--provider <list>` | Comma-separated providers, or `all`. Default: everything except Azure and Google Vertex |
| `--ext <list>` | File extensions to scan. Replaces the default list |
| `--no-gitignore` | Also scan files that `.gitignore` excludes |
| `--offline` | Skip the feed refresh |
| `--today <YYYY-MM-DD>` | Evaluate as of a date, to see what breaks next quarter |
| `--no-color` | Plain output. `NO_COLOR=1` does the same, and output that is not a terminal is always plain. `FORCE_COLOR=1` turns color on in CI logs |

Exit codes: `0` nothing has retired (warnings may still print), `1` at least one model you call has already been retired, or one shuts down within `--fail-within` days if you set that flag, `2` usage, config or runtime error. The exit code is the same whatever `--format` you pick, and waived findings never count toward it.

Models that shut down within 30 days are always listed as warnings. They do not fail the run unless you pass `--fail-within 30`.

### Checking one ID

```
$ npx model-graveyard check text-davinci-003 gpt-6.2-sol
x text-davinci-003  OpenAI  shut down 2024-01-04 (1066 days ago), use gpt-5.6-terra (the listed replacement gpt-3.5-turbo-instruct is retired too)
ok gpt-6.2-sol  no deprecation on record. This does not confirm the ID exists.

Data: live feed from 2026-12-05, 486 models tracked
```

### What gets scanned

Source and config files: JavaScript and TypeScript, Python, Go, Ruby, Rust, Java, Kotlin, Swift, PHP, C#, shell, JSON, YAML, TOML, `.env` files, Terraform, notebooks, and a few more. Skipped: `node_modules`, `.git`, build output, virtualenvs, lockfiles, minified and binary files, files over 2 MB, and anything your `.gitignore` excludes (nested `.gitignore` files included; pass `--no-gitignore` to scan those too). A path that names a file is always scanned. A scan of 9,000 files takes a second or two.

The scanner looks for model IDs your code would send, and tries hard to leave out mentions:

- In source code an ID counts when it is a string literal: `model: "gpt-4"`. Prose inside a string (`"falls back from gpt-4 to ..."`) and comments are left alone.
- In config and shell files (YAML, TOML, `.env`, Dockerfile, `.sh`, Terraform) a bare value counts too: `model: gpt-4`, `MODEL=gpt-4`, `--model gpt-4`. That includes short IDs when they are the whole value of a model setting: `MODEL=o3`, `fallback_model: o3`, `llm -m o3`, and `- o3` under a `models:` key.
- In notebooks only code cells are read. Markdown cells and saved outputs are not.
- Prefix checks (`model.startsWith("gpt-4")`), regexes, and links to docs or news pages are not calls and are skipped. A URL that points at an API host is read.
- Capitalised names such as `GPT-4` are prose. Model IDs are lowercase.

Markdown is skipped by default, since docs often mention old models on purpose. Pass `--ext md` or name the file to include it.

To silence a single line, add `model-graveyard-ignore` in a comment on it:

```ts
const legacy = 'gpt-4'; // model-graveyard-ignore
```

### How IDs are matched

Matching understands the spellings gateways and cloud platforms use:

| Written in code | Resolved to |
| --- | --- |
| `models/gemini-2.0-flash` | `gemini-2.0-flash` |
| `openai/gpt-4-turbo` | `gpt-4-turbo` |
| `us.anthropic.claude-3-haiku-20240307-v1:0`, `bedrock/...` | AWS Bedrock's own listing (see below) |
| `claude-3-5-sonnet@20240620`, `vertex_ai/...` | Google Vertex's own listing |
| `azure/gpt-5` | Azure's own listing |
| `ft:gpt-3.5-turbo-0125:acme::abc123` | `gpt-3.5-turbo-0125` |
| `claude-sonnet-4-5`, `claude-3-5-sonnet-latest` | the dated Anthropic snapshot |
| `anthropic/claude-3.5-sonnet` (OpenRouter) | the dated Anthropic snapshot |
| `o1-mini-2024-09-12` (a snapshot the provider never listed) | `o1-mini`, when that model is shut down. Marked as inferred |

A model ID has to appear as a whole token. `gpt-4` does not match inside `gpt-4o-mini`. IDs that are also ordinary words or very short (`command`, `whisper`, `ada`, `o1`, `o3`) count when they are quoted on their own on a line that mentions `model` or `engine`, when they are the whole value of a model setting in a config or shell file, or when they are quoted in a list or catalog within three lines of an ID that counts on its own.

Some results are a reading of the provider's page rather than a row it lists for that exact ID. Those carry an `inferred` reason in JSON and say so in the report. Today that covers dated snapshots of shut-down models, the old short aliases `claude-2` and `claude-instant-1`, and `gpt-4o`, `gpt-4o-mini`, `gpt-4.1` and `gpt-4.1-mini`: OpenAI lists every remaining snapshot of each for shutdown on 2027-01-14, so the undated ID has nothing left to point to.

Groq and Fireworks host other labs' open-weight models and retire them on their own schedule. Their entries only match the ID as that host writes it (`llama3-70b-8192`, `groq/llama3-70b-8192`). `deepseek-ai/DeepSeek-R1-Distill-Llama-70B` on another host is not flagged because Groq dropped its copy.

### Bedrock, Azure and Vertex

AWS Bedrock, Azure and Google Vertex serve OpenAI, Anthropic and Google models under the same or similar IDs, but retire them on their own dates. Bedrock kept `claude-opus-4-1` running months after Anthropic shut it down, for example.

- An ID written in a platform's own form (`us.anthropic.claude-...-v1:0`, `bedrock/...`, `azure/...`, `vertex_ai/...`, `publishers/...`, `name@version`) is judged by that platform's listing only. If the platform lists no date for it, it is not reported, and `check` shows the first-party date as context. A first-party date never fails a build that targets a platform.
- A plain ID (`gpt-5`) is judged by the first-party provider. To see Azure or Vertex dates for plain IDs, for example when an Azure deployment is named after the model, ask for them:

```sh
npx model-graveyard . --provider azure
npx model-graveyard . --provider all
```

## CI

### GitHub Action

```yaml
# .github/workflows/model-graveyard.yml
name: model-graveyard
on:
  pull_request:
  schedule:
    - cron: '0 9 * * 1' # Mondays, so a new retirement shows up even when nobody touched the code
jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: esbuilds/model-graveyard@v0.1.1
```

The job fails when a model you call is already shut down, and each line that calls one gets an annotation in the pull request's "Files changed" tab. Models with a shutdown date are warnings and don't fail the build unless you set `fail-within`. The scheduled run matters: model IDs die on the provider's calendar, with no commit on your side.

| Input | Default | What it does |
| --- | --- | --- |
| `paths` | `.` | Files and directories to scan, separated by spaces |
| `fail-within` | empty | Also fail on models shutting down within this many days |
| `format` | `github` | `text`, `json`, `sarif` or `github` |
| `sarif-file` | empty | Also write SARIF here, for `github/codeql-action/upload-sarif` |
| `changed` | `false` | Only report lines the pull request adds or changes |
| `version` | this release | The npm version to run |
| `args` | empty | Extra flags, for example `--provider all` |

The action runs `npx --yes model-graveyard@<version>`, so it needs Node 22 or later on the runner. GitHub-hosted runners have it. [docs/examples/workflow.yml](docs/examples/workflow.yml) has three jobs to copy: the basic one, one that uploads SARIF to code scanning, and a pull-request-only one with `changed`.

Any other CI works the same way, since it is one command with an exit code. Add `--json` or `--format sarif` to feed the result to something else.

### Annotations

`--format github` prints one workflow command per finding, then a one-line summary:

```
::error file=src/chat.ts,line=8,col=13,endColumn=24,title=Retired model%3A gpt-4-turbo::gpt-4-turbo (OpenAI) shut down 2026-10-23 (43 days ago). Use gpt-5.6-sol. Source: https://platform.openai.com/docs/deprecations#past-deprecations
::warning file=src/chat.ts,line=13,col=28,endColumn=33,title=Model shutting down%3A gpt-5::gpt-5 (OpenAI) shuts down 2026-12-11 (in 6 days). Use gpt-6.2-sol. Source: https://platform.openai.com/docs/deprecations#upcoming-deprecations
model-graveyard: 1 retired, 1 retiring, 0 deprecated or rerouted (2 references). Exit code 1.
```

- `::error` is for findings that fail the run: retired models, and retiring ones inside `--fail-within`.
- `::warning` is for any other model with a shutdown date, however far off. A date a year out is still a date someone has to plan for.
- `::notice` is for deprecated models with no date, rerouted models, and waived findings.

Errors print first. GitHub shows only the first 10 annotations of each level per step, so on a large backlog use SARIF or `--changed` as well.

When the plain text report runs inside GitHub Actions (`GITHUB_ACTIONS=true`), it prints the same annotations after the report, so `npx model-graveyard .` needs no extra flag. Both the text and github formats also add a table of models to the job summary page. `--no-annotations` turns both off.

### SARIF and code scanning

`--format sarif` prints SARIF 2.1.0, and `--sarif-file <path>` writes it next to whatever else you print. It has one rule per status: `retired-model` (error), `retiring-model` (warning), `deprecated-model` and `rerouted-model` (note). A retiring model inside `--fail-within` is raised to error. Each result has the file path relative to the repository root, line and column, and a message that names the model, provider, date, replacement and the provider's notice. The notice's URL is also in the result's `properties.url`. Waived findings stay in the file with a suppression that carries the waiver's reason. The output is checked against the OASIS 2.1.0 schema in the tests.

Code scanning keeps findings open across runs until the line is fixed, which suits a backlog better than annotations do. Upload with `github/codeql-action/upload-sarif` under `if: always()`, since the scan step fails exactly when there is something to upload.

### Config file

Put `.model-graveyard.json` in the repository. It is read from the working directory or the nearest parent, up to the git root. Outside a repository only the working directory is checked.

```json
{
  "ignore": ["tests/**", "**/*.snap.json", "fixtures"],
  "providers": ["openai", "anthropic"],
  "failWithin": 30,
  "waivers": [
    {
      "model": "gpt-4-turbo",
      "paths": ["services/legacy/**"],
      "reason": "migrating in PLAT-412",
      "expires": "2027-03-31"
    }
  ]
}
```

| Key | What it does |
| --- | --- |
| `ignore` | Globs for files to leave out, relative to the config file. They work like `.gitignore`: a glob without a `/` matches at any depth, and one that matches a directory covers everything in it |
| `providers` | Same as `--provider` |
| `failWithin` | Same as `--fail-within` |
| `waivers` | Findings to accept for now, see below |

Flags beat the file: `--provider` replaces `providers`, `--fail-within` replaces `failWithin`. `--config <path>` reads another file and `--no-config` reads none. Unknown keys, bad dates and missing fields stop the run with exit code 2 and a message that names the key. The config file itself is never scanned.

### Waivers

A waiver accepts one model, optionally only under some paths, until a date. `model` matches the provider's ID or the ID as written in the code, ignoring case. `reason` and `expires` are required, so every waiver says why and when to look again.

Waived findings still print, marked `waived until 2027-03-31: migrating in PLAT-412`, and they don't affect the exit code through the `expires` date. From the next day the waiver no longer applies: its findings count again, and the report says `Waiver for gpt-4-turbo expired on 2027-03-31 (migrating in PLAT-412). Its findings count again.` In `--format github` that line is a warning annotation on the config file, in SARIF it is a tool notification, and with `--json` or `--format sarif` it also goes to stderr. Try a date with `--today 2027-04-01`.

### Only the lines a change touches

`--changed [ref]` reports only findings on lines added or changed since the merge-base of `ref` and `HEAD`. Uncommitted edits count, and so does every line of a file git doesn't track yet. Without a ref it uses `origin/HEAD`, then `origin/main`, then `main`. `--changed=<ref>` always reads the value as a ref; `--changed <word>` treats the word as a path when a file or directory by that name exists.

It runs `git diff -U0 --merge-base`, so it needs git 2.30 or later and enough history to find the merge-base. In GitHub Actions, check out with `fetch-depth: 0`. The action's `changed: true` fetches the pull request's base branch itself and passes `--changed=origin/<base>`.

Use it on pull requests so old code doesn't block new work, and keep a scheduled full scan so the old code still gets looked at.

## Fixing what it finds

`--fix` prints a unified diff that swaps each retired ID for the replacement its provider lists. It writes nothing. Add `--write` to change the files, or pipe the diff to `git apply`.

```
$ npx model-graveyard --fix .
--- a/app.py
+++ b/app.py
@@ -2,8 +2,8 @@
 
 client = OpenAI()
 # gpt-4-turbo was the cheap option in 2024
-MODEL = "gpt-4-turbo"
-PRO_MODEL = "o1-pro"
+MODEL = "gpt-5.6-sol"
+PRO_MODEL = "gpt-5.6-sol"
 IMAGE_MODEL = "gpt-image-1"
 BEDROCK_MODEL = "us.anthropic.claude-3-opus-20240229-v1:0"
 PRICES = {"gpt-4-turbo": 0.01}
--- a/config.yaml
+++ b/config.yaml
@@ -1,2 +1,2 @@
-model: openai/gpt-4-turbo
-fallback: "claude-3-opus-20240229"
+model: openai/gpt-5.6-sol
+fallback: "claude-opus-4-8"

model-graveyard --fix  2 files scanned

Would change 4 references in 2 files. Nothing was written: pass --write to apply, or pipe the diff to git apply.
  gpt-4-turbo -> gpt-5.6-sol                 1
  o1-pro -> gpt-5.6-sol                      1
  openai/gpt-4-turbo -> openai/gpt-5.6-sol   1
  claude-3-opus-20240229 -> claude-opus-4-8  1

Check these by hand  changed, but the swap is not the whole migration
  o1-pro -> gpt-5.6-sol
      OpenAI lists the replacement for o1-pro as "gpt-5.6-sol (reasoning.mode: pro)". Changing the ID alone does not cover that.
      app.py:6:14

Needs your choice  not changed
  gpt-image-1  2 replacements are listed: gpt-image-2.5-sunburst or gpt-image-2.5-flare
      app.py:7:16

Left alone  not changed
  us.anthropic.claude-3-opus-20240229-v1:0  this is a Bedrock ID; the Bedrock ID of the replacement (version suffix, region profile) is not in the data (the model's replacement is claude-opus-4-8)
      app.py:8:18

Not a call  not changed: the scan lists these, but changing them would change logic or prose
  1 reference: it is a mapping key (or a case label), not the model of a call
      gpt-4-turbo
      app.py:9:12

Data: bundled snapshot from 2026-12-05 (offline), 486 models tracked
```

The diff goes to stdout and the summary to stderr, so `model-graveyard --fix . > fix.patch` gives you a clean patch and `model-graveyard --fix . | git apply` works. `--json` prints the whole plan as one JSON document.

A longer run on a real repository is in [docs/fix-demo.md](docs/fix-demo.md).

### What it changes

It starts from the scan, so comments, prose, `startsWith("gpt-4")` checks and regexes were never candidates. Of what the scan reports, it changes an ID when all of these hold:

- The model is already shut down. Models that still work are left alone unless you pass `--fix-within <days>`, which mirrors `--fail-within`.
- The provider lists exactly one replacement. If that replacement is deprecated too, it follows the chain as long as every step has exactly one successor, and says so in the summary.
- The ID is set on a model field, or is a value in a config file. A model field is `model="..."`, `"model": "..."`, `MODEL = "..."`, `model_name: str = "..."`, a list assigned to one (`models = ["...", "..."]`), a constructor, provider call or builder method (`GenerativeModel("...")`, `LLM("...")`, `openai("...")`, `.model("...")`), or a `"--model", "..."` argument. Config files are YAML, TOML, `.env`, JSON, INI and shell scripts.
- The way it is written maps onto the replacement. The plain ID does. So do Google's `models/` prefix and the provider's own name as a prefix (`openai/gpt-4-turbo` becomes `openai/gpt-5.6-sol`), and an undated Anthropic alias such as `claude-3-5-sonnet-latest`.

Only the characters of the ID change. Quotes, prefixes and the rest of the line stay as they were.

`--fix-strings` widens the third rule to any string the scan reports: list items on their own line, positional arguments, return values, `name="..."` in a model table. Many of those are real call sites. Some are plot labels, test inputs or table rows, which is why they are opt-in. Without the flag they are listed under "Not applied" with what each one would become.

### What it leaves for you

Everything it does not change is listed with file, line and the reason.

| Left alone | Why |
| --- | --- |
| No replacement listed, or more than one | Choosing between `gpt-image-2.5-sunburst` and `gpt-image-2.5-flare` is your call. The provider's own wording is shown when there is any |
| Bedrock IDs (`us.anthropic.claude-...-v1:0`), Vertex `@version` IDs | The replacement's ID on that platform is not in the data |
| Gateway and deployment prefixes (`azure/`, `openrouter/openai/`, `vertex_ai/`) | The gateway may spell the replacement differently. `azure/` names a deployment |
| Fine-tunes (`ft:gpt-3.5-turbo-0613:acme::abc`) | A fine-tune cannot be swapped for a base model |
| Mapping keys, `case` labels, `==` comparisons, `x in [...]` tests, `[...].includes(x)`, lookups, regex arguments | Changing these changes logic, not which model is called |
| Python docstrings and other triple-quoted text, backtick-quoted IDs outside JavaScript, TypeScript and Go | Prose |
| Short or word-like IDs (`o1`, `davinci`) that are not directly on a model field | Too easy to hit a substring test or an ordinary word |
| Files that are not valid UTF-8 | Rewriting would change bytes that have nothing to do with the fix |

### Replacements that are not drop-in

Some replacements need more than a new string. OpenAI lists the replacement for `gpt-5-pro` and `o3-pro` as "`gpt-6.2-sol` (`reasoning.mode: pro`) in the Responses API", so the ID swap alone gives you a different reasoning mode. `--fix` still makes the swap, and puts it under "Check these by hand" with the provider's wording. `check` and the MCP tools return the same text as `replacementNote`.

The note comes from the feed's `deprecation_context` field: when the text after "Recommended replacement:" says more than the replacement IDs, it is kept. The bundled snapshot and the cache store it as `replacement_note`. Where the feed has only a bare ID but the swap is still not the whole job, `data/supplement.json` has a `replacement_notes` list with a source for each entry. Today it holds one: the models that were served through OpenAI's legacy Completions endpoint.

A missing note does not mean a swap is safe. A new model is a different model: prompts, limits, parameters and prices can all differ. Read the diff and run your tests.

### What `--write` guarantees

- It writes the same bytes that applying the printed diff with `git apply` gives.
- Line endings (LF or CRLF), a byte order mark, a missing final newline and the file mode are kept.
- A second run changes nothing.
- A file that changed between the scan and the write is skipped and reported.
- Notebooks: only code cell source lines are edited, and an edit is kept only if the notebook then parses to exactly the original with those lines changed. Otherwise the notebook is left alone.

With `--fix` the exit code is `0` when no retired model is left in the code and `1` when some were left for you. Usage and runtime errors are `2`, as elsewhere.

### A pull request from CI

[docs/examples/fix-retired-models.yml](docs/examples/fix-retired-models.yml) is a workflow for your own repository. Once a week it runs `model-graveyard --fix --write`, and if anything changed it opens a pull request (or updates the one it opened before) with the summary as the body. It uses the `gh` CLI that GitHub's runners already have. The notes at the top of the file cover the one repository setting it needs and why CI does not start by itself on a pull request opened with the default token.

### Known limits

- A model table that had one row per model can end up with two rows that call the same replacement.
- Tests that pin a model name next to a price or a limit will be rewritten when the name sits on a model field, and may then fail. That is what the pull request is for.
- A list of models spread over several lines is not recognized as a model list. Its items show up under "Not applied".
- Prompt text in a single-line string that quotes a model ID exactly, such as `"Answer as 'gpt-4' would"`, is not told apart from a call by the scan. Without `--fix-strings` it is left alone.

## Claude Code hook

Coding agents write model names from memory, and their memory is old. This hook checks every `Write` and `Edit` before it lands and, when the new text contains a retired model ID, tells Claude which model replaced it. Claude then fixes its own edit.

```sh
npx model-graveyard install-hook            # this project: .claude/settings.json
npx model-graveyard install-hook --global   # every project: ~/.claude/settings.json
```

`install-hook` writes the fastest command that keeps working for the copy of the CLI that runs it:

| Run from | Command written |
| --- | --- |
| npx (the npx cache) | `npx -y model-graveyard@<version> hook`, pinned to that version |
| a project dependency (`node_modules` in the project) | `node "$CLAUDE_PROJECT_DIR/node_modules/model-graveyard/dist/cli.js" hook`, portable across machines |
| a global install or a local build | `node "<absolute path>/dist/cli.js" hook`, which points at this machine |

Hook latency per call, measured on macOS (Node 23.11) on 2026-12-07 with a Write that contains one retired model ID. The npx rows used a locally packed tarball, not the registry:

| Command form | Median per call | Runs |
| --- | --- | --- |
| `node <path>/dist/cli.js hook` (what the direct rows above write) | 43 ms | 15 warm |
| `npx -y <package> hook`, warm npx cache | 607 ms | 10 warm |
| `npx -y <package> hook`, cold (fresh npm cache) | 868 ms | 3 cold |

A registry install adds network time to the cold row, which was not measured. Every edit pays the npx cost, so prefer a project dependency or a global install for everyday use.

Or add it by hand:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Write|Edit|MultiEdit|NotebookEdit",
        "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/node_modules/model-graveyard/dist/cli.js\" hook", "timeout": 10 }]
      }
    ]
  }
}
```

What Claude sees when it is about to write `gpt-4-turbo`:

```
model-graveyard: this edit to /repo/src/chat.ts writes a model ID that has been shut down.
- gpt-4-turbo, OpenAI: shut down 2026-10-23 (43 days ago); use gpt-5.6-sol
Model names from training data are often retired. Unless the user asked for this exact ID, switch to the replacement.
```

The hook only informs. It never denies or approves an edit, so your permission settings behave exactly as before. It makes no network request (it uses the cached feed or the bundled snapshot), and on any error, bad input included, it exits 0 and says nothing. It speaks up for retired models and models with a shutdown date, and stays quiet about ones that are merely deprecated. `install-hook` keeps whatever is already in your settings file, and leaves the file alone if it can't parse it.

The `npx` form is the fallback. The command for a project dependency or a global install skips npx and runs in about 40 ms.

## Claude Code plugin

The plugin installs the hook above and the MCP server below together, for every project:

```
/plugin marketplace add esbuilds/model-graveyard
/plugin install model-graveyard@model-graveyard
```

From a shell: `claude plugin marketplace add esbuilds/model-graveyard`, then `claude plugin install model-graveyard@model-graveyard`.

Claude Code installs a pinned copy of the CLI inside the plugin, so the hook runs it directly with node (about 50 ms per edit) and nothing goes through npx. The MCP tools show up as `check_model` and `suggest_fix` under `plugin:model-graveyard:model-graveyard` in `/mcp`. If you already ran `install-hook`, remove that hook from your settings file, or Claude gets the same note twice.

## MCP server

Two tools over stdio: `check_model` and `suggest_fix`. The hook above catches a bad ID after the agent wrote it. `check_model` lets it ask first, and works in any MCP client. `suggest_fix` returns the `--fix` diff for a file, a directory or a piece of text, and never writes.

### MCP clients

Every client starts the same command, `npx -y model-graveyard mcp`, over stdio. Only the file differs.

Claude Code (or use the [plugin](#claude-code-plugin), which adds the hook too):

```sh
claude mcp add model-graveyard -- npx -y model-graveyard mcp
```

Cursor, in `.cursor/mcp.json` for one project or `~/.cursor/mcp.json` for all of them:

```json
{
  "mcpServers": {
    "model-graveyard": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "model-graveyard", "mcp"]
    }
  }
}
```

Codex (CLI, IDE extension and desktop app share it), in `~/.codex/config.toml`, or `.codex/config.toml` in a trusted project:

```toml
[mcp_servers.model-graveyard]
command = "npx"
args = ["-y", "model-graveyard", "mcp"]
```

Or: `codex mcp add model-graveyard -- npx -y model-graveyard mcp`.

VS Code (Copilot), in `.mcp.json` at the workspace root, or `~/.copilot/mcp-config.json` for every workspace:

```json
{
  "mcpServers": {
    "model-graveyard": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "model-graveyard", "mcp"]
    }
  }
}
```

An older `.vscode/mcp.json` uses `"servers"` in place of `"mcpServers"`, with the same entry inside. VS Code now treats that file as legacy.

Claude Desktop: Settings, Developer, Edit Config opens `claude_desktop_config.json` (`~/Library/Application Support/Claude/` on macOS, `%APPDATA%\Claude\` on Windows). Add:

```json
{
  "mcpServers": {
    "model-graveyard": {
      "command": "npx",
      "args": ["-y", "model-graveyard", "mcp"]
    }
  }
}
```

Then restart Claude Desktop. Any other client that takes an `mcpServers` map works with the same entry. Without Node, use `"command": "uvx", "args": ["model-graveyard", "mcp"]` once the PyPI package is published.

`server.json` describes the server for the [MCP registry](https://registry.modelcontextprotocol.io) as `io.github.esbuilds/model-graveyard`.

### Tools

`check_model` takes `{ "id": "gpt-4-turbo" }` with an optional `"provider"`, and returns:

```json
{
  "id": "gpt-4-turbo",
  "status": "retired",
  "matched": "exact",
  "modelId": "gpt-4-turbo",
  "provider": "OpenAI",
  "shutdownDate": "2026-10-23",
  "daysUntilShutdown": -43,
  "replacements": ["gpt-5.6-sol"],
  "currentReplacement": "gpt-5.6-sol",
  "url": "https://platform.openai.com/docs/deprecations",
  "alsoListed": [],
  "summary": "gpt-4-turbo (OpenAI): shut down 2026-10-23 (43 days ago). Do not use it. Replacement: use gpt-5.6-sol.",
  "dataAsOf": "2026-12-05T18:12:44.000Z"
}
```

`status` is one of:

- `retired`: the shutdown date has passed and calls fail
- `retiring`: a shutdown date is announced and still ahead
- `deprecated`: marked deprecated with no date yet
- `rerouted`: the provider answers requests with a newer model (`reroutedTo`) instead of failing them. Google does this for `gemini-2.5-pro` and `gemini-2.5-flash`. Calls still work, so it warns and exits 0
- `not_listed`: no deprecation on record. This doesn't prove the ID exists, only that nobody has announced its shutdown

`currentReplacement` follows the replacement chain past replacements that have themselves been retired. When the provider says more about the replacement than its ID, the result also has `replacementNote`, for example `"gpt-6.2-sol (reasoning.mode: pro) in the Responses API"`.

`suggest_fix` takes either `{ "path": "src" }` or `{ "text": "...", "filename": "app.py" }`. The filename picks the scanning rules. Optional: `"provider"`, `"fix_within_days"`, and `"include_strings": true` for the wider set that `--fix-strings` covers. It returns:

```json
{
  "summary": "1 proposed change. 1 left for a person (see skipped). Nothing was written.",
  "diff": "--- a/app.py\n+++ b/app.py\n@@ -1,2 +1,2 @@\n-MODEL = \"gpt-4-turbo\"\n+MODEL = \"gpt-5.6-sol\"\n IMAGE_MODEL = \"gpt-image-1\"\n",
  "edits": [{ "file": "app.py", "line": 1, "column": 10, "from": "gpt-4-turbo", "to": "gpt-5.6-sol", "notes": [] }],
  "skipped": [{ "file": "app.py", "line": 2, "column": 16, "text": "gpt-image-1", "reason": "multiple-replacements", "choices": ["gpt-image-2.5-sunburst", "gpt-image-2.5-flare"] }],
  "fixedText": "MODEL = \"gpt-5.6-sol\"\nIMAGE_MODEL = \"gpt-image-1\"\n",
  "written": false
}
```

Entries are shortened here: each edit and skip also carries the model, provider, status and shutdown date, and each skip a `detail` sentence. `fixedText` is only present when you passed `text`. An edit with a non-empty `notes` list is not a plain swap. The fixer is loaded the first time `suggest_fix` is called, so a session that only checks IDs does not pay for it.

## Tell your agent

Agents that can't run the hook or the MCP server can still check an ID before writing it, if you tell them to. Paste this into `AGENTS.md`, `CLAUDE.md`, or a rule file in `.cursor/rules/`:

<!-- agent-instructions:start -->
```md
## LLM model IDs

Model names you remember from training are often shut down. Before you write or change an LLM model ID (a `model=` argument, a config value, an environment variable), check it:

    npx -y model-graveyard check <model-id> --json

Or call the `check_model` MCP tool if it is connected. Each entry in the CLI's `results` has the same fields as the tool's answer. If `status` is `retired` or `retiring`, use `currentReplacement` instead, unless the user asked for that exact ID. If `replacementNote` is set, the replacement needs more than a new ID: do what it says. `not_listed` means no shutdown is announced. It does not prove the ID exists.
```
<!-- agent-instructions:end -->

The same text is in [llms.txt](llms.txt), for agents that read that file.

## Library

```ts
import { loadFeed, checkModel, scanText, scanFileText, scanPaths } from 'model-graveyard';

const feed = await loadFeed();

checkModel(feed, 'gpt-4-turbo').status;          // "retired"
checkModel(feed, 'gpt-5', { providers: ['azure'] });

scanText('model = "gpt-4-turbo"', feed);         // [{ text, line, column, result }]
scanFileText('app.py', source, feed);            // same, with the rules for that file type
scanPaths(['src'], feed);                        // { today, filesScanned, findings }
```

`scanText` is lenient and also accepts bare IDs (`model: gpt-4`). `scanFileText` and `scanPaths` pick the rules from the file name, as the CLI does.

The fixer is there too:

```ts
import { fixFileText, fixPaths, writeFixes } from 'model-graveyard';

fixFileText('app.py', source, feed);             // { output, edits, skipped }
const plan = fixPaths(['src'], feed);            // reads only: { edits, skipped, files, diff }
writeFixes(plan);                                // { written, failed }
```

Options are the scan options plus `fixWithinDays` and `strings` (the `--fix-within` and `--fix-strings` flags).

CommonJS works too:

```js
const { bundledFeed, checkModel } = require('model-graveyard');
checkModel(bundledFeed(), 'gpt-4-turbo');
```

`loadFeed()` never throws and never waits more than 1.5 seconds. `feed.origin` (`live`, `cache`, `bundled`) and `feed.refresh` (`fresh`, `cached`, `offline`, `timeout`, `failed`, `backoff`) say what you got. `bundledFeed()` is synchronous and uses the snapshot shipped in the package.

The package has no runtime dependencies.

## Data

Deprecation data comes from [deprecations-rss](https://github.com/deprecations/deprecations-rss) by François Leblanc (MIT), which scrapes the official deprecation pages of OpenAI, Anthropic, Google, Azure, Google Vertex, Groq, Cohere, xAI, and Fireworks every day. If a date here is wrong, it's most likely wrong upstream, and a fix there helps everyone.

A snapshot of the feed ships in the package, so the tool works with no network. On each run it tries to refresh (at most once every 12 hours) and caches the result in `~/.cache/model-graveyard`. The refresh waits 1.5 seconds at most. If it fails or times out, the scan goes ahead on the cache or the snapshot, and the next ten minutes of runs don't try the network again, so working offline or on a bad connection costs one short wait and then nothing. Pass `--offline` or set `MODEL_GRAVEYARD_OFFLINE=1` to skip the refresh altogether.

The last line of the output always says which data was used:

```
Data: live feed from 2026-12-05, 486 models tracked
Data: cached feed from 2026-12-05, 486 models tracked
Data: bundled snapshot from 2026-12-05 (offline), 486 models tracked
Data: bundled snapshot from 2026-12-05 (live refresh timed out), 486 models tracked
```

Data more than 30 days old is called out on that line. To read the feed from a mirror, set `MODEL_GRAVEYARD_FEED_URL`.

The feed doesn't cover every provider, and it never revises a row once it has one. Two files in `data/` fill the gaps, and both ship in the package:

- `data/supplement-generated.json` is built by `node scripts/data/generate.mjs --write` from the official pages of AWS Bedrock, Mistral, Together AI, DeepSeek, Perplexity, Google Vertex (Gemini), xAI and Azure, plus Gemini API and Anthropic rows the feed misses. Each generator checks that the table or sentence it reads is still on the page and stops if it isn't. Its `overrides` correct feed rows that went stale, each with the page and the reason.
- `data/supplement.json` is written by hand: models shut down before the feed began (the Gemini 1.0 and 1.5 families), old aliases, and rows marked `inferred`. Each entry cites an official source.

Where Bedrock lists different dates per Region, or Azure per model version, the date used is the last one: the day the model is gone everywhere. The per-Region and per-version dates are in the row's note. A date in this tool can fail a build, so it has to be true for every deployment.

A scheduled workflow (`.github/workflows/data-check.yml`) compares the live feed and every provider page with this data each day and opens an issue when something drifts. It never writes data itself.

Limits worth knowing:

- Hosts that list IDs as Hugging Face names (Together AI) only match behind their own prefix (`together_ai/...`), because other hosts serve the same names on other schedules.
- Google publishes "earliest possible" shutdown dates. A Google model can outlive the date shown.
- An ID that belongs to another vendor but reuses a known name (`assemblyai/tts-1`), or an Azure deployment that happens to be named after a model, is matched against the first-party model.
- `.gitignore` support covers the everyday syntax (comments, `!`, `/`, `*`, `**`, `?`, character classes). `.git/info/exclude` and the global gitignore are not read.
- A model missing from the feed is reported as nothing at all. A clean scan means no known deprecations, and can't promise every ID is valid.

## Development

```sh
npm install
npm test                  # builds, then runs the tests against the real feed
npm run update-snapshot   # refresh data/snapshot.json from upstream
```

Set `MODEL_GRAVEYARD_SKIP_NETWORK=1` to skip the one test that fetches the live feed.

## License

MIT. See `LICENSE`. The bundled snapshot of the feed comes from deprecations-rss, which is also MIT licensed; its notice is in `data/UPSTREAM-LICENSE`.
