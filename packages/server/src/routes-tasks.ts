import {
  taskCompleteSchema,
  taskCreateSchema,
  taskSchema,
  taskSettingsInfoSchema,
  taskSettingsSchema,
  taskStateSchema,
} from "@agentbox/shared";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { sees } from "./access.ts";
import { body, type Env, errors, idParam, json } from "./http.ts";
import type { ApiCall, ToolSet } from "./mcp-server.ts";
import type { Tasks } from "./tasks.ts";

const taskParam = z.object({
  tid: z
    .string()
    .regex(/^t[0-9a-f]{1,20}$/)
    .openapi({ param: { name: "tid", in: "path" } }),
});

export function taskRoutes(app: OpenAPIHono<Env>, tasks: Tasks) {
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/settings/tasks",
      tags: ["Tasks"],
      summary: "Runtime limit, how long tasks wait for answers, what counts as done",
      responses: { 200: json(taskSettingsInfoSchema, "Settings"), ...errors },
    }),
    (c) => c.json({ ...tasks.settings(), githubTokenSet: tasks.githubTokenSet() }, 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/settings/tasks/github-token",
      tags: ["Tasks"],
      summary:
        "A GitHub token that may read pull requests (null removes it): the server then watches reviews itself, also while the box is off",
      request: body(z.object({ value: z.string().trim().min(10).max(500).nullable() })),
      responses: { 200: json(taskSettingsInfoSchema, "Settings"), ...errors },
    }),
    (c) => {
      tasks.setGithubToken(c.req.valid("json").value, c.get("actor"));
      return c.json({ ...tasks.settings(), githubTokenSet: tasks.githubTokenSet() }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/settings/tasks",
      tags: ["Tasks"],
      summary: "Change the task settings",
      request: body(taskSettingsSchema),
      responses: { 200: json(taskSettingsInfoSchema, "Settings"), ...errors },
    }),
    (c) =>
      c.json(
        {
          ...tasks.setSettings(c.req.valid("json"), c.get("actor")),
          githubTokenSet: tasks.githubTokenSet(),
        },
        200,
      ),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/tasks",
      tags: ["Tasks"],
      summary: "Tasks, newest first",
      request: {
        query: z.object({ project: z.string().optional(), state: taskStateSchema.optional() }),
      },
      responses: { 200: json(z.array(taskSchema), "Tasks"), ...errors },
    }),
    (c) =>
      c.json(
        tasks.list(c.req.valid("query")).filter((t) => sees(c, t.project)),
        200,
      ),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/projects/{id}/tasks",
      tags: ["Tasks"],
      summary:
        "Start a task: the box starts if needed, the agent works in worktrees of its own on task/<id>",
      request: { params: idParam, ...body(taskCreateSchema) },
      responses: { 201: json(taskSchema, "Task"), ...errors },
    }),
    (c) => c.json(tasks.create(c.req.valid("param").id, c.req.valid("json"), c.get("actor")), 201),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/tasks/{tid}",
      tags: ["Tasks"],
      summary: "One task",
      request: { params: taskParam },
      responses: { 200: json(taskSchema, "Task"), ...errors },
    }),
    (c) => c.json(tasks.get(c.req.valid("param").tid), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/tasks/{tid}/cancel",
      tags: ["Tasks"],
      summary: "Cancel a task (its worktrees stay until removed)",
      request: { params: taskParam },
      responses: { 200: json(taskSchema, "Task"), ...errors },
    }),
    (c) => c.json(tasks.cancel(c.req.valid("param").tid, c.get("actor")), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/tasks/{tid}/follow-up",
      tags: ["Tasks"],
      summary: "Send the task's agent a message; a stalled task works again",
      request: {
        params: taskParam,
        ...body(z.object({ text: z.string().trim().min(1).max(20_000) })),
      },
      responses: { 200: json(taskSchema, "Task"), ...errors },
    }),
    (c) =>
      c.json(
        tasks.followUp(c.req.valid("param").tid, c.req.valid("json").text, c.get("actor")),
        200,
      ),
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/tasks/{tid}/worktrees",
      tags: ["Tasks"],
      summary: "Remove the task's worktrees, its branch in the box and its database",
      request: { params: taskParam },
      responses: { 200: json(taskSchema, "Task"), ...errors },
    }),
    async (c) => c.json(await tasks.removeWorktrees(c.req.valid("param").tid, c.get("actor")), 200),
  );

  // ---- from the box: task_complete
  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/box/tasks/{tid}/complete",
      tags: ["Box"],
      summary: "The agent says the task is done; agentbox checks it before it counts",
      request: { params: taskParam, ...body(taskCompleteSchema) },
      responses: {
        200: json(
          z.object({
            ok: z.boolean(),
            reasons: z.array(z.string()).optional(),
            task: taskSchema.optional(),
          }),
          "Result",
        ),
        ...errors,
      },
    }),
    async (c) => {
      const r = await tasks.complete(
        c.get("boxProject") as string,
        c.req.valid("param").tid,
        c.req.valid("json"),
      );
      return c.json(r, 200);
    },
  );
}

/** MCP tools for external agents: tasks. */
export const taskTools: ToolSet = (server, api: ApiCall, safe) => {
  const enc = encodeURIComponent;
  const out = (v: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(v, null, 2) }],
  });
  const brief = (t: Record<string, unknown>) => ({
    id: t.id,
    project: t.project,
    title: t.title,
    state: t.state,
    detail: t.detail,
    agent: t.agent,
    session: t.session,
    result: t.result,
    createdAt: t.createdAt,
  });
  server.registerTool(
    "create_task",
    {
      description:
        "Give a project's agent a task. agentbox starts the box if needed; the agent works in worktrees of its own on the branch task/<id> and ends with a pull request that agentbox checks.",
      inputSchema: {
        project: z.string(),
        prompt: z.string().min(1),
        agent: z.string().optional(),
        title: z.string().optional(),
      },
    },
    safe(async ({ project, prompt, agent, title }) =>
      out(
        brief(
          (await api("POST", `/api/v1/projects/${enc(project)}/tasks`, {
            prompt,
            ...(agent ? { agent } : {}),
            ...(title ? { title } : {}),
          })) as Record<string, unknown>,
        ),
      ),
    ),
  );
  server.registerTool(
    "list_tasks",
    {
      description: "Tasks, newest first: state (working, needs_you, stalled, done, …) and result.",
      inputSchema: { project: z.string().optional(), state: z.string().optional() },
    },
    safe(async ({ project, state }) => {
      const qs = new URLSearchParams({
        ...(project ? { project } : {}),
        ...(state ? { state } : {}),
      });
      const list = (await api("GET", `/api/v1/tasks${qs.size ? `?${qs}` : ""}`)) as Record<
        string,
        unknown
      >[];
      return out(list.map(brief));
    }),
  );
  server.registerTool(
    "get_task",
    { description: "One task with its result and checks.", inputSchema: { task: z.string() } },
    safe(async ({ task }) => out(await api("GET", `/api/v1/tasks/${enc(task)}`))),
  );
  server.registerTool(
    "cancel_task",
    { description: "Cancel a task.", inputSchema: { task: z.string() } },
    safe(async ({ task }) =>
      out(
        brief((await api("POST", `/api/v1/tasks/${enc(task)}/cancel`)) as Record<string, unknown>),
      ),
    ),
  );
};
