# agentbox

Dev boxes for coding agents, run from your browser.

agentbox is a **web app** for running coding agents (Claude Code, Codex, opencode, Cline, Gemini
CLI, Qwen Code) in their own boxes. You describe a project in the web UI – its repos, the
toolchains it needs, helper containers like Android emulators or databases, which agents run where –
start it with one click, and then follow the agents, answer their questions, open their terminals
and watch every container from any device, desktop or phone. Sessions, logins and the agents'
conversation history survive restarts and image updates, so you can tear a box down and pick up
exactly where you left off. Other agents and assistants can drive agentbox too, through a REST API
and an MCP server.

The only thing you need on the host is **Docker**.

![The agentbox web UI: projects](docs/screenshots/projects-list-dark-desktop.png)

> **Web UI first.** The web UI is what agentbox is for; the CLI is a companion for scripting,
> bootstrapping and the odd terminal session. When the CLI stands in the way of a feature, the CLI
> gives way. See [docs/PRINCIPLES.md](docs/PRINCIPLES.md) and, for what comes next,
> [docs/ROADMAP.md](docs/ROADMAP.md).
>
> **Docs:** [principles](docs/PRINCIPLES.md) · [concepts](docs/CONCEPTS.md) ·
> [architecture](docs/ARCHITECTURE.md) · [roadmap](docs/ROADMAP.md) · [brand and themes](docs/BRAND.md)
>
> **Status:** the web UI is in development ([roadmap](docs/ROADMAP.md)). It manages projects
> (with the [quickstart from `.agentbox.yaml`](docs/CONCEPTS.md#quickstart-from-a-repository-agentboxyaml)),
> starts boxes and their helpers, runs agents in them with a chat and a terminal per session,
> shows their questions, and has a monitor and a desktop view. Tasks, API tokens and external
> agents come next; until the web UI is released, the MVP CLI below is the stable way.

![A session: the agent's plan, a tool call and a question waiting for an answer](docs/screenshots/session-question-dark-desktop.png)

Under the hood each box looks like this:

```text
 you ── ssh :2222 (herdr --remote) ──┐
                                      ▼
 ┌─ docker host ──────────────────────────────────────────────┐
 │  agentbox container                                        │
 │    herdr server ─ claude / codex / … per workspace         │
 │    /src/repo-a  /src/repo-b                                │
 │    toolchains from the config (.NET, JDK, Android SDK, …)  │
 │    optional desktop + RustDesk                             │
 │        │ adb                                               │
 │        ├──────────► phone emulator  (own container)        │
 │        └──────────► tablet emulator (own container)        │
 └────────────────────────────────────────────────────────────┘
```

## Getting started (CLI, until the web UI ships)

Grab the wrapper script and let it ask you a few questions:

```bash
curl -fsSLo agentbox https://github.com/RedRem95/Agentbox/releases/latest/download/agentbox
chmod +x agentbox
./agentbox init      # asks for repos, looks at them, suggests toolchains, writes agentbox.yaml
./agentbox up        # pulls the image and starts everything
```

Then connect:

```bash
herdr --remote ssh://dev@localhost:2222
```

`init` clones each repo you name (shallowly, just to look at it) and reads `global.json`,
project files, `package.json`, `pyproject.toml`, Gradle files and your CI workflows to find out
which SDKs and versions you actually use. You can tweak everything afterwards in the YAML.

Prefer [uv](https://docs.astral.sh/uv/)? The tool is a normal Python package, so this works too
(you need the Docker CLI on the host then):

```bash
uvx --from "git+https://github.com/RedRem95/Agentbox#subdirectory=cli" agentbox init
```

## Day to day

| Command | What it does |
|---|---|
| `./agentbox ls` | Projects in this folder, their boxes and the shared helpers. |
| `./agentbox up` | Start or update the stack. The box is recreated so it picks up config changes; emulators are only recreated when their definition changed. |
| `./agentbox status` | Containers, the RustDesk ID and the latest warnings from the box. |
| `./agentbox logs [service]` | Follow the logs (default: the box). |
| `./agentbox stop` / `start` | Pause and resume. Nothing is lost. |
| `./agentbox down` | Remove containers and network. Your data stays in volumes. |
| `./agentbox shell` | A shell inside the box, in `/src`. |
| `./agentbox login gh` | GitHub device login inside the box. No `gh` needed on the host. |
| `./agentbox login claude` | Same for Claude, if you don't want to do it in the herdr pane. |
| `./agentbox set rustdesk-password` | Store a secret in `.env` (also `gh-token`, `claude-token`). |
| `./agentbox check` | Will this fit? Compares RAM/CPU limits with the Docker host. |
| `./agentbox pubkey` | The box's SSH key, if you want to add it to GitHub. |

Use `-c path/to/config.yaml` (or `AGENTBOX_CONFIG`) if your config isn't `./agentbox.yaml`.

## Many projects in one folder

Keep the wrapper and one YAML per project side by side and pick a project with `-p`:

```text
agentbox            travelrepo.yaml     mosaicast.yaml     plugins/postgres.yaml
```

```bash
./agentbox ls                     # projects, their boxes, shared helpers and who uses them
./agentbox -p travelrepo up
./agentbox -p mosaicast up
./agentbox -p travelrepo stop
```

`agentbox init` writes `<project>.yaml` and makes sure the name is unique in the folder.

## Helper containers

Emulators, databases and the like run next to the box as *helpers*. A helper comes from a plugin:
a small YAML file that describes the container and what it offers to the agents. `android-emulator`
is built in; your own go into `plugins/` next to the configs (`./agentbox plugins` lists them, see
[`example-postgres.yaml.example`](cli/agentbox_cli/plugins/example-postgres.yaml.example)).

```yaml
helpers:
  phone: { plugin: android-emulator, shared: true, docker_control: true, cpus: 3 }
  db:    { plugin: postgres }
```

- **Exclusive** helpers belong to one project (`<project>-<name>`) and start and stop with it.
- **Shared** helpers (`shared: true`, container `agentbox-<name>`) exist once for all projects in the
  folder. They start with the first box that needs them and stop when the last one is gone; their
  data stays. Projects that share a helper must describe it the same way – `agentbox ls` tells you
  if they don't.
- With `docker_control: true` the agents may read the helper's log and restart it (no exec,
  nothing else on the host).

Inside the box, the MCP server `agentbox` shows the agents every helper, how to reach it, its state
and who has reserved it. Because a shared emulator is used by agents of several projects, they
reserve it (`helper_lease`) while they install or test, and give it back afterwards. Restarts of a
helper someone else has reserved are refused, also via `emu`. Plugins that serve MCP over HTTP
themselves are registered with the agents automatically.
Run `./agentbox pull` to update the image for the wrapper version you have.

## The config

A small one looks like this:

```yaml
layout: root            # one herdr workspace in /src that sees all repos
agents: [claude]
repos:
  - https://github.com/you/backend.git
  - url: git@github.com:you/app.git
    setup: dotnet restore App.sln   # runs once after the first clone

packages:
  tools: [dotnet, python, uv]
  dotnet_version: "10.0.401"

container:
  name: mybox
  resources: { memory: 8g, cpus: 4 }
```

[`examples/agentbox.example.yaml`](examples/agentbox.example.yaml) shows every option with
comments, and [`examples/travelrepo`](examples/travelrepo) is a complete real-world setup with two
.NET/Avalonia repos, an Android app, phone + tablet emulators and a 20 GB / 5 CPU budget.

Secrets never go into the config. They live in `.env` next to it, readable only by you.

## What survives what

Everything that matters lives in Docker volumes named after your box:

- `<name>-home`: agent sessions and history, logins, the box's SSH key, herdr layout, RustDesk ID
- `<name>-src`: your repos, including uncommitted work
- `<name>-tools`: SDKs and toolchains, so restarts are fast
- `<emulator>-data`: installed apps and emulator state

`up`, image updates and `down` keep all of it. Only `down --volumes` deletes it, and it asks first.

## Android

Emulators run in their own containers ([docker-android](https://github.com/budtmo/docker-android))
and need `/dev/kvm`, which means a Linux x86_64 host. The box keeps an `adb` connection to them, so
`adb devices` just works in every herdr pane, and the agents get the
[mobile-mcp](https://github.com/mobile-next/mobile-mcp) server to look at and tap through the app.
You can watch each emulator in your browser via noVNC (bound to `localhost` only). Each emulator
gets as many virtual cores as its container's `cpus` limit allows (rounded up); override with
`cores: N`.

When emulators keep crashing, you want the agent to look into it. With
`android.docker_control: true` the box gets `emu`: `emu status` (restarts, OOM kills, exit code,
memory), `emu logs`, `emu files` (copies the emulator's log files out) and `emu restart`. It goes
through a small socket proxy ([wollomatic/socket-proxy](https://github.com/wollomatic/socket-proxy))
that only lets through these containers and these actions – no `exec`, no other containers.

On a Mac there's no KVM inside Docker. Run the emulator natively and point the box at it with
`android.devices: ["host.docker.internal:5555"]`.

## Named sessions

Agent sessions get names: `<prefix><repo><suffix>`, and `<prefix><root><suffix>` (default
`master`) for the workspace that spans all repos. Prefix and suffix may be empty. After a restart
agentbox resumes exactly that session instead of "the latest one in this folder".

```yaml
session_names: { prefix: "travel-", suffix: "", root: master }
```

Claude Code is named at start (`-n`) and resumed with `--resume <name>`; an existing session is
adopted and named on the first start. Codex can't name a session from the command line: it is
resumed by name once you `/rename` it to that name, until then the latest session in the folder.
Other agents resume as before. `session_names: false` switches it off.

## What the agents know

Claude gets an `agentbox` skill, generated from your config on every start: which repos and
toolchains are there, what survives a rebuild and what doesn't, that the config is read-only and
changes go through you, how to reach the emulators, the real memory limit, and whether it may use
`emu`. A three-line note in `~/.claude/CLAUDE.md` points to it; your own content in that file is
left alone.

## Desktop and RustDesk

Set `desktop.enabled: true` to get a lightweight X desktop (Xvfb, Openbox) inside the box.
Anything you start from herdr shows up there, so you can click through a desktop app yourself.
RustDesk can be reached directly from your LAN, through your own hbbs/hbbr server, or both.
The password is asked for on the first `up`.

## Security notes

- SSH is key-only: no passwords, no root login, only the `dev` user. Docker publishes ports
  past ufw, so if you don't want 2222 open, set `container.ssh_bind: 127.0.0.1` and jump through
  the host's own SSH.
- `dev` has passwordless sudo by default (`user.sudo`). Anyone with an authorized key is root
  inside the box.
- The `agentbox` tool needs the Docker socket and your home directory, so it can start containers
  and read your SSH keys and git config for the wizard. That's the same trust you give `docker`
  itself.

## Requirements

- Docker with the Compose plugin
- Android emulators: Linux, x86_64, `/dev/kvm`
- The image is built for `linux/amd64`.

## Development

agentbox is built web UI first: design every feature for the web UI (desktop and phone), then
offer what fits in the CLI. PRs that change the UI show before/after screenshots, and
[docs/screenshots/](docs/screenshots/) is kept up to date with every PR. Read [docs/PRINCIPLES.md](docs/PRINCIPLES.md) before you start;
[AGENTS.md](AGENTS.md) has the same rules for coding agents working on this repo.

```bash
git clone https://github.com/RedRem95/Agentbox && cd Agentbox
./agentbox build                  # builds agentbox:local, the wrapper uses it automatically in a checkout
cd cli && uv run --with pytest pytest
```

The real implementation (server, web UI, CLI) is TypeScript on [Bun](https://bun.sh):

```bash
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

The server starts boxes through the Docker socket. On the host that just works; in a container,
mount the socket and add its group:

```bash
docker run -d --name agentbox -p 8420:8420 -v agentbox-data:/data \
  -v /var/run/docker.sock:/var/run/docker.sock --group-add "$(stat -c %g /var/run/docker.sock)" \
  -e AGENTBOX_BOX_IMAGE=agentbox-box:dev agentbox-control
```

Until the first release with it, set `AGENTBOX_BOX_IMAGE` to a box image you built.
`AGENTBOX_RUNNER=demo` runs made-up containers instead (that's what the screenshots use).

The repo layout:

- `packages/`: `server` (API, database, also the `ui` role), `ui` (web UI), `cli`, `runner`
  (Docker), `shared` (schemas, project YAML format); see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#stack)
- `docker/agentbox.Dockerfile`: the control-plane image; `docker/box.Dockerfile`: the box
- `scripts/`: screenshots and demo data
- MVP: `agentbox` (the host wrapper, bash), `cli/` (the Python tool), `image/` (what runs inside the
  box) and `Dockerfile` (one image for both the box and the tool)

### Releasing

1. Set `__version__` in `cli/agentbox_cli/__init__.py` (the only place, `pyproject.toml` reads it
   from there), written exactly like the tag without `v`: `0.2.0` or `0.2.0-rc.1`. Add a
   `## [X.Y.Z]` section to `CHANGELOG.md`.
2. Either push a tag `vX.Y.Z`, or publish a release on GitHub with a new tag `vX.Y.Z`.
   If you write text in the web UI, it stays on top; the workflow adds whatever is missing.

The release workflow first switches the release to pre-release, builds and pushes
`ghcr.io/redrem95/agentbox` and `ghcr.io/redrem95/agentbox-box`, attaches the versioned wrapper and completes the notes
(changelog section, install block, list of merged PRs). Only then it becomes the latest release.
If a step fails, the release stays a pre-release, so nobody downloads a half-finished one.
Versions like `v0.2.0-rc.1` always stay pre-releases.

The MVP CLI still talks German; the real implementation is English throughout.

## License

[MIT](LICENSE)
