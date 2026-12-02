# Screenshots

The one place for screenshots of the web UI. The README and the future documentation site use the
files from here, so a picture exists once and is updated once.

## Conventions

- **Name:** `<area>-<view>[-<state>]-<theme>-<device>.png`, all lower case, e.g.
  `projects-list-dark-desktop.png`, `session-chat-question-light-phone.png`.
- **Viewports:** desktop 1440 × 900, phone 390 × 844.
- **Themes:** the default (Signal, dark) always; the light theme where it looks different in a way
  that matters.
- **Content:** the four demo projects below – no tokens, hostnames or personal data.
- **Format:** PNG, no device frames, no annotations baked in (put arrows or notes in the PR text).
- `bun run screenshots` (`scripts/screenshots.ts`) builds the web UI and regenerates all of them
  with Playwright, using a temporary server and the demo projects from `scripts/lib/demo.ts`. Add new views to that
  script. CPU and memory figures are those of the machine it runs on.

## Demo projects

Defined in `scripts/lib/demo.ts`. Each one covers a different case; use them for screenshots, docs
examples and local trials, and extend them when a new feature needs something to show. When you
change one, update this table.

| Project | Created from | Repositories | Agents | Shows |
|---|---|---|---|---|
| Mosaicast | quickstart, `mosaicast/mosaicast-core` | 7: core, plugin SDK, four plugins, edge proxy | `claude`, `start: both` (one in `/src`, one per repo) | many repos, mixed base branches, helper, files, tasks, bigger box |
| Jourfold | quickstart, `travelrepo-org/jourfold` | 2: jourfold, travelrepo | `claude`, `start: root` (one for both) | Android emulators as helpers, bigger box |
| agentbox | quickstart, `RedRem95/Agentbox` | 1 | `claude` and `codex` in `/src` | the simplest case, default box |
| Greenhouse | by hand, one repository at a time | 4: firmware, dashboard, home-assistant, esphome | – | no `.agentbox.yaml`, https/ssh/scp URLs on a self-hosted forge, branches `production` and `dev`, a reference repo kept out of tasks, small box |

The first three are real public repositories. They have no `.agentbox.yaml` upstream; the files in
`demo.ts` are written for the demo, and a local git server serves them in place of github.com with
fixed commits, so screenshots don't change between runs. Greenhouse is made up and never cloned.

## When to update

Every PR checks whether it changes anything shown here. If it does, the PR updates the affected
files in this folder, and the README or docs keep pointing at the same names.
