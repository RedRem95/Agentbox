# Working on agentbox

Read [docs/PRINCIPLES.md](docs/PRINCIPLES.md) first. What the product is made of is in
[docs/CONCEPTS.md](docs/CONCEPTS.md), how it is built in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md),
names, logo and themes in [docs/BRAND.md](docs/BRAND.md). The short version:

- **agentbox is web UI first.** Design every feature for the web UI, on desktop and on a phone.
  The CLI is a companion.
- **The CLI gives way.** Never hold back, shrink or bend a feature because the CLI can't express
  it. Reshape, deprecate or drop CLI commands instead, and note it in CHANGELOG.md.
- **Everything the UI does goes through the API** (REST + MCP), so external agents can do it too.
- **Agent-agnostic:** build on what Claude Code, Codex, opencode, Cline, Gemini CLI and Qwen Code
  share; don't build for one agent only.
- **Enforce, don't trust:** limits are checked by agentbox, and every action records who did it.
- **Plain names, styled UI:** roles are server, ui, runner, cli, box. The cyberpunk look lives in the
  UI and its design tokens; never hard-code colours.

Screenshots:

- A PR that changes anything visible in the UI includes **before/after screenshots** in its
  description (desktop, and phone where the layout differs).
- `docs/screenshots/` is the one folder for screenshots used by the README and the documentation
  (conventions in [its README](docs/screenshots/README.md)). Every PR checks whether they need
  updating and updates them in the same PR.
- When you work on the UI, **show screenshots in the chat** to communicate changes, options and
  ideas instead of only describing them. Use Playwright to take them.

Housekeeping:

- Everything on GitHub (code, comments, docs, commits, PRs) is in English.
- Tests: `cd cli && uv run --with pytest pytest`. Lint: `ruff check cli` and `shellcheck` on scripts.
- User-facing changes get an entry under "Unreleased" in CHANGELOG.md.
- The version lives only in `cli/agentbox_cli/__init__.py`.
