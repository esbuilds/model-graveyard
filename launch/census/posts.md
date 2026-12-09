# Draft launch posts

Numbers are from the corrected run (`stats.json`, `review.json`, scan of 2026-12-09, rerun at the same commits after the scanner fixes). https://esbuilds.github.io/model-graveyard/ is https://esbuilds.github.io/model-graveyard/ (live once the census-page workflow has run) and https://github.com/esbuilds/model-graveyard is https://github.com/esbuilds/model-graveyard. If a post goes out after Friday, change "this Friday" to "on December 11".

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

4/ The scanner is model-graveyard. No config, no API key. It lists each dead or dying ID with file, line and replacement, exits 1 in CI when you call a model that's gone, and `--fix` prints the diff to swap them.

npx model-graveyard .

5/ The census also showed us where the scanner was wrong. Short IDs like gpt-5 and o3 matched prefix checks and prose, and it called two Gemini IDs dead when Google actually reroutes them. We fixed both and reran everything at the same commits. Method, data and every review decision: https://esbuilds.github.io/model-graveyard/

## Hacker News

**Title:** Show HN: Model-graveyard, find retired LLM model IDs in your code

**URL:** https://github.com/esbuilds/model-graveyard

**First comment:**

Providers retire models on their own schedule, so the breakage arrives without a commit on your side. Coding agents make it more common, because they write model names from training data that is a year or more old.

`npx model-graveyard .` scans source and config for model IDs that are shut down or have a shutdown date, and prints the file, the line and the replacement. It exits 1 when you call a model that is already gone, so it works as a CI step, and `--fix` prints a diff that swaps the dead IDs (`--write` applies it). There is also an MCP tool and a Claude Code hook, so an agent can check an ID before it writes it. No dependencies and no API key. Dates come from the deprecations-rss feed, with a snapshot bundled for offline use.

The timing is because OpenAI shuts down gpt-5, gpt-5-mini, gpt-5-nano, gpt-5-pro, o3 and o3-pro in the API on December 11. To see how much code that touches, we scanned 286 popular repos (10k+ stars, pushed in the last year, with an OpenAI, Anthropic or Google SDK in a manifest):

- 192 mention an ID that shuts down on the 11th. Reading the flagged lines, 44 hardcode one as a default or a direct call (18 in shipped code, 26 in examples and scripts).
- 248 contain an ID that is already shut down, and gpt-4 is in 166. In 67 a retired model is a default or hardcoded call outside tests and examples.
- 65% of flagged locations are in tests and fixtures and 27% in model catalogs. The raw counts overstate the damage, which is why the hand-checked floor sits next to them.

The census was also a test of the scanner, and it failed in two places. Short IDs matched things that are not calls: `startswith(("o1", "o3", "gpt-5"))`, docstrings, help text. Of 102 such hits outside tests, 34 were not references. And it called gemini-2.5-pro and gemini-2.5-flash retired, when Google routes those requests to a newer model. We fixed both, reran all 286 repos at the same commits, and checked that no line we had confirmed as a real call dropped out. 26 of the 34 false positives are gone. The rest are plain prefix lists like `["o", "gpt-5"]`, which look the same as a list of models. In a random sample of 60 findings, misses went from 5 to 1 (an Azure deployment named after an OpenAI model).

Census page: https://esbuilds.github.io/model-graveyard/. Method, per-repo data and every review decision are in the repo under launch/census. The page shows aggregates only, and we did not open issues on any of the scanned projects.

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
