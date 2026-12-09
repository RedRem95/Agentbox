import { parse } from "yaml";
import { z } from "zod";
import { actorSchema } from "./actor.ts";

/**
 * The knowledge net (docs/CONCEPTS.md › Knowledge): vaults of Markdown notes on the server, one git
 * repository each, readable by Obsidian as they are. A project has a vault of its own; global
 * vaults (coding standards, a topic) can be read by several projects. Every vault has two areas:
 * `notebook/` agents write freely, `knowledge/` they only change through proposals a person
 * approves. Who reads and writes which vault is set per vault, project and agent.
 */

export const KNOWLEDGE_AREAS = ["notebook", "knowledge"] as const;
export type KnowledgeArea = (typeof KNOWLEDGE_AREAS)[number];

/** What an agent may do in a vault, from least to most. */
export const KNOWLEDGE_LEVELS = ["none", "read", "notebook", "propose"] as const;
export const knowledgeLevelSchema = z.enum(KNOWLEDGE_LEVELS);
export type KnowledgeLevel = z.infer<typeof knowledgeLevelSchema>;

export const KNOWLEDGE_LEVEL_LABELS: Record<KnowledgeLevel, string> = {
  none: "No access",
  read: "Read",
  notebook: "Read, notebook",
  propose: "Read, notebook, propose",
};

export const atLeast = (have: KnowledgeLevel, need: KnowledgeLevel) =>
  KNOWLEDGE_LEVELS.indexOf(have) >= KNOWLEDGE_LEVELS.indexOf(need);

export const vaultIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{1,39}$/, "Lower-case letters, digits and dashes, 2 to 40");

/** A note's path in its vault: `notebook/…` or `knowledge/…`, ending in `.md`. */
export const notePathSchema = z
  .string()
  .max(300)
  .refine((p) => notePathProblem(p) === null, { error: (i) => notePathProblem(String(i.input)) });

export function notePathProblem(path: string): string | null {
  const parts = path.split("/");
  if (!KNOWLEDGE_AREAS.includes(parts[0] as KnowledgeArea) || parts.length < 2) {
    return "A note lives in notebook/ or knowledge/";
  }
  if (!path.endsWith(".md")) return "A note is a .md file";
  if (parts.length > 8) return "At most six folders deep";
  for (const p of parts.slice(1)) {
    if (!p || p.startsWith(".") || !/^[\p{L}\p{N} ._(),'&+-]+$/u.test(p) || p.length > 100) {
      return `"${p}" can't be part of a note path`;
    }
  }
  return null;
}

export const knowledgeVaultSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    /** project: the vault of one project; global: for any project the rules let in. */
    kind: z.enum(["project", "global"]),
    project: z.string().nullable(),
    /** Agents' proposals for knowledge/ apply without asking. */
    autoApprove: z.boolean(),
    notes: z.number().int(),
    /** Proposals waiting for a decision. */
    openProposals: z.number().int(),
    createdAt: z.string(),
  })
  .meta({ id: "KnowledgeVault" });
export type KnowledgeVault = z.infer<typeof knowledgeVaultSchema>;

export const knowledgeVaultCreateSchema = z
  .object({
    id: vaultIdSchema,
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(500).default(""),
  })
  .meta({ id: "KnowledgeVaultCreate" });

export const knowledgeVaultPatchSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().trim().max(500).optional(),
    autoApprove: z.boolean().optional(),
  })
  .meta({ id: "KnowledgeVaultPatch" });

/** A vault as one project's agents see it. */
export const projectVaultSchema = knowledgeVaultSchema
  .extend({ level: knowledgeLevelSchema })
  .meta({ id: "ProjectVault" });
export type ProjectVault = z.infer<typeof projectVaultSchema>;

export const noteSummarySchema = z
  .object({
    vault: z.string(),
    path: z.string(),
    title: z.string(),
    tags: z.array(z.string()),
    /** In every agent's instructions (frontmatter `always: true`, knowledge/ only). */
    always: z.boolean(),
    updatedAt: z.string(),
    updatedBy: z.string(),
  })
  .meta({ id: "NoteSummary" });
export type NoteSummary = z.infer<typeof noteSummarySchema>;

export const noteSchema = noteSummarySchema
  .extend({
    content: z.string(),
    /** Changes only apply to this version (sha1 of the content). */
    hash: z.string(),
    /** Notes it links to with [[…]]: resolved paths, or the raw target when there is no such note. */
    links: z.array(z.object({ target: z.string(), path: z.string().nullable() })),
    backlinks: z.array(z.object({ path: z.string(), title: z.string() })),
  })
  .meta({ id: "Note" });
export type Note = z.infer<typeof noteSchema>;

export const noteWriteSchema = z
  .object({
    content: z.string().max(200_000),
    /** The hash of the version this change is based on; a newer one is a conflict. */
    base: z.string().nullable().optional(),
    message: z.string().trim().max(200).optional(),
  })
  .meta({ id: "NoteWrite" });

