// agentbox's license and the open source packages it ships, written by scripts/licenses.ts.
// Not part of the browser bundle: the web UI asks the server (GET /api/v1/about).
import type { AboutPackage } from "./about.ts";
import data from "./licenses.json" with { type: "json" };

export const LICENSES = data as {
  license: { id: string; text: string };
  packages: AboutPackage[];
  texts: Record<string, string>;
};
