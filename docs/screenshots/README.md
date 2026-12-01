# Screenshots

The one place for screenshots of the web UI. The README and the future documentation site use the
files from here, so a picture exists once and is updated once.

## Conventions

- **Name:** `<area>-<view>[-<state>]-<theme>-<device>.png`, all lower case, e.g.
  `projects-list-dark-desktop.png`, `session-chat-question-light-phone.png`.
- **Viewports:** desktop 1440 × 900, phone 390 × 844.
- **Themes:** the default (Signal, dark) always; the light theme where it looks different in a way
  that matters.
- **Content:** the demo data only – no real repository names, tokens, hostnames or personal data.
- **Format:** PNG, no device frames, no annotations baked in (put arrows or notes in the PR text).
- They are taken with Playwright by `bun run screenshots` (`scripts/screenshots.ts`): it starts a
  server on a temporary database, creates the demo projects through the API (their repositories
  come from a local git server, see `scripts/lib/demo.ts`) and regenerates every file here. New
  views get a line in that script. The host's CPU and memory figures come from the machine the
  script runs on.

## When to update

Every PR checks whether it changes anything shown here. If it does, the PR updates the affected
files in this folder, and the README or docs keep pointing at the same names.
