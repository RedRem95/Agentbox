# Principles

These decide how agentbox is built. When a design question comes up, start here.

## 1. Web UI first

The web UI is agentbox. It is where people create and configure projects, start and stop boxes,
talk to agents, answer their questions, open terminals and watch containers. It has to be fully
usable and feel right on a desktop browser **and** on a phone.

- Every feature is designed for the web UI first. A feature is done when it works there.
- Configuration lives in the UI: projects, helpers, plugins, agents, instructions, files, tokens.
  Nobody should have to edit YAML by hand to use agentbox.

## 2. The CLI is a companion, and it gives way

The CLI exists for scripting, for bootstrapping a host, and for people who are in a terminal anyway.
It is not the product.

- A feature never waits for a CLI equivalent. The CLI may lag behind or never get one.
- The config format and the architecture follow what the web UI needs. Being pleasant to edit by
  hand or to drive from the CLI is welcome, but never a reason to hold a feature back.
- When the CLI conflicts with a web UI feature, the CLI changes: commands are reshaped, deprecated or
  removed (with a CHANGELOG entry).
- The CLI is a client of the server's API and never works around it.

## 3. One server, one source of truth

There is always a server. The web UI, the CLI and external agents all go through its API, so every
feature exists exactly once. Its database is the source of truth for projects, plugins, settings
and runtime state; YAML is an import/export format ("project as code"), not the storage.

## 4. Everything is reachable through the API

Whatever the web UI can do is available through the REST API (with an OpenAPI description) and the
MCP server, so other agents and assistants can run tasks, answer questions and start or stop boxes.
They act with API tokens whose rights are fixed when the token is created; projects can narrow
those rights, never widen them.

## 5. Agent-agnostic

agentbox supports several coding agents (Claude Code, Codex, opencode, Cline, Gemini CLI,
Antigravity, Qwen Code). Features are built on what they share – ACP, MCP, plain processes – and degrade
gracefully where one agent can't do something, instead of being built for a single agent.

## 6. Enforce, don't trust

Limits are enforced by agentbox itself, not left to an agent's good behaviour: leases on shared
helpers, the socket proxy for container control, token rights for answers, the permission profile
of tasks. Every answer and every action records who did it.
