"""Console entry point: runs the bundled CLI with a Node runtime.

Node comes from the nodejs-wheel-binaries wheel. If that is missing (an unsupported
platform, or installed with --no-deps), a `node` on PATH is used instead.
"""

import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import List, Optional


def cli_path() -> Path:
    return Path(__file__).resolve().parent / "_cli" / "cli.js"


def node_path() -> Optional[str]:
    try:
        from nodejs_wheel import executable
    except ImportError:
        return shutil.which("node")
    root = Path(executable.ROOT_DIR)
    node = root / "node.exe" if os.name == "nt" else root / "bin" / "node"
    return str(node) if node.is_file() else shutil.which("node")


def main(argv: Optional[List[str]] = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    node = node_path()
    if node is None:
        sys.stderr.write(
            "model-graveyard: no Node runtime found. Reinstall with its dependencies "
            "(pip install model-graveyard) or install Node 20 or newer.\n"
        )
        return 2
    command = [node, str(cli_path()), *args]
    if os.name != "nt" and argv is None:
        # Replace this process, so stdin, signals and the exit code pass straight through
        # (the MCP server and the Claude Code hook read stdin).
        os.execv(node, command)
    return subprocess.call(command)


if __name__ == "__main__":
    sys.exit(main())
