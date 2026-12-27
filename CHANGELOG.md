# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Highlights

- **Search by meaning:** with an embedding API of your choice (OpenAI, Mistral, Ollama, …) in
  Settings › General, knowledge search also finds notes that say the same in other words.
- **Knowledge:** agents keep what they learn in Markdown vaults that outlive their sessions: a
  notebook they write freely, and knowledge you approve. Obsidian reads them as they are.
- **Antigravity:** Google's Antigravity CLI (`agy`) is a supported agent, with your Google account
  (also Google AI Pro and Ultra) or a Gemini API key.
- **Models:** every session shows the model it runs with and can switch to another. New sessions
  and tasks pick one, each agent gets a default, and a comparison can run one agent with two
  models (say Opus and Sonnet).

### Added

- Embeddings (optional, Settings › General): an OpenAI-compatible embedding API (base URL, model,
  key, vector size) embeds note sections in the background; knowledge search merges search by
  meaning with full text and marks what it found by meaning, for people, agents and Ctrl+K.
  Without it, search stays full-text. API: `/api/v1/settings/embeddings`.
- Knowledge vaults: one per project, a git repository each on the server, with `notebook/` for
  agents and `knowledge/` for what holds. Project › Knowledge lists, searches, renders (wiki
  links, backlinks, tags), edits and shows the history of notes. Agents get `knowledge_vaults`,
  `knowledge_search`, `knowledge_list`, `knowledge_read`, `notebook_write` and `notebook_delete`
  in the MCP server `agentbox`, and their instructions name the vaults. API:
  `/api/v1/knowledge/…`, `/api/v1/projects/{id}/knowledge`; MCP: `knowledge_search`,
  `knowledge_read`. Data: `<data>/knowledge` (`AGENTBOX_KNOWLEDGE_DIR`).
- Knowledge proposals: agents change `knowledge/` with `knowledge_propose`; a person approves or
  rejects the diff (as a question, or in Project › Knowledge), changed notes end as conflicts, and
  the session is told. A vault can apply proposals without asking.
- Knowledge page in the sidebar: every vault, global vaults (e.g. coding standards for every
  project), per-vault rules for which project's agents may read, write the notebook or propose,
  and auto-approve. Notes with `always: true` go into the agents' instructions. Ctrl+K finds
  notes.
- Knowledge vaults over git: `<server>/git/knowledge/<id>.git` clones and pushes with an API
  token ("read" or "manage"), so Obsidian with its Git plugin reads and writes them on your own
  devices; pushes update the index at once.
- Knowledge: a graph of the links between a vault's notes (d3-force: zoom, pan, move notes), and
  a read-only copy of the readable vaults in every box (`~/knowledge/<id>`) for grep.
- Agents: Antigravity (`agy`), installed with Google's installer, driven over ACP (`agy acp`) and
  in the terminal. Its sign-in is kept in files (the box has no OS keyring) and shared by all boxes
  like the other logins; a stored Gemini API key is used instead when there is one. agentbox's MCP
  servers go into `~/.gemini/config/mcp_config.json`, its instructions into `~/.gemini/GEMINI.md`
  (shared with Gemini CLI). API: `antigravity` as agent ID, `install` and `note` on agents.
- Settings › Agents: a note per agent on which accounts it signs in with.
- Models over ACP: agentboxd reads the models an agent offers and the one a session runs with,
  switches when asked (`session/set_config_option`, or `session/set_model` for older agents) and
  reports changes. API: `model` and `currentModel` on sessions, `model` when creating sessions and
  tasks, `PUT /api/v1/sessions/{id}/model`, `models` on agents, `model` in agent settings and
  `.agentbox.yaml`; comparisons take `{agent, model}` variants. MCP: `model` on `create_task`,
  `agent:model` in `compare_agents`.
- Web UI: the model in the session list and on the session page, with a picker to switch; a model
  picker in New session and New task; a variant list (agent and model) in Compare agents; a
  default model per agent in Settings › Agents and per project in its Agents tab.

### Changed

- Gemini CLI: the note in Settings › Agents says that Google AI Pro, Ultra and free accounts now
  sign in with Antigravity (Google moved them there in June 2026); Gemini CLI keeps working with
  a Gemini Code Assist licence or a Gemini API key.

### Fixed

- Terminals in the web UI (box shell and session terminal): Ctrl+V, Ctrl+Shift+V and Shift+Insert
  paste, Ctrl+Shift+C copies, and Ctrl+C copies while text is selected (without a selection it is
  still the interrupt). Before, xterm.js sent these keys to the program, so nothing could be pasted,
  for example the code from `claude /login`. Works on plain HTTP too.
