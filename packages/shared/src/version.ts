// The version lives only in the root package.json (see AGENTS.md); Bun inlines it.
import pkg from "../../../package.json" with { type: "json" };

export const VERSION: string = pkg.version;
