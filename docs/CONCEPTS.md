# Concepts

What agentbox is made of, as the user sees it in the web UI. The target implementation follows
this; [ARCHITECTURE.md](ARCHITECTURE.md) says how it is built.

## The web UI

Five areas, on desktop as a sidebar and on phones as a bottom tab bar:

- **Projects:** the list (with `+` to create one) and, per project, the tabs Overview, Repositories,
  Helpers, Agents, Instructions & files, Tasks, Changes, Terminal, Desktop and General. Everything about a project is edited in
  place. Changes to a running box are saved at once and applied with "Recreate"; the project shows
  what is pending.
- **Sessions:** every agent session, grouped by project, sortable per group (recent / A–Z) and
  filterable (all / needs you / working). A session opens as a classic chat (input at the bottom,
  history scrolling above) or as its terminal.
- **Tasks:** the tasks of every project, open ones first.
- **Monitor:** host (CPU, memory, disk, checks), containers (status, limits, restarts, leases, logs),
  agent processes (working, idle, needs you, stalled, error) and the audit log.
- **Settings:** General (sign-in with passkeys, notifications, appearance, SSH keys, app ports,
  RustDesk), Agents and Instructions & files (the defaults every project inherits), Plugins, Git
  (GitHub App or token, committer and co-authors), Tasks, Tokens, Webhooks, API & MCP, and About
  (version and code name, agentbox's license, the open source packages it ships with their
  licenses, and what the images contain or boxes fetch).

Editing happens in sheets that slide in from the right on desktop and up from the bottom on phones.

**Search and commands:** Ctrl+K (Cmd+K on a Mac) or `/` anywhere, the Search button in the sidebar,
or the search icon in the phone's top bar opens one box for everything: projects, sessions, tasks,
settings pages, actions (start or stop a box, new task, terminal, changes, desktop, VS Code) and the
chat history of every session (three characters or more, any part of a word, in any language). Empty,
it shows the recent items and the current project's actions. API: `GET /api/v1/search`; MCP:
`search`. Chat messages are indexed with SQLite FTS5 (the first 4000 characters of each).

## Projects and boxes

A project is a set of repositories plus everything its agents need. Its **box** is one container
with the repos side by side in `/src`, the toolchains detected from the repos, and the enabled
agents. Home, `/src` and the agents' sessions survive restarts, image updates and recreation.
Cloning a project copies its configuration, not its data.

A project can have no repositories: the box starts with an empty `/src`, e.g. for trying something
out or for an agent that starts a new repository.

**Setting up:** the first start of a box installs what it needs: system packages, toolchains,
clones and setup commands, the desktop, then the agents, the browser for agents and agent plugins.
The project shows each step while it runs ("Setting up the box: Install Node 22 (3 of 9)"), the
whole list behind "Steps", and failed steps in red with a link to the box log, until the box starts
again. Later starts only list what is missing. Every tab and device sees the same progress; closing
the page doesn't stop anything.

Each repository has a **base branch**: agents branch off it and open pull requests against it. The
UI shows which branch the user's own checkout is on. A repository can be left out of task folders.

### Runners and snapshots

Boxes run on **runners**: the server's own machine (the built-in runner, when it can reach Docker)
and other machines added in Settings › Runners. Adding one gives a compose file with a one-time
join token; the runner connects out to the server, so the machine needs no open port, and its boxes
reach the server through it. The server never gets that machine's Docker socket: the runner lets
it touch only agentbox's own containers, volumes and networks.

- **Where a box runs:** on the runner its data is on. The first start picks the built-in runner
  while it has room, otherwise the one with the most free memory; projects with an emulator need
  KVM, GPU helpers a GPU. A project can be pinned to a runner; a runner can stop taking new boxes.
- **Snapshots** keep a copy of a box's home (agent sessions, logins), its `/src` (work not pushed
  yet), its SSH host keys and the data of helpers whose plugin says `sync: true` (a database yes,
  an emulator image no). They are taken when the box stops, before a move and by hand, kept by the
  server with restic (incremental, encrypted), five per project by default. Toolchains and caches
  are not kept; they are installed again. Shared helpers stay on their runner. A project can turn
  snapshots off ("local only"); then its data can't move.
- **Moving** a project (Project › General) stops its box, takes a snapshot, restores it on the
  other runner and starts it there if it ran. When the old machine is offline, a project can move
  from its last snapshot; what changed after it is lost, and the old data is removed once the
  machine is back. Any snapshot can be restored in place, too.
- SSH, RustDesk and app ports are on the machine the box runs on; the UI shows its address
  (`AGENTBOX_HOST_NAME` of the runner).

### Templates

A template is a project's configuration without its repositories: box size, toolchains, helpers,
agents, instructions, files, secret names, desktop and VS Code, in the `.agentbox.yaml` format.

