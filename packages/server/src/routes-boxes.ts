import {
  applySuggestionsSchema,
  boxStatusSchema,
  followSchema,
  followSetSchema,
  fromImageSchema,
  helperInputSchema,
  helperPatchSchema,
  helperSchema,
  leaseRequestSchema,
  leaseSchema,
  monitorSchema,
  pluginInfoSchema,
  pluginWriteSchema,
  projectSchema,
  slugify,
  sshKeysSchema,
  suggestionsSchema,
} from "@agentbox/shared";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { stringify } from "yaml";
import type { Boxes } from "./boxes.ts";
import { HttpError } from "./errors.ts";
import type { Follows } from "./follow.ts";
import type { Helpers } from "./helpers.ts";
import { body, type Env, errors, idParam, json } from "./http.ts";
import type { Leases } from "./leases.ts";
import type { Plugins } from "./plugins.ts";
import type { Settings } from "./vault.ts";

export interface BoxServices {
  boxes: Boxes;
  helpers: Helpers;
  plugins: Plugins;
  leases: Leases;
  settings: Settings;
  hostKvm: () => boolean;
}

// Path parameters need the server's own z for .openapi().
const nameParam = (re: RegExp) =>
  z
    .string()
    .regex(re)
    .openapi({ param: { name: "name", in: "path" } });
const helperNameParam = z.object({ name: nameParam(/^[a-z0-9][a-z0-9-]{0,29}$/) });
const helperParam = idParam.extend(helperNameParam.shape);
const pluginParam = z.object({ name: nameParam(/^[a-z0-9][a-z0-9-]{0,39}$/) });
const containerParam = z.object({
  name: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_.-]{0,120}$/)
    .openapi({ param: { name: "name", in: "path" } }),
});
const logQuery = z.object({
  tail: z.coerce.number().int().min(1).max(5000).default(300),
  follow: z.enum(["0", "1"]).default("0"),
  /** The runner, when a shared helper of that name runs on several. */
  runner: z.string().max(60).optional(),
});

/** A draft plugin from an image: its ports and volumes pre-filled. */
export function pluginFromImage(
  image: string,
  name: string | undefined,
  info: { ports: number[]; volumes: string[] },
): string {
  const base = image.split("@")[0]?.split(":")[0]?.split("/").pop() ?? "helper";
  const pluginName = name ?? (slugify(base).slice(0, 40) || "helper");
  const volumes: Record<string, string> = {};
  for (const path of info.volumes) {
    const key = slugify(path.split("/").filter(Boolean).pop() ?? "data").slice(0, 30) || "data";
    volumes[volumes[key] ? `${key}-${Object.keys(volumes).length + 1}` : key] = path;
  }
  const ports = info.ports.map((p) => `{host}:${p}`).join(", ");
  return stringify(
    {
      name: pluginName,
      description: `${base} (${image})`,
      shareable: false,
      defaults: { cpus: 1, memory: "1g" },
      service: { image, environment: {} },
      volumes,
      capabilities: { env: {}, agent_control: true },
      agent_info: ports ? `${base} at ${ports}.` : `${base} as host {host}.`,
    },
    { lineWidth: 100 },
  );
}