- URLs in terminals are links: clicking one opens it in a new tab, such as the sign-in page that
  `claude /login` prints.
- The box terminal (Box › Terminal) and the session terminal no longer end after a few seconds:
  every status refresh of the box page tore the terminal down and opened a new shell, so input
  was lost and "The terminal session ended" showed while a fresh prompt appeared.

## [1.0.0-rc.4] - 2026-12-06 – “Zealous Zebra”

The fourth release candidate: VS Code on your computer and in the browser, a review of the changes
in a box, agents compared side by side, project templates, search, and GitLab, Gitea and Forgejo.

### Highlights

- **Open in VS Code:** a button opens the box in VS Code (or Cursor, VSCodium, …) on your computer,
  over SSH with Remote-SSH, without setting anything up.
- **VS Code in the browser:** a project can run VS Code in its box and open it in a browser tab,
  on its own port next to the web UI.
- **Changes and review:** Project › Changes shows the diffs in the box's checkouts and in a task's
  worktrees. Comment on lines and send the comments to the agent; commit and push from the browser.
- **Compare agents:** give one task to several agents at once, compare what each did side by side,
  and keep the best; only that one gets a pull request.
- **Templates:** start a new project from a template (built-in starters, or your own saved from a
  project), then add its repositories.
- **Search (Ctrl+K):** one box for projects, sessions, tasks, settings and actions, and a search
  through every chat.
- **GitLab, Gitea and Forgejo:** with a token in Settings › Git, boxes reach your repositories
  there and tasks get their merge or pull requests opened and watched by agentbox.

### Added

- Project › General › VS Code: "Open in VS Code" adds a Remote-SSH link to the Connect card that
  opens the box's `/src` in VS Code, VS Code Insiders, Cursor, Windsurf or VSCodium, plus an
  `~/.ssh/config` entry for editors that need one. `.agentbox.yaml`: `vscode: { remote: true }`;
  API: `vscode` on projects.
- Project › General › VS Code: "VS Code in the browser" installs OpenVSCode Server (or Microsoft's
  `code serve-web`, selectable) into the box when it starts and puts a VS Code button in the
  Connect card that opens it in its own tab. The server serves it on a separate port,
  `AGENTBOX_CODE_PORT` (default 8421; `off` turns it off), with `AGENTBOX_CODE_URL` for reverse
  proxies; the button signs in with a one-time ticket. `.agentbox.yaml`:
  `vscode: { browser: true, engine: openvscode }`; API: `vscode.browser`, `vscode.engine` on
  projects, `vscode` on box status, `GET /api/v1/projects/{id}/code/open`.
- Docker: the compose file and the image publish port 8421 for VS Code in the browser.
- Project › Changes: the changes in the box's checkouts or in a task's worktrees (Tasks › Review
  changes), uncommitted or since the base branch, with diffs per file. Line comments go to the agent
  as one chat message (a task's agent, or a session you pick). The checkouts can be committed (and
  pushed), pushed, and single files discarded. API: `GET /api/v1/projects/{id}/changes`,
  `…/changes/diff`, `POST …/changes/comments`, `…/commit`, `…/discard`, `…/push`; MCP:
  `get_changes`.
- Tasks › New task › Compare agents: the same task for 2 or more agents (up to Settings › Tasks ›
  Agents per comparison, default 3), a variant each with its own worktrees, ending with a pushed
  branch. The comparison shows state, time, summary and changed lines per agent; keeping one
  cancels the others, removes their worktrees and (optionally) their pushed branches, and asks the
  kept one's agent for its pull request. API: `POST /api/v1/projects/{id}/task-groups`,
  `GET /api/v1/task-groups[/{id}]`, `POST /api/v1/task-groups/{id}/pick`, `group` on tasks; MCP:
  `compare_agents`, `get_task_group`, `pick_task_variant`.
- Project templates: New project › From template (built-in starters for Node.js with Postgres,
  Python with uv, Android and browser testing, plus your own), Project › General › Save as
  template, Settings › Templates to import, export, delete and hide them. Repositories added to a
  draft from a template start with its toolchains. API: `/api/v1/templates`, `POST /api/v1/drafts`
  with `{template}`; MCP: `list_templates`.
- Search and commands: Ctrl+K, Cmd+K or `/` anywhere (and a Search button in the sidebar and the
  phone's top bar) opens a palette for projects, sessions, tasks, settings pages and actions (start
  or stop a box, new task, terminal, changes, desktop, VS Code), with recent items, keyboard
  navigation, and full-text search through the chat history (SQLite FTS5, any three characters).
  API: `GET /api/v1/search?q=&kinds=`; MCP: `search`.
