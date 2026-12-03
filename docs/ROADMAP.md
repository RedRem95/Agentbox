# Roadmap

agentbox started as a Python CLI with one image for box and tool (the MVP, up to 0.3). The real
implementation starts from the principles in [PRINCIPLES.md](PRINCIPLES.md) and does not stay
compatible with MVP configs or boxes; the MVP was removed in milestone 4.

## Milestones

One branch and one pull request per milestone. Details are in the GitHub milestones and their
tracking issues.

1. **Foundation** – server, database, API, sign-in, web UI shell and themes, projects, YAML
   import/export, repository quickstart, CLI client, control-plane image. *(done)*
2. **Boxes, runner, helpers, monitor** – the box image, the built-in local runner, helper plugins,
   leases, monitor and web terminal, following `.agentbox.yaml`. *(done)*
3. **Agents and sessions** – agents, ACP, sessions with chat and terminal, questions, the agentbox
   MCP server, instructions and files, secrets, browser for agents, desktop with RustDesk,
   notifications. *(done)*
4. **Tasks, tokens, external agents** – tasks, API tokens, passkeys, audit log in the UI, external
   MCP server, webhooks, app ports with previews; the new CLI and release replace the MVP.
   *(done)*
4.5. **GitHub access and commits** – a GitHub App (or token) for the server and the boxes, tokens
   per project, new projects from GitHub, committer and co-authors. *(done)*
5. **Agent plugins and marketplaces** – plugin sources, plugins per agent and project, the RustDesk
   address book. *(in progress)*
6. **Multi-system** – remote runners, snapshots, moving boxes.

## Planned: multi-system

One agentbox **server**, plus **runners** on other machines that connect to it and offer their
machine for running boxes and helpers. Details in [ARCHITECTURE.md](ARCHITECTURE.md).

- The server decides where a box runs; the UI, the API and the CLI only ever talk to it.
- Runners connect out to the server (works behind NAT, no inbound ports needed) and only talk to
  the Docker daemon on their own machine.
- agentbox moves what a box needs to resume – agent sessions and history, logins, the repos with
  uncommitted work, helper data – to the machine where the box starts next.
- The server always keeps a copy of what is small and irreplaceable (sessions, history, logins,
  unpushed work); caches are rebuilt; helper data is up to the plugin.
- Open: shared helpers across machines; placement rules (KVM, GPU, CPU, memory).

## Planned: distribution

- One image with four roles: `server` (with or without the web UI), `ui` (web UI only, several per
  server), `runner`, `cli`. The box the agents work in is its own image (`agentbox-box`).
- A single-file CLI (`agentbox`) that talks to the server through its REST API. There is no mode
  without a server.

## Planned: look and feel

A cyberpunk-inspired web UI with the new logo and four accents (Signal, Neon, Acid, Ultraviolet),
each in a light and a dark theme – see [BRAND.md](BRAND.md). The role names stay plain (server,
ui, runner, cli); the style lives in the UI.

## Prototype

A clickable prototype of the web UI covers projects with all their tabs, sessions with chat,
question cards and terminal, tasks, monitor, settings, tokens, agent and helper plugins, and the
themes. It is the reference for [CONCEPTS.md](CONCEPTS.md); polish (borders, corner details, motion)
is left for the real implementation.
