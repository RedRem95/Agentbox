import {
  ABOUT_COMPONENTS,
  aboutSchema,
  REPOSITORY,
  releaseNoteSchema,
  updateSettingsSchema,
  updateStatusSchema,
  whatsNewSchema,
} from "@agentbox/shared";
import { codename } from "@agentbox/shared/codename";
import { LICENSES } from "@agentbox/shared/licenses";
import { VERSION } from "@agentbox/shared/version";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { HttpError, notFound } from "./errors.ts";
import { body, type Env, errors, json } from "./http.ts";
import type { Updates } from "./updates.ts";
import { RELEASE_NOTES, type WhatsNew } from "./whats-new.ts";

/**
 * Settings › About: version, code name, agentbox's license and what it ships; release notes,
 * "What's new" after an update, and the daily look for a newer version.
 */
export function aboutRoutes(app: OpenAPIHono<Env>, s: { updates: Updates; whatsNew: WhatsNew }) {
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

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/releases",
      tags: ["Meta"],
      summary: "Release notes up to this version, newest first (from CHANGELOG.md)",
      responses: { 200: json(z.array(releaseNoteSchema), "Releases"), ...errors },
    }),
    (c) => c.json(RELEASE_NOTES, 200),
  );

  const ok = json(z.object({ ok: z.boolean() }), "Done");
  const userId = (c: { get(k: "signedIn"): { userId: number } | null }) => {
    const u = c.get("signedIn");
    if (!u) throw new HttpError(403, "forbidden", "Only a signed-in user has a What's new");
    return u.userId;
  };

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/whats-new",
      tags: ["Meta"],
      summary: "Highlights of every release since the version this user saw last",
      responses: { 200: json(whatsNewSchema, "What's new"), ...errors },
    }),
    (c) => c.json(s.whatsNew.for(userId(c)), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/whats-new/seen",
      tags: ["Meta"],
      summary: "This user has seen what's new in the running version",
      responses: { 200: ok, ...errors },
    }),
    (c) => {
      s.whatsNew.markSeen(userId(c));
      return c.json({ ok: true }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/updates",
      tags: ["Meta"],
      summary: "Whether a newer agentbox is out (looked up once a day)",
      responses: { 200: json(updateStatusSchema, "Updates"), ...errors },
    }),
    (c) => c.json(s.updates.status(), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/settings/updates",
      tags: ["Meta"],
      summary: "Turn the daily look for a newer version on or off",
      request: body(updateSettingsSchema),
      responses: { 200: json(updateStatusSchema, "Updates"), ...errors },
    }),
    (c) => c.json(s.updates.setEnabled(c.req.valid("json").enabled, c.get("actor")), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/updates/check",
      tags: ["Meta"],
      summary: "Look for a newer version now",
      responses: { 200: json(updateStatusSchema, "Updates"), ...errors },
    }),
    async (c) => c.json(await s.updates.check(), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/updates/skip",
      tags: ["Meta"],
      summary: "Stop telling about this version (a later one is told about again)",
      request: body(z.object({ version: z.string().max(100) })),
      responses: { 200: json(updateStatusSchema, "Updates"), ...errors },
    }),
    (c) => c.json(s.updates.skip(c.req.valid("json").version, c.get("actor")), 200),
  );
}