- Other forges: Settings › Git › GitLab, Gitea and Forgejo (address and access token, checked on
  save). Boxes get git credentials for the project's repositories there through agentbox's
  credential helper (http allowed for local forges), the server reads private repositories there,
  and tasks on those repositories get their pull or merge request opened by agentbox at
  `task_complete` and watched until merged. API: `/api/v1/forges`.

### Changed

- Project overview: the status is a strip across the top, sessions and ports get the wide column,
  and Connect, repositories and origin sit in a narrow one beside them. Connect shows a Terminal
  and a VS Code button and the SSH command; herdr, the `~/.ssh/config` entry and the editor choice
  are under "More ways to connect". Repository names link to the repository.

### Fixed

- A new project made from a file or YAML now keeps its `vscode` settings.

## [1.0.0-rc.3] - 2026-12-05 – “Zealous Zebra”

The third release candidate: agentbox tells about new versions and what changed, shows a box's setup
step by step, and the desktop gets a clipboard.

### Highlights

- **Updates:** agentbox looks for a new version once a day and says so at the top of the page,
  with its release notes. Settings › About turns it off or looks right away.
- **What's new:** after an update, the first sign-in shows the highlights of every version since
  the last one you used, including any you skipped.
- **Setup progress:** a box's first start shows each step (toolchains, clones, agents, …) and
  which one it is on, and failed steps say so.
- **Project dots:** the sidebar shows at a glance which boxes run, start, fail or wait for you.
- **Desktop clipboard:** copy text out of the box's desktop and paste text into it.

### Added – updates and what's new

- The server looks for a newer release once a day (GitHub releases; pre-releases only while running
  one) and the web UI shows it until it is installed or skipped. Settings › About: on or off,
  "Check now", and how to update. `AGENTBOX_UPDATE_CHECK=off` turns it off for good,
  `AGENTBOX_UPDATE_REPO` points a fork at its own releases. Only agentbox's version is sent.
- "What's new" once per version and user, from the `### Highlights` of each release in this file;
  skipped versions are included, a new installation shows nothing. Settings › About lists every
  release's highlights.
- API: `GET /api/v1/updates`, `POST /api/v1/updates/check`, `POST /api/v1/updates/skip`,
  `PUT /api/v1/settings/updates`, `GET /api/v1/releases`, `GET /api/v1/whats-new`,
  `POST /api/v1/whats-new/seen`.

### Added – setup progress

- Setup progress for boxes: the project shows the step the box is on ("Install Node 22 (3 of 9)"),
  the list of steps, and failed steps with their reason or a link to the box log. Agents, the
  browser and agent plugins installed after the box is up count as steps too. Older box images
  keep the single line they had.
- Each project's dot in the sidebar shows its box: grey stopped, pulsing while starting or
  stopping, green running, red on an error, and the hot colour when an agent waits for an answer.
  Open pages hear about box state changes right away instead of on their next refresh.

### Added – desktop

- The desktop in the browser has a Clipboard panel: it shows what was copied in the box and sends
  text to the box's clipboard (`GET`/`PUT /api/v1/projects/{id}/desktop/clipboard`). Boxes with a
  desktop get `xclip` on their next start.

### Fixed

- The built-in runner is named after the Docker host instead of the server container's ID, and
  a runner on another machine without `AGENTBOX_HOST_NAME` shows that machine's name for SSH,
  RustDesk and app ports instead of its runner name. `AGENTBOX_HOST_NAME` still wins.

## [1.0.0-rc.2] - 2026-12-04 – “Zealous Zebra”

The second release candidate: 1.0.0-rc.1 with a fixed release workflow, which didn't publish the
server image and the CLI. Everything new since 0.x is under 1.0.0-rc.1 below.

### Added

- The CLI for Windows (`agentbox-windows-x64.exe`, `agentbox-windows-arm64.exe`).

### Fixed

- Releases publish the server image again: its build mixed up the digests of the two images.

## [1.0.0-rc.1] - 2026-12-04 – “Zealous Zebra”

The first release of the real implementation: a server with a web UI for desktop and phone, boxes
and helpers, agents and sessions, tasks, GitHub access, agent plugins, runners on other machines
with snapshots, and an installable app with notifications. It takes over nothing from 0.x (the
Python MVP): set projects up again in the web UI; a repository's `.agentbox.yaml` does most of it.
This is a release candidate: try it before 1.0.0.

### Highlights

- **Boxes for coding agents:** each project gets a container with its repositories side by side,
  the toolchains they need and helpers such as databases, browsers and Android emulators.
- **Agents in the browser:** Claude Code, Codex, Gemini CLI, opencode, Cline and Qwen Code work in
  sessions you follow as a chat or a terminal; their questions wait for you on every device.
- **Tasks that end in a pull request:** an agent works in worktrees of its own, agentbox checks the
  result, and the task is done when the pull request is merged.
