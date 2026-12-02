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
      /** Per-task resources, e.g. `{ database: "task_{task}" }`. Used from milestone 4 on. */
      per_task: z.record(z.string(), z.string()).optional(),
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
}

/**
 * Fills `{host}`, `{project}`, `{instance}`, `{cpus}` (rounded up), `{kvm_gid}`,
 * `{secret.<name>}` and `{env.<NAME>}`. Unknown placeholders stay as they are.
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
        case "env":
          return sub && v.env && sub in v.env ? (v.env[sub] as string) : whole;
        default:
          return whole;
      }
    },
  );
}