export function boxRoutes(app: OpenAPIHono<Env>, s: BoxServices): void {
  const { boxes, helpers, plugins, leases, settings } = s;

  // ---- box of a project
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/projects/{id}/box",
      tags: ["Boxes"],
      summary: "State of the project's box and helpers",
      request: { params: idParam },
      responses: { 200: json(boxStatusSchema, "Box status"), ...errors },
    }),
    (c) => c.json(boxes.status(c.req.valid("param").id), 200),
  );

  for (const action of ["start", "stop", "recreate"] as const) {
    app.openapi(
      createRoute({
        method: "post",
        path: `/api/v1/projects/{id}/box/${action}`,
        tags: ["Boxes"],
        summary:
          action === "start"
            ? "Start the box and its helpers"
            : action === "stop"
              ? "Stop the box and its helpers (data stays)"
              : "Recreate the box with the saved settings (data stays, sessions resume by name)",
        request: { params: idParam },
        responses: {
          200: json(boxStatusSchema, "Box status"),
          409: json(
            z.object({ error: z.object({ code: z.string(), message: z.string() }) }),
            "No runner",
          ),
          ...errors,
        },
      }),
      async (c) => {
        const id = c.req.valid("param").id;
        const actor = c.get("actor");
        const status =
          action === "recreate"
            ? await boxes.recreate(id, actor)
            : await boxes.setDesired(id, action === "start" ? "running" : "stopped", actor);
        return c.json(status, 200);
      },
    );
  }

  // ---- helpers of a project
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/projects/{id}/helpers",
      tags: ["Helpers"],
      summary: "Helpers of a project",
      request: { params: idParam },
      responses: { 200: json(z.array(helperSchema), "Helpers"), ...errors },
    }),
    (c) => c.json(helpers.list(c.req.valid("param").id), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/projects/{id}/helpers",
      tags: ["Helpers"],
      summary: "Add a helper from a plugin. Shared: one container for every project using it.",
      request: { params: idParam, ...body(helperInputSchema) },
      responses: { 201: json(helperSchema, "Added"), ...errors },
    }),
    async (c) => {
      const h = helpers.add(c.req.valid("param").id, c.req.valid("json"), c.get("actor"));
      void boxes.sync();
      return c.json(h, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/api/v1/projects/{id}/helpers/{name}",
      tags: ["Helpers"],
      summary: "Change a helper's limits or environment (a shared helper changes for everyone)",
      request: { params: helperParam, ...body(helperPatchSchema) },
      responses: { 200: json(helperSchema, "Updated"), ...errors },
    }),
    async (c) => {
      const { id, name } = c.req.valid("param");
      const h = helpers.update(id, name, c.req.valid("json"), c.get("actor"));
      void boxes.sync();
      return c.json(h, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/projects/{id}/helpers/{name}",
      tags: ["Helpers"],
      summary: "Remove a helper from the project",
      request: { params: helperParam },
      responses: { 204: { description: "Removed" }, ...errors },
    }),
    async (c) => {
      const { id, name } = c.req.valid("param");
      helpers.remove(id, name, c.get("actor"));
      void boxes.sync();
      return c.body(null, 204);
    },
  );

  // ---- helper plugins
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/plugins",
      tags: ["Plugins"],
      summary: "Helper plugins: builtin ones and yours",
      responses: { 200: json(z.array(pluginInfoSchema), "Plugins"), 401: errors[401] },
    }),
    (c) => c.json(plugins.list(), 200),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/plugins/{name}",
      tags: ["Plugins"],
      summary: "One helper plugin with its YAML",
      request: { params: pluginParam },
      responses: { 200: json(pluginInfoSchema, "Plugin"), ...errors },
    }),
    (c) => c.json(plugins.info(c.req.valid("param").name), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/plugins/{name}",
      tags: ["Plugins"],
      summary: "Save a plugin. For a builtin one this saves your copy, which then wins.",
      request: { params: pluginParam, ...body(pluginWriteSchema) },
      responses: { 200: json(pluginInfoSchema, "Saved"), ...errors },
    }),
    (c) => {
      const info = plugins.save(
        c.req.valid("param").name,
        c.req.valid("json").yaml,
        c.get("actor"),
      );
      void boxes.sync();
      return c.json(info, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/plugins/{name}",
      tags: ["Plugins"],
      summary: "Remove your plugin, or your copy of a builtin one",
      request: { params: pluginParam },
      responses: { 204: { description: "Removed" }, ...errors },
    }),
    (c) => {
      plugins.remove(c.req.valid("param").name, c.get("actor"));
      void boxes.sync();
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/plugins/from-image",
      tags: ["Plugins"],
      summary: "Draft a plugin from a container image: pulls it and reads its ports and volumes",
      request: body(fromImageSchema),
      responses: { 200: json(z.object({ yaml: z.string() }), "Draft YAML"), ...errors },
    }),
    async (c) => {
      const { image, name } = c.req.valid("json");
      const docker = boxes.anyDocker();
      if (!docker) throw new HttpError(409, "no_runner", "No runner is online to read images");
      let info = await docker.inspectImage(image);
      if (!info) {
        try {
          await docker.pull(image);
        } catch (e) {
          throw new HttpError(
            422,
            "image_unreadable",
            `Could not pull ${image}: ${(e as Error).message}`,
          );
        }
        info = await docker.inspectImage(image);
      }
      if (!info) throw new HttpError(422, "image_unreadable", `Could not read ${image}`);
      return c.json({ yaml: pluginFromImage(image, name, info) }, 200);
    },
  );

  // ---- monitor
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/monitor",
      tags: ["Monitor"],
      summary:
        "Host and health checks of one runner (default: the built-in one), containers of all, leases",
      request: { query: z.object({ runner: z.string().max(60).optional() }) },
      responses: { 200: json(monitorSchema, "Monitor"), 401: errors[401] },
    }),
    async (c) => c.json(await boxes.monitor(s.hostKvm(), c.req.valid("query").runner), 200),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/containers/{name}/logs",
      tags: ["Monitor"],
      summary: "Logs of a container. With follow=1 a stream of server-sent events (data: text).",
      request: { params: containerParam, query: logQuery },
      responses: {
        200: {
          content: {
            "text/plain": { schema: z.string() },
            "text/event-stream": { schema: z.string() },
          },
          description: "Log text",
        },
        ...errors,
      },
    }),
    async (c) => {
      const { name } = c.req.valid("param");
      const { tail, follow, runner } = c.req.valid("query");
      await boxes.ownContainer(name, runner);
      if (follow === "0") {
        let text = "";
        for await (const chunk of boxes.logs(name, { tail, follow: false, runner })) text += chunk;
        return c.text(text, 200);
      }
      const ac = new AbortController();
      c.req.raw.signal.addEventListener("abort", () => ac.abort());
      const enc = new TextEncoder();
      const stream = new ReadableStream({
        async start(controller) {
          const ping = setInterval(
            () => controller.enqueue(enc.encode(": keep-alive\n\n")),
            30_000,
          );
          ac.signal.addEventListener("abort", () => clearInterval(ping));
          try {
            for await (const chunk of boxes.logs(name, {
              tail,
              follow: true,
              signal: ac.signal,
              runner,
            })) {
              controller.enqueue(enc.encode(`data: ${JSON.stringify(chunk)}\n\n`));
            }
          } catch {
            // client went away
          }
          clearInterval(ping);
          try {
            controller.close();
          } catch {
            // already closed
          }
        },
        cancel() {
          ac.abort();
        },
      });
      return new Response(stream, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      }) as never;
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/containers/{name}/restart",
      tags: ["Monitor"],
      summary: "Restart a box or helper container (on a given runner: shared helpers run on each)",
      request: {
        params: containerParam,
        query: z.object({ runner: z.string().max(60).optional() }),
      },
      responses: { 204: { description: "Restarted" }, ...errors },
    }),
    async (c) => {
      await boxes.restartContainer(
        c.req.valid("param").name,
        c.get("actor"),
        c.req.valid("query").runner,
      );
      return c.body(null, 204);
    },
  );

  // ---- leases
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/leases",
      tags: ["Leases"],
      summary: "Current leases on helpers",
      responses: { 200: json(z.array(leaseSchema), "Leases"), 401: errors[401] },
    }),
    (c) => c.json(leases.list(), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/leases",
      tags: ["Leases"],
      summary: "Reserve a helper of a project (holder: who has it, e.g. your name)",
      request: body(leaseRequestSchema.extend({ project: z.string().min(1).max(40) })),
      responses: { 200: json(leaseSchema, "Lease"), ...errors },
    }),
    (c) => {
      const input = c.req.valid("json");
      const h = helpers.get(input.project, input.helper);
      return c.json(
        leases.acquire(
          {
            container: h.container,
            helper: h.name,
            holder: input.holder,
            purpose: input.purpose,
            minutes: input.minutes,
            project: input.project,
          },
          c.get("actor"),
        ),
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/leases/{leaseId}",
      tags: ["Leases"],
      summary: "Release a lease, whoever holds it",
      request: {
        params: z.object({
          leaseId: z.coerce
            .number()
            .int()
            .openapi({ param: { name: "leaseId", in: "path" } }),
        }),
      },
      responses: { 204: { description: "Released" }, ...errors },
    }),
    (c) => {
      leases.releaseById(c.req.valid("param").leaseId, c.get("actor"));
      return c.body(null, 204);
    },
  );

  // ---- settings
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/settings/ssh-keys",
      tags: ["Settings"],
      summary: "Public SSH keys that may log in to every box",
      responses: { 200: json(sshKeysSchema, "Keys"), 401: errors[401] },
    }),
    (c) => c.json({ keys: settings.get<string>("sshKeys") ?? "" }, 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/settings/ssh-keys",
      tags: ["Settings"],
      summary: "Set the public SSH keys for every box (running boxes pick them up on recreate)",
      request: body(sshKeysSchema),
      responses: { 200: json(sshKeysSchema, "Keys"), ...errors },
    }),
    (c) => {
      const keys = c.req.valid("json").keys.trim();
      const bad = keys
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"))
        .find((l) => !/^(ssh-|ecdsa-|sk-)\S+ [A-Za-z0-9+/=]+( .*)?$/.test(l));
      if (bad)
        throw new HttpError(400, "bad_request", `Not a public SSH key: ${bad.slice(0, 40)}…`);
      settings.set("sshKeys", keys);
      void boxes.sync();
      return c.json({ keys }, 200);
    },
  );

  // ---- the box API: what agents in a box may do (token from AGENTBOX_TOKEN)
  const boxProject = (c: { get(k: "boxProject"): string | null }) => {
    const p = c.get("boxProject");
    if (!p) throw new HttpError(401, "unauthorized", "Box token required");
    return p;
  };
  const boxHelper = z.object({
    name: z.string(),
    plugin: z.string(),
    host: z.string(),
    shared: z.boolean(),
    status: z.string(),
    agentControl: z.boolean(),
    lease: leaseSchema.nullable(),
  });

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/box/helpers",
      tags: ["Box API"],
      summary: "For agents in a box: the project's helpers, their state and leases",
      responses: { 200: json(z.array(boxHelper), "Helpers"), 401: errors[401] },
    }),
    (c) => {
      const project = boxProject(c);
      const status = boxes.status(project);
      const byName = new Map(status.containers.map((x) => [x.helper, x]));
      return c.json(
        helpers.list(project).map((h) => {
          const info = byName.get(h.name);
          return {
            name: h.name,
            plugin: h.plugin,
            host: h.name,
            shared: h.shared,
            status: info?.status ?? "missing",
            agentControl: info?.agentControl ?? false,
            lease: info?.lease ?? null,
          };
        }),
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/box/helpers/{name}/logs",
      tags: ["Box API"],
      summary: "For agents in a box: a helper's logs (if its plugin allows it)",
      request: {
        params: helperNameParam,
        query: z.object({ tail: z.coerce.number().int().min(1).max(5000).default(300) }),
      },
      responses: {
        200: { content: { "text/plain": { schema: z.string() } }, description: "Log" },
        ...errors,
      },
    }),
    async (c) => {
      const project = boxProject(c);
      const { name } = c.req.valid("param");
      const h = helpers.get(project, name);
      const info = boxes.status(project).containers.find((x) => x.helper === name);
      if (!info?.agentControl) {
        throw new HttpError(403, "forbidden", `Agents may not read the logs of ${name}`);
      }
      let text = "";
      for await (const chunk of boxes.logs(h.container, {
        tail: c.req.valid("query").tail,
        follow: false,
      })) {
        text += chunk;
      }
      return c.text(text, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/box/helpers/{name}/restart",
      tags: ["Box API"],
      summary:
        "For agents in a box: restart a helper (if its plugin allows it and nobody else holds it)",
      request: {
        params: helperNameParam,
        ...body(
          z.object({ holder: z.string().max(100).optional(), force: z.boolean().optional() }),
        ),
      },
      responses: { 204: { description: "Restarted" }, ...errors },
    }),
    async (c) => {
      const project = boxProject(c);
      await boxes.helperRestart(
        project,
        c.req.valid("param").name,
        c.get("actor"),
        c.req.valid("json"),
      );
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/box/leases",
      tags: ["Box API"],
      summary: "For agents in a box: lease a helper (or extend your lease)",
      request: body(leaseRequestSchema),
      responses: { 200: json(leaseSchema, "Lease"), ...errors },
    }),
    (c) => {
      const project = boxProject(c);
      const input = c.req.valid("json");
      const h = helpers.get(project, input.helper);
      return c.json(
        leases.acquire(
          {
            container: h.container,
            helper: h.name,
            holder: input.holder,
            purpose: input.purpose,
            minutes: input.minutes,
            project,
          },
          c.get("actor"),
        ),
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/box/leases/{name}",
      tags: ["Box API"],
      summary: "For agents in a box: release your lease",
      request: {
        params: helperNameParam,
        query: z.object({ holder: z.string().min(1).max(100) }),
      },
      responses: { 204: { description: "Released" }, ...errors },
    }),
    (c) => {
      const project = boxProject(c);
      const h = helpers.get(project, c.req.valid("param").name);
      leases.release(h.container, c.get("actor"), c.req.valid("query").holder);
      return c.body(null, 204);
    },
  );
}

