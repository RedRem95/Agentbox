# Screenshots

The one place for screenshots of the web UI. The README and the future documentation site use the
files from here, so a picture exists once and is updated once.

## Conventions

- **Name:** `<area>-<view>[-<state>]-<theme>-<device>.png`, all lower case, e.g.
  `projects-list-dark-desktop.png`, `session-chat-question-light-phone.png`.
- **Viewports:** desktop 1440 × 900, phone 390 × 844.
- **Themes:** the default (Signal, dark) always; the light theme where it looks different in a way
  that matters.
- **Content:** the demo projects from `scripts/lib/demo.ts` (Mosaicast, Jourfold, agentbox) – no
  tokens, hostnames or personal data.
- **Format:** PNG, no device frames, no annotations baked in (put arrows or notes in the PR text).
- `bun run screenshots` (`scripts/screenshots.ts`) regenerates all of them with Playwright, using
  a temporary server and the demo projects from `scripts/lib/demo.ts`. Add new views to that
  script. CPU and memory figures are those of the machine it runs on.

## When to update

Every PR checks whether it changes anything shown here. If it does, the PR updates the affected
files in this folder, and the README or docs keep pointing at the same names.
