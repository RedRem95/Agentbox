import { parse, stringify } from "yaml";
import { z } from "zod";
import { parseMemoryGb } from "./units.ts";

/**
 * Helper plugins: a definition that wraps any container image and says what the agents get from
 * it (docs/CONCEPTS.md › Helpers and helper plugins). Written as YAML; builtin ones ship with
 * agentbox, users add their own or override a builtin one by saving a copy under the same name.
 */

export const pluginNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "Use 1–40 lower-case letters, digits or dashes");

/** Helper instance names are also part of container names. */
export const helperNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,29}$/, "Use 1–30 lower-case letters, digits or dashes");

const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Not a valid variable name");
const memorySchema = z.union([z.string(), z.number()]);
const commandSchema = z.union([z.string(), z.array(z.string())]);

/**
 * A space of its own on a helper, set up and torn down by agentbox: per project on a shared
 * helper (a role and a database each), per task on any helper (a database per task). `attach`
 * and `detach` are shell commands run in the helper's container; both must be idempotent.
 */
export const helperSpaceSchema = z.object({
  /** Generated once per project (`{project_secret.<name>}`). */
  secrets: z.record(envName, z.literal("generate")).default({}),
  attach: z.string().min(1).max(4000),
  detach: z.string().min(1).max(4000),
  /** Environment for the box (per project) or the task's session (per task). */
  env: z.record(envName, z.string()).default({}),
  /** Replaces the plugin's agent_info while the space is used. */
  agent_info: z.string().max(4000).optional(),
});
export type HelperSpace = z.infer<typeof helperSpaceSchema>;

/** Devices a plugin may ask for. Anything else is refused. */
export const ALLOWED_DEVICES = ["/dev/kvm", "/dev/dri"] as const;

export const helperPluginSchema = z.object({
  name: pluginNameSchema,
  description: z.string().max(300).default(""),
  /** Can one container serve several projects (with leases)? */
  shareable: z.boolean().default(false),
  /** What the host needs: KVM for emulators, a GPU. */
  requires: z.array(z.enum(["kvm", "gpu"])).default([]),
  defaults: z
    .object({ cpus: z.number().positive().max(64).optional(), memory: memorySchema.optional() })
    .default({}),
  /** Values agentbox generates once per instance: `{secret.<name>}` in templates. */
  secrets: z.record(envName, z.literal("generate")).default({}),
  service: z.object({
    image: z.string().min(1).max(300),
    command: commandSchema.optional(),
    entrypoint: commandSchema.optional(),
    environment: z.record(envName, z.union([z.string(), z.number(), z.boolean()])).default({}),
    user: z.string().max(50).optional(),
    devices: z.array(z.enum(ALLOWED_DEVICES)).default([]),
    shm_size: memorySchema.optional(),
  }),
  /** Named data volumes: key → path in the container. Survive restarts and recreation. */
  volumes: z.record(z.string().regex(/^[a-z0-9-]{1,30}$/), z.string().startsWith("/")).default({}),
  capabilities: z
    .object({
      /** Environment variables set in the box. */
      env: z.record(envName, z.string()).default({}),
      /** MCP server for the agents: a URL the helper serves, or a command run in the box. */
      mcp: z
        .object({
          name: z.string().regex(/^[a-z0-9-]{1,40}$/),
          url: z.string().optional(),
          command: z.array(z.string()).optional(),
          env: z.record(envName, z.string()).optional(),
        })
        .optional(),
      /** Packages installed in the box (apt). */
      box_packages: z.array(z.string().regex(/^[a-z0-9][a-z0-9+.-]*$/)).default([]),
      /** adb port: the box keeps `adb connect <host>:<port>` alive. */
      adb: z.number().int().positive().optional(),
      /**
       * A space per project on a shared helper, so projects can't reach each other's data. Without
       * it, every project using the shared helper gets the same full access.
       */
      per_project: helperSpaceSchema.optional(),
      /** A space per task (e.g. its own database), created when the task starts, dropped after. */
      per_task: z
        .union([
          helperSpaceSchema,
          // the format before milestone 4 (`{ database: "task_{task}" }`): accepted, not used
          z.record(z.string(), z.string()).transform(() => undefined),
        ])
        .optional(),
      /** Whether its data moves with a box to another machine. Used from milestone 6 on. */
      sync: z.boolean().default(false),
      /** Agents may read its logs and restart it. */
      agent_control: z.boolean().default(false),
    })
    .default({ env: {}, box_packages: [], sync: false, agent_control: false }),
  /** What the agents are told about it. */
  agent_info: z.string().max(4000).default(""),
});
export type HelperPlugin = z.infer<typeof helperPluginSchema>;

export class HelperPluginError extends Error {}

export function parseHelperPlugin(text: string): HelperPlugin {
  let raw: unknown;
  try {
    raw = parse(text, { maxAliasCount: 50 });
  } catch (e) {
    throw new HelperPluginError(`Not valid YAML: ${(e as Error).message.split("\n")[0]}`);
  }
  const r = helperPluginSchema.safeParse(raw);
  if (!r.success) {
    const issue = r.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new HelperPluginError(`${where}${issue?.message ?? "invalid plugin"}`);
  }
  const mem = r.data.defaults.memory;
  if (mem !== undefined && parseMemoryGb(mem) === null) {
    throw new HelperPluginError(`defaults.memory: "${mem}" is not a size like 512m or 2g`);
  }
  return r.data;
}

export function stringifyHelperPlugin(p: HelperPlugin): string {
  return stringify(p, { lineWidth: 100 });
}

/** Default limits of a plugin, as numbers. */
export function pluginDefaults(p: HelperPlugin): { cpus: number; memoryGb: number } {
  return {
    cpus: p.defaults.cpus ?? 1,
    memoryGb: (p.defaults.memory !== undefined ? parseMemoryGb(p.defaults.memory) : null) ?? 1,
  };
}

export interface TemplateValues {
  host: string;
  project: string;
  instance: string;
  cpus: number;
  secrets: Record<string, string>;
  env?: Record<string, string>;
  kvmGid?: number | null;
  /** per_project and per_task: the project's own secrets on the helper. */
  projectSecrets?: Record<string, string>;
  /** per_task: the task's ID. */
  task?: string;
}

/**
 * Fills `{host}`, `{project}`, `{instance}`, `{cpus}` (rounded up), `{kvm_gid}`, `{task}`,
 * `{secret.<name>}`, `{project_secret.<name>}` and `{env.<NAME>}`. Unknown placeholders stay as
 * they are.
 */
export function fillTemplate(text: string, v: TemplateValues): string {
  return text.replace(
    /\{([a-z_]+)(?:\.([A-Za-z0-9_]+))?\}/g,
    (whole, key: string, sub?: string) => {
      switch (key) {
        case "host":
          return v.host;
        case "project":
          return v.project;
        case "instance":
          return v.instance;
        case "cpus":
          return String(Math.max(1, Math.ceil(v.cpus)));
        case "kvm_gid":
          return v.kvmGid == null ? "" : String(v.kvmGid);
        case "secret":
          return sub && sub in v.secrets ? (v.secrets[sub] as string) : whole;
        case "project_secret":
          return sub && v.projectSecrets && sub in v.projectSecrets
            ? (v.projectSecrets[sub] as string)
            : whole;
        case "task":
          return v.task ?? whole;
        case "env":
          return sub && v.env && sub in v.env ? (v.env[sub] as string) : whole;
        default:
          return whole;
      }
    },
  );
}