export function followRoutes(app: OpenAPIHono<Env>, follows: Follows): void {
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/projects/{id}/follow",
      tags: ["Following"],
      summary: "The .agentbox.yaml the project follows, and whether a newer one is waiting",
      request: { params: idParam },
      responses: { 200: json(followSchema, "Follow"), ...errors },
    }),
    (c) => c.json(follows.view(c.req.valid("param").id), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/projects/{id}/follow",
      tags: ["Following"],
      summary:
        "Follow a repository's .agentbox.yaml on a branch (default: its base branch), or stop",
      request: { params: idParam, ...body(followSetSchema) },
      responses: { 200: json(followSchema, "Follow"), ...errors },
    }),
    async (c) =>
      c.json(await follows.set(c.req.valid("param").id, c.req.valid("json"), c.get("actor")), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/projects/{id}/follow/check",
      tags: ["Following"],
      summary: "Check now whether the followed file changed",
      request: { params: idParam },
      responses: { 200: json(followSchema, "Follow"), ...errors },
    }),
    async (c) => c.json(await follows.check(c.req.valid("param").id), 200),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/projects/{id}/suggestions",
      tags: ["Following"],
      summary:
        "Changes the newer file suggests, per section; conflicts where the project changed too",
      request: { params: idParam },
      responses: { 200: json(suggestionsSchema.nullable(), "Suggestions, or null"), ...errors },
    }),
    (c) => c.json(follows.suggestions(c.req.valid("param").id), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/projects/{id}/suggestions/apply",
      tags: ["Following"],
      summary: "Take the chosen sections from the newer file; the others keep the project's values",
      request: { params: idParam, ...body(applySuggestionsSchema) },
      responses: {
        200: json(z.object({ project: projectSchema, notes: z.array(z.string()) }), "Applied"),
        ...errors,
      },
    }),
    (c) => {
      const id = c.req.valid("param").id;
      const { notes } = follows.apply(id, c.req.valid("json").sections, c.get("actor"));
      return c.json({ project: follows.project(id), notes }, 200);
    },
  );
}
