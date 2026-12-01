# Brand and look

## Name

**agentbox**, always lower case, one word. The wordmark sets "agent" in the ink colour and "box"
in the accent colour, followed by a blinking underscore cursor in the secondary colour (static when
the user prefers reduced motion).

Role names stay plain so docs, logs and error messages read without a glossary:

| Role | Name | Not |
|---|---|---|
| central server | `server` | – |
| web UI only | `ui` | – |
| machine that runs boxes | `runner` | "agent" (that word belongs to Claude, Codex & co.) |
| command line client | `cli` / `agentbox` | – |
| dev environment of one project | `box` | – |

The style lives in the UI, not in the names.

## Logo

An isometric cube outline in the accent colour, with a copy of its silhouette offset down-left in
the secondary colour – a light chromatic "glitch". Stroke-only, so it works at 16 px and on light
and dark backgrounds. Never filled, never with a gradient.

## Style: cyberpunk, light

The UI should remind of cyberpunk without copying any game or film:

- **Colour is an accent, not a surface.** Large areas stay calm (graphite in dark, paper grey in
  light). The accent marks what matters: primary actions, progress, the active navigation item,
  focus, card corners.
- **Shapes:** buttons with chamfered corners; cards with thin borders and two HUD corner brackets
  (top left in the accent, bottom right in the secondary colour); small radii (2–3 px) everywhere
  else.
- **Type:** Chakra Petch for headings, navigation, tabs, buttons and labels (labels in upper case
  with wide tracking); Inter for body text; JetBrains Mono for code, IDs and status tags.
- **Details:** a faint grid on the page background; small `// kicker` labels; status shown as mono
  tags in upper case; terminal panes with a slightly tinted phosphor text; a soft glow on primary
  actions in dark themes only.
- **Not:** full-yellow panels with red text, scanline overlays, glitch animations on content,
  gradient washes, emoji.

## Themes

Every accent comes in a dark and a light theme. The user picks theme and accent in
Settings › General › Appearance; the choice is stored per browser. Default: **Signal, dark**.

| Accent | Accent / secondary | Character |
|---|---|---|
| **Signal** (default) | yellow / violet | warm graphite, warnings move to orange so they don't clash with the accent |
| **Neon** | cyan / magenta | blue-black, the classic neon look |
| **Acid** | lime / electric blue | green-black; "running" turns teal so it doesn't clash with the accent |
| **Ultraviolet** | violet / aqua | ink-violet, the calmest of the four |

Rules for every theme:

- Text reaches at least 4.5:1 contrast against its background (3:1 for text 24 px and larger).
- In light themes a bright accent is only used as a fill, with dark text on it; text and links in
  the accent colour use a darker shade of it.
- Status colours (running, warning, error, needs you) must stay distinguishable from the accent
  and from each other, also by lightness, not only by hue.
- Colours are design tokens (CSS variables such as `--accent`, `--hot`, `--ok`, `--warn`, `--bad`);
  components never hard-code a colour.