- **More machines:** runners on other computers take boxes, and projects move between them with
  their data.
- **On your phone:** install agentbox as an app and answer agents right from a notification.

### Added – about

- **Settings › About:** version and code name, agentbox's license (MIT), the open source packages
  in the web UI, the server and the CLI with their licenses and texts (search, by part), and what
  the images contain or boxes fetch. `GET /api/v1/about`; `agentbox about [--licenses]` in the CLI.
- The list comes from the installed packages (`bun scripts/licenses.ts`); CI checks it is current
  and that every license is on the allowed list. Both images carry `LICENSE` in
  `/usr/share/doc/agentbox/`.

### Added – code names

- Every release has a code name, an alliterative cyberpunk adjective and an animal (e.g. "Zealous
  Zebra"), shown in the release title, the sidebar, Settings › API & MCP and the server log;
  `GET /api/v1/meta` returns it as `codename`.

### Added – the app on the phone (milestone 7)

- **Installable app (PWA):** manifest, icons (maskable, Apple touch icon), shortcuts to Sessions,
  Tasks and Monitor. In its own window the top bar has a back button and the layout keeps clear of
  notches; Settings › General › App says how to install it in this browser.
- **Offline page:** when the server can't be reached, the app waits for it and opens again.
- **Notifications for more events:** permission requests, a task's pull request waiting for review
  or merged, a stalled or failed task, a box that crashed or can't start. Each device picks its
  events and can get notifications without text (only the project). Other devices can be changed
  or removed in the settings.
- **Answer from the notification** with the question's options where the browser allows it; the
  number of open questions on the app icon.
- **Tasks page** with the tasks of every project.
- A hint in the settings when the page isn't on HTTPS (no install, no notifications).
- API: `GET /api/v1/push/devices`, `PATCH` and `DELETE /api/v1/push/devices/{id}`; subscribing
  returns the device.

### Added – runners on other machines, snapshots, moving projects (milestone 6)

- **Runners** (Settings › Runners): add a machine with a compose file and a one-time token; the
  runner connects out to the server (no open port), proves its key on every connect and lets the
  server touch only agentbox's own containers, volumes and networks. Its boxes reach the server
  through it. Runners show their machine, Docker, KVM and GPU, their projects and whether they are
  online; one can stop taking new boxes, or be removed.
- **Placement:** a project runs on the runner its data is on; the first start picks one (KVM and
  GPU where helpers need them, free memory), or the runner it is pinned to.
- **Snapshots** with restic, kept by the server: home, `/src`, SSH host keys and helper data that
  moves (`sync: true`), on every stop, before a move and by hand; restore any of them. Settings ›
  Runners sets how many are kept; a project can turn them off.
- **Moving a project** to another runner (Project › General), also from the last snapshot when its
  machine is offline.
- **Monitor** per runner: host, Docker and checks; logs and terminals work through the runner.
  SSH, RustDesk and app ports show the address of the box's machine.
- The image's `runner` role (`agentbox runner`, `AGENTBOX_SERVER_URL`, `AGENTBOX_JOIN_TOKEN`).

### Added – agent plugins and the RustDesk address book (milestone 5)

- **Agent plugins** from allowed sources (Settings › Agents): Claude Code and Codex marketplaces,
  git URL prefixes for Gemini and Qwen extensions and Cline plugins, npm patterns for opencode and
  Cline. Defaults for every project; a project adds its own or turns defaults off (Agents tab).
  agentbox installs, updates and removes them in the boxes with each agent's own commands, touches
  only what it installed, and shows per plugin whether it is installed, waiting or failed.
  Marketplaces are read for their plugins; refs and versions can be pinned.
- **RustDesk address book:** with an API server (lejianwen/rustdesk-api, Server Pro, or another
  with RustDesk's client API) agentbox keeps an entry per box in the personal address book of one
  or several accounts or in a shared one: name from a template, tags, the password if wanted,
  `host:port` for LAN only. Projects can stay out; only agentbox's own entries are changed.
- Dependencies: @simplewebauthn 14, xterm 6.

### Added – GitHub access and commits (milestone 4.5)

- **GitHub App** created from Settings › Git (GitHub's manifest flow, no public address needed)
  and installed on the repositories you pick; a personal access token works instead. The server
  reads private repositories with it (quickstart, following), and each box gets tokens that only
  reach its own repositories and expire after an hour, through git's credential helper and gh.
  Nobody signs in inside a box.
- **New project › From GitHub:** search your repositories, pick several for one project; ones
  with an `.agentbox.yaml` are marked, and you choose whose file describes the project, or none.
- **Commits:** who commits in the boxes (as set in the box, the app's bot, or a name and email),
  and co-authors on every commit, picked with a GitHub user search (noreply address by default,
  changeable) or by hand. Defaults in Settings › Git; a project keeps, replaces or adds to them. A
  commit-msg hook adds the `Co-authored-by:` trailers; tasks refuse `--no-verify` and check them.

### Added – tasks, tokens, external agents and app ports (milestone 4)

- **Tasks** (Project › Tasks, API, MCP `create_task`, CLI `agentbox task new`): a prompt for one
  agent, in worktrees of the repositories on `task/<id>` in `/src/.tasks/<id>`, with ten ports of
  its own and its own database where a helper offers one. The box starts if needed and stops
  afterwards if the task started it. The agent ends with `task_complete`; agentbox checks the
  pushed branch and the pull request in the box. The task is then in review until the pull
  request is merged; "Take on the review" sends the agent back to it in the same session. With
  GitHub access (Settings › Git) the server watches the pull requests while the box is off;
  without it, gh in the box does it while the box runs. One follow-up
  after a turn without a result, then the task is stalled and you are notified; questions left
  open too long and a runtime limit stall it too. Settings › Tasks: runtime limit, waiting time,
  what counts as done, stopping the box.
- **Permission profile for tasks:** tests, builds, commits, pushing the task's branch and opening
  pull requests are allowed; sudo, installing packages, restarting helpers and network beyond
  localhost ask; pushing other branches, force pushes, merging and files outside the task folder
  are refused. A pre-push hook in the task's worktrees refuses the same pushes.
- **Shared helpers with a space per project** (#15): a plugin can say how each project gets its
  own space on a shared helper (`per_project`) and each task on any helper (`per_task`), with
  attach and detach commands agentbox runs in the helper's container. The builtin postgres gives
  each project its own role and database and each task a database; a project can't reach another
  project's data. The Helpers tab says when a shared helper gives every project full access.

- **API tokens** (Settings › Tokens): what a token may do (read, boxes, tasks, sessions, change
  projects and settings), what it may answer (nothing, offered options, anything) and which projects
  it reaches are fixed when it is created; optional expiry. Checked by the server on every request;
  answers and actions carry the token's name. Projects narrow a token's answers in Project › General.
- **MCP server for external agents** at `/api/v1/mcp` (Streamable HTTP): projects, boxes, sessions,
  messages, questions, ports and screenshots, each within the token's rights. Settings › API & MCP
  shows the URL and how to add it to an agent.
- **Webhooks** (Settings › Webhooks): signed JSON for questions, tasks, crashed agents and boxes,
  retried, with the last deliveries and a test button.
- **Passkeys** next to the password: added in Settings › General, "Sign in with a passkey".
- **Audit log** in Monitor, filtered by project, who and action.
- **App ports:** each box gets a few host ports (`AGENTBOX_APP_PORTS`, default 8100-8199, 3 per box)
  with the same number inside and outside, so you can try what agents build. Agents are told about
  them and get `app_ports` and `announce_port`.
- **Port list with previews** in the project overview: everything an agent or a terminal started
  that listens in the box, with a screenshot of `http://localhost:<port>/` taken in the box (desktop
  and phone width). Uses the box's browser, or a short-lived headless Chromium next to the box.
- `AGENTBOX_PUBLIC_URL`: the address browsers and agents use, for passkeys and the URLs in Settings.
- **CLI for scripts:** `task ls|new|show|cancel|say` (`--wait` until a task is over), `ports`,
  `screenshot`, `token ls|new|revoke`, `audit`; `AGENTBOX_TOKEN` takes an API token.

### Changed – milestone 4

- The builtin postgres plugin, used as a shared helper, gives each project its own role and
  database instead of the superuser. Boxes using a shared postgres show it as pending until they
  are recreated; data in the old `agentbox` database stays there, reachable only as the superuser.
- The plugin field `per_task` has a new form (attach, detach, env); the old `{ database: … }` form
  is accepted and ignored.

### Changed – release (milestone 4)

- **Releases ship the new stack:** `ghcr.io/redrem95/agentbox` is now the control plane (server
  with web UI and runner, `ui`, `cli`), `ghcr.io/redrem95/agentbox-box` the box, both for amd64
  and arm64. Each release carries `compose.yaml` pinned to its version and the CLI as one file for
  Linux and macOS (x64, arm64) with checksums.
- The version lives in the root `package.json`.

### Removed

- **The MVP:** the Python CLI (`cli/`), the `./agentbox` wrapper, the old all-in-one image
  (`Dockerfile`, `image/`) and its example configs. Existing MVP boxes keep running with their old
  image; projects are created anew in the web UI (a repository's `.agentbox.yaml` does most of it).

### Added – agents and sessions (milestone 3)

- **Agents:** Claude Code, Codex, Gemini CLI, Qwen Code, opencode and Cline. Defaults in
  Settings › Agents (on/off, where named sessions start, resume, name prefix and suffix); a project
  changes any of them in its Agents tab and can reset to the default. agentbox installs the agents
  into the box's tools volume.
- **Logins** are done once in any box's terminal and shared by all boxes (a volume of their own).
  API keys and tokens can be stored in Settings › Agents instead.
- **Sessions:** a new area lists every agent session, grouped by project, sorted per group and
  filtered by "Needs you" and "Working". A session opens as a chat (messages, thinking, tool
  calls, the agent's plan) or in the terminal: the agent's own terminal UI on the same session in
  herdr, taken back into the chat with one click. Messages sent while the agent works wait in a
  queue. Named sessions (`<prefix><project or repository><suffix>`) are resumed after restarts.
- **Questions:** permission requests and questions from agents show as cards with options and a
  free-text answer, in the chat and in the Sessions list. Every answer records who gave it. Agents
  ask with `ask_user` (blocking, or non-blocking with the answer arriving later as a message) and
  can mark a question as needing a human.
- **agentboxd** in the box image: links the box to the server over an outbound WebSocket, drives
  the agents over ACP, hands sessions to herdr and runs the `agentbox` MCP server (`ask_user`,
  helpers, logs, restarts, leases) for every agent.
- **Instructions and files:** global ones in Settings › Instructions & files, the project's in its
  own tab. Every agent gets an agentbox block in its instructions file (the box, then global, then
  project instructions). Files are placed into the box on every start and on change, without a
  recreate.
- **Secrets** per project: declared with a name, a description and an optional environment
  variable; values are stored encrypted and never shown again. Files can hold a secret.
- **Browser for agents:** Playwright with Chromium as the MCP server `browser`, on by default,
  installed on first use into the tools volume.
- **Desktop** per project: Xvfb and Openbox in the box, shown in the project's Desktop tab
  (noVNC through the box's link, no port published), optionally RustDesk. The agents' browser
  opens visibly there. RustDesk is set up once in Settings › General for all boxes: RustDesk's
  public servers, your own server (ID and relay server, key, API server) or LAN only without any
  server; direct connections in the LAN on a port per box (`AGENTBOX_RUSTDESK_PORTS`, default
  21200-21299); a password per box or one for all boxes. The password is all a client needs, no
  confirmation in the box. The Desktop tab has copy buttons for ID, address and password.
- Port ranges (`AGENTBOX_SSH_PORTS`, `AGENTBOX_RUSTDESK_PORTS`) can be moved: a project whose port
  is outside the range gets a new one from it on its next start.
- **Notifications:** web push on the devices you turn it on for (Settings › General), when an agent
  asks something.
- **Monitor › Agents:** running agent processes, what waits for you and what failed.
- **Quickstart and following:** agents, browser, instructions (inline or a file in the
  repository), files, declared secrets and the desktop come from `.agentbox.yaml`; secret values
  are entered in the form. A followed file suggests agent, browser, desktop and secret changes too.
- **CLI:** `session ls|send`, `question ls|answer`.
- `AGENTBOX_BOX_ENV` adds environment variables to every box.

### Added – boxes, helpers and monitor (milestone 2)

- **Boxes:** Start, Stop and Recreate in the web UI. Saved changes to a running box show as
  pending until a recreate. Home, `/src`, toolchains and SSH host keys live in volumes and survive
  a recreate.
- **Box image** `agentbox-box` (`docker/box.Dockerfile`): installs the project's toolchains on first
  start, clones the repositories and runs their setup command once, runs herdr and sshd.
- **Built-in runner:** the server talks to Docker over its socket, no Compose. Each project gets
  its own network; everything carries the server's label, nothing else is touched.
- **Helpers** from **helper plugins** (builtin: postgres, android-emulator, playwright; your own in
  Settings › Plugins, also drafted from an image). A helper belongs to one project or is shared by
  several. Passwords are generated per helper and stored encrypted. Agents may create and drop
  their own databases and roles on a postgres helper.
- **Leases** on helpers, and a box API for the agents in a box (`agentbox-box helpers|logs|restart|lease|release`).
  Logs and restarts only where the plugin allows it.
- **Monitor:** host, containers with CPU, memory, restarts and leases, health checks, live logs.
- **Terminal** in the browser (shell or herdr), **SSH** with keys from Settings › SSH keys.
- **Quickstart** applies `helpers:` from `.agentbox.yaml`. Shared helpers and plugins the
  repository brings in `.agentbox/plugins/` need a tick. Exports carry the helpers.
- **Following `.agentbox.yaml`:** a project follows the file on a branch of one of its
  repositories; changes show under "Suggested by repository" and are applied per section.
- **CLI:** `project start|stop|recreate|status`.

### Added – the real implementation (milestone 1)

- **Server and web UI** (TypeScript on Bun, `packages/`): SQLite database, REST API with
  `/openapi.json`, web UI for desktop and phone in four accents, dark and light.
- **Sign-in:** the first start prints a one-time setup code for creating the admin account (or set
  `AGENTBOX_ADMIN_PASSWORD`).
- **Projects:** create, edit, clone, delete; repositories with base branch, setup command,
  toolchains and "in tasks"; box resources; YAML export and import.
- **Quickstart:** a repository URL pre-fills the project from `.agentbox.yaml` or from detected
  toolchains. Requests for more resources need a tick. `/projects/new?repo=<url>` opens the form.
  The project overview lists the sections of the file that are not applied yet.
- **Origin:** every project records how it was made: from a repository, from imported YAML or by
  hand. Imported YAML is kept with the project like a repository's `.agentbox.yaml`.
- **Audit log** of every change, with user and client.
- **One image** (`docker/agentbox.Dockerfile`) with the roles `server`, `ui` and `cli`.
- **New CLI** (`packages/cli`, single file): `login`, `logout`, `project ls|show|export`.

### Changed

- **Direction: agentbox is web UI first.** The web UI (in development) is the main way to use
  agentbox; the CLI becomes a companion and gives way where it would limit a feature. The real
  implementation does not stay compatible with the MVP.
- **Docs for the real implementation:** [principles](docs/PRINCIPLES.md),
  [concepts](docs/CONCEPTS.md), [architecture](docs/ARCHITECTURE.md) (server, ui, runner and cli
  roles; database as source of truth; runners on other machines), [roadmap](docs/ROADMAP.md) and
  [brand and themes](docs/BRAND.md). Contributor docs (AGENTS.md, CLAUDE.md, PR template) follow
  them.

### Added

- **Many projects in one folder:** keep one YAML per project next to the wrapper and pick one with
  `-p <project>`. `agentbox ls` shows the projects, their boxes and the shared helpers; `init` writes
  `<project>.yaml` with a unique name.
- **Helper containers as plugins:** `helpers:` in the config uses plugins – `android-emulator` is
  built in, your own go into `plugins/*.yaml` (`agentbox plugins`, example for PostgreSQL included).
  `container.android_emulators` keeps working and produces the same containers as before.
- **Shared helpers:** `shared: true` runs one instance for all projects in the folder. It starts
  with the first box that needs it and stops when no running box needs it anymore; data stays.
  Conflicting definitions between projects are reported.
- **agentbox MCP server in every box with helpers:** lists the helpers with state and how to use
  them, and lets agents reserve shared ones (`helper_lease`/`helper_release`) across projects.
  `helper_logs`/`helper_restart` for helpers with `docker_control`; restarts of helpers someone else
  reserved are refused, also in `emu` (`--force` to override). Helpers serving MCP over HTTP are
  registered with the agents.

- Named agent sessions: `<prefix><repo><suffix>`, or `<prefix><root><suffix>` (default `master`)
  for the root workspace; prefix and suffix may be empty. Claude Code is started with that name
  and resumed by it after restarts – an existing session in the folder is adopted on the first
  start. Codex is resumed by name once the session carries it (`/rename`), otherwise as before.
  Configure with `session_names`, turn off with `session_names: false`. `agentbox init` asks for
  prefix and suffix, and the agentbox skill tells Claude its session name.

## [0.3.1] - 2026-11-12

### Fixed

- Emulator containers couldn't be restarted: docker-android deletes the root entry from
  `/etc/passwd` on every start, so the next start of the same container failed at `sudo`. That
  broke `docker restart`, stop/start and Docker's own restart after a crash. agentbox now starts
  docker-android through a short prelude that restores the entry and then hands over to the normal
  start script as `androidusr` (with the host's KVM group). Set `restart_fix: false` on an
  emulator to turn it off.

## [0.3.0] - 2026-11-11

Faster emulators: they now use all the cores their container is allowed to.

### Changed

- Emulators now use as many CPU cores as their container may use. The docker-android AVD is set
  to `hw.cpu.ncore=1`, so a container with 3 CPUs still emulated a single core. agentbox passes
  `-cores` (the container's `cpus`, rounded up) to the emulator; set `cores: N` per emulator to
  choose yourself, or `cores: 0` to keep the AVD's value. Emulators are recreated on the next
  `agentbox up`, their data stays.

## [0.2.1] - 2026-11-11

### Fixed

- `emu logs` was rejected by the Docker proxy: `docker logs` looks up the container ID and
  asks for the logs by ID, but the proxy only allows the emulators by name. `emu logs` now talks
  to the Docker API by name and turns the log stream into plain text itself (also with `-f`).
- The proxy rules also accept a query string (`?tail=…`, `?t=10`), whichever way the proxy
  matches requests.
- The agentbox skill tells agents to use `emu` instead of plain `docker` commands.

## [0.2.0] - 2026-11-11

Agents can now debug the Android emulators themselves, and Claude knows what kind of box it runs in.

To use the emulator control, add `docker_control: true` under `android:` in your config, get the
new wrapper from this release and run `./agentbox up`. The skill needs no setup.

### Added

- `android.docker_control: true` lets the agents inspect and restart the emulator containers with
  `emu status | logs | files | restart | wait` – status shows restarts, OOM kills, exit codes and
  memory use. Docker access goes through a socket proxy that only allows these containers and
  these actions (no exec). `agentbox init` asks for it.
- Claude gets an `agentbox` skill generated from the config (what the box has, what persists, what
  the agent may and may not do), plus a short pointer to it in `~/.claude/CLAUDE.md`.

## [0.1.1] - 2026-11-09

Two fixes for things that didn't work in 0.1.0. Get the new wrapper from this release and run
`./agentbox up`; the emulators are recreated with the right group, their data stays.

### Fixed

- Android emulators couldn't use KVM: they run as a non-root user and lacked the group that owns
  `/dev/kvm` on the host. The emulator containers now get that group (detected on the host,
  overridable with `container.kvm_gid`).
- `agentbox status` now shows the RustDesk ID and the box's warnings. It only read stdout of the
  container log, but the box writes its messages to stderr. If the ID isn't in the log, it is
  asked from RustDesk directly.

## [0.1.0] - 2026-11-09

The first public version. agentbox turns one YAML file into a dev box for coding agents:
your repos side by side, the toolchains they need, agents running in a herdr server you can
attach to over SSH, and optionally Android emulators and a desktop for GUI testing.

### Added

- **Docker is the only host requirement.** The `agentbox` wrapper starts the tool from the image
  and talks to Docker through the socket. `uvx` works as well if you prefer a native install.
- **`agentbox init`** asks a handful of questions and writes the config. It clones your repos
  shallowly to look at them and detects .NET SDKs and workloads, JDK, Android SDK packages
  (including NDK and CMake versions from CI workflows), Python, Node, Rust and Go. It also orders
  repos that reference each other and proposes a RAM/CPU split for the whole stack.
- **Everyday commands:** `up`, `status`, `logs`, `stop`, `start`, `restart`, `down`, `shell`,
  `check`, `pubkey`, `login gh|claude`, `set rustdesk-password|gh-token|claude-token`.
- **The box:** herdr server with one workspace per repo or one for all, agents that resume their
  last session after restarts, MCP servers registered for Claude Code, Codex, opencode and Gemini,
  key-only SSH, toolchains installed from the config and cached in a volume.
- **Android:** phone and tablet emulators in their own containers, kept connected over `adb`,
  with mobile-mcp so agents can see and tap through the app.
- **Desktop:** optional Xvfb/Openbox desktop with RustDesk, reachable from the LAN and/or through
  your own relay server. The password is asked for once and kept in `.env`.
- **Limits and pre-flight check:** memory and CPU limits per container, and a check that warns or
  stops before the stack would overload the Docker host.
- **Persistence:** sessions, logins, repos, SDKs and emulator data live in named volumes and
  survive `up`, image updates and `down`.

### Known limitations

- Android emulators need a Linux x86_64 host with `/dev/kvm`.
- The image is published for `linux/amd64` only.
- The CLI talks German for now.

[Unreleased]: https://github.com/RedRem95/Agentbox/compare/v1.0.0-rc.4...HEAD
[1.0.0-rc.4]: https://github.com/RedRem95/Agentbox/compare/v1.0.0-rc.3...v1.0.0-rc.4
[1.0.0-rc.3]: https://github.com/RedRem95/Agentbox/compare/v1.0.0-rc.2...v1.0.0-rc.3
[1.0.0-rc.2]: https://github.com/RedRem95/Agentbox/compare/v1.0.0-rc.1...v1.0.0-rc.2
[1.0.0-rc.1]: https://github.com/RedRem95/Agentbox/compare/v0.3.1...v1.0.0-rc.1
[0.3.1]: https://github.com/RedRem95/Agentbox/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/RedRem95/Agentbox/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/RedRem95/Agentbox/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/RedRem95/Agentbox/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/RedRem95/Agentbox/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/RedRem95/Agentbox/releases/tag/v0.1.0
