import {
  type Actor,
  AGENTS,
  type AgentId,
  knowledgeGraphSchema,
  knowledgeProposalSchema,
  knowledgeRulesSchema,
  knowledgeVaultCreateSchema,
  knowledgeVaultPatchSchema,
  knowledgeVaultSchema,
  noteHistorySchema,
  noteSchema,
  noteSearchHitSchema,
  noteSummarySchema,
  noteWriteSchema,
  projectVaultSchema,
  proposalDecisionSchema,
} from "@agentbox/shared";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { sees } from "./access.ts";
import { HttpError } from "./errors.ts";
import { body, type Env, errors, json } from "./http.ts";
import { type AgentCaller, type Knowledge, writerOf } from "./knowledge.ts";
import type { ApiCall, ToolSet } from "./mcp-server.ts";
import type { Sessions } from "./sessions.ts";

const enc = encodeURIComponent;
const ok = json(z.object({ ok: z.boolean() }), "Done");

const vaultParam = z.object({
  vid: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,80}$/)
    .openapi({ param: { name: "vid", in: "path" } }),
});
const pathQuery = z.object({ path: z.string().min(1).max(300) });

/** The web UI, the API and MCP for people and tokens: vaults, notes, search, history. */
export function knowledgeRoutes(app: OpenAPIHono<Env>, k: Knowledge) {
  /** People see every vault; a token limited to projects only theirs (checked in access too). */
  const visible = (c: Parameters<typeof sees>[0], vid: string) => {
    const p = k.projectOf(vid);
    if (p !== null && !sees(c, p)) throw new HttpError(404, "not_found", `Vault ${vid} not found`);
  };

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/knowledge/vaults",
      tags: ["Knowledge"],
      summary: "Knowledge vaults: one per project and the global ones",
      responses: { 200: json(z.array(knowledgeVaultSchema), "Vaults"), ...errors },
    }),
    (c) =>
      c.json(
        k.vaults().filter((v) => v.project === null || sees(c, v.project)),
        200,
      ),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/knowledge/vaults",
      tags: ["Knowledge"],
      summary: "Add a global vault (projects read it until its rules say otherwise)",
      request: body(knowledgeVaultCreateSchema),
      responses: { 201: json(knowledgeVaultSchema, "Vault"), ...errors },
    }),
    (c) => c.json(k.createGlobal(c.req.valid("json"), c.get("actor")), 201),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/knowledge/vaults/{vid}",
      tags: ["Knowledge"],
      summary: "One vault",
      request: { params: vaultParam },
      responses: { 200: json(knowledgeVaultSchema, "Vault"), ...errors },
    }),
    (c) => {
      const { vid } = c.req.valid("param");
      visible(c, vid);
      return c.json(k.vault(vid), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/api/v1/knowledge/vaults/{vid}",
      tags: ["Knowledge"],
      summary: "Rename a vault, or let agents' proposals apply without asking",
      request: { params: vaultParam, ...body(knowledgeVaultPatchSchema) },
      responses: { 200: json(knowledgeVaultSchema, "Vault"), ...errors },
    }),
    (c) => {
      const { vid } = c.req.valid("param");
      visible(c, vid);
      return c.json(k.update(vid, c.req.valid("json"), c.get("actor")), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/knowledge/vaults/{vid}",
      tags: ["Knowledge"],
      summary: "Delete a global vault with its notes and history",
      request: { params: vaultParam },
      responses: { 200: ok, ...errors },
    }),
    (c) => {
      k.remove(c.req.valid("param").vid, c.get("actor"));
      return c.json({ ok: true }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/projects/{id}/knowledge",
      tags: ["Knowledge"],
      summary: "The vaults a project's agents can reach (its own first) and what they may do there",
      request: { params: z.object({ id: z.string() }) },
      responses: { 200: json(z.array(projectVaultSchema), "Vaults"), ...errors },
    }),
    (c) => c.json(k.vaultsFor(c.req.valid("param").id, null), 200),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/knowledge/vaults/{vid}/notes",
      tags: ["Knowledge"],
      summary: "The notes of a vault, by path",
      request: {
        params: vaultParam,
        query: z.object({
          area: z.enum(["notebook", "knowledge"]).optional(),
          tag: z.string().optional(),
        }),
      },
      responses: { 200: json(z.array(noteSummarySchema), "Notes"), ...errors },
    }),
    (c) => {
      const { vid } = c.req.valid("param");
      visible(c, vid);
      return c.json(k.list(vid, c.req.valid("query")), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/knowledge/vaults/{vid}/note",
      tags: ["Knowledge"],
      summary: "One note with its links and backlinks",
      request: { params: vaultParam, query: pathQuery },
      responses: { 200: json(noteSchema, "Note"), ...errors },
    }),
    (c) => {
      const { vid } = c.req.valid("param");
      visible(c, vid);
      return c.json(k.read(vid, c.req.valid("query").path), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/knowledge/vaults/{vid}/note",
      tags: ["Knowledge"],
      summary: "Write a note (people write both areas directly; give `base` to avoid lost updates)",
      request: { params: vaultParam, query: pathQuery, ...body(noteWriteSchema) },
      responses: { 200: json(noteSummarySchema, "Note"), ...errors },
    }),
    (c) => {
      const { vid } = c.req.valid("param");
      visible(c, vid);
      const input = c.req.valid("json");
      const s = k.write(vid, c.req.valid("query").path, input.content, writerOf(c.get("actor")), {
        ...(input.base !== undefined ? { base: input.base } : {}),
        ...(input.message ? { message: input.message } : {}),
      });
      return c.json(s as NonNullable<typeof s>, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/knowledge/vaults/{vid}/note",
      tags: ["Knowledge"],
      summary: "Delete a note (it stays in the vault's history)",
      request: { params: vaultParam, query: pathQuery },
      responses: { 200: ok, ...errors },
    }),
    (c) => {
      const { vid } = c.req.valid("param");
      visible(c, vid);
      k.write(vid, c.req.valid("query").path, null, writerOf(c.get("actor")));
      return c.json({ ok: true }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/knowledge/vaults/{vid}/history",
      tags: ["Knowledge"],
      summary: "A note's commits, newest first",
      request: { params: vaultParam, query: pathQuery },
      responses: { 200: json(z.array(noteHistorySchema), "History"), ...errors },
    }),
    (c) => {
      const { vid } = c.req.valid("param");
      visible(c, vid);
      return c.json(k.history(vid, c.req.valid("query").path), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/knowledge/vaults/{vid}/version",
      tags: ["Knowledge"],
      summary: "A note as it was in one commit",
      request: {
        params: vaultParam,
        query: pathQuery.extend({ commit: z.string().regex(/^[0-9a-f]{7,40}$/) }),
      },
      responses: { 200: json(z.object({ content: z.string() }), "Content"), ...errors },
    }),
    (c) => {
      const { vid } = c.req.valid("param");
      visible(c, vid);
      const q = c.req.valid("query");
      return c.json({ content: k.at(vid, q.path, q.commit) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/knowledge/vaults/{vid}/graph",
      tags: ["Knowledge"],
      summary: "A vault's notes and the links between them",
      request: { params: vaultParam },
      responses: { 200: json(knowledgeGraphSchema, "Graph"), ...errors },
    }),
    (c) => {
      const { vid } = c.req.valid("param");
      visible(c, vid);
      return c.json(k.graph(vid), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/knowledge/search",
      tags: ["Knowledge"],
      summary: "Full-text search in notes (any three characters), in one vault or all visible ones",
      request: {
        query: z.object({
          q: z.string().max(200),
          vault: z.string().optional(),
          limit: z.coerce.number().int().min(1).max(100).optional(),
        }),
      },
      responses: { 200: json(z.array(noteSearchHitSchema), "Hits"), ...errors },
    }),
    async (c) => {
      const { q, vault, limit } = c.req.valid("query");
      const ids = k
        .vaults()
        .filter((v) => (v.project === null || sees(c, v.project)) && (!vault || v.id === vault))
        .map((v) => v.id);
      return c.json(await k.search(q, ids, limit), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/knowledge/vaults/{vid}/rules",
      tags: ["Knowledge"],
      summary:
        'Who may do what in a vault: rules per project and agent ("*": all); the most specific wins',
      request: { params: vaultParam },
      responses: { 200: json(knowledgeRulesSchema, "Rules"), ...errors },
    }),
    (c) => {
      const { vid } = c.req.valid("param");
      visible(c, vid);
      return c.json({ rules: k.rules(vid) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/knowledge/vaults/{vid}/rules",
      tags: ["Knowledge"],
      summary: "Replace a vault's rules (levels: none, read, notebook, propose)",
      request: { params: vaultParam, ...body(knowledgeRulesSchema) },
      responses: { 200: json(knowledgeRulesSchema, "Rules"), ...errors },
    }),
    (c) => {
      const { vid } = c.req.valid("param");
      visible(c, vid);
      return c.json({ rules: k.setRules(vid, c.req.valid("json").rules, c.get("actor")) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/knowledge/proposals",
      tags: ["Knowledge"],
      summary: "Agents' proposed changes to knowledge/, newest first",
      request: {
        query: z.object({
          vault: z.string().optional(),
          state: z.enum(["open", "applied", "rejected", "conflict"]).optional(),
        }),
      },
      responses: { 200: json(z.array(knowledgeProposalSchema), "Proposals"), ...errors },
    }),
    (c) => {
      const q = c.req.valid("query");
      const vaults = k
        .vaults()
        .filter((v) => (v.project === null || sees(c, v.project)) && (!q.vault || v.id === q.vault))
        .map((v) => v.id);
      return c.json(k.proposals({ vaults, ...(q.state ? { state: q.state } : {}) }), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/knowledge/proposals/{pid}/decide",
      tags: ["Knowledge"],
      summary:
        "Approve (apply) or reject a proposal; when the note changed since, it ends as a conflict",
      request: {
        params: z.object({
          pid: z.coerce
            .number()
            .int()
            .openapi({ param: { name: "pid", in: "path" } }),
        }),
        ...body(proposalDecisionSchema),
      },
      responses: { 200: json(knowledgeProposalSchema, "Proposal"), ...errors },
    }),
    (c) => {
      const { pid } = c.req.valid("param");
      visible(c, k.proposal(pid).vault);
      return c.json(k.decide(pid, c.req.valid("json").approve, c.get("actor")), 200);
    },
  );
}

/** The caller behind a box request: its project, and the session's agent if it says which. */
export function agentCaller(
  project: string,
  session: string | null | undefined,
  sessions: Sessions,
): AgentCaller {
  if (!session) {
    return { project, session: null, agent: null, task: null, label: "An agent" };
  }
  let row: ReturnType<Sessions["row"]>;
  try {
    row = sessions.row(session);
  } catch {
    throw new HttpError(400, "invalid", "Unknown session");
  }
  if (row.projectId !== project) throw new HttpError(403, "forbidden", "Not a session of this box");
  const task = /^task-(t[0-9a-z]+)$/.exec(row.name)?.[1] ?? null;
  const name = AGENTS[row.agent as AgentId]?.name ?? row.agent;
  return { project, session, agent: row.agent, task, label: `${name} (${row.name})` };
}

function agentWriter(c: AgentCaller, actor: Actor) {
  return {
    name: c.label,
    email: `${(c.agent ?? "agent").replace(/[^\w.-]/g, "-")}@agentbox`,
    actor,
  };
}

/** The box API for the `agentbox` MCP server: the vaults its agents may reach. */
export function knowledgeBoxRoutes(app: OpenAPIHono<Env>, k: Knowledge, sessions: Sessions) {
  const session = z.object({ session: z.string().optional() });
  const caller = (c: { get: (k: "boxProject") => string | undefined }, sid?: string | null) =>
    agentCaller(c.get("boxProject") as string, sid, sessions);

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/box/knowledge/vaults",
      tags: ["Box"],
      summary: "The vaults this box's agent can reach and what it may do there",
      request: { query: session },
      responses: { 200: json(z.array(projectVaultSchema), "Vaults"), ...errors },
    }),
    (c) => {
      const who = caller(c, c.req.valid("query").session);
      return c.json(k.vaultsFor(who.project, who.agent), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/box/knowledge/search",
      tags: ["Box"],
      summary: "Search the notes this agent may read",
      request: {
        query: session.extend({ q: z.string().max(200), vault: z.string().optional() }),
      },
      responses: { 200: json(z.array(noteSearchHitSchema), "Hits"), ...errors },
    }),
    async (c) => {
      const q = c.req.valid("query");
      const who = caller(c, q.session);
      const ids = k
        .vaultsFor(who.project, who.agent)
        .filter((v) => !q.vault || v.id === q.vault)
        .map((v) => v.id);
      return c.json(await k.search(q.q, ids, 20), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/box/knowledge/notes",
      tags: ["Box"],
      summary: "The notes of a vault",
      request: {
        query: session.extend({
          vault: z.string(),
          area: z.enum(["notebook", "knowledge"]).optional(),
          tag: z.string().optional(),
        }),
      },
      responses: { 200: json(z.array(noteSummarySchema), "Notes"), ...errors },
    }),
    (c) => {
      const q = c.req.valid("query");
      k.need(q.vault, caller(c, q.session), "read");
      return c.json(k.list(q.vault, { area: q.area, tag: q.tag }), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/box/knowledge/note",
      tags: ["Box"],
      summary: "One note",
      request: { query: session.extend({ vault: z.string(), path: z.string() }) },
      responses: { 200: json(noteSchema, "Note"), ...errors },
    }),
    (c) => {
      const q = c.req.valid("query");
      k.need(q.vault, caller(c, q.session), "read");
      return c.json(k.read(q.vault, q.path), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/box/knowledge/note",
      tags: ["Box"],
      summary: "Write a note in a vault's notebook/",
      request: {
        ...body(
          noteWriteSchema.extend({
            vault: z.string(),
            path: z.string(),
            session: z.string().nullable().optional(),
          }),
        ),
      },
      responses: { 200: json(noteSummarySchema, "Note"), ...errors },
    }),
    (c) => {
      const input = c.req.valid("json");
      if (!input.path.startsWith("notebook/")) {
        throw new HttpError(
          400,
          "bad_request",
          "Agents write notebook/ directly; propose changes to knowledge/ with knowledge_propose",
        );
      }
      const who = caller(c, input.session);
      k.need(input.vault, who, "notebook");
      const s = k.write(input.vault, input.path, input.content, agentWriter(who, c.get("actor")), {
        ...(input.base !== undefined ? { base: input.base } : {}),
        ...(input.message ? { message: input.message } : {}),
      });
      return c.json(s as NonNullable<typeof s>, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/box/knowledge/note",
      tags: ["Box"],
      summary: "Delete a note in a vault's notebook/",
      request: { query: session.extend({ vault: z.string(), path: z.string() }) },
      responses: { 200: ok, ...errors },
    }),
    (c) => {
      const q = c.req.valid("query");
      if (!q.path.startsWith("notebook/")) {
        throw new HttpError(400, "bad_request", "Agents only delete in notebook/");
      }
      const who = caller(c, q.session);
      k.need(q.vault, who, "notebook");
      k.write(q.vault, q.path, null, agentWriter(who, c.get("actor")));
      return c.json({ ok: true }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/box/knowledge/proposals",
      tags: ["Box"],
      summary:
        "Propose a change to a vault's knowledge/ (content null: delete); a person approves it unless the vault applies them at once",
      request: {
        ...body(
          z.object({
            vault: z.string(),
            path: z.string(),
            content: z.string().max(200_000).nullable(),
            reason: z.string().max(2000),
            base: z.string().nullable().optional(),
            session: z.string().nullable().optional(),
          }),
        ),
      },
      responses: { 200: json(knowledgeProposalSchema, "Proposal"), ...errors },
    }),
    (c) => {
      const input = c.req.valid("json");
      const who = caller(c, input.session);
      return c.json(
        k.propose(input.vault, who, {
          path: input.path,
          content: input.content,
          reason: input.reason,
          ...(input.base !== undefined ? { base: input.base } : {}),
        }),
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/box/knowledge/proposals",
      tags: ["Box"],
      summary: "This project's proposals and how they were decided",
      request: { query: session.extend({ state: z.string().optional() }) },
      responses: { 200: json(z.array(knowledgeProposalSchema), "Proposals"), ...errors },
    }),
    (c) => {
      const q = c.req.valid("query");
      const who = caller(c, q.session);
      return c.json(
        k
          .proposals(q.state ? { state: q.state } : {})
          .filter((p) => p.project === who.project)
          .slice(0, 50),
        200,
      );
    },
  );
}

/** The same for agents outside agentbox, through its MCP endpoint (they act as the token). */
export const knowledgeTools: ToolSet = (server, api: ApiCall, safe) => {
  const out = (v: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(v, null, 2) }],
  });
  server.registerTool(
    "knowledge_search",
    {
      description:
        "Search agentbox's knowledge vaults (Markdown notes agents and people keep per project and globally). Any three characters match.",
      inputSchema: { query: z.string().min(1), vault: z.string().optional() },
    },
    safe(async ({ query, vault }) =>
      out(
        await api(
          "GET",
          `/api/v1/knowledge/search?q=${enc(query)}${vault ? `&vault=${enc(vault)}` : ""}`,
        ),
      ),
    ),
  );
  server.registerTool(
    "knowledge_read",
    {
      description: "Read one note of a knowledge vault, with its links and backlinks.",
      inputSchema: { vault: z.string(), path: z.string() },
    },
    safe(async ({ vault, path }) =>
      out(await api("GET", `/api/v1/knowledge/vaults/${enc(vault)}/note?path=${enc(path)}`)),
    ),
  );
};