- **New project › From template** starts a draft from one, the same form as an imported file:
  settings that widen what the box may do still wait for a tick. Repositories added there start
  with the template's toolchains and setup command.
- **Built-in starters:** Node.js with Postgres, Python with uv, Android, web app with browser
  testing. They can be hidden, not changed.
- **Your own:** Project › General › Save as template keeps that project's configuration (the
  toolchains of all its repositories, no repositories, no data, no secret values). Settings ›
  Templates imports YAML (an exported template or project, or an `.agentbox.yaml`; repositories in
  it are left out), exports and deletes them.
- API: `/api/v1/templates` (list, create from a project or YAML, change, delete, `…/export`),
  `POST /api/v1/drafts` with `{template}`; MCP: `list_templates`.
- Copying a project (Project › General › Copy) stays the way to duplicate one with its
  repositories.

### Quickstart from a repository (`.agentbox.yaml`)

A repository can carry an `.agentbox.yaml` in its root. Projects › `+` › repository URL then opens
a form pre-filled from that file. The project is created when the user confirms.

- **Format:** the project export format, without installation-specific values (runner, IDs, secret
  values, token rights). An exported project can be committed as is.
- **Read once:** after creation the database is the source of truth. Later changes to the file
  show up as suggestions (see "Following the file").
- **Without the file**, agentbox detects toolchains and versions from the repository's files, CI
  workflows and `.devcontainer/devcontainer.json`.
- **Link:** `https://<agentbox>/projects/new?repo=<url>` opens the same form, e.g. as an "Open in
  agentbox" link in a README.
- **Private repositories** are read with the Git credentials stored in agentbox (e.g. the GitHub
  login), never with credentials from the link or the file.
- **Several repositories:** the file can list more repositories. Their own `.agentbox.yaml` add
  per-repository settings (setup command, toolchains); project-wide settings come from the first
  repository. The form shows conflicts.

What the file may describe:

```yaml
# .agentbox.yaml – read by agentbox when you create a project from this repository
version: 1
project:
  name: mosaicast
  description: Tile server with plugins
repos:                        # further repositories of the project, next to this one in /src
  - url: https://github.com/your-org/mosaicast-web.git
    base_branch: develop
base_branch: main             # of this repository
setup: uv sync                # runs once after the first clone
toolchains: [python@3.12, uv, node@22, pnpm]
box: { memory: 8g, cpus: 4 }
helpers:
  db: { plugin: postgres }
  phone: { plugin: android-emulator, shared: true }
agents:
  claude: { enabled: true, start: both }   # root (/src), each-repo or both
  codex: { enabled: true, start: root }
browser: true
instructions: .agentbox/instructions.md   # project instructions, a path in this repository
files:
  - { path: /src/mosaicast-core/.env.example, from: .agentbox/env.example }
secrets:                      # declared here, values are entered by the user
  - { name: tile-api-key, description: API key for the tile provider, env: TILE_API_KEY }
tasks: { isolation: worktree, per_task_database: true }
```

A repository is untrusted input:

- The file declares secrets; the user enters their values in the form.
- Settings that give the box more rights are listed under "Needs your decision" and start
  unticked: devices, privileged containers, agents restarting helpers, shared helpers, resources
  above the defaults, plugin sources for agent plugins.
- Helpers name a helper plugin. A plugin the server doesn't have yet can be defined in
  `.agentbox/plugins/<name>.yaml`; the user reviews it before it is installed.
- The audit log records the repository and commit a project was created from.

#### Following the file

A project can follow one `.agentbox.yaml`, its **settings source**: a repository of the project and
a branch on its remote. Changes to that file, e.g. a new helper, show up under "Suggested by
repository".

- **Default:** a project created from a repository follows that repository's base branch.
- **Settings:** Project › General picks the repository and the branch (any remote branch, e.g.
  `release`), or turns following off. If the repository is removed from the project, following
  stops and the project says so.
- **Later:** a project made by hand, from YAML or from a repository without the file can start
  following at any time. When a repository of the project gains an `.agentbox.yaml`, the project
  offers to follow it. The first comparison has no earlier file, so every difference is a
  suggestion.
- **Other repositories:** their own `.agentbox.yaml` only add settings for themselves (setup
  command, toolchains, base branch) and are checked the same way.
- **Branch:** working branches and changes inside the box don't count until they are on the
  followed branch.
- **When:** on box start, when a task is created, every few hours with `git ls-remote` (no clone),
  and with "Check now". The file is read again only when the commit and the file changed.
- **Diff:** three versions are compared: the file as last read, the new file, and the project as
  it is now.

  | Changed in the file | Changed in the project | Shown as |
  |---|---|---|
  | yes | no | suggestion |
  | yes | yes | conflict, the user picks |
  | no | yes | nothing, the project keeps its value |

