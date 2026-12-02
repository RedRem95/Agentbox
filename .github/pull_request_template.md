<!-- What does this change and why? -->

- [ ] Designed for the web UI first; the CLI does not limit the feature (see docs/PRINCIPLES.md)
- [ ] UI changed: before/after screenshots are in this PR description (desktop, and phone where it
      differs)
- [ ] Checked whether `docs/screenshots/` needs updating – and updated it if so
- [ ] Tests pass (`bun run lint && bun run typecheck && bun test`; MVP: `cd cli && uv run --with pytest pytest`)
- [ ] CHANGELOG.md updated under "Unreleased" (if user-facing)
