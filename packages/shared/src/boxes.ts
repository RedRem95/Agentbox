import { z } from "zod";
import { vscodeStateSchema } from "./agents.ts";
import { helperNameSchema, pluginNameSchema } from "./helper-plugin.ts";

/** A helper of a project: an instance of a helper plugin. */
export const helperSchema = z
  .object({
    name: helperNameSchema,
    plugin: pluginNameSchema,
    /** One container for all projects that use a helper of this name. */
    shared: z.boolean(),
    cpus: z.number(),
    memoryGb: z.number(),
    /** Extra environment for the helper container (overrides the plugin's). */
    env: z.record(z.string(), z.string()),
    /** Container name, also its host name for the box. */
    container: z.string(),
    /** Other projects using the same shared helper. */
    sharedWith: z.array(z.string()),
    /**
     * Shared: "own" when each project gets a space of its own (the plugin's per_project), "full"
     * when every project using it has full access to all of its data. null for exclusive ones.
     */
    isolation: z.enum(["own", "full"]).nullable(),
  })
  .meta({ id: "Helper" });
export type Helper = z.infer<typeof helperSchema>;

const envRecord = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Not a valid variable name"),
  z.string().max(2000),
);

export const helperInputSchema = z.object({
  name: helperNameSchema,
  plugin: pluginNameSchema,
  shared: z.boolean().optional(),
  cpus: z.number().min(0.25).max(64).optional(),
  memoryGb: z.number().min(0.125).max(512).optional(),
  env: envRecord.optional(),
});
export type HelperInput = z.infer<typeof helperInputSchema>;

export const helperPatchSchema = helperInputSchema.pick({ cpus: true, memoryGb: true, env: true });
export type HelperPatch = z.infer<typeof helperPatchSchema>;

export const pluginSourceSchema = z.enum(["builtin", "yours", "override"]);
export type PluginSource = z.infer<typeof pluginSourceSchema>;

export const pluginInfoSchema = z
  .object({
    name: pluginNameSchema,
    description: z.string(),
    /** builtin, yours (no builtin of that name) or override (your copy of a builtin one). */
    source: pluginSourceSchema,
    /** Counts up with every saved change. Helpers created from an older revision show as pending. */
    revision: z.number().int(),
    image: z.string(),
    shareable: z.boolean(),
    requires: z.array(z.string()),
    agentControl: z.boolean(),
    /** False when the host lacks something the plugin requires (e.g. KVM). */
    available: z.boolean(),
    unavailableReason: z.string().nullable(),
    defaults: z.object({ cpus: z.number(), memoryGb: z.number() }),
    yaml: z.string(),
    /** Projects with a helper from this plugin. */
    usedBy: z.array(z.string()),
  })
  .meta({ id: "HelperPluginInfo" });
export type PluginInfo = z.infer<typeof pluginInfoSchema>;

export const pluginWriteSchema = z.object({ yaml: z.string().min(1).max(100_000) });

export const fromImageSchema = z.object({
  image: z.string().trim().min(1).max(300),
  name: pluginNameSchema.optional(),
});

export const leaseSchema = z
  .object({
    id: z.number().int(),
    /** Container the lease is for. */
    container: z.string(),
    helper: z.string(),
    holder: z.string(),
    purpose: z.string(),
    project: z.string().nullable(),
    acquiredAt: z.string(),
    expiresAt: z.string(),
  })
  .meta({ id: "Lease" });
export type Lease = z.infer<typeof leaseSchema>;

export const leaseRequestSchema = z.object({
  helper: helperNameSchema,
  holder: z.string().trim().min(1).max(100),
  purpose: z.string().trim().max(200).default(""),
  minutes: z
    .number()
    .int()
    .min(1)
    .max(24 * 60)
    .default(30),
});

export const containerStatusSchema = z.enum([
  "missing",
  "created",
  "starting",
  "running",
  "restarting",
  "paused",
  "exited",
  "dead",
]);
export type ContainerStatus = z.infer<typeof containerStatusSchema>;

