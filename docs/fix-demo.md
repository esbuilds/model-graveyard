# `--fix` on a real repository

A run of `model-graveyard --fix` against [openai/simple-evals](https://github.com/openai/simple-evals), OpenAI's own evaluation scripts, at commit `652c89d` (2026-04-22). It was picked because it calls a lot of models that have since been shut down, including `o1-pro`, whose listed replacement is not a plain swap.

Run on 2026-12-09 with the build from the `moonshot/fix` branch, against the live feed. `model-graveyard` below stands for `node dist/cli.js` from that build. The repository was cloned into a scratch folder. None of its code was run, and no issue or pull request was opened on it.

Output is copied as printed. Where a long listing is cut, a line says so.

## 1. The scan

```
$ git clone --depth 1 https://github.com/openai/simple-evals && cd simple-evals
$ model-graveyard .
model-graveyard  21 files scanned

RETIRED  requests to these fail today
  x gpt-4.5-preview             OpenAI     shut down 2025-07-14 (513 days ago)
      use gpt-4.1
      healthbench_scripts/healthbench_analysis.ipynb:134:12
      ...

(162 lines cut: one block like this per model)

Your code calls 20 dead models, 6 with a shutdown date (114 references in 6 files).
Data: live feed from 2026-12-09, 486 models tracked
$ echo $?
1
```

## 2. The diff, nothing written

```
$ model-graveyard --fix . > fix.patch
```

The patch went to the file. The summary below is what was printed to the terminal (stderr).

```

model-graveyard --fix  21 files scanned

Would change 30 references in 4 files. Nothing was written: pass --write to apply, or pipe the diff to git apply.
  o1-preview -> gpt-6.2-sol                             2
  o1-mini -> gpt-5.6-terra                              3
  o3-mini -> gpt-5.6-sol                                6
  gpt-3.5-turbo -> gpt-5.6-terra                        1
  o4-mini-2025-04-16 -> gpt-5.6-terra                   3
  o1-pro -> gpt-5.6-sol                                 1
  o1 -> gpt-5.6-sol                                     3
  gpt-4.1-nano-2025-04-14 -> gpt-5.6-luna               1
  gpt-4o-2024-05-13 -> gpt-5.6-sol                      1
  gpt-4-turbo-2024-04-09 -> gpt-5.6-sol                 2
  gpt-4-0613 -> gpt-5.6-sol                             1
  gpt-3.5-turbo-0125 -> gpt-5.6-terra                   2
  chatgpt-4o-latest -> gpt-5.6-sol                      1
  claude-3-opus-20240229 -> claude-opus-4-8             1
  claude-3-7-sonnet-20250219 -> claude-sonnet-5-5       1
  claude-3-haiku-20240307 -> claude-haiku-4-5-20251001  1

Check these by hand  changed, but the swap is not the whole migration
  o1-preview -> gpt-6.2-sol
      The listed replacement o3 shuts down 2026-12-11 (in 2 days), so this follows it to gpt-6.2-sol.
      run_multilingual_mmlu.py:29:20
      simple_evals.py:196:20
  o1-mini -> gpt-5.6-terra
      The listed replacement o4-mini shut down 2026-10-23 (47 days ago), so this follows it to gpt-5.6-terra.
      run_multilingual_mmlu.py:32:20
      sampler/o_chat_completion_sampler.py:19:23
      simple_evals.py:199:20
  o1-pro -> gpt-5.6-sol
      OpenAI lists the replacement for o1-pro as "gpt-5.6-sol (reasoning.mode: pro)". Changing the ID alone does not cover that.
      simple_evals.py:181:20
  chatgpt-4o-latest -> gpt-5.6-sol
      The listed replacement gpt-5.1-chat-latest shut down 2026-07-23 (139 days ago), so this follows it to gpt-5.6-sol.
      simple_evals.py:295:20

Not applied  strings that are not assigned to a model field: they may be labels, test inputs or table rows
  9 references. Pass --fix-strings to include them in the diff, then check each one.
  o4-mini -> gpt-5.6-terra
      healthbench_scripts/healthbench_analysis.ipynb:149:23
      healthbench_scripts/healthbench_analysis.ipynb:2462:27
  o1-pro -> gpt-5.6-sol
      healthbench_scripts/healthbench_analysis.ipynb:158:22
  o1-preview -> gpt-6.2-sol
      healthbench_scripts/healthbench_analysis.ipynb:159:26
  o1-mini -> gpt-5.6-terra
      healthbench_scripts/healthbench_analysis.ipynb:160:23
  o3-mini -> gpt-5.6-sol
      healthbench_scripts/healthbench_analysis.ipynb:161:23
      healthbench_scripts/healthbench_analysis.ipynb:2461:27
  gpt-4.5-preview -> gpt-4.1
      healthbench_scripts/healthbench_analysis.ipynb:164:31
  gpt-4.1-nano -> gpt-5.6-luna
      healthbench_scripts/healthbench_analysis.ipynb:2463:12

Needs your choice  not changed
  gpt-4-turbo-preview  2 replacements are listed: gpt-5 or gpt-4.1
      OpenAI says: "gpt-5, or gpt-4.1 for latency-sensitive tasks that don't require reasoning"
      simple_evals.py:347:53

Not a call  not changed: the scan lists these, but changing them would change logic or prose
  51 references: it is a mapping key (or a case label), not the model of a call
      o4-mini, gpt-4.1-nano, o1-pro, o3-mini and 10 more
      healthbench_scripts/healthbench_analysis.ipynb:125:12
      healthbench_scripts/healthbench_analysis.ipynb:128:12
      healthbench_scripts/healthbench_analysis.ipynb:130:12
      healthbench_scripts/healthbench_analysis.ipynb:131:12
      healthbench_scripts/healthbench_analysis.ipynb:132:12
      healthbench_scripts/healthbench_analysis.ipynb:133:12
      and 45 more

Still working  not changed
  gpt-4.1-2025-04-14  shuts down 2027-01-14 (in 36 days), 4 references. Pass --fix-within 36 to fix them now.
      healthbench_eval.py:611:16
      simple_evals.py:215:20
      simple_evals.py:220:20
      simple_evals.py:334:16

(24 lines cut: five more models that still work)

Data: cached feed from 2026-12-09, 486 models tracked
```

The exit code was 1, because retired IDs are left for a person (the mapping keys, the nine strings and `gpt-4-turbo-preview`).

Part of `fix.patch` (189 lines in all):

```diff
--- a/sampler/chat_completion_sampler.py
+++ b/sampler/chat_completion_sampler.py
@@ -20,7 +20,7 @@
 
     def __init__(
         self,
-        model: str = "gpt-3.5-turbo",
+        model: str = "gpt-5.6-terra",
         system_message: str | None = None,
         temperature: float = 0.5,
         max_tokens: int = 1024,
--- a/simple_evals.py
+++ b/simple_evals.py
@@ -164,50 +164,50 @@
         ),
         # Default == Medium
         "o4-mini": ResponsesSampler(
-            model="o4-mini-2025-04-16",
+            model="gpt-5.6-terra",
             reasoning_model=True,
         ),
         "o4-mini_high": ResponsesSampler(
-            model="o4-mini-2025-04-16",
+            model="gpt-5.6-terra",
             reasoning_model=True,
             reasoning_effort="high",
         ),
         "o4-mini_low": ResponsesSampler(
-            model="o4-mini-2025-04-16",
+            model="gpt-5.6-terra",
             reasoning_model=True,
             reasoning_effort="low",
         ),
         "o1-pro": ResponsesSampler(
-            model="o1-pro",
+            model="gpt-5.6-sol",
             reasoning_model=True,
         ),
```

What to notice:

- The `model=` arguments changed. The dictionary keys next to them (`"o4-mini":`, `"o1-pro":`) did not. They are the names this repository gives its eval configurations, and they are the 51 "mapping key" references in the summary.
- `o1-pro` became `gpt-5.6-sol`, and the summary says the swap is not enough: OpenAI's deprecations page lists the replacement as `gpt-5.6-sol` with `reasoning.mode: pro`. The fixer does not add the parameter. It tells you where to look.
- `o1-preview` did not become `o3`, its listed replacement, because `o3` itself shuts down two days after this run. It followed the chain to `gpt-6.2-sol` and said so.
- `gpt-4-turbo-preview` has two listed replacements. It was not touched, and OpenAI's sentence about how to choose is printed.
- The notebook was not touched at all. Its retired IDs are display labels (`'o1-pro': "o1-pro"`) and groups of result names, not calls.
- Models that still work were left alone. `--fix-within 36` would include them.

## 3. Applying it

```
$ git apply --check fix.patch && echo ok
ok
$ model-graveyard --fix --write . > /dev/null

model-graveyard --fix  21 files scanned

Changed 30 references in 4 files.

(the rest of the summary is the same as above)

$ git diff --stat
 run_multilingual_mmlu.py             | 10 ++++----
 sampler/chat_completion_sampler.py   |  2 +-
 sampler/o_chat_completion_sampler.py |  2 +-
 simple_evals.py                      | 46 ++++++++++++++++++------------------
 4 files changed, 30 insertions(+), 30 deletions(-)
```

Thirty references, thirty changed lines here (two references on one line would count as one line). A second run finds nothing to do and prints no diff:

```
$ model-graveyard --fix --write . > second.patch

model-graveyard --fix  21 files scanned

Nothing to change.

(the lists of what was left follow, unchanged)

$ wc -c < second.patch
0
```

## 4. The wider mode

`--fix-strings` adds the nine strings from "Not applied". On this repository that shows why they are opt-in. All nine are in the analysis notebook, and this is what the diff proposes for it:

```
$ git checkout . && model-graveyard --fix --fix-strings . > strings.patch

Would change 39 references in 5 files. Nothing was written: pass --write to apply, or pipe the diff to git apply.
```

```diff
-    "    'o4-mini': \"o4-mini\",\n",
+    "    'o4-mini': \"gpt-5.6-terra\",\n",
-    "    'o1-pro': \"o1-pro\",\n",
-    "    'o1-preview': \"o1-preview\",\n",
-    "    'o1-mini': \"o1-mini\",\n",
-    "    'o3-mini': \"o3-mini\",\n",
+    "    'o1-pro': \"gpt-5.6-sol\",\n",
+    "    'o1-preview': \"gpt-6.2-sol\",\n",
+    "    'o1-mini': \"gpt-5.6-terra\",\n",
+    "    'o3-mini': \"gpt-5.6-sol\",\n",
```

(changed lines only, context cut)

Those are chart labels for results that were already recorded with the old models. Rewriting them would mislabel the charts. The default run left them alone, and a person reading this diff would drop these hunks.

On other repositories the same flag picks up real call sites, such as `name="gpt-4-turbo"` rows in a model table or a list of models with one item per line. It is meant to be read line by line.

## Other repositories this was run on

The same commands were run on seven more public repositories found by searching GitHub code for `model="gpt-4-turbo"` and similar strings. For each one, in both modes, two things were checked by script: `git apply` of the printed diff gives the same working tree as `--write`, and a second `--write` run prints no diff and changes nothing.

| Repository | Commit | Default `--fix` | With `--fix-strings` |
| --- | --- | --- | --- |
| openai/simple-evals | 652c89d | 30 references, 4 files | 39 references, 5 files |
| zh-plus/openlrc | 7b7f618 | 18 references, 6 files | 55 references, 12 files |
| plasma-umass/coverup | d9ca25b | 3 references, 3 files | 13 references, 5 files |
| carlini/yet-another-applied-llm-benchmark | 2ae8abd | 6 references, 4 files | 7 references, 4 files |
| autogenai/easy-problems-that-llms-get-wrong | 9e1f52b | 4 references, 3 files | 6 references, 4 files |
| darrenburns/elia | 3236532 | 2 references, 1 file | 10 references, 2 files |
| litmux4ai/litmux | 9c7e4e6 | 1 reference, 1 file | 6 references, 3 files |
| kagisearch/llm-chess-puzzles | 15bb84d | nothing to change | nothing to change |

All seven with something to change passed both checks in both modes. The eighth has no retired ID the fixer can change, so there was no patch to apply. Those runs used the bundled snapshot with `--offline --today 2026-12-09`, so they can be repeated.

Reading those diffs by eye is what shaped the default. Earlier builds rewrote a Python docstring, a Markdown pricing table inside a triple-quoted string, `"o1"` inside a substring test, and model lists used in `if model in [...]` checks. Each of those is now a rule with a test, and each is listed in the README under "What it leaves for you".
