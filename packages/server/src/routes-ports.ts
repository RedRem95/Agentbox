import {
  appPortSettingsInfoSchema,
  appPortSettingsSchema,
  portAnnounceSchema,
  projectPortsSchema,
} from "@agentbox/shared";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Boxes } from "./boxes.ts";
import { body, type Env, errors, idParam, json } from "./http.ts";
import type { Ports } from "./ports.ts";

const portParam = idParam.extend({
  port: z.coerce
    .number()
    .int()
    .min(1)
    .max(65535)
    .openapi({ param: { name: "port", in: "path" } }),
});

export function portRoutes(app: OpenAPIHono<Env>, s: { ports: Ports; boxes: Boxes }) {
  const { ports, boxes } = s;
  const range = () => {
    const r = boxes.appRange();
    return { range: `${r.from}-${r.to}`, bind: r.bind };
  };

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/settings/app-ports",
      tags: ["Ports"],
      summary: "How many app ports each box gets, and the range they come from",
      responses: { 200: json(appPortSettingsInfoSchema, "Settings"), ...errors },
    }),
    (c) => c.json({ count: ports.defaultCount(), ...range() }, 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/settings/app-ports",
      tags: ["Ports"],
      summary: "Change how many app ports each box gets (projects can say otherwise)",
      request: body(appPortSettingsSchema),
      responses: { 200: json(appPortSettingsInfoSchema, "Settings"), ...errors },
    }),
    (c) => {
      ports.setDefaultCount(c.req.valid("json").count, c.get("actor"));
      return c.json({ count: ports.defaultCount(), ...range() }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/projects/{id}/ports",
      tags: ["Ports"],
      summary: "The box's app ports and what listens in it",
      request: { params: idParam },
      responses: { 200: json(projectPortsSchema, "Ports"), ...errors },
    }),
    async (c) => c.json(await ports.list(c.req.valid("param").id), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/projects/{id}/ports",
      tags: ["Ports"],
      summary: "How many app ports this box gets (null: the default). Applies with a recreate.",
      request: {
        params: idParam,
        ...body(z.object({ count: z.number().int().min(0).max(20).nullable() })),
      },
      responses: { 200: json(projectPortsSchema, "Ports"), ...errors },
    }),
    async (c) => {
      const id = c.req.valid("param").id;
      ports.setCount(id, c.req.valid("json").count, c.get("actor"));
      return c.json(await ports.list(id), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/projects/{id}/ports/{port}/screenshot",
      tags: ["Ports"],
      summary:
        "A screenshot of http://localhost:<port>/ inside the box. No interaction, no login; an error page if nothing serves HTML.",
      request: {
        params: portParam,
        query: z.object({
          device: z.enum(["desktop", "phone"]).default("desktop"),
          fresh: z.enum(["0", "1"]).optional(),
        }),
      },
      responses: {
        200: {
          content: { "image/png": { schema: z.string().openapi({ format: "binary" }) } },
          description: "PNG; X-Agentbox-Via says whether the box's browser took it",
        },
        ...errors,
      },
    }),
    async (c) => {
      const { id, port } = c.req.valid("param");
      const { device, fresh } = c.req.valid("query");
      const shot = await ports.screenshot(id, port, device, fresh === "1");
      return c.body(shot.png as unknown as ArrayBuffer, 200, {
        "content-type": "image/png",
        "cache-control": "private, max-age=5",
        "x-agentbox-via": shot.via,
        "x-agentbox-taken-at": shot.at,
      });
    },
  );

  // ---- from the box (agentbox MCP server: app_ports, announce_port)
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/box/ports",
      tags: ["Box"],
      summary: "This box's app ports and what listens on them",
      responses: { 200: json(projectPortsSchema, "Ports"), 401: errors[401] },
    }),
    async (c) => c.json(await ports.list(c.get("boxProject") as string), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/box/ports",
      tags: ["Box"],
      summary: "Say what runs on a port, for the user's port list",
      request: body(portAnnounceSchema),
      responses: { 200: json(z.object({ ok: z.boolean() }), "Done"), ...errors },
    }),
    (c) => {
      const input = c.req.valid("json");
      ports.announce(c.get("boxProject") as string, input.port, input.label, input.session ?? null);
      return c.json({ ok: true }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/box/ports/{port}",
      tags: ["Box"],
      summary: "Forget what was said about a port",
      request: {
        params: z.object({
          port: z.coerce
            .number()
            .int()
            .openapi({ param: { name: "port", in: "path" } }),
        }),
      },
      responses: { 200: json(z.object({ ok: z.boolean() }), "Done"), ...errors },
    }),
    (c) => {
      ports.forget(c.get("boxProject") as string, c.req.valid("param").port);
      return c.json({ ok: true }, 200);
    },
  );
}
