import type { BoxResources } from "./schemas.ts";

/** Box resources a new project gets unless the user (not a repository) asks for more. */
export const DEFAULT_BOX: BoxResources = { cpus: 4, memoryGb: 8 };

export const DEFAULT_BASE_BRANCH = "main";

/** Name of the quickstart file in a repository's root. */
export const QUICKSTART_FILE = ".agentbox.yaml";

/** Project IDs that would clash with routes. */
export const RESERVED_PROJECT_IDS = new Set(["new", "import", "draft", "drafts"]);

export const DEFAULT_PORT = 8420;
