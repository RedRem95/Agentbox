# agentbox

Dev boxes for coding agents, run from your browser.

agentbox is a **web app** for running coding agents (Claude Code, Codex, opencode, Cline, Gemini
CLI, Antigravity, Qwen Code) in their own boxes. You describe a project in the web UI – its repos, the
toolchains it needs, helper containers like Android emulators or databases, which agents run where –
start it with one click, and then follow the agents, answer their questions, open their terminals
and watch every container from any device, desktop or phone. Sessions, logins and the agents'
conversation history survive restarts and image updates, so you can tear a box down and pick up
exactly where you left off. Other agents and assistants can drive agentbox too, through a REST API
and an MCP server.

The only thing you need on the host is **Docker**.

![The agentbox web UI: projects](docs/screenshots/projects-list-dark-desktop.png)

> **Web UI first.** The web UI is what agentbox is for; the CLI is a companion for scripting and
> the odd terminal session. When the CLI stands in the way of a feature, the CLI gives way. See
> [docs/PRINCIPLES.md](docs/PRINCIPLES.md) and, for what comes next, [docs/ROADMAP.md](docs/ROADMAP.md).
>
> **Docs:** [principles](docs/PRINCIPLES.md) · [concepts](docs/CONCEPTS.md) ·
> [architecture](docs/ARCHITECTURE.md) · [roadmap](docs/ROADMAP.md) · [brand and themes](docs/BRAND.md)

