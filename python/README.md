# model-graveyard

Find retired and soon-to-retire LLM model IDs in your code, and the model that replaced each one.

This is the Python install of the [model-graveyard](https://github.com/esbuilds/model-graveyard) CLI. It bundles a Node runtime through `nodejs-wheel-binaries`, so you don't need Node installed.

```sh
uvx model-graveyard .                     # one-off scan, nothing installed
pipx run model-graveyard check gpt-4-turbo
pip install model-graveyard               # or add it to your dev dependencies
```

```
$ uvx model-graveyard .
model-graveyard  1 file scanned

RETIRED  requests to these fail today
  x gpt-4-turbo  OpenAI  shut down 2026-10-23 (48 days ago)
      use gpt-5.6-sol
      app.py:2:48

Your code calls 1 dead model (1 reference in 1 file).
Data: cached feed from 2026-12-10, 488 models tracked
```

It exits 1 when your code calls a model that is already shut down, so it can gate CI. `model-graveyard --fix .` prints a diff that swaps retired IDs for their listed replacement, and `--fix --write` applies it.

For agents, `model-graveyard mcp` runs an MCP server on stdio with two tools, `check_model` and `suggest_fix`:

```json
{ "mcpServers": { "model-graveyard": { "command": "uvx", "args": ["model-graveyard", "mcp"] } } }
```

In a pre-commit config you don't need this package at all. The hook builds its own Node:

```yaml
repos:
  - repo: https://github.com/esbuilds/model-graveyard
    rev: v0.2.0
    hooks:
      - id: model-graveyard
```

Full documentation, flags and data sources: https://github.com/esbuilds/model-graveyard

MIT licensed. Deprecation data comes from [deprecations-rss](https://github.com/deprecations/deprecations-rss) (MIT).

<!-- mcp-name: io.github.esbuilds/model-graveyard -->
