# Draft launch posts

Numbers are from the corrected run (`stats.json`, `review.json`, scan of 2026-12-09, rerun at the same commits after the scanner fixes). The census used the 0.1.0 scanner. 0.1.1 also catches bare config values such as `MODEL=o3`, so the census counts are a floor. https://esbuilds.github.io/model-graveyard/ is https://esbuilds.github.io/model-graveyard/ (live once the census-page workflow has run) and https://github.com/esbuilds/model-graveyard is https://github.com/esbuilds/model-graveyard. The HN comment is written for Friday, December 11 ("today"). If a post goes out on another day, change "this Friday" / "today" to "on December 11". The hook note and the diff in the HN comment are real output from 0.1.1 (the diff was run with `--today 2026-12-11`).

The line-by-line review was done with AI agents and spot-checked by hand. The posts say "we read" and "checked by reading the line" rather than "I read every line" for that reason. Adjust if you want a different framing.

## X

### Option A (single post)

OpenAI turns off gpt-5, gpt-5-mini, gpt-5-nano, gpt-5-pro, o3 and o3-pro in the API this Friday.

We scanned 286 popular open source AI repos (10k+ stars). 44 hardcode one of those IDs as a default or a direct call.

Check yours: npx model-graveyard .

https://esbuilds.github.io/model-graveyard/

### Option B (thread)

1/ On Friday OpenAI turns off gpt-5, gpt-5-mini, gpt-5-nano, gpt-5-pro, o3 and o3-pro in the API. How much open source code still points at them? We scanned 286 popular repos that use the OpenAI, Anthropic or Google SDKs.

2/ 192 of 286 mention one of those IDs somewhere. Most of that is tests and model catalogs, so we read the lines. 44 repos hardcode one as a default or a direct call: 18 in shipped code, 26 in examples and scripts.

3/ Models that are already gone show up even more. 248 of 286 repos contain a retired ID, and gpt-4 alone is in 166. In 67 a retired model is a default or hardcoded call outside tests and examples.

4/ The scanner is model-graveyard. It lists each dead or dying ID with file, line and replacement, fails CI when you call a model that's gone, and `--fix` prints the diff. A Claude Code hook stops agents from writing dead IDs in the first place. Bedrock, Azure and Vertex IDs get their own dates.

npx model-graveyard .

5/ The census also showed us where the scanner was wrong. Short IDs like gpt-5 and o3 matched prefix checks and prose, and it called two Gemini IDs dead when Google actually reroutes them. We fixed both and reran everything at the same commits. Method, data and every review decision: https://esbuilds.github.io/model-graveyard/

## Hacker News

**Title:** Show HN: Model-graveyard, find retired LLM model IDs in your code

**URL:** https://github.com/esbuilds/model-graveyard

**First comment:**

OpenAI shuts down gpt-5, gpt-5-mini, gpt-5-nano, gpt-5-pro, o3 and o3-pro in the API today. Code that still sends one of those names starts failing with no commit on your side, and coding agents keep writing them, because that's what they learned in training.

model-graveyard checks model IDs before they ship. For agents, the useful part is the Claude Code hook. When an agent writes a model ID with a shutdown date, the hook hands it this note before the edit lands (real output, `install-hook` to set it up):

```
model-graveyard: this edit to summarize.py writes a model ID with a shutdown date.
- gpt-5-mini, OpenAI: shuts down 2026-12-11 (in 1 day); use gpt-6.1-terra
Model names from training data are often retired. Unless the user asked for this exact ID, switch to the replacement.
```

For code that already has them, `npx model-graveyard .` lists each dead or dying ID with file, line and replacement, and exits 1 when you call a model that's already gone. `--fix` prints the diff, including bare config values:

```
-MODEL = "gpt-4-turbo"
+MODEL = "gpt-5.6-sol"
--- a/config.yaml
+++ b/config.yaml
-model: o3
+model: gpt-6.2-sol
```

Things I cared about getting right:

- Cloud platforms keep their own dates. Bedrock serves claude-opus-4-1 until 2027 although Anthropic shut it down in August, so `us.anthropic.claude-opus-4-1-...-v1:0` is judged by Bedrock's date, never Anthropic's. Same for Azure, Vertex, Fireworks, Together and Groq IDs. Where Bedrock or Azure list different dates per Region or version, it uses the last one, so a model still running somewhere doesn't fail your build.
- Coverage beyond the usual three: Bedrock, Azure, Vertex, Mistral, DeepSeek, Together, Groq, Fireworks, Perplexity, xAI and Cohere, about 930 models. Each provider page has a generator that refuses to run if the page layout changes, and a daily job opens an issue when data drifts.
- It tries hard not to cry wolf. `startswith("gpt-4")`, docstrings, prose and links to docs pages are skipped. When a status is inferred rather than listed (gpt-4o's undated ID, whose every snapshot OpenAI lists for January 14), it says so.

It runs as a CLI, a GitHub Action with PR annotations and SARIF, a pre-commit hook (works in Python repos without Node installed), an MCP server, or a Claude Code plugin. No runtime dependencies, no API key. Data comes from the deprecations-rss feed plus those generators, with a snapshot bundled for offline use.

To see how much code today's shutdown touches, we also scanned 286 popular repos (10k+ stars, an OpenAI, Anthropic or Google SDK in a manifest). 44 hardcode one of today's IDs as a default or a direct call, and 248 contain an ID that's already gone. Method, data and every review decision: https://esbuilds.github.io/model-graveyard/. We didn't open issues on any of those projects.

I'd like to hear about false positives in your code, and about providers whose retirements are missing.

## LinkedIn

On Friday, December 11, OpenAI shuts down gpt-5, gpt-5-mini, gpt-5-nano, gpt-5-pro, o3 and o3-pro in the API. Code that still sends one of those model names starts getting errors that day, without any change on the developer's side.

We wanted to know how common that is, so we scanned 286 popular open source AI projects, each with more than 10,000 GitHub stars and active in the last year.

192 of them mention one of Friday's model names somewhere. Most of those mentions are in tests and model lists, so we read the flagged lines. In 44 projects the name is a hardcoded default or a direct call.

Models that are already gone are more widespread. 248 of the 286 contain a retired model name, and gpt-4 alone appears in 166. In 67 a retired model is still a default or a hardcoded call outside tests and examples.

These are well-run projects, which is what makes the numbers interesting. Model names go stale on the provider's schedule, and nothing in a normal build tells you. AI coding assistants add to it, because they write the model names they learned in training.

model-graveyard is a small open source tool that checks for this. Run it in a project folder and it lists every retired or soon-to-retire model name, where it is, and what to use now. It can fail a CI build when the code calls a model that no longer exists, and it can print the change that fixes it.

npx model-graveyard .

The write-up covers the method, the data, and where the scanner got it wrong before we fixed it: https://esbuilds.github.io/model-graveyard/
