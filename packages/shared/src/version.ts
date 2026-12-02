/// <reference path="./text-modules.d.ts" />
// The version lives only in cli/agentbox_cli/__init__.py (see AGENTS.md); Bun inlines the file.
import initPy from "../../../cli/agentbox_cli/__init__.py" with { type: "text" };

export const VERSION = /__version__\s*=\s*"([^"]+)"/.exec(initPy)?.[1] ?? "0.0.0";
