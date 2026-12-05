# Architecture (target)

This describes the real implementation that replaces the MVP; the product concepts it serves
(projects, helpers and their plugins, agents, questions, tasks, tokens) are in
[CONCEPTS.md](CONCEPTS.md). It is a target, not the current
state; see [ROADMAP.md](ROADMAP.md) for what comes when. Compatibility with MVP configs and boxes is
not a goal.

## Roles

One image, `ghcr.io/redrem95/agentbox`, started in one of four roles:

| Role | What it does |
|---|---|
| `server` | The one place that knows and decides everything: projects, boxes, helpers, agents, tasks, questions, tokens. Serves the REST API (OpenAPI), the MCP server for external agents and, unless started with `--no-ui`, the web UI. |
| `ui` | The web UI only, pointed at a server. A server can have several. |
| `runner` | Runs boxes and helpers on its machine. Connects out to the server and talks only to the local Docker daemon. |
| `cli` | The command line client. Also shipped as a single file (`agentbox`). |

The dev environment the agents work in is a separate, heavier image (`agentbox-box`, toolchains
and agents), so control plane and boxes can be updated independently.

A single machine runs `server` with a built-in local runner. There is no mode without a server:
the CLI, the web UI and external agents all go through the server's API, so every feature exists
once.

```text
 browser ── ui ──┐          external agents ── MCP / REST ──┐
 agentbox (cli) ─┼── REST ──► server (DB, scheduler, API) ◄──┘
                 │               ▲            ▲
                 │      outbound │            │ outbound (WebSocket/gRPC over HTTPS, mTLS)
                 │          runner (local)   runner (laptop, NAS, …)
                 │               │            │
                 │            docker        docker
                 │         boxes + helpers  boxes + helpers
```

## Data

- **The server's database is the source of truth.** SQLite by default (one file in a volume),
  PostgreSQL optional. YAML is the import/export format ("project as code"), also used for a
  repository's `.agentbox.yaml` (see CONCEPTS.md).