- **Apply:** per section, on click. The rules of the quickstart apply: more rights or resources
  need a tick, secrets come by name only. The audit log records the commit the change came from.

## Helpers and helper plugins

Helpers are containers next to the box: emulators, databases, browsers, mail catchers. Each comes
from a **helper plugin**, a definition that wraps any container image and says what the agents get
from it. A helper is either **exclusive** to one project (starts and stops with it) or **shared** by
several (runs once; agents reserve it with leases).

A plugin definition describes:

- the container: image, command, environment, volumes, devices, default CPU and memory limits
- requirements of the host (`kvm`, `gpu`) and whether it can be shared
- **secrets** agentbox generates per instance (never written into plugin files or agent text)
- **environment variables** set in the box for the agents (e.g. a connection string)
- an **MCP server**: either a URL the helper serves itself, or a command agentbox runs in the box
- **packages** to install in the box (e.g. a client tool)
- **spaces** agentbox sets up on the helper: one **per project** on a shared helper (a role and a
  database each, so projects can't reach each other's data) and one **per task** (e.g. a database
  per task). Each has `attach` and `detach` shell commands that agentbox runs in the helper's
  container, and the environment the box or the task's session gets. A shared helper without a
  space per project gives every project full access; the Helpers tab says so.
- whether its data is **synced** when a box moves to another machine
- whether agents may read its logs and restart it (`agent_control`)
- the text the agents are told about it

Devices are limited to `/dev/kvm` and `/dev/dri`. Inside a box, agents reach their helpers by name
(`db`, `phone`) and manage them with `agentbox-box` (list, logs, restart, lease, release); the
server decides what is allowed.

Example – a user adds MongoDB, which agentbox doesn't ship:

```yaml
name: mongodb
description: MongoDB 8 for tests
shareable: true
defaults: { memory: 1g, cpus: 1 }
secrets: { password: generate }
service:
  image: mongo:8
  environment:
    MONGO_INITDB_ROOT_USERNAME: agentbox
    MONGO_INITDB_ROOT_PASSWORD: "{secret.password}"
volumes: { data: /data/db }
capabilities:
  env:
    MONGODB_URI: "mongodb://agentbox:{secret.password}@{host}:27017/?authSource=admin"
  mcp:
    name: mongodb
    command: [npx, -y, mongodb-mcp-server@latest]
    env: { MDB_MCP_CONNECTION_STRING: "{env.MONGODB_URI}" }
  box_packages: [mongosh]
  # Shared: each project gets a user and a database of its own.
  per_project:
    secrets: { password: generate }
    attach: >-
      mongosh -u agentbox -p '{secret.password}' --quiet --eval '
      const d = db.getSiblingDB("{project}");
      const roles = [{ role: "readWrite", db: "{project}" }];
      d.getUser("{project}") ? d.updateUser("{project}", { pwd: "{project_secret.password}" })
        : d.createUser({ user: "{project}", pwd: "{project_secret.password}", roles })'
    detach: >-
      mongosh -u agentbox -p '{secret.password}' --quiet --eval '
      const d = db.getSiblingDB("{project}"); d.dropUser("{project}"); d.dropDatabase()'
    env:
      MONGODB_URI: "mongodb://{project}:{project_secret.password}@{host}:27017/{project}?authSource={project}"
  sync: true
  agent_control: true
agent_info: >-
  MongoDB at {host}:27017. The connection string is in $MONGODB_URI; the MCP server "mongodb" can
  query it.
```

In the web UI: Settings › Plugins › New plugin › "From image" reads the image's ports and volumes
and pre-fills the form (or write YAML); then Project › Helpers › Add helper. Through the API:
`PUT /api/v1/plugins/{name}`, then `POST /api/v1/projects/{id}/helpers`. Builtin plugins can be
customised; the copy wins over the builtin one. The builtin postgres gives each project on a shared
instance its own role and database, and each task a database of its own.

## Agents