export const containerInfoSchema = z
  .object({
    name: z.string(),
    kind: z.enum(["box", "helper", "shared-helper"]),
    /** Projects using it (several for a shared helper). */
    projects: z.array(z.string()),
    helper: z.string().nullable(),
    plugin: z.string().nullable(),
    image: z.string(),
    status: containerStatusSchema,
    health: z.string().nullable(),
    startedAt: z.string().nullable(),
    restarts: z.number().int(),
    oomKilled: z.boolean(),
    exitCode: z.number().int().nullable(),
    error: z.string().nullable(),
    /** CPU cores in use right now. */
    cpu: z.number().nullable(),
    memoryGb: z.number().nullable(),
    limits: z.object({ cpus: z.number(), memoryGb: z.number() }),
    /** The saved configuration differs from the running container: needs a recreate. */
    pending: z.boolean(),
    agentControl: z.boolean(),
    lease: leaseSchema.nullable(),
    /** The runner it is on. */
    runner: z.string(),
  })
  .meta({ id: "ContainerInfo" });
export type ContainerInfo = z.infer<typeof containerInfoSchema>;

export const boxStateSchema = z.enum(["stopped", "starting", "running", "stopping", "error"]);

export const setupStepStateSchema = z.enum(["pending", "running", "done", "failed"]);
export type SetupStepState = z.infer<typeof setupStepStateSchema>;

/** One step of setting up a box: installing a toolchain, cloning a repository, an agent, … */
export const setupStepSchema = z
  .object({
    label: z.string(),
    state: setupStepStateSchema,
    /** Why it failed, when known (the box's own steps: see its log). */
    detail: z.string().nullable().default(null),
  })
  .meta({ id: "SetupStep" });
export type SetupStep = z.infer<typeof setupStepSchema>;

/**
 * Reads the steps the box's entrypoint prints in its health check (one JSON line
 * `{"steps":[{"label":…,"state":…}]}`); anything else (older box images) gives none.
 */
export function parseSetupSteps(output: string | null | undefined): SetupStep[] {
  if (!output) return [];
  for (const line of output.split("\n")) {
    if (!line.trimStart().startsWith("{")) continue;
    try {
      const steps = z.object({ steps: z.array(setupStepSchema) }).safeParse(JSON.parse(line));
      if (steps.success) return steps.data.steps;
    } catch {
      // not JSON
    }
  }
  return [];
}
export type BoxState = z.infer<typeof boxStateSchema>;

export const boxStatusSchema = z
  .object({
    project: z.string(),
    desired: z.enum(["stopped", "running"]),
    state: boxStateSchema,
    /** What is happening or what went wrong, in one line. */
    detail: z.string().nullable(),
    /** Areas with saved changes the running box does not use yet. */
    pending: z.array(z.string()),
    sshPort: z.number().int().nullable(),
    /** The runner the box is on (or will start on), with its name. */
    runner: z.object({ id: z.string(), name: z.string() }).nullable(),
    /**
     * How people reach that machine for SSH, RustDesk and app ports; null: the server's own
     * machine (the web UI uses the address it was opened with).
     */
    host: z.string().nullable(),
    /**
     * Setting the box up, in order: the box's own steps (toolchains, repositories, desktop), then
     * agentboxd's (agents, browser, plugins). Empty when everything is done; failed steps stay
     * until the box starts again.
     */
    setup: z.array(setupStepSchema),
    /** The browser VS Code: null when it is off or the box is not connected. */
    vscode: vscodeStateSchema.nullable(),
    containers: z.array(containerInfoSchema),
  })
  .meta({ id: "BoxStatus" });
export type BoxStatus = z.infer<typeof boxStatusSchema>;

export const checkSchema = z.object({
  label: z.string(),
  detail: z.string(),
  level: z.enum(["ok", "warn", "error", "off"]),
});
export type Check = z.infer<typeof checkSchema>;

export const monitorSchema = z
  .object({
    host: z.object({
      name: z.string(),
      cpus: z.number(),
      memoryGb: z.number(),
      cpuUsed: z.number(),
      memoryUsedGb: z.number(),
      cpuAllocated: z.number(),
      memoryAllocatedGb: z.number(),
      disk: z
        .object({ imagesGb: z.number(), volumesGb: z.number(), buildCacheGb: z.number() })
        .nullable(),
    }),
    docker: z.object({ ok: z.boolean(), version: z.string().nullable() }),
    /** The runner whose host, Docker and checks these are. */
    runner: z.object({ id: z.string(), name: z.string() }),
    runners: z.array(z.object({ id: z.string(), name: z.string(), online: z.boolean() })),
    checks: z.array(checkSchema),
    containers: z.array(containerInfoSchema),
    leases: z.array(leaseSchema),
  })
  .meta({ id: "Monitor" });
export type Monitor = z.infer<typeof monitorSchema>;

export const sshKeysSchema = z.object({
  /** authorized_keys lines for SSH into every box. */
  keys: z.string().max(20_000),
});