- **Desired state and actual state are separate.** The server stores what should be ("box X runs
  on runner Y with these helpers"); runners reconcile and report back. This keeps working when a
  runner is briefly offline.
- **Overrides are explicit records:** what a project changes against the global defaults (agents,
  agent plugins, instructions, files, token rights) is stored as such, not merged from files.
- Runtime state lives there too: tasks, sessions, questions and answers (with who answered),
  leases, events and an audit log. Tokens are stored hashed, secrets encrypted.

Main entities: Project, Repo, AgentConfig, AgentPlugin, Marketplace, HelperPlugin (versioned),
HelperInstance, Box, Runner, Session, Task, Question/Answer, Lease, Token, ProjectTokenLimit,
Secret, Snapshot, Event.

## Multi-system

- **Runners dial out.** A runner joins once with a one-time token (`abxr_<secret>_<fingerprint>`,
  an hour) and a new Ed25519 key, then keeps a WebSocket to the server
  (`/api/v1/runner/connect`). On every connect the server signs the runner's nonce and the runner
  signs the server's; the server's key is pinned at join through the fingerprint in the token. This
  works where TLS ends at a proxy (Caddy, Tailscale serve), which rules out mTLS. Works behind NAT
  and on laptops; no inbound ports.
- **Docker over the socket:** the server's `RemoteDocker` is a `DockerApi` like the local client;
  calls, log streams and terminal bytes go over the runner's WebSocket as JSON. The runner answers
  with its Docker limited to this server (`guarded`): only containers, volumes and networks with
  the server's label, named volumes, its own networks or a container of its own as network, and
  the devices helper plugins may ask for. The server never gets the Docker socket.
- **Box traffic:** the runner joins each project network as `agentbox` and forwards only the box
  API (including the agentboxd link's WebSocket) and snapshot uploads to the server, so boxes on
  other machines work like local ones and the UI only talks to the server.
- **Why not Swarm or Docker contexts:** Swarm schedules across machines but does not replicate
  volumes and needs ports open between nodes; contexts over SSH need inbound SSH and hand the server
  root-equivalent access to every machine. Docker has no built-in way to copy volumes between
  hosts, so agentbox moves the data itself.
- **Moving data:** volumes are snapshotted with restic (incremental, deduplicated, encrypted): a
  short-lived container (`restic/restic`) on the project's runner mounts the volumes and talks to a
  repository per project that the server serves over restic's REST protocol
  (`/api/v1/snapshots/repo/<project>/`, a token per repository, a password per repository in the
  vault). The data lives in `<data>/snapshots` (`AGENTBOX_SNAPSHOT_DIR`).
  Remote runners upload through their proxy to the server's public URL, so a reverse proxy in
  front of the server must let request bodies of up to 128 MB through (restic's packs) and pass
  WebSockets.
- **What the server keeps a copy of** depends on the kind of data:
  - always, on every stop: home (agent sessions and history, logins) and `/src` (unpushed work) –
    small and irreplaceable; a box can resume elsewhere even when its last machine is off, and the
    UI can show history without the box running
  - never: toolchains and caches – rebuilt on the target
  - per helper plugin (`sync: true|false`): e.g. a database yes, emulator images no
  - per project, "local only" for very large data
- **One place at a time:** a project's data is on one runner (`location`); its containers run
  only there, and Boxes keeps what it sees per runner. Moving: stop, final snapshot, restore on the
  target (its old copy there is removed first), start; the source's data is removed afterwards, or
  when it comes back online.
- **Placement:** runners report KVM, a GPU, CPU and memory; a project needs what its helper plugins
  require. A pinned project goes to its runner; otherwise the built-in runner while it has room,
  then the one with the most free memory. Draining runners take no new boxes. Shared helpers run
  once per runner that has projects using them.
- **Database:** SQLite stays the only database for now. Only the server touches it, so more
  machines don't need PostgreSQL; it can come later.

## Boxes on one machine (milestone 2)

The built-in runner runs in the server process and talks to Docker over its socket.

- **Reconcile:** the server turns the database into desired containers (box, exclusive helpers,
  shared helpers) and the runner brings Docker in line every 15 seconds and after every change. A
  container whose saved configuration differs keeps running and shows as pending until a
  recreate; a stopped one is recreated on its next start. Containers of deleted projects are
  removed, and the project's volumes and network with them.
- **Names:** `agentbox-<project>` (box, network), `agentbox-<project>-<helper>`,
  `agentbox-shared-<helper>`, volumes `agentbox-<project>-home|src|tools|sshd` and
  `<container>-<key>` for helper data. Every object carries `agentbox.server=<id>`; the runner
  never touches anything without it. `AGENTBOX_NAME_PREFIX` changes the prefix.
- **Networks:** one per project. The box and the project's helpers join it; a helper's name is
  its host name (`db`, `phone`). A shared helper joins the network of every running project that
  uses it, so projects can't reach each other.
- **Box API:** each box gets `AGENTBOX_SERVER_URL` and a token that only opens
  `/api/v1/box/*` for its own project: helpers, logs and restarts where the plugin allows them,
  leases. When the server runs in a container it joins each running project's network as
  `agentbox`; otherwise boxes reach it at `host.docker.internal`.
- **Secrets** (helper passwords, box tokens) are generated by the server and stored encrypted
  (AES-256-GCM) with the key in `<data>/server.key` or `AGENTBOX_SECRET_KEY`.
- **Box image:** toolchains are installed on first start into the tools volume, so the image
  stays small; the health check turns healthy once repositories are cloned and set up.
- **Setup steps:** the entrypoint plans its steps from the spec and writes them to
  `/run/agentbox/progress.json`; the health check prints that file, and the server reads it from
  the container's health log (every 3 s while the box is starting, also through remote runners).
  agentboxd reports its own steps (agents, browser, plugins) as `setup` messages on its link.
  `BoxStatus.setup` is both lists, empty once everything is done.

## Agents in a box (milestone 3)

- **agentboxd** runs in every box as `dev` and dials out to the server
  (`/api/v1/box/connect`, a WebSocket with the box token); the box opens no port for it. Over this
  link the server sends the configuration (agents, instructions, files, MCP servers), prompts and
  answers; the box sends agent output, permission requests and the logins it has. The desktop's
  VNC stream is tunnelled through the same link.
- **ACP:** each session that is in use has one agent process speaking ACP on stdin/stdout
  (`claude-agent-acp`, `codex-acp`, `gemini --acp`, …). agentboxd translates its updates into
  session events; the server stores them (`session_events`, chunks merged into one message) and
  streams them to the UI as server-sent events. Prompts sent while the agent works wait in a queue
  on the server.
- **Terminal:** "Terminal" ends the ACP process and opens a herdr tab labelled with the session
  name, running the agent's own terminal UI on the same session (`claude --resume <id>`); "Chat"
  closes the tab and resumes the session over ACP (`session/load`).
- **Questions:** ACP permission requests and form elicitations, and `ask_user` from the
  `agentbox` MCP server (`agentboxd mcp`, started by the agent), become questions. Blocking ones
  hold the agent until answered; answers to non-blocking ones are queued as a message. Every
  answer stores who gave it.
- **Agent setup** is applied at once, without a recreate: the agentbox block in each agent's
  instructions file, its MCP servers in the agent's own config (only the entries agentbox added are
  replaced), files. Agents and Chromium are installed into the tools volume. Logins are copied
  between the home folder and a volume all boxes share (newer file wins).
- **What needs a recreate:** API keys and project secrets (environment variables) and the desktop.

## Tasks, tokens and previews (milestone 4)

- **Access:** every request is checked in one place: a user (cookie or CLI sign-in), a box (its box
  token, only `/api/v1/box/*`), or an API token. A token's rights decide what a method and path
  need (read for GET; boxes, tasks, sessions or manage for changes; tokens, passkeys and webhooks
  only for users), its project list which paths and list entries it sees, and its answer right,
  narrowed per project, what it may answer. Tokens and sign-in sessions are stored as hashes.
- **External MCP:** `/api/v1/mcp`, Streamable HTTP, stateless. Each tool calls the REST API
  in-process with the caller's credentials and an internal marker, so both are always the same and
  the audit log says "via mcp".
- **Link requests:** besides events and tunnels, the server asks agentboxd things and waits for
  the answer (`req`/`res`): the ports that listen, a screenshot, a command (tasks: worktrees, git,
  gh).
- **Ports and previews:** agentboxd reads `/proc/net/tcp{,6}`, maps sockets to processes and walks
  up their parents: agent sessions (`AGENTBOX_SESSION_NAME`) and terminals (`AGENTBOX_TERMINAL`,
  sshd, herdr) are listed, agentbox's own services and agent tools are not. Screenshots are taken
  over the Chrome DevTools protocol, by agentboxd on the box's localhost: with the Chromium in the
  tools volume, or with a short-lived `chromedp/headless-shell` container that the runner starts in
  the box's network namespace (`--network container:<box>`) and removes afterwards.
- **Tasks:** a state machine in the server (queued → starting → working ⇄ needs you → done, or
  stalled, cancelled, failed), ticked after every reconcile and every few seconds. It follows the
  task's session and questions, decides its permission requests, and checks `task_complete` with
  git and gh in the box.
- **Helper spaces:** per project on shared helpers and per task, set up and torn down with the
  plugin's commands run in the helper's container (`docker exec`), recorded so a teardown also
  works after the plugin or the project changed.
- **Webhooks** are posted from the server with an HMAC signature and retried; deliveries are kept
  per webhook.

## GitHub access (milestone 4.5)

- **GitHub App:** created with the manifest flow (`/api/v1/github/app/manifest`, GitHub redirects
  the browser to `/api/v1/github/app/callback`, the code is exchanged for the app's id and private
  key, stored encrypted). The server signs a JWT with the key (RS256) and mints installation
  tokens: for its own reads, and per project limited to the project's repositories of one owner
  and to contents, pull requests and checks. Tokens are cached until five minutes before they
  expire. A personal access token is the fallback.
- **Boxes:** git's credential helper (`agentboxd git-credential`, configured by the entrypoint
  before the first clone) asks `GET /api/v1/box/git/credential` with the repository's path; the
  server answers only for the project's own repositories. agentboxd keeps gh's `hosts.yml`
  renewed unless the user signed in with gh themselves.
- **Commit identity:** part of the box's configuration (pushed live). agentboxd sets the committer
  and a global `core.hooksPath` whose hooks run `agentboxd git-hook <name>`: `commit-msg` adds the
  co-authors' trailers with `git interpret-trailers`, then every hook runs the repository's own.
  Task worktrees get the same hooks plus the task's `pre-push`.

## The app on the phone (milestone 7)

- The web UI is a PWA: `manifest.webmanifest`, icons rendered from the logo by
  `scripts/app-icons.ts`, and a service worker (`packages/ui/public/sw.js`) that caches nothing of
  the app itself. It keeps one page, `offline.html` (a second Vite entry), with its files, and shows
  it for navigations when the server can't be reached; the page checks `/api/v1/health` and
  reloads. After each load the app asks the worker to refresh that copy, so it matches the build.
- Notifications are web push with VAPID keys from the vault. Each subscription (a device) stores
  which events it wants and whether it gets text; the endpoint never leaves the server, the API
  names devices by a hash of it. Payloads carry the title, text, the page to open, buttons for a
  question's options and the number of open questions for the app icon.
- A button on a notification answers in the service worker with the browser's session cookie
  (same origin, so the usual checks apply and the answer is recorded as the signed-in user). When
  that fails, the page opens instead.
- Box failures are noticed after each sync: a project that should run and turns to an error is
  reported once, until it works again.

## Stack

One language across server, UI, runner and CLI: **TypeScript on Bun**.

| Part | Choice |
|---|---|
| Runtime, tests, bundling | Bun (`bun test`, `bun build --compile` for the single-file CLI) |
| Server | Hono with zod-openapi: request/response schemas are shared with UI and CLI, the OpenAPI document is generated from them |
| Database | Drizzle ORM; SQLite (`bun:sqlite`) by default, PostgreSQL later |
| Web UI | React, Vite, TanStack Router and Query; design tokens as CSS variables; xterm.js for terminals |
| MCP / ACP | the official TypeScript SDKs |
| Docker | the Docker Engine API over the socket (no Compose); terminals use its attach/exec streams |

Code layout:

| Path | What |
|---|---|
| `packages/shared` | API schemas (zod), the project YAML / `.agentbox.yaml` format, helpers used everywhere |
| `packages/server` | roles `server` and `ui`: API, database (`drizzle/` holds the migrations), auth, quickstart, boxes, helpers, following, agents, sessions, questions, box links, web push |
| `packages/runner` | Docker Engine API client, container layout, reconciler, the remote Docker protocol and the `runner` role's agent; `FakeDocker` for tests and the demo |
| `packages/boxd` | `agentboxd`, compiled into the box image: the link to the server, ACP client, `agentbox` MCP server, herdr handover, agent setup; a fake ACP agent for tests and the demo |
| `packages/ui` | the web UI (React); design tokens in `src/styles/tokens.css` |
| `packages/cli` | the CLI, compiled to one file |
| `docker/agentbox.Dockerfile` | the control-plane image |
| `docker/box.Dockerfile`, `docker/box/` | the box image: entrypoint, `agentbox-box`, `adb-watch`, the desktop, `agentboxd` |
| `scripts/` | screenshots and demo data |

Reasons: the UI is TypeScript anyway, types are shared end to end, MCP and ACP have official
TypeScript SDKs, and Bun compiles the CLI to one file. Bun-specific APIs are limited to SQLite and
compile, so a move to Node stays cheap. Considered and dropped: Node (more tooling), Python server
with Go CLI and runner, Go throughout (several languages, generated types, no official ACP SDK).
The runner can be rewritten in Go later if it is too heavy for small machines.
