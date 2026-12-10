"""model-graveyard: find retired and soon-to-retire LLM model IDs in your code.

This package runs the model-graveyard CLI (written in TypeScript, published on npm)
with the Node runtime from nodejs-wheel-binaries, so no separate Node install is needed.
"""

from .__main__ import cli_path, main, node_path

__all__ = ["cli_path", "main", "node_path"]
