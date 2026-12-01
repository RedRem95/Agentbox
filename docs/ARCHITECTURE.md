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
  PostgreSQL optional. YAML stays as import/export ("project as code"), not as storage; the same
  schema is read from a repository's `.agentbox.yaml` for the quickstart (see CONCEPTS.md).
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

- **Runners dial out.** A runner joins with a token, then keeps a mutually authenticated connection
  to the server. Works behind NAT and on laptops; no inbound ports, and the server never gets the
  remote Docker socket. Terminals, ACP streams and logs are tunnelled through it; the UI only talks
  to the server.
- **Why not Swarm or Docker contexts:** Swarm schedules across machines but does not replicate
  volumes and needs ports open between nodes; contexts over SSH need inbound SSH and hand the server
  root-equivalent access to every machine. Docker has no built-in way to copy volumes between
  hosts, so agentbox moves the data itself.
- **Moving data:** volumes are snapshotted with restic/rustic (incremental, deduplicated,
  encrypted) into a repository the server manages.
- **What the server keeps a copy of** depends on the kind of data:
  - always, on every stop: home (agent sessions and history, logins) and `/src` (unpushed work) –
    small and irreplaceable; a box can resume elsewhere even when its last machine is off, and the
    UI can show history without the box running
  - never: toolchains and caches – rebuilt on the target
  - per helper plugin (`sync: true|false`): e.g. a database yes, emulator images no
  - per project, "local only" for very large data
- **One place at a time:** a box runs on exactly one runner, guarded by a lease in the server.
  Moving a box: stop, final snapshot, restore on the target, start.
- **Placement:** runners report capabilities (KVM, GPU, CPU, memory); projects state requirements.
  Shared helpers are scoped to a runner at first.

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
| `packages/server` | roles `server` and `ui`: API, database (`drizzle/` holds the migrations), auth, quickstart |
| `packages/ui` | the web UI (React); design tokens in `src/styles/tokens.css` |
| `packages/cli` | the CLI, compiled to one file |
| `docker/agentbox.Dockerfile` | the control-plane image |
| `scripts/` | screenshots and demo data |

Why: the UI needs TypeScript anyway, types are shared end to end, MCP and ACP have their official
SDKs there, and the CLI compiles to one file. Bun-specific APIs are used only where they clearly
pay off (SQLite, compile), so moving to Node stays cheap. Alternatives that were weighed: Node
instead of Bun (more tooling, awkward single-file CLI), Python server with Go CLI and runner, or Go
throughout (two or three languages, types only via generated code, no official ACP SDK). If the
runner turns out too heavy for small machines, it can be rewritten in Go on its own.