![A session: the agent's plan, a tool call and a question waiting for an answer](docs/screenshots/session-question-dark-desktop.png)

## Getting started

agentbox runs as one container next to Docker and starts the boxes and their helpers itself.

```bash
curl -fsSLO https://github.com/RedRem95/Agentbox/releases/latest/download/compose.yaml
echo "DOCKER_GID=$(stat -c %g /var/run/docker.sock)" > .env
docker compose up -d
docker compose logs agentbox   # the setup code for the first sign-in
```

Open `http://<host>:8420`, sign in with the setup code and create a project: name a repository
(its [`.agentbox.yaml`](docs/CONCEPTS.md#quickstart-from-a-repository-agentboxyaml), if it has
one, fills in the rest) or start empty. Start the box, open a session and talk to the agent.

Each box is one container with the project's repositories side by side in `/src`, the toolchains
they need and the enabled agents. Helpers (databases, emulators, browsers) run next to it in their
own containers. Home, `/src` and the agents' sessions live in volumes and survive restarts, image
updates and recreation.

```text
 browser / phone ── web UI ──┐        external agents ── REST / MCP ──┐
 agentbox (CLI) ─────────────┼───────► agentbox server ◄──────────────┘
                             │              │ Docker socket
                             │   ┌──────────┴───────────────────────────────┐
                             │   │ box: /src/repo-a  /src/repo-b, toolchains │
                             └───┤      agents (ACP), herdr, agentboxd       │
                           (ssh) │ helpers: postgres, emulator, browser, …   │
                                 └───────────────────────────────────────────┘
```

### More machines

Boxes can run on other machines too: Settings › Runners › Add a runner gives a compose file with a
one-time token. The runner connects out to the server (no open port on that machine), and projects
move between machines with their data, through snapshots the server keeps. See
[Runners and snapshots](docs/CONCEPTS.md#runners-and-snapshots).

![Settings › Runners: the built-in runner and a laptop](docs/screenshots/settings-runners-dark-desktop.png)

### On the phone

agentbox installs as an app (Settings › General › App) and notifies you when an agent asks,
a task waits for review or a box goes down; questions can be answered from the notification. Both
need HTTPS. See [The app and notifications](docs/CONCEPTS.md#the-app-and-notifications).

<img src="docs/screenshots/session-question-dark-app.png" alt="The installed app on a phone: an agent asks for permission" width="300">

## The CLI

One file for Linux, macOS and Windows (x64 and arm64), from the
[releases](https://github.com/RedRem95/Agentbox/releases):

```bash
curl -fsSLo agentbox https://github.com/RedRem95/Agentbox/releases/latest/download/agentbox-linux-x64
chmod +x agentbox
./agentbox login --server http://<host>:8420
./agentbox project ls
./agentbox --help
```

On Windows: `agentbox-windows-x64.exe` (or `-arm64`), e.g. saved as `agentbox.exe`.

It is a client of the server's API like everything else; scripts use `AGENTBOX_SERVER` and
`AGENTBOX_TOKEN` (an API token from Settings › Tokens).

## Requirements

- Docker on Linux (amd64 or arm64), or Docker Desktop
- Android emulators: Linux, x86_64, `/dev/kvm`

## Security notes

- The server needs the Docker socket, which is root on the host. Run it where you would run
  `docker` yourself, and put it behind HTTPS if it is reachable from outside your machine.
- Boxes publish SSH (`AGENTBOX_SSH_PORTS`, default 2222-2299) and, when turned on, RustDesk and
  app ports. Docker publishes ports past ufw; set the matching `*_BIND` variable to `127.0.0.1`
  to keep them local.
- Inside its box an agent can do anything (`dev` has passwordless sudo). Outside it, helpers, logs
  and restarts go through the server, which checks every request. With a GitHub App, a box's
  tokens only reach its own project's repositories and expire after an hour.

## Development

agentbox is built web UI first: design every feature for the web UI (desktop and phone), then
offer what fits in the CLI. PRs that change the UI show before/after screenshots, and
[docs/screenshots/](docs/screenshots/) is kept up to date with every PR. Read
[docs/PRINCIPLES.md](docs/PRINCIPLES.md) before you start; [AGENTS.md](AGENTS.md) has the same
rules for coding agents working on this repo.

Everything is TypeScript on [Bun](https://bun.sh):

```bash
git clone https://github.com/RedRem95/Agentbox && cd Agentbox
bun install
bun run --cwd packages/ui build   # the web UI, served by the server
AGENTBOX_ADMIN_PASSWORD=change-me-please bun packages/server/src/main.ts server
# → http://localhost:8420, sign in as admin

bun run --cwd packages/ui dev     # UI with hot reload on :5173, talks to the server on :8420
bun run lint && bun run typecheck && bun test
bun run screenshots               # regenerates docs/screenshots/
docker build -f docker/agentbox.Dockerfile -t agentbox-control .   # roles: server | ui | cli
docker build -f docker/box.Dockerfile -t agentbox-box:dev .        # the box image
scripts/box-e2e.sh agentbox-box:dev                                # a real box end to end
```

To run a server you built in a container, mount the socket and add its group:

```bash
docker run -d --name agentbox -p 8420:8420 -p 8421:8421 -v agentbox-data:/data \
  -v /var/run/docker.sock:/var/run/docker.sock --group-add "$(stat -c %g /var/run/docker.sock)" \
  -e AGENTBOX_CONTAINER_NAME=agentbox -e AGENTBOX_BOX_IMAGE=agentbox-box:dev agentbox-control
```

`AGENTBOX_RUNNER=demo` runs made-up containers instead (that's what the screenshots use).

The repo layout:

- `packages/`: `server` (API, database, also the `ui` role), `ui` (web UI), `cli`, `runner`
  (Docker), `boxd` (agentboxd in the box), `shared` (schemas, project YAML format); see
  [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#stack)
- `docker/`: the control-plane image, the box image and `compose.yaml`
- `scripts/`: screenshots, demo data and the end-to-end run

### Releasing

1. Set `version` in the root `package.json` (the only place), written exactly like the tag without
   `v`: `0.4.0` or `0.4.0-rc.1`. Add a `## [X.Y.Z]` section to `CHANGELOG.md`.
2. Either push a tag `vX.Y.Z`, or publish a release on GitHub with a new tag `vX.Y.Z`.
   If you write text in the web UI, it stays on top; the workflow adds whatever is missing.

Every release has a code name, an alliterative cyberpunk adjective and an animal like "Zealous
Zebra": major.minor pick the letter and the animal, each patch release another adjective of that
letter,
and pre-releases share the name of their release. `bun packages/shared/src/codename.ts 0.5.0`
shows it in advance; the words are in `packages/shared/src/codenames.json`. A release without a
title of its own is called `agentbox X.Y.Z “Code Name”`; Settings › About, the sidebar and the
server log show it too.

The release workflow first switches the release to pre-release, builds
`ghcr.io/redrem95/agentbox` and `ghcr.io/redrem95/agentbox-box` for amd64 and arm64 (each on its
own runner), attaches the CLI binaries, `compose.yaml` pinned to the version and their checksums,
and completes the notes (changelog section, install block, list of merged PRs). Only then it
becomes the latest release. If a step fails, the release stays a pre-release, so nobody downloads
a half-finished one. Versions like `v0.4.0-rc.1` always stay pre-releases.

## License

[MIT](LICENSE)