/** The `.agentbox.yaml` a project follows (docs/CONCEPTS.md › Following the file). */
export const followSchema = z
  .object({
    /** Repository of the project whose file is followed; null: following is off. */
    repoId: z.number().int().nullable(),
    repoName: z.string().nullable(),
    branch: z.string().nullable(),
    /** Commit of the file the project is up to date with. */
    commit: z.string().nullable(),
    checkedAt: z.string().nullable(),
    error: z.string().nullable(),
    /** A newer file that differs: its suggestions wait in /suggestions. */
    incoming: z.object({ commit: z.string(), readAt: z.string() }).nullable(),
    /** Not following, but a repository of the project has a file now. */
    offer: z.object({ repoId: z.number().int(), repoName: z.string() }).nullable(),
  })
  .meta({ id: "Follow" });
export type Follow = z.infer<typeof followSchema>;

export const followSetSchema = z.object({
  repoId: z.number().int().nullable(),
  /** Remote branch; default: the repository's base branch. */
  branch: z.string().trim().min(1).max(200).optional(),
});

export const suggestionItemSchema = z.object({
  label: z.string(),
  /** The project's value now. */
  current: z.string().nullable(),
  /** The file's new value. */
  next: z.string().nullable(),
  conflict: z.boolean(),
});

export const suggestionSectionSchema = z.object({
  key: z.enum(["box", "repos", "helpers", "agents"]),
  title: z.string(),
  conflict: z.boolean(),
  items: z.array(suggestionItemSchema),
});
export type SuggestionSection = z.infer<typeof suggestionSectionSchema>;

export const suggestionsSchema = z
  .object({
    commit: z.string(),
    readAt: z.string(),
    sections: z.array(suggestionSectionSchema),
    /** Sections not applied yet (agents, …) that changed: saved with the project. */
    kept: z.array(z.string()),
  })
  .meta({ id: "Suggestions" });
export type Suggestions = z.infer<typeof suggestionsSchema>;

export const applySuggestionsSchema = z.object({
  /** Sections to take from the file. The others keep the project's values. */
  sections: z.array(z.enum(["box", "repos", "helpers", "agents"])),
});

// ---------------------------------------------------------------- app ports and previews

export const portOriginSchema = z.enum(["agent", "terminal", "other"]);
export type PortOrigin = z.infer<typeof portOriginSchema>;

/** A TCP port something listens on in the box. */
export const listeningPortSchema = z
  .object({
    port: z.number().int(),
    address: z.string(),
    pid: z.number().int().nullable(),
    command: z.string().nullable(),
    cwd: z.string().nullable(),
    /** Started by an agent session, from a terminal you opened, or something else. */
    origin: portOriginSchema,
    /** The agent session it belongs to (its name), when started by an agent. */
    session: z.string().nullable(),
    /** Answers HTTP. */
    http: z.boolean(),
    /** What an agent said it is (announce_port). */
    label: z.string().nullable(),
  })
  .meta({ id: "ListeningPort" });
export type ListeningPort = z.infer<typeof listeningPortSchema>;

export const projectPortsSchema = z
  .object({
    /** Host ports published for this box, the same number inside and outside. */
    published: z.array(z.number().int()),
    /** What listens in the box right now (empty while it is not running). */
    listening: z.array(listeningPortSchema),
    running: z.boolean(),
    /** How many ports the box gets, and whether that is the project's own setting. */
    count: z.number().int(),
    countIsDefault: z.boolean(),
    /** Saved count or range differs from what the running box has: recreate to apply. */
    pending: z.boolean(),
  })
  .meta({ id: "ProjectPorts" });
export type ProjectPorts = z.infer<typeof projectPortsSchema>;

export const appPortSettingsSchema = z
  .object({
    /** Ports per box unless a project says otherwise. */
    count: z.number().int().min(0).max(20),
  })
  .meta({ id: "AppPortSettings" });
export type AppPortSettings = z.infer<typeof appPortSettingsSchema>;

export const appPortSettingsInfoSchema = appPortSettingsSchema
  .extend({ range: z.string(), bind: z.string() })
  .meta({ id: "AppPortSettingsInfo" });
export type AppPortSettingsInfo = z.infer<typeof appPortSettingsInfoSchema>;

export const portAnnounceSchema = z.object({
  port: z.number().int().min(1).max(65535),
  label: z.string().trim().min(1).max(100),
  session: z.string().max(100).nullable().optional(),
});
