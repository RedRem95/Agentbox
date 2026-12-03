import {
  agentPluginSourceSchema,
  pluginSettingsSchema,
  projectPluginsInfoSchema,
  projectPluginsSchema,
  sourcePluginSchema,
} from "@agentbox/shared";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AgentPlugins } from "./agent-plugins.ts";
import { body, type Env, errors, idParam, json } from "./http.ts";

export function agentPluginRoutes(app: OpenAPIHono<Env>, plugins: AgentPlugins) {
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/settings/agent-plugins",
      tags: ["Agents"],
      summary: "Allowed plugin sources and the plugins every project's agents get",
      responses: { 200: json(pluginSettingsSchema, "Agent plugins"), ...errors },
    }),
    (c) => c.json(plugins.defaults(), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/settings/agent-plugins",
      tags: ["Agents"],
      summary: "Change the plugin sources and the default plugins (running boxes follow at once)",
      request: body(pluginSettingsSchema),
      responses: { 200: json(pluginSettingsSchema, "Agent plugins"), ...errors },
    }),
    (c) => c.json(plugins.setDefaults(c.req.valid("json"), c.get("actor")), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/agent-plugins/inspect",
      tags: ["Agents"],
      summary: "Read a marketplace: its name and the plugins it lists",
      request: body(
        agentPluginSourceSchema.pick({ kind: true, url: true, ref: true, marketplace: true }),
      ),
      responses: {
        200: json(
          z.object({ marketplace: z.string().nullable(), plugins: z.array(sourcePluginSchema) }),
          "Marketplace",
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await plugins.inspect(c.req.valid("json")), 200),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/projects/{id}/agent-plugins",
      tags: ["Agents"],
      summary: "The project's agent plugins: defaults, its own, and how installing went",
      request: { params: idParam },
      responses: { 200: json(projectPluginsInfoSchema, "Agent plugins"), ...errors },
    }),
    (c) => c.json(plugins.project(c.req.valid("param").id), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/projects/{id}/agent-plugins",
      tags: ["Agents"],
      summary: "Add plugins for this project or turn default ones off",
      request: { params: idParam, ...body(projectPluginsSchema) },
      responses: { 200: json(projectPluginsInfoSchema, "Agent plugins"), ...errors },
    }),
    (c) =>
      c.json(plugins.setProject(c.req.valid("param").id, c.req.valid("json"), c.get("actor")), 200),
  );
}