Supported: Claude Code, Codex, opencode, Cline, Gemini CLI, Antigravity (Google's `agy`), Qwen
Code. Settings holds the defaults
(on/off, where an agent starts – `/src`, each repo, or both – and whether it resumes); a project
can change any of them and reset to the default.

- **Session names:** `<prefix><repo or root name><suffix>`. Agents resume the session with that
  name after restarts.
- **Control:** agentbox drives agents over ACP for the chat and mirrors them in herdr for the
  terminal. Every enabled agent gets the `agentbox` MCP server (helpers and leases, logs and
  restarts, `task_complete`, `ask_user`) plus the MCP servers of the project's helpers.
- **Logins** are done once per agent and shared by all boxes. An API key or token stored in
  Settings › Agents works instead. A login is one person's: every provider's terms forbid sharing an
  account or subscription with others, and Anthropic keeps Pro and Max plans to ordinary,
  individual use. Settings › Agents says per agent which accounts work.
- **Antigravity** is installed with Google's installer (there is no npm package). The box has no OS
  keyring, so `agy` keeps its sign-in in files (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`), which boxes
  share like the other logins. With a Gemini API key stored, agentbox sets
  `modelProvider: gemini` in its settings so the key is used.
- **Chat and terminal:** a session opens as a chat. "Terminal" hands the same session to the
  agent's own terminal UI in herdr; "Chat" takes it back. Messages sent while the agent works wait
  in a queue.
- **Models:** agents tell over ACP which models they offer and which one a session runs with
  (a config option of category `model`). A box reports them; the web UI shows the model on every
  session and offers the others: per session (also while it runs, `PUT
  /api/v1/sessions/{id}/model`), per new session or task, and as each agent's default in Settings
  › Agents (projects can change it). A model the agent doesn't offer is refused once it has
  reported its list. The terminal UI starts with the agent's own default.

### Browser for agents

Every box can give its agents a real browser: Playwright with Chromium, registered as the MCP server
`browser`, so agents can open the app they are building (also on `localhost` inside the box), click
through it, take screenshots and read the console. It is **on by default** and can be switched off
globally or per project. The browser is installed on first use into the box's tools volume, so the
box image stays small and a rebuild doesn't download it again. For a shared or watchable browser
(e.g. headed with VNC), the same thing is also available as a builtin helper plugin.

### Agent plugins

Plugins for the agents themselves come only from **plugin sources** allowed in Settings › Agents:

- **Claude Code marketplaces** (owner/repo, a git URL or a `marketplace.json` URL): Claude Code
  installs from them, and Qwen Code too. agentbox reads the marketplace and offers its plugins.
- **Codex marketplaces** for Codex.
- **Git**: extensions under a URL prefix (Gemini and Qwen extensions, Cline plugins).
- **npm**: a package or a pattern (`@acme/*`, `opencode-*`, `*` for any), for opencode and Cline.

Plugins are listed per agent: defaults in Settings › Agents, and per project added or turned off
in its Agents tab. Several agents can get the same marketplace plugin in one step. A source can be
pinned to a ref, a plugin to a version. agentboxd installs them with each agent's own commands when
the box starts and whenever the list changes, updates unpinned ones once per start, removes the
ones that left the list, and only touches what it installed itself (opencode's plugins are entries
in its config file). The project shows per plugin whether it is installed, waiting for its agent
to be installed, or failed, with the error.

### Desktop

A project can turn on a desktop in its box (Xvfb and Openbox): GUI apps started in the box and the
agents' browser show up there. The web UI shows it in the project's Desktop tab; RustDesk can be
turned on as well for a native client. The web view publishes nothing: it goes through the box's
link to the server.

**Clipboard:** the web view doesn't share your computer's clipboard with the box. Its Clipboard
panel shows what was last copied in the box, to copy it on your side, and sends text you type or
paste there to the box, to paste with Ctrl+V. It goes through agentbox (`/desktop/clipboard`, xclip
in the box), not VNC, so any text works, emoji included; sending is recorded in the audit log, the
text is not. RustDesk shares the clipboard on its own.

RustDesk is set up once for all boxes in Settings › General:

- **Servers:** RustDesk's public servers, your own (ID and relay server, key, API server), or
  **LAN only** without any server: the app connects straight to `host:port`, which also works
  offline. With a server, direct connections in the LAN can be turned on as well. Each box then
  gets a host port from `AGENTBOX_RUSTDESK_PORTS`.
- **Password:** one generated per box, or one for all boxes. It is a permanent password: a client
  that knows it connects without anyone confirming in the box.
- **Address book:** with an API server (lejianwen/rustdesk-api, RustDesk Server Pro, or another
  server that speaks RustDesk's client API) agentbox keeps an entry per box with RustDesk in the
  address book: in the personal address book of one or several accounts, or in a shared one. The
  entry's name comes from a template (`{name}`, `{project}`, `{server}`, `{id}`), its tags are set
  in Settings, the password can go in, and LAN entries are `host:port` with the host clients reach.
  A project can stay out. agentbox signs in like the RustDesk app (with accounts that exist on the
  API server) and only changes the entries it made; when the servers move or a project is renamed,
  the entries follow.
  The recommended setup: an account of its own for agentbox that owns a shared address book,
  shared read-only with the people who should see the boxes (lejianwen/rustdesk-api: an address
  book collection with a read rule). agentbox then never gets a person's password.

agentbox doesn't set up hbbs, hbbr or the API server: it works with whatever runs, wherever it runs
(the same machine or others, e.g. over Tailscale), or with none of them for LAN only.

### VS Code

Two ways, each switched on in Project › General › VS Code; both apply to a running box right away.

**VS Code in the browser** puts a VS Code button in the project's Connect card. It opens the box's
`/src` in its own browser tab. agentboxd installs the editor into the box's tools volume when the
box starts (a setup step, about 250 MB, kept across recreates) and runs it on `127.0.0.1` in the
box; nothing is published, the server passes it through the box's link.

- **Engine:** OpenVSCode Server (default; open source, extensions from Open VSX) or Microsoft's
  `code serve-web` (Microsoft's marketplace; its license allows one person per server and no
  hosting as a service).
- **Its own origin:** what VS Code shows comes from the box, so the server serves it on a separate
  port, `AGENTBOX_CODE_PORT` (default: the web UI's port + 1, so 8421), never on the web UI's
  origin. The button gets a one-time ticket from the web UI, the code port turns it into a cookie
  for that project only, and signing out of agentbox ends it. Behind a reverse proxy, give the
  code port its own host name and set `AGENTBOX_CODE_URL` (e.g. `https://code.example.com`);
  `AGENTBOX_CODE_PORT=off` turns the browser variant off.
- VS Code tabs of different projects share that origin; keep in mind that one project's VS Code
  could reach another's while both are open in the same browser.

**Open in VS Code** puts a button in the Connect card that opens the box's `/src` in VS Code on
your computer, over the box's SSH port with the Remote-SSH extension. The link carries host, port
and user, so no `~/.ssh/config` entry is needed; one is under "More ways to connect" for editors
that only connect to named hosts. Cursor, Windsurf, VSCodium (with open-remote-ssh) and VS Code
Insiders work the same way; pick one under "More ways to connect", the choice is remembered in the
browser. It uses your SSH key from Settings. Your editor installs its own server in the box's home
on the first connection (separate from the browser one, with its own extensions and settings), so
it stays for the next one.

`.agentbox.yaml`: `vscode: { browser: true, engine: openvscode, remote: true }`.

### Trying what agents build (app ports)

Each box gets a few host ports (`AGENTBOX_APP_PORTS`, default 8100-8199; 3 per box, changeable in
Settings › General and per project) with the same number inside and outside. Agents are told to run
an app the user should try on `0.0.0.0:<port>`; `app_ports` in the `agentbox` MCP server says which
are free, `announce_port` says what runs there.

The project overview lists everything that listens in the box, with a screenshot of
`http://localhost:<port>/` taken inside the box – also for ports that are not published, and for
apps that only listen on localhost. No interaction and no login: it shows whether anything runs and
what a browser would see first. Desktop and phone width, from the box's own browser when it has one
(the agents' browser), otherwise from a short-lived headless Chromium next to the box that shares
its network (`AGENTBOX_PREVIEW_IMAGE`).

Which ports are listed is decided by the process behind them, not by the port number: what an agent
session or a terminal you opened started is shown; agentbox's own services (SSH, the desktop,
RustDesk, herdr, agentboxd) and the tools it gives the agents (MCP servers, the browser) are left
out. Ports that don't answer HTTP are folded away.

## GitHub and commits

agentbox reaches GitHub through a **GitHub App** of its own, created from Settings › Git with
GitHub's manifest flow (GitHub opens, you confirm, you are back; no public address needed) and
installed on the repositories or organisations you pick. A personal access token works instead
where an app isn't possible; it acts as you, in every box.

- **The server** reads private repositories with it (quickstart, following `.agentbox.yaml`) and
  sees whether the pull requests of tasks are merged.
- **Boxes** ask agentbox for a token when git needs one (`agentboxd git-credential`, set up as
  git's credential helper; gh gets one too). It only reaches the project's own repositories, has
  only what agents need (code, pull requests, reading checks) and expires after an hour. Nobody
  signs in inside a box.
- **New project › From GitHub** lists the repositories the app can see, marks the ones with an
  `.agentbox.yaml`, and makes one project of the ones you pick. If several have a file, you choose
  which one describes the project, or none.

**Commits:** who commits in the boxes (as set in the box, the app's bot, or a name and email) and
who is named as **co-author** on every commit. Co-authors are picked with a GitHub user search
(their noreply address by default, so GitHub links them; the address can be changed) or written
by hand. Settings › Git has the defaults; a project keeps them, replaces them or adds to them. A
`commit-msg` hook in the box adds the `Co-authored-by:` trailers to every commit (and then runs the
repository's own hook); tasks refuse `git commit --no-verify` and `task_complete` checks the
trailers on the task's commits.

### Other forges (GitLab, Gitea, Forgejo)

Settings › Git › GitLab, Gitea and Forgejo takes a forge's address and an access token (checked
when it is added; the token stays in agentbox's vault). Gitea and Forgejo share one API.

- **Boxes** get git access to the project's repositories on that host through the same credential
  helper (only the project's own repositories; plain http is allowed for a forge on the local
  network). The server reads private repositories there too (quickstart, following).
- **Tasks:** the agent commits and pushes `task/<id>`; at `task_complete` agentbox finds or opens
  the pull request (merge request on GitLab) with the task's title and summary, and watches it
  until it is merged, also with the box off.
- Repositories on hosts without a token work as before: cloned and pushed with your SSH key, and gh
  in the box decides about pull requests; when gh can't reach the host, the pushed branch is the
  task's result.
- API: `/api/v1/forges` (add, replace the token, check, remove; signed-in users only).

## Instructions and files

Agents read three layers, later ones winning: the generated agentbox block (layout, repos, helpers
and leases, toolchains, session names), global instructions, project instructions. They land in
each agent's own instructions file in the home folder (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`,
`~/.gemini/GEMINI.md`, …) inside a managed block; the rest of the file stays the user's. Files are
placed into the box on every start and on change.

**Secrets** are declared per project (name, description, optionally an environment variable);
their values are entered in the web UI, stored encrypted and never shown again. A file can hold a
secret (written with mode 600). A repository's `.agentbox.yaml` declares secrets by name only.

## Questions

Agents ask in two ways, both shown as question cards with options and a free-text answer:

- **blocking** – the agent waits (e.g. Claude's questions via ACP elicitation)
- **non-blocking** – the agent keeps working and gets the answer later as a new message (e.g.
  Codex' asynchronous questions)

`ask_user` in the agentbox MCP server gives every agent both. An agent can mark a question as
**needs a human**. Every answer records who gave it – the user in the web UI or an external agent
with its token name.

## Updates and what's new

Once a day the server asks GitHub whether a newer agentbox is out (only agentbox's version is
sent; pre-releases only while running one). A newer version shows at the top of every page with its
release notes until it is installed or skipped ("Not now"). Settings › About turns looking off,
looks right away and says how to update (`docker compose pull && docker compose up -d`).
`AGENTBOX_UPDATE_CHECK=off` keeps it off; `AGENTBOX_UPDATE_REPO` points a fork at its own
releases. A container registry as a second source is planned.

After an update, the first sign-in shows **What's new**: the highlights of every release since the
version that user saw last, skipped versions included, once. A new installation shows nothing.
The highlights are the `### Highlights` of each release in CHANGELOG.md, bundled with the server;
Settings › About lists them for every release.

## The app and notifications

agentbox installs as an app on phones and desktops (Settings › General › App): its own window
with a back button, its icon on the home screen with the number of open questions, and shortcuts
to Sessions, Tasks and Monitor. When the server can't be reached, the app shows a page that waits
for it to come back. Installing and notifications need HTTPS (or localhost); the settings say so
when the page isn't.

**Notifications** are turned on per device (Settings › General › Notifications). Each device picks
its events:

- an agent asks something, an agent asks for permission
- a task's pull request waits for review, a task's pull request was merged
- a task stalled or failed
- a box crashed or can't start

Where the browser allows it (Android, desktops), a question's options are buttons on the
notification and answer it right away. Notifications go through the push service of the browser's
maker (Apple, Google, Mozilla), end-to-end encrypted; **without text**, a device only gets the
project and that it needs you. On an iPhone, notifications arrive only in the app from the home
screen (iOS 16.4 or later).

## Knowledge

Agents forget everything between sessions; the knowledge net keeps what they and you learn, per
project and across projects. It is a set of **vaults** of Markdown notes, the way Obsidian writes
them: `[[wiki links]]`, frontmatter, `#tags`.

- **Vaults** live on the server, one git repository each (`<data>/knowledge/<id>`, or
  `AGENTBOX_KNOWLEDGE_DIR`). Every project has its own vault (`project-<id>`); **global vaults**
  (made on the Knowledge page), like coding standards or a topic, reach several projects. Every commit
  says who wrote it, and a note's history is its git log.
- **Who may do what** is set per vault: rules for a project (or every project) and an agent (or
  every agent), each one of no access, read, read and write the notebook, or that plus propose.
  The most specific rule wins. Without rules, a project's agents may propose in their own vault
  and see no other; a new global vault starts with "every project reads".
- **Two areas:** `notebook/` is the agents' scratch pad (findings, plans, open questions); they
  write and delete there freely. `knowledge/` holds what is settled (decisions and why, how to
  build and run things, pitfalls, conventions, contracts between repositories); people write it,
  agents propose changes to it.
- **Proposals:** an agent's change to `knowledge/` waits for a person, like a permission request:
  a question with the diff (in the session, Needs you and notifications) and in Project ›
  Knowledge. Approved, it is committed with the agent as author; if the note changed in the
  meantime, it ends as a conflict and nothing is overwritten. The agent's session is told either
  way. A vault can apply proposals without asking.
- **Always:** a `knowledge/` note with `always: true` in its frontmatter goes into the
  instructions of every agent that may read its vault (up to 12,000 characters per project), for
  rules that must apply without searching, like coding standards.
- **Agents** reach the vaults through the MCP server `agentbox`: `knowledge_vaults`,
  `knowledge_search`, `knowledge_list`, `knowledge_read`, `notebook_write`, `notebook_delete`,
  `knowledge_propose`, `knowledge_proposals`. Their instructions name the vaults and what they
  may do there. agentbox checks every call: agents only write `notebook/`, and it refuses notes
  that look like credentials.
- **Copy in the box:** every box keeps a copy of the vaults its agents may read in
  `~/knowledge/<id>` (pulled with the box token when a vault changes; local edits are thrown
  away), for grep and reading many notes at once.
- **People** read and write notes in Project › Knowledge (the vaults that project's agents
  reach) and on the Knowledge page in the sidebar (every vault, with its rules, auto-approve and
  the global vaults): search, rendered links and backlinks, a graph of the links, history,
  editing, proposals to approve. Changes carry the hash of the version they are based on, so
  nobody overwrites a change they haven't seen. Ctrl+K finds notes too.
- **Obsidian** (or any git client) opens a vault from `<server>/git/knowledge/<id>.git`, with an
  API token as the password: "read" to clone and pull, "manage" to push; a token limited to some
  projects reaches only their vaults. No SSH, no passwords. Clone it, open the folder as a vault,
  sync with the Obsidian Git plugin. Pushed notes count as approved and are in the agents'
  search at once; agentbox commits on top, so pull before you push. The Knowledge page shows the
  URL and the steps.
- **API:** `/api/v1/knowledge/vaults[/{id}]`, `…/notes`, `…/note?path=`, `…/history`,
  `…/version`, `…/rules`, `…/graph`, `/api/v1/knowledge/search`,
  `/api/v1/knowledge/proposals[/{id}/decide]`, `/api/v1/projects/{id}/knowledge`; MCP for external
  agents: `knowledge_search`, `knowledge_read`.

### Embeddings

Search can also find notes by meaning, with an embedding API set up in Settings › General ›
Embeddings. It is optional and always external: any OpenAI-compatible `POST <base>/embeddings`
(OpenAI, Mistral, Ollama, LM Studio, vLLM, …), with a base URL, a model, an API key (kept in the
vault, never shown again) and optionally the vector size. agentbox runs no model itself.

- Notes are cut into sections (at headings and paragraphs, about 1,500 characters, each with the
  note's title). A background job embeds the sections that have no vector from the current model,
  32 per call; changed sections only, and everything again after the model or API changes.
- Vectors are kept in SQLite (`knowledge_chunks`) and compared in memory (cosine similarity), so
  there is no database extension and no extra service.
- Search embeds the query and merges the best sections with the full-text hits by reciprocal
  rank; hits found by meaning are marked. When the API fails, search falls back to full text and
  the settings show the error. Without an embedding API, search is full-text only.
- Note text goes to that API. A local server (Ollama, LM Studio) keeps it in your network.
- API: `GET/PUT /api/v1/settings/embeddings`, `POST …/test` (signed-in users only).

## Tasks

A task is a prompt for one agent in one project: from Project › Tasks, the API, the MCP server
(`create_task`) or the CLI (`agentbox task new`).

- The box is started if needed. The task gets its own session (`task-<id>`) and its own folder
  `/src/.tasks/<id>` with worktrees of all repos marked "in tasks", fresh from `origin/<base
  branch>`, on a branch `task/<id>`. The user's checkouts are never touched.
- Each task gets ten ports of its own inside the box (`$AGENTBOX_PORT_BASE`) and, where a helper
  offers it, its own database (`$DATABASE_URL` for postgres).
- When the agent calls `task_complete`, agentbox checks the result in the box: the branch is pushed
  with its last commit and a pull request is open. What is missing goes back to the agent. Then the
  task is **in review** until its pull requests are merged; agentbox looks every few minutes.
  Review comments reach the agent when you send them ("Take on the review", or the chat): it is
  the same session, so the agent still knows everything. The box may be off meanwhile when agentbox
  has GitHub access (Settings › Git); without it, gh in the box asks while the box runs. Merged:
  done. Closed without merging: cancelled. Settings › Tasks can ask for less (a pushed branch, or
  nothing); an agent
  that says nothing had to change is believed only if nothing changed.
- A turn that ends without a result gets one follow-up; after that the task is **stalled** and you
  are notified. A question left open longer than the waiting time (Settings › Tasks) and the hard
  runtime limit stall it too. A message to the task's agent gets a stalled task going again.
- Tasks run with a fixed permission profile that agentbox applies to the agent's permission
  requests: allowed (tests, builds, commits, pushing `task/<id>`, opening pull requests), always
  asking (sudo, installing packages, restarting helpers, network beyond localhost), never (pushing
  other branches, force pushes, merging, files outside the task folder). A `pre-push` hook in the
  task's worktrees refuses the same pushes in git.
- States: queued, starting, working, needs you, stalled, in review, done, cancelled, failed.
  Worktrees, the branch in the box and the task's database go when the pull requests are merged,
  or when you remove them.
- The box is stopped afterwards only if the task started it and nobody else was active in it.
- Later, per project: tasks in a throwaway box instead of a worktree.

### Comparing agents

A task can go to several agents at once (New task › Compare agents; API
`POST /api/v1/projects/{id}/task-groups`, MCP `compare_agents`). Each agent gets a normal task of
its own, a **variant**: own ID, worktrees, branch, ports and database, all in the same box. A
variant is an agent with a model, so one agent can also run with two models (`{agent, model}` in
the API, `agent:model` in MCP).

- Variants end with a pushed branch, not a pull request: the agents are told so, and agentbox
  checks for the branch.
- The comparison shows a column per agent: state, time, summary, files and lines changed (from
  Project › Changes), and links to its changes and session.
- **Keep this one** (`POST /api/v1/task-groups/{id}/pick`, MCP `pick_task_variant`): the other
  variants are cancelled, their worktrees removed, and their pushed branches deleted unless you
  untick that. The kept one goes on as a normal task: when Settings › Tasks wants pull requests,
  its agent is asked to open one in the same session, and the task is in review until it is merged.
- Settings › Tasks › Agents per comparison limits how many run at once (default 3). The box isn't
  stopped while a comparison waits for a pick.

## Changes and review

Project › Changes shows what changed in the box's repositories, read from the running box: the
checkouts in `/src`, or a task's worktrees (Tasks › a task › Review changes).

- Per repository: the branch, commits ahead of and behind the base branch (`origin/<base>`), commits
  not pushed yet, and the changed files with lines added and removed. **Uncommitted** compares with
  HEAD; **Since base branch** shows everything the branch changed, uncommitted work included (the
  default for tasks). Diffs open per file; binary files and diffs over 1 MB are not shown in full.
- **Review comments:** click a line number to comment on that line. Comments are kept in the
  browser until they are sent, then go to the agent as one chat message (`repo/path:line`, the
  quoted line, the comment), so every agent understands them: a task's comments to its agent (a
  stalled task gets going again), the checkouts' to a session you pick.
- **The checkouts** can be committed (all uncommitted files, with the box's committer and
  co-authors, optionally pushed), pushed, and single files discarded (new files are deleted;
  agentbox asks first). Tasks commit and push on their own branch themselves.
- API: `GET /api/v1/projects/{id}/changes`, `…/changes/diff`, `POST …/changes/comments`,
  `…/commit`, `…/discard`, `…/push`; MCP: `get_changes` (read-only). Sending comments needs the
  token right "sessions", committing, discarding and pushing "manage". All of it is in the audit
  log.

## External agents and tokens

Other agents (a personal assistant, CI, a dashboard) use the REST API or the MCP server
(`/api/v1/mcp`, Streamable HTTP) with an API token from Settings › Tokens. A token's rights are
fixed when it is created:

- what it may do: read; start and stop boxes; create and cancel tasks; write into sessions; change
  projects and settings (which includes the others)
- what it may answer: nothing, only the offered options, or anything; never a question an agent
  marked as needing a human
- which projects it reaches: all, or a list; and optionally when it expires

Tokens, passkeys and webhooks are only managed by a signed-in user, never by a token. A project can
narrow a token's answer rights (Project › General), never widen them. agentbox checks every request
itself and records every answer and action with the token's name and whether it came through the
API or MCP. The MCP server's tools call the same REST API with the caller's token, so both always
allow the same.

**Webhooks** (Settings › Webhooks) post events as JSON: question asked or answered, task created,
waiting, stalled, in review, done or cancelled, agent crashed, box started or stopped – for all
projects or a list. Each is signed with the webhook's secret (`X-Agentbox-Signature:
sha256=<HMAC>`) and tried three times.

**Sign-in:** a password, and passkeys added in Settings › General. **Monitor › Audit log** shows who
did what, filtered by project, person or token and action.
