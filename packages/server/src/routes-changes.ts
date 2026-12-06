import {
  changesAgainstSchema,
  changesCommentsSchema,
  changesCommitSchema,
  changesDiscardSchema,
  changesPushSchema,
  changesResultSchema,
  fileDiffSchema,
  projectChangesSchema,
  repoPathSchema,
} from "@agentbox/shared";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Changes } from "./changes.ts";
import { body, type Env, errors, idParam, json } from "./http.ts";
import type { ApiCall, ToolSet } from "./mcp-server.ts";

const listQuery = z.object({
  task: z.string().optional(),
  against: changesAgainstSchema.optional(),
});

export function changesRoutes(app: OpenAPIHono<Env>, changes: Changes) {
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/projects/{id}/changes",
      tags: ["Changes"],
      summary:
        "What changed in the box's checkouts (or a task's worktrees): branch, commits ahead and behind the base, files with lines added and removed. The box must run.",
      request: { params: idParam, query: listQuery },
      responses: { 200: json(projectChangesSchema, "Changes"), ...errors },
    }),
    async (c) => c.json(await changes.list(c.req.valid("param").id, c.req.valid("query")), 200),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/projects/{id}/changes/diff",
      tags: ["Changes"],
      summary: "One file's unified diff (cut off at 1 MB)",
      request: {
        params: idParam,
        query: listQuery.extend({
          repo: z.string(),
          path: repoPathSchema,
          oldPath: repoPathSchema.optional(),
        }),
      },
      responses: { 200: json(fileDiffSchema, "Diff"), ...errors },
    }),
    async (c) => c.json(await changes.diff(c.req.valid("param").id, c.req.valid("query")), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/projects/{id}/changes/comments",
      tags: ["Changes"],
      summary:
        "Send review comments to an agent as one chat message: a task's agent, or a session of the project",
      request: { params: idParam, ...body(changesCommentsSchema) },
      responses: { 200: json(z.object({ session: z.string() }), "Sent"), ...errors },
    }),
    (c) => {
      const session = changes.comments(
        c.req.valid("param").id,
        c.req.valid("json"),
        c.get("actor"),
      );
      return c.json({ session }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/projects/{id}/changes/commit",
      tags: ["Changes"],
      summary: "Commit changes in a checkout (all, or some files), and push if asked",
      request: { params: idParam, ...body(changesCommitSchema) },
      responses: { 200: json(changesResultSchema, "Committed"), ...errors },
    }),
    async (c) =>
      c.json(
        await changes.commit(c.req.valid("param").id, c.req.valid("json"), c.get("actor")),
        200,
      ),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/projects/{id}/changes/discard",
      tags: ["Changes"],
      summary:
        "Throw away the uncommitted changes of some files in a checkout (new files are deleted)",
      request: { params: idParam, ...body(changesDiscardSchema) },
      responses: { 200: json(changesResultSchema, "Discarded"), ...errors },
    }),
    async (c) =>
      c.json(
        await changes.discard(c.req.valid("param").id, c.req.valid("json"), c.get("actor")),
        200,
      ),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/projects/{id}/changes/push",
      tags: ["Changes"],
      summary: "Push a checkout's branch",
      request: { params: idParam, ...body(changesPushSchema) },
      responses: { 200: json(changesResultSchema, "Pushed"), ...errors },
    }),
    async (c) =>
      c.json(
        await changes.push(c.req.valid("param").id, c.req.valid("json").repo, c.get("actor")),
        200,
      ),
  );
}

export const changesTools: ToolSet = (server, api: ApiCall, safe) => {
  const enc = encodeURIComponent;
  const out = (v: unknown) => ({
    content: [
      { type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 2) },
    ],
  });
  server.registerTool(
    "get_changes",
    {
      description:
        "What changed in a project's box: the checkouts in /src, or a task's worktrees (task). against: 'working' (uncommitted, the default for checkouts) or 'base' (everything since the base branch, the default for tasks). With repo and path: that file's unified diff.",
      inputSchema: {
        project: z.string(),
        task: z.string().optional(),
        against: z.enum(["working", "base"]).optional(),
        repo: z.string().optional(),
        path: z.string().optional(),
      },
    },
    safe(async ({ project, task, against, repo, path }) => {
      const q = new URLSearchParams();
      if (task) q.set("task", task);
      if (against) q.set("against", against);
      if (repo && path) {
        q.set("repo", repo);
        q.set("path", path);
        const d = (await api("GET", `/api/v1/projects/${enc(project)}/changes/diff?${q}`)) as {
          diff: string;
        };
        return out(d.diff || "No changes in this file.");
      }
      return out(await api("GET", `/api/v1/projects/${enc(project)}/changes?${q}`));
    }),
  );
};
