import { z } from "zod";
import { actorSchema } from "./actor.ts";
import {
  agentOverridesSchema,
  desktopSchema,
  fileEntrySchema,
  projectSecretSchema,
  secretDeclSchema,
  vscodeSchema,
} from "./agents.ts";
import { helperInputSchema } from "./boxes.ts";
import { isRepoUrl } from "./repo-url.ts";

/** Project IDs are folder and container names: lower case, digits and dashes. */
export const projectIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "Use 1–40 lower-case letters, digits or dashes");

export const repoUrlSchema = z
  .string()
  .trim()
  .min(1, "Enter a repository URL")
  .max(500)
  .refine(isRepoUrl, "Use an https:// URL or an SSH URL like git@github.com:you/repo.git");

export const repoNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,100}$/, "Use letters, digits, dots, dashes or underscores")
  .refine((n) => n !== "." && n !== ".." && !n.startsWith(".task"), "This folder name is reserved");

export const branchSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^(?!-)(?!.*\.\.)[^\s~^:?*[\\]+$/, "Not a valid branch name");

export const toolchainSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9+._-]*(@[A-Za-z0-9.+_-]+)?$/, "Use a name like python@3.12 or pnpm");

export const repoSchema = z
  .object({
    id: z.number().int(),
    name: repoNameSchema,
    url: repoUrlSchema,
    baseBranch: branchSchema,
    setup: z.string().nullable(),
    toolchains: z.array(toolchainSchema),
    inTasks: z.boolean(),
  })
  .meta({ id: "Repo" });
export type Repo = z.infer<typeof repoSchema>;

export const repoInputSchema = z.object({
  url: repoUrlSchema,
  name: repoNameSchema.optional(),
  baseBranch: branchSchema.optional(),
  setup: z.string().max(2000).nullable().optional(),
  toolchains: z.array(toolchainSchema).max(50).optional(),
  inTasks: z.boolean().optional(),
});
export type RepoInput = z.infer<typeof repoInputSchema>;

export const repoPatchSchema = repoInputSchema.omit({ url: true }).partial();
export type RepoPatch = z.infer<typeof repoPatchSchema>;

export const boxSchema = z.object({
  cpus: z.number().min(0.5).max(256),
  memoryGb: z.number().min(0.5).max(2048),
});
export type BoxResources = z.infer<typeof boxSchema>;

/** Largest `.agentbox.yaml` or export kept with a project. */
export const MAX_FILE_CHARS = 200_000;

/** How a project was created. */
export const projectSourceSchema = z
  .discriminatedUnion("kind", [
    z.object({
      /** Quickstart from a repository URL. */
      kind: z.literal("repo"),
      repo: z.string(),
      /** Commit the file was read at. */
      commit: z.string().nullable(),
      /** `.agentbox.yaml` as read, or null when the project was set up by detection only. */
      file: z.string().max(MAX_FILE_CHARS).nullable(),
      readAt: z.string(),
    }),
    z.object({
      /** Pasted or uploaded YAML: an export or an `.agentbox.yaml`. */
      kind: z.literal("yaml"),
      file: z.string().max(MAX_FILE_CHARS),
      readAt: z.string(),
    }),
    /** An empty project, filled in by hand. */
    z.object({ kind: z.literal("manual") }),
  ])
  .meta({ id: "ProjectSource" });
export type ProjectSource = z.infer<typeof projectSourceSchema>;
export const MANUAL_SOURCE: ProjectSource = { kind: "manual" };

export const projectStatusSchema = z.enum(["stopped", "starting", "running", "stopping", "error"]);
export type ProjectStatus = z.infer<typeof projectStatusSchema>;

export const projectSchema = z
  .object({
    id: projectIdSchema,
    name: z.string().min(1).max(80),
    description: z.string().max(500),
    box: boxSchema,
    repos: z.array(repoSchema),
    status: projectStatusSchema,
    source: projectSourceSchema,
    /** Changes against the agent defaults in Settings › Agents. */
    agents: agentOverridesSchema,
    /** null: the default from Settings › Agents. */
    browser: z.boolean().nullable(),
    instructions: z.string().max(50_000),
    files: z.array(fileEntrySchema),
    secrets: z.array(projectSecretSchema),
    desktop: desktopSchema,
    vscode: vscodeSchema,
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: "Project" });
export type Project = z.infer<typeof projectSchema>;

export const projectCreateSchema = z.object({
  id: projectIdSchema.optional(),
  name: z.string().trim().min(1, "Enter a name").max(80),
  description: z.string().max(500).optional(),
  box: boxSchema.optional(),
  repos: z.array(repoInputSchema).max(30).optional(),
  /** Defaults to `{ kind: "manual" }`. */
  source: projectSourceSchema.optional(),
  helpers: z.array(helperInputSchema).max(30).optional(),
  agents: agentOverridesSchema.optional(),
  browser: z.boolean().nullable().optional(),
  instructions: z.string().max(50_000).optional(),
  files: z.array(fileEntrySchema).max(50).optional(),
  /** Declared secrets; values entered in the form are stored encrypted. */
  secrets: z
    .array(secretDeclSchema.extend({ value: z.string().max(20_000).optional() }))
    .max(50)
    .optional(),
  desktop: desktopSchema.optional(),
  /** Only the fields given change. */
  vscode: vscodeSchema.partial().optional(),
  /** Helper plugins to install first (from the repository's .agentbox/plugins/). Existing ones stay. */
  plugins: z
    .array(z.object({ yaml: z.string().min(1).max(100_000) }))
    .max(20)
    .optional(),
});
export type ProjectCreate = z.infer<typeof projectCreateSchema>;

