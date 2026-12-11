# Security

Report a vulnerability privately at https://github.com/esbuilds/model-graveyard/security/advisories/new (the **Security** tab, then **Report a vulnerability**). Please don't open a public issue for it.

You'll get a reply within a week. Fixes go into the latest release only, so the supported version is whatever is newest on npm.

Things worth reporting include a way to make the CLI, the GitHub Action or the MCP server read or write files it shouldn't, run code, or send anything off the machine besides the request for the deprecation feed. A wrong or missing deprecation entry is a data bug, not a security issue: open a normal issue for those.
