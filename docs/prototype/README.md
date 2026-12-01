# Prototype

`control-panel.dc.html` is the clickable prototype of the web UI: projects with all their tabs,
sessions with chat, question cards and terminal, tasks, monitor, settings, tokens, agent and helper
plugins, and the four accents in dark and light. It is the reference for
[CONCEPTS.md](../CONCEPTS.md) and for the look in [BRAND.md](../BRAND.md); the real web UI in
`packages/ui` takes its markup, tokens and demo data from it.

It is an export of a design tool and needs that tool's runtime (`support.js`) to be clickable; read
it as the source of markup, CSS and demo data. Polish (borders, corner details, motion) is left to
the real implementation.
