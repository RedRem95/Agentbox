import { parse, stringify } from "yaml";
import { z } from "zod";
import { vscodeEngineSchema } from "./agents.ts";
import type { Helper } from "./boxes.ts";
import { branchSchema, type Project, repoUrlSchema, toolchainSchema } from "./schemas.ts";
import { formatMemory } from "./units.ts";

/**
 * The "project as code" format: a project export, and the `.agentbox.yaml` a repository can carry
 * for the quickstart. Top-level `base_branch`, `setup`, `toolchains` and `in_tasks` describe the
 * repository the file lives in; `repos` lists the others. An export lists every repository under
 * `repos`.
 */
const memorySchema = z.union([z.string(), z.number()]);

const fileRepoSchema = z.object({
  url: repoUrlSchema,
  name: z.string().optional(),
  base_branch: branchSchema.optional(),
  setup: z.string().max(2000).optional(),
  toolchains: z.array(toolchainSchema).optional(),
  in_tasks: z.boolean().optional(),
});

export const agentboxFileSchema = z.looseObject({
  version: z.literal(1, "version must be 1"),
  project: z
    .object({ name: z.string().max(80).optional(), description: z.string().max(500).optional() })
    .optional(),
  repos: z.array(fileRepoSchema).max(30).optional(),
  base_branch: branchSchema.optional(),
  setup: z.string().max(2000).optional(),
  toolchains: z.array(toolchainSchema).optional(),
  in_tasks: z.boolean().optional(),
  box: z
    .object({ cpus: z.number().positive().optional(), memory: memorySchema.optional() })
    .optional(),
  helpers: z
    .record(
      z.string(),
      z.looseObject({
        plugin: z.string(),
        shared: z.boolean().optional(),
        cpus: z.number().positive().optional(),
        memory: memorySchema.optional(),
        env: z.record(z.string(), z.string()).optional(),
      }),
    )
    .optional(),
  agents: z
    .record(
      z.string(),
      z.looseObject({
        enabled: z.boolean().optional(),
        /** Where the agent starts: /src, each repository, or both. */
        start: z.enum(["root", "each-repo", "both"]).optional(),
        resume: z.boolean().optional(),
        prefix: z.string().optional(),
        suffix: z.string().optional(),
        /** A model ID the agent offers; null: the agent's own default. */
        model: z.string().nullable().optional(),
      }),
    )
    .optional(),
  browser: z.boolean().optional(),
  /** Project instructions: a path in this repository, or the text itself. */
  instructions: z.string().max(50_000).optional(),
  files: z
    .array(
      z.looseObject({
        path: z.string(),
        /** A file in this repository. */
        from: z.string().optional(),
        content: z.string().optional(),
        secret: z.string().optional(),
      }),
    )
    .optional(),
  secrets: z
    .array(
      z.looseObject({
        name: z.string(),
        description: z.string().optional(),
        env: z.string().optional(),
      }),
    )
    .optional(),
  desktop: z
    .object({
      enabled: z.boolean().optional(),
      rustdesk: z.boolean().optional(),
      resolution: z.string().optional(),
    })
    .optional(),
  vscode: z
    .object({
      browser: z.boolean().optional(),
      engine: vscodeEngineSchema.optional(),
      remote: z.boolean().optional(),
    })
    .optional(),
  tasks: z.record(z.string(), z.unknown()).optional(),
});
export type AgentboxFile = z.infer<typeof agentboxFileSchema>;

const KNOWN_KEYS = new Set(Object.keys(agentboxFileSchema.shape));

export class AgentboxFileError extends Error {}

export interface ParsedAgentboxFile {
  file: AgentboxFile;
  warnings: string[];
}

/** Parses and validates the YAML text. Throws AgentboxFileError with a readable message. */
export function parseAgentboxFile(text: string): ParsedAgentboxFile {
  let raw: unknown;
  try {
    raw = parse(text, { maxAliasCount: 50 });
  } catch (e) {
    throw new AgentboxFileError(`Not valid YAML: ${(e as Error).message.split("\n")[0]}`);
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AgentboxFileError("The file must be a YAML mapping (key: value).");
  }
  const result = agentboxFileSchema.safeParse(raw);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new AgentboxFileError(`${where}${issue?.message ?? "invalid file"}`);
  }
  const warnings = Object.keys(raw)
    .filter((k) => !KNOWN_KEYS.has(k))
    .map((k) => `Unknown key "${k}" ignored.`);
  return { file: result.data, warnings };
}

/** Project → export document. Installation-specific values (ID, timestamps, source) are left out. */
export function projectToFile(project: Project, helpers: Helper[] = []): AgentboxFile {
  return {
    version: 1,
    project: {
      name: project.name,
      ...(project.description ? { description: project.description } : {}),
    },
    repos: project.repos.map((r) => ({
      url: r.url,
      name: r.name,
      base_branch: r.baseBranch,
      ...(r.setup ? { setup: r.setup } : {}),
      ...(r.toolchains.length ? { toolchains: r.toolchains } : {}),
      ...(r.inTasks ? {} : { in_tasks: false }),
    })),
    box: { cpus: project.box.cpus, memory: formatMemory(project.box.memoryGb) },
    ...(helpers.length
      ? {
          helpers: Object.fromEntries(
            helpers.map((h) => [
              h.name,
              {
                plugin: h.plugin,
                ...(h.shared ? { shared: true } : {}),
                cpus: h.cpus,
                memory: formatMemory(h.memoryGb),
                ...(Object.keys(h.env).length ? { env: h.env } : {}),
              },
            ]),
          ),
        }
      : {}),
    ...(Object.keys(project.agents).length ? { agents: project.agents } : {}),
    ...(project.browser !== null ? { browser: project.browser } : {}),
    ...(project.instructions ? { instructions: project.instructions } : {}),
    ...(project.files.length
      ? {
          files: project.files.map((f) =>
            f.secret ? { path: f.path, secret: f.secret } : { path: f.path, content: f.content },
          ),
        }
      : {}),
    ...(project.secrets.length
      ? {
          secrets: project.secrets.map((x) => ({
            name: x.name,
            ...(x.description ? { description: x.description } : {}),
            ...(x.env ? { env: x.env } : {}),
          })),
        }
      : {}),
    ...(project.desktop.enabled ? { desktop: project.desktop } : {}),
    ...(project.vscode.remote || project.vscode.browser ? { vscode: project.vscode } : {}),
  };
}

/** A value of `instructions` that names a file in the repository rather than being the text. */
export function isInstructionsPath(value: string): boolean {
  return /^[\w./-]+\.(md|txt|markdown)$/i.test(value.trim()) && !value.includes("\n");
}

export interface PendingSection {
  section: string;
  items: string[];
}

/** Sections of the file this version of agentbox keeps with the project but does not apply yet. */
export function pendingSections(file: AgentboxFile): PendingSection[] {
  const kept: PendingSection[] = [];
  if (file.tasks) {
    kept.push({
      section: "Tasks",
      items: Object.entries(file.tasks).map(([k, v]) => `${k}: ${String(v)}`),
    });
  }
  return kept;
}

export function stringifyAgentboxFile(file: AgentboxFile): string {
  return `# agentbox project – import it in the web UI or commit it as .agentbox.yaml\n${stringify(file, { lineWidth: 100 })}`;
}