export const noteSearchHitSchema = z
  .object({
    vault: z.string(),
    path: z.string(),
    title: z.string(),
    /** Around the match; MATCH_START and MATCH_END mark it. */
    snippet: z.string(),
    /** text: the words matched; meaning: found by embeddings; both. */
    match: z.enum(["text", "meaning", "both"]),
  })
  .meta({ id: "NoteSearchHit" });
export type NoteSearchHit = z.infer<typeof noteSearchHitSchema>;

export const noteHistorySchema = z
  .object({ commit: z.string(), at: z.string(), author: z.string(), message: z.string() })
  .meta({ id: "NoteHistory" });

export const knowledgeRuleSchema = z
  .object({
    /** A project ID, or "*" for every project. */
    project: z.string().min(1),
    /** An agent ID, or "*" for every agent. */
    agent: z.string().min(1),
    level: knowledgeLevelSchema,
  })
  .meta({ id: "KnowledgeRule" });
export type KnowledgeRule = z.infer<typeof knowledgeRuleSchema>;

export const knowledgeRulesSchema = z.object({ rules: z.array(knowledgeRuleSchema).max(200) });

export const proposalStateSchema = z.enum(["open", "applied", "rejected", "conflict"]);

export const knowledgeProposalSchema = z
  .object({
    id: z.number().int(),
    vault: z.string(),
    path: z.string(),
    action: z.enum(["write", "delete"]),
    /** The new content (write). */
    content: z.string().nullable(),
    /** The content when it was proposed; null for a new note. */
    before: z.string().nullable(),
    reason: z.string(),
    state: proposalStateSchema,
    project: z.string().nullable(),
    session: z.string().nullable(),
    task: z.string().nullable(),
    agent: z.string().nullable(),
    question: z.number().int().nullable(),
    decidedBy: actorSchema.nullable(),
    createdAt: z.string(),
    decidedAt: z.string().nullable(),
  })
  .meta({ id: "KnowledgeProposal" });
export type KnowledgeProposal = z.infer<typeof knowledgeProposalSchema>;

export const proposalDecisionSchema = z.object({ approve: z.boolean() });

/** The graph of a vault: notes and the links between them. */
export const knowledgeGraphSchema = z
  .object({
    nodes: z.array(z.object({ path: z.string(), title: z.string(), area: z.string() })),
    edges: z.array(z.object({ from: z.string(), to: z.string() })),
  })
  .meta({ id: "KnowledgeGraph" });
export type KnowledgeGraph = z.infer<typeof knowledgeGraphSchema>;

// ---------------------------------------------------------------- reading notes

export interface ParsedNote {
  title: string;
  tags: string[];
  always: boolean;
  /** [[target]] names as written (without alias and heading). */
  links: string[];
  body: string;
}

/** Frontmatter, title, tags and wiki links of a note, the way Obsidian reads them. */
export function parseNote(path: string, content: string): ParsedNote {
  let body = content;
  let meta: Record<string, unknown> = {};
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content);
  if (fm) {
    try {
      const v = parse(fm[1] ?? "");
      if (v && typeof v === "object" && !Array.isArray(v)) meta = v as Record<string, unknown>;
    } catch {
      // broken frontmatter: treat it as text
    }
    body = content.slice(fm[0].length);
  }
  const rawTags = meta.tags ?? meta.tag;
  const tags = new Set<string>(
    (Array.isArray(rawTags) ? rawTags : typeof rawTags === "string" ? rawTags.split(/[,\s]+/) : [])
      .map((t) => String(t).replace(/^#/, "").trim())
      .filter(Boolean),
  );
  for (const m of body.matchAll(/(?:^|\s)#([\p{L}\p{N}_/-]+)/gu)) {
    if (m[1] && !/^\d+$/.test(m[1])) tags.add(m[1]);
  }
  const heading = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
  const name = (path.split("/").pop() ?? path).replace(/\.md$/, "");
  const title =
    typeof meta.title === "string" && meta.title.trim() ? meta.title.trim() : (heading ?? name);
  const links = [
    ...new Set(
      [...body.matchAll(/\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]/g)]
        .map((m) => (m[1] ?? "").trim())
        .filter(Boolean),
    ),
  ];
  return {
    title: title.slice(0, 200),
    tags: [...tags].slice(0, 50),
    always: meta.always === true,
    links,
    body,
  };
}

/** What looks like a credential; such notes are refused. */
const SECRET_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "a private key"],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/, "a GitHub token"],
  [/\bgithub_pat_[A-Za-z0-9_]{40,}/, "a GitHub token"],
  [/\bglpat-[A-Za-z0-9_-]{20,}/, "a GitLab token"],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}/, "an API key"],
  [/\bxox[abpr]-[A-Za-z0-9-]{10,}/, "a Slack token"],
  [/\bAKIA[0-9A-Z]{16}\b/, "an AWS key"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, "a Google API key"],
  [/\babx_[A-Za-z0-9]{20,}/, "an agentbox token"],
];

export function secretIn(content: string): string | null {
  for (const [re, what] of SECRET_PATTERNS) if (re.test(content)) return what;
  return null;
}