/**
 * Merges accepted decisions into a project: `box` replaces, `helpers` replace by name or are
 * added, `plugins` are added.
 */
export function applyDecisions(
  project: ProjectCreate,
  apply: Partial<ProjectCreate>[],
): ProjectCreate {
  const out: ProjectCreate = {
    ...project,
    helpers: [...(project.helpers ?? [])],
    plugins: [...(project.plugins ?? [])],
  };
  for (const a of apply) {
    const { helpers, plugins, ...rest } = a;
    Object.assign(out, rest);
    for (const h of helpers ?? []) {
      const i = out.helpers?.findIndex((x) => x.name === h.name) ?? -1;
      if (i >= 0 && out.helpers) out.helpers[i] = h;
      else out.helpers?.push(h);
    }
    out.plugins?.push(...(plugins ?? []));
  }
  if (!out.helpers?.length) delete out.helpers;
  if (!out.plugins?.length) delete out.plugins;
  return out;
}

export const projectPatchSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().max(500).optional(),
  box: boxSchema.optional(),
  instructions: z.string().max(50_000).optional(),
  files: z.array(fileEntrySchema).max(50).optional(),
  desktop: desktopSchema.optional(),
  /** Only the fields given change. */
  vscode: vscodeSchema.partial().optional(),
});
export type ProjectPatch = z.infer<typeof projectPatchSchema>;

export const projectCloneSchema = z.object({
  id: projectIdSchema.optional(),
  name: z.string().trim().min(1).max(80),
});

/** A setting from a repository that widens what the box may do; off until the user ticks it. */
export const decisionSchema = z.object({
  key: z.string(),
  title: z.string(),
  detail: z.string(),
  /** Partial project create payload that is applied when the user accepts. */
  apply: projectCreateSchema.partial(),
});
export type Decision = z.infer<typeof decisionSchema>;

export const draftSchema = z
  .object({
    project: projectCreateSchema,
    source: projectSourceSchema,
    /** How the draft came about. */
    origin: z.enum(["file", "detection", "yaml"]),
    decisions: z.array(decisionSchema),
    /** Sections of the file this version of agentbox keeps with the project but does not apply. */
    kept: z.array(z.object({ section: z.string(), items: z.array(z.string()) })),
    notes: z.array(z.string()),
    /** From a template: what repositories added to the draft start with. */
    repoDefaults: z
      .object({
        toolchains: z.array(toolchainSchema).optional(),
        setup: z.string().optional(),
        baseBranch: branchSchema.optional(),
      })
      .optional(),
  })
  .meta({ id: "Draft" });
export type Draft = z.infer<typeof draftSchema>;

export const draftRequestSchema = z.union([
  z.object({ repoUrl: repoUrlSchema }),
  /** Several repositories as one project (e.g. picked from GitHub). */
  z.object({
    repoUrls: z.array(repoUrlSchema).min(1).max(30),
    name: z.string().trim().max(80).optional(),
    /**
     * Whose `.agentbox.yaml` describes the project: one of the URLs, or null for none (detection
     * only). Default: the first repository's.
     */
    file: repoUrlSchema.nullable().optional(),
  }),
  z.object({ yaml: z.string().min(1).max(MAX_FILE_CHARS) }),
  /** A project template (built-in or saved); repositories are added in the draft. */
  z.object({ template: z.string().min(1).max(80) }),
]);
export type DraftRequest = z.infer<typeof draftRequestSchema>;

export { type Actor, actorSchema } from "./actor.ts";

export const auditEventSchema = z
  .object({
    id: z.number().int(),
    at: z.string(),
    actor: actorSchema,
    action: z.string(),
    target: z.string().nullable(),
    detail: z.record(z.string(), z.unknown()).nullable(),
  })
  .meta({ id: "AuditEvent" });
export type AuditEvent = z.infer<typeof auditEventSchema>;

export const authStateSchema = z.object({
  setupRequired: z.boolean(),
  user: z.object({ name: z.string() }).nullable(),
  version: z.string(),
});
export type AuthState = z.infer<typeof authStateSchema>;

export const credentialsSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(1024),
  /** "cli" returns a token in the body instead of setting a cookie. */
  client: z.enum(["web", "cli"]).optional(),
  label: z.string().max(100).optional(),
});

export const setupSchema = z.object({
  setupCode: z.string().min(1).max(100),
  username: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9._-]{1,64}$/, "Use letters, digits, dots, dashes or underscores"),
  password: z.string().min(12, "Use at least 12 characters").max(1024),
});

export const loginResultSchema = z.object({
  user: z.object({ name: z.string() }),
  token: z.string().optional(),
});

export const hostInfoSchema = z.object({
  name: z.string(),
  cpus: z.number(),
  memoryGb: z.number(),
  platform: z.string(),
  arch: z.string(),
  kvm: z.boolean(),
});
export type HostInfo = z.infer<typeof hostInfoSchema>;

export const metaSchema = z.object({
  version: z.string(),
  /** The release's code name, like "Zealous Zebra". */
  codename: z.string(),
  role: z.enum(["server", "ui"]),
  host: hostInfoSchema,
  /** AGENTBOX_PUBLIC_URL: how browsers and external agents reach the server, if set. */
  publicUrl: z.string().nullable(),
  /** Whether this server serves VS Code in the browser (AGENTBOX_CODE_PORT is not off). */
  vscodeWeb: z.boolean(),
});
export type Meta = z.infer<typeof metaSchema>;

export const apiErrorSchema = z
  .object({
    error: z.object({ code: z.string(), message: z.string() }),
  })
  .meta({ id: "ApiError" });
export type ApiError = z.infer<typeof apiErrorSchema>;
