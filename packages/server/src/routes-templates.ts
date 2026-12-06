import {
  type Helper,
  type Project,
  templateCreateSchema,
  templatePatchSchema,
  templateSchema,
} from "@agentbox/shared";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { checkProject } from "./access.ts";
import { body, type Env, errors, json } from "./http.ts";
import type { ApiCall, ToolSet } from "./mcp-server.ts";
import type { Templates } from "./templates.ts";

const templateParam = z.object({
  tid: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,79}$/)
    .openapi({ param: { name: "tid", in: "path" } }),
});

export function templateRoutes(
  app: OpenAPIHono<Env>,
  templates: Templates,
  project: (id: string) => { p: Project; helpers: Helper[] },
) {
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/templates",
      tags: ["Templates"],
      summary: "Project templates: saved and imported ones, then the built-in starters",
      responses: { 200: json(z.array(templateSchema), "Templates"), ...errors },
    }),
    (c) => c.json(templates.list(), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/templates",
      tags: ["Templates"],
      summary:
        "Save a template: from a project (its configuration without repositories) or from project YAML",
      request: body(templateCreateSchema),
      responses: { 201: json(templateSchema, "Template"), ...errors },
    }),
    (c) => {
      const input = c.req.valid("json");
      if ("project" in input) checkProject(c, input.project);
      return c.json(templates.create(input, c.get("actor"), project), 201);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/templates/{tid}",
      tags: ["Templates"],
      summary: "One template",
      request: { params: templateParam },
      responses: { 200: json(templateSchema, "Template"), ...errors },
    }),
    (c) => c.json(templates.get(c.req.valid("param").tid), 200),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/templates/{tid}/export",
      tags: ["Templates"],
      summary: "The template as YAML, to import elsewhere",
      request: { params: templateParam },
      responses: {
        200: { content: { "application/yaml": { schema: z.string() } }, description: "YAML" },
        ...errors,
      },
    }),
    (c) => {
      const t = templates.get(c.req.valid("param").tid);
      c.header("content-disposition", `attachment; filename="${t.id}.agentbox.yaml"`);
      return c.body(t.yaml, 200, { "content-type": "application/yaml; charset=utf-8" });
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/api/v1/templates/{tid}",
      tags: ["Templates"],
      summary: "Rename or change a saved template; hide or show a built-in one",
      request: { params: templateParam, ...body(templatePatchSchema) },
      responses: { 200: json(templateSchema, "Template"), ...errors },
    }),
    (c) =>
      c.json(templates.update(c.req.valid("param").tid, c.req.valid("json"), c.get("actor")), 200),
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/templates/{tid}",
      tags: ["Templates"],
      summary: "Delete a saved template (built-in ones can only be hidden)",
      request: { params: templateParam },
      responses: { 200: json(z.object({ ok: z.boolean() }), "Deleted"), ...errors },
    }),
    (c) => {
      templates.remove(c.req.valid("param").tid, c.get("actor"));
      return c.json({ ok: true }, 200);
    },
  );
}

export const templateTools: ToolSet = (server, _api: ApiCall, safe) => {
  server.registerTool(
    "list_templates",
    {
      description:
        "Project templates (built-in starters and saved ones): what each sets up. To start a project from one, POST /api/v1/drafts with {template} and then create the project from the draft.",
      inputSchema: {},
    },
    safe(async () => {
      const list = (await _api("GET", "/api/v1/templates")) as {
        id: string;
        name: string;
        description: string;
        builtin: boolean;
        hidden: boolean;
        summary: unknown;
      }[];
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              list
                .filter((t) => !t.hidden)
                .map(({ id, name, description, builtin, summary }) => ({
                  id,
                  name,
                  description,
                  builtin,
                  summary,
                })),
              null,
              2,
            ),
          },
        ],
      };
    }),
  );
};
