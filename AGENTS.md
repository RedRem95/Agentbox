# Working on agentbox

Read [docs/PRINCIPLES.md](docs/PRINCIPLES.md) first. What the product is made of is in
[docs/CONCEPTS.md](docs/CONCEPTS.md), how it is built in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md),
names, logo and themes in [docs/BRAND.md](docs/BRAND.md). The short version:

- **agentbox is web UI first.** Design every feature for the web UI, on desktop and on a phone.
  The CLI is a companion.
- **The CLI gives way.** Never hold back, shrink or bend a feature because the CLI can't express
  it. Reshape, deprecate or drop CLI commands instead, and note it in CHANGELOG.md.
- **Everything the UI does goes through the API** (REST + MCP), so external agents can do it too.
- **Agent-agnostic:** build on what Claude Code, Codex, opencode, Cline, Gemini CLI, Antigravity
  and Qwen Code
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
- Screenshots and examples use the four demo projects in `scripts/lib/demo.ts` (Mosaicast,
  Jourfold, agentbox, Greenhouse). [docs/screenshots/README.md](docs/screenshots/README.md) says
  which case each one covers.
- When you work on the UI, **show screenshots in the chat** to communicate changes, options and
  ideas instead of only describing them. Use Playwright to take them.

Housekeeping:

- **English everywhere outside the chat:** code, comments, docs, commits, PRs, issues, release
  notes, and everything users or other programs see – web UI text, CLI output and errors, logs,
  API and MCP descriptions, the text agents get. Only the conversation with the maintainer may be
  in another language.
- Control plane (`packages/`: server, web UI, CLI, shared types; TypeScript on Bun): `bun install`,
  then `bun run lint`, `bun run typecheck`, `bun test`, `bun run build`. Screenshots:
  `bun run screenshots` regenerates `docs/screenshots/` from demo data. Box image:
  `docker build -f docker/box.Dockerfile -t agentbox-box:dev .`, then `scripts/box-e2e.sh
  agentbox-box:dev` runs a real box end to end (needs Docker).
- Tests never touch Docker: they use `FakeDocker` from `packages/runner`. Only the e2e script and
  the CI job of the same name start real containers.
- Agents in tests, the demo and the e2e run are the fake ACP agent in `packages/boxd`
  (`agentboxd fake-agent`; `AGENTBOX_FAKE_AGENTS=1` in a box). It plans, reads a file, answers,
  asks for permission when a prompt mentions "install" and asks the user when it mentions "ask".
- Shell scripts (`docker/`, `scripts/`, `.github/scripts/`): `shellcheck -S warning`.
- Adding or updating a runtime dependency: run `bun scripts/licenses.ts` (Settings › About lists
  it; CI fails when the list is stale or a license is not on its allowed list).
- User-facing changes get an entry under "Unreleased" in CHANGELOG.md. What users should notice
  also gets a line under its `### Highlights` (`- **Title:** text`): the web UI shows those once
  after an update ("What's new"), so keep them short and few.
- The version lives only in the root `package.json`.
