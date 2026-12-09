import {
  taskCompleteSchema,
  taskCreateSchema,
  taskGroupCreateSchema,
  taskGroupPickSchema,
  taskGroupSchema,
  taskSchema,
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
      responses: { 200: json(taskSettingsSchema, "Settings"), ...errors },
    }),
    (c) => c.json(tasks.settings(), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/settings/tasks",
      tags: ["Tasks"],
      summary: "Change the task settings",
      request: body(taskSettingsSchema),
      responses: { 200: json(taskSettingsSchema, "Settings"), ...errors },
    }),
    (c) => c.json(tasks.setSettings(c.req.valid("json"), c.get("actor")), 200),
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

  // ---- comparing agents
  const groupParam = z.object({
    gid: z
      .string()
      .regex(/^g[0-9a-f]{1,20}$/)
      .openapi({ param: { name: "gid", in: "path" } }),
  });

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/projects/{id}/task-groups",
      tags: ["Tasks"],
      summary:
        "Start one task for several agents at once (a variant each, ending with a pushed branch) to compare their results and keep one",
      request: { params: idParam, ...body(taskGroupCreateSchema) },
      responses: { 201: json(taskGroupSchema, "Comparison"), ...errors },
    }),
    (c) =>
      c.json(tasks.createGroup(c.req.valid("param").id, c.req.valid("json"), c.get("actor")), 201),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/task-groups",
      tags: ["Tasks"],
      summary: "Comparisons, newest first, with their variants",
      request: { query: z.object({ project: z.string().optional() }) },
      responses: { 200: json(z.array(taskGroupSchema), "Comparisons"), ...errors },
    }),
    (c) =>
      c.json(
        tasks.groups(c.req.valid("query").project).filter((g) => sees(c, g.project)),
        200,
      ),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/task-groups/{gid}",
      tags: ["Tasks"],
      summary: "One comparison with its variants",
      request: { params: groupParam },
      responses: { 200: json(taskGroupSchema, "Comparison"), ...errors },
    }),
    (c) => c.json(tasks.group(c.req.valid("param").gid), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/task-groups/{gid}/pick",
      tags: ["Tasks"],
      summary:
        "Keep one variant: the others are cancelled and cleaned up; the kept one goes on to its pull request",
      request: { params: groupParam, ...body(taskGroupPickSchema) },
      responses: { 200: json(taskGroupSchema, "Comparison"), ...errors },
    }),
    async (c) =>
      c.json(await tasks.pick(c.req.valid("param").gid, c.req.valid("json"), c.get("actor")), 200),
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
        model: z
          .string()
          .optional()
          .describe(
            "A model ID the agent offers (models in GET /api/v1/agents); default: the agent settings' model",
          ),
        title: z.string().optional(),
      },
    },
    safe(async ({ project, prompt, agent, model, title }) =>
      out(
        brief(
          (await api("POST", `/api/v1/projects/${enc(project)}/tasks`, {
            prompt,
            ...(agent ? { agent } : {}),
            ...(model ? { model } : {}),
            ...(title ? { title } : {}),
          })) as Record<string, unknown>,
        ),
      ),
    ),
  );
  server.registerTool(
    "compare_agents",
    {
      description:
        "Give the same task to several agents of a project at once (2 or more agent IDs, or agent:model to pick a model, so one agent can run with two models). Each works in worktrees of its own and ends with a pushed branch; compare the variants with get_task_group and keep one with pick_task_variant.",
      inputSchema: {
        project: z.string(),
        prompt: z.string().min(1),
        agents: z.array(z.string()).min(2),
        title: z.string().optional(),
      },
    },
    safe(async ({ project, prompt, agents, title }) =>
      out(
        await api("POST", `/api/v1/projects/${enc(project)}/task-groups`, {
          prompt,
          agents: agents.map((a) => {
            const i = a.indexOf(":");
            return i < 0 ? a : { agent: a.slice(0, i), model: a.slice(i + 1) };
          }),
          ...(title ? { title } : {}),
        }),
      ),
    ),
  );
  server.registerTool(
    "get_task_group",
    {
      description: "A comparison of agents: each variant's state, result and summary.",
      inputSchema: { group: z.string() },
    },
    safe(async ({ group }) => {
      const g = (await api("GET", `/api/v1/task-groups/${enc(group)}`)) as Record<
        string,
        unknown
      > & {
        tasks: Record<string, unknown>[];
      };
      return out({ ...g, tasks: g.tasks.map(brief) });
    }),
  );
  server.registerTool(
    "pick_task_variant",
    {
      description:
        "Keep one variant of a comparison. The others are cancelled and their worktrees removed (delete_branches: also their pushed branches); the kept one goes on to a pull request.",
      inputSchema: {
        group: z.string(),
        task: z.string(),
        delete_branches: z.boolean().optional(),
      },
    },
    safe(async ({ group, task, delete_branches }) =>
      out(
        await api("POST", `/api/v1/task-groups/${enc(group)}/pick`, {
          task,
          deleteBranches: Boolean(delete_branches),
        }),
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
