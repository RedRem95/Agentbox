import { ABOUT_COMPONENTS, aboutSchema, REPOSITORY } from "@agentbox/shared";
import { codename } from "@agentbox/shared/codename";
import { LICENSES } from "@agentbox/shared/licenses";
import { VERSION } from "@agentbox/shared/version";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { notFound } from "./errors.ts";
import { type Env, errors, json } from "./http.ts";

/** Settings › About: version, code name, agentbox's license and what it ships. */
export function aboutRoutes(app: OpenAPIHono<Env>) {
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/about",
      tags: ["Meta"],
      summary: "Version, code name, license and the open source packages agentbox ships",
      responses: { 200: json(aboutSchema, "About"), ...errors },
    }),
    (c) =>
      c.json(
        {
          version: VERSION,
          codename: codename(VERSION),
          repository: REPOSITORY,
          license: LICENSES.license,
          packages: LICENSES.packages,
          components: ABOUT_COMPONENTS,
        },
        200,
      ),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/about/texts/{id}",
      tags: ["Meta"],
      summary: "A license text of an open source package",
      request: {
        params: z.object({
          id: z
            .string()
            .regex(/^[0-9a-f]{12}$/)
            .openapi({ param: { name: "id", in: "path" } }),
        }),
      },
      responses: { 200: json(z.object({ text: z.string() }), "License text"), ...errors },
    }),
    (c) => {
      const text = LICENSES.texts[c.req.valid("param").id];
      if (!text) throw notFound("License text");
      return c.json({ text }, 200);
    },
  );
}
