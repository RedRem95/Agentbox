# Screenshots

The one place for screenshots of the web UI. The README and the future documentation site use the
files from here, so a picture exists once and is updated once.

## Conventions

- **Name:** `<area>-<view>[-<state>]-<theme>-<device>.png`, all lower case, e.g.
  `projects-list-dark-desktop.png`, `session-chat-question-light-phone.png`.
- **Viewports:** desktop 1440 × 900, phone 390 × 844. Device `app` is the phone as the installed
  app (its own window: a back button in the top bar).
- **Themes:** the default (Signal, dark) always; the light theme where it looks different in a way
  that matters.
- **Content:** the four demo projects below – no tokens, hostnames or personal data.
- **Format:** PNG, no device frames, no annotations baked in (put arrows or notes in the PR text).
- `bun run screenshots` (`scripts/screenshots.ts`) builds the web UI and regenerates all of them
  with Playwright, using a temporary server and the demo projects from `scripts/lib/demo.ts`. Add new views to that
  script. The server box in the sidebar shows the CPUs and memory of the machine it runs on.

## Demo projects

Defined in `scripts/lib/demo.ts`. Each one covers a different case; use them for screenshots, docs
examples and local trials, and extend them when a new feature needs something to show. When you
change one, update this table.

| Project | Created from | Repositories | Agents | Shows |
|---|---|---|---|---|
| Mosaicast | quickstart, `mosaicast/mosaicast-core` | 7: core, plugin SDK, four plugins, edge proxy | `claude`, `start: both` (one in `/src`, one per repo); `codex` turned on in the project | many repos, mixed base branches, a Postgres helper from the file, VS Code in the browser and "Open in VS Code" (`project-connect`, `project-vscode`), files, tasks, bigger box, project instructions and a secret; running, used for the terminal; sessions: a finished one (`mosaicast-core`) and one waiting for a permission (`mosaicast`); ports: a preview build on 8100 (published, announced), a dev server on 5173 and a debugger on 9229 (not HTTP); tasks: one done, one stalled, one waiting for an answer, plus a comparison (`seedTasks`, IDs counted in the demo); changes (`scripts/lib/demo-src.ts`): uncommitted work in `mosaicast-core` and `mosaicast-plugin-wiki`, a commit on the stalled task's branch (`project-changes`, `project-changes-task`); a comparison of Claude Code and Codex on one task, both finished (`project-compare`, `project-tasks-compare`); saved as the template "Mosaicast plugin" (`projects-new-template`, `settings-templates`, `project-general-template`); Ctrl+K on it and a search for "thumbnails" that finds a task and two chats (`palette`, `palette-search`); a knowledge vault with linked notes, an `always` note and a notebook page (`seedKnowledge`, `project-knowledge`) |
| Jourfold | quickstart, `travelrepo-org/jourfold` | 2: jourfold, travelrepo | `claude`, `start: root` (one for both) | Android emulators: a shared `phone` with a lease, an exclusive `tablet`; bigger box; running |
| agentbox | quickstart, `RedRem95/Agentbox` | 1 | `claude` and `codex` in `/src` | the simplest case, default box; its file changes after creation, so the overview shows "Suggested by repository"; its `codex` session waits for an answer to `ask_user` |
| Greenhouse | by hand, one repository at a time | 4: firmware, dashboard, home-assistant, esphome | – | no `.agentbox.yaml`, https/ssh/scp URLs on a self-hosted forge (a Gitea with a token in Settings › Git, `settings-git-forges`), branches `production` and `dev`, a reference repo kept out of tasks, small box, a helper from the user's own plugin (`mosquitto`); pinned to the second runner (Laptop), stopped, with a snapshot from its last stop (`seedRunners`); at the very end started again, and its box never finishes setting up (`AGENTBOX_DEMO_SETUP`): `project-setup` |

The first three are real public repositories. They have no `.agentbox.yaml` upstream; the files in
`demo.ts` are written for the demo, and a local git server serves them in place of github.com with
fixed commits, so screenshots don't change between runs. Greenhouse is made up and never cloned.
The server runs with `AGENTBOX_RUNNER=demo`: containers are made up (`FakeDocker`), with stable
CPU and memory figures, so no Docker is needed. Each running demo box gets an `agentboxd` inside
the server process with the fake ACP agent, so sessions, questions and chats are real; the
script sends a few prompts (`seedAgents`). Jourfold's `jourfold` session has finished one turn.
Their port lists and previews come from `DEMO_PORTS` and `demoAppHtml` in `demo.ts`
(rendered to PNGs by the script, `AGENTBOX_DEMO_PREVIEWS`). API tokens and a webhook are seeded
by `seedAccess`. A made-up GitHub (`demoGithub`, `AGENTBOX_DEMO_GITHUB`) has the app on two organisations,
repositories with and without `.agentbox.yaml`, and a user for co-authors (`seedGit`). Agent plugins come from a demo marketplace (`mosaicast/agent-plugins`) and npm; Jourfold has a desktop with RustDesk, and an in-memory RustDesk API server holds the address book (`seedPlugins`). The demo has a second runner, Laptop (8 cores, 32 GB, a GPU), with made-up containers; it joins and connects like a real one. Two devices get notifications (`seedDevices`): a
phone with some events and a Mac without text; their endpoints are on `.invalid`, so nothing is
sent anywhere.
"What's new" shows as after an update from 0.3.1 (`AGENTBOX_DEMO_SEEN`) and is marked seen right
after its screenshot; a newer release (1.0.0, `AGENTBOX_DEMO_LATEST_RELEASE`) appears only for the
last screenshots.

## When to update

Every PR checks whether it changes anything shown here. If it does, the PR updates the affected
files in this folder, and the README or docs keep pointing at the same names.
