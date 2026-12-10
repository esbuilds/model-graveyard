"""Copies the built CLI (../dist) into the package before hatchling builds it.

Run `npm ci && npm run build` at the repository root first. When this runs from an
unpacked sdist there is no ../dist, and the copy already inside the sdist is used.
"""

import json
import shutil
from pathlib import Path

from hatchling.builders.hooks.plugin.interface import BuildHookInterface


class CustomBuildHook(BuildHookInterface):
    def initialize(self, version, build_data):
        here = Path(self.root)
        source = here.parent / "dist"
        target = here / "src" / "model_graveyard" / "_cli"
        if (source / "cli.js").is_file():
            npm_version = json.loads((here.parent / "package.json").read_text("utf-8"))["version"]
            if npm_version != self.metadata.version:
                raise RuntimeError(
                    f"python/pyproject.toml has version {self.metadata.version} but package.json has {npm_version}"
                )
            if target.exists():
                shutil.rmtree(target)
            target.mkdir(parents=True)
            # The CLI and the chunks it loads. index.* is the library entry, which the CLI does not use.
            for file in source.glob("*.js"):
                if not file.name.startswith("index."):
                    shutil.copy2(file, target / file.name)
            # dist/*.js are ES modules. Without this Node would have to guess the module type.
            (target / "package.json").write_text(
                json.dumps({"type": "module", "version": npm_version}) + "\n", "utf-8"
            )
        elif not (target / "cli.js").is_file():
            raise RuntimeError("No built CLI found. Run `npm ci && npm run build` at the repository root first.")
