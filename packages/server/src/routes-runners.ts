import {
  moveRequestSchema,
  moveStateSchema,
  placementSchema,
  placementSetSchema,
  runnerJoinRequestSchema,
  runnerJoinTokenSchema,
  runnerPatchSchema,
  runnerSchema,
  snapshotSchema,
  snapshotSettingsSchema,
} from "@agentbox/shared";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { body, type Env, errors, idParam, json } from "./http.ts";
import type { Projects } from "./projects.ts";
import { siteOf } from "./routes-access.ts";
import type { Runners } from "./runners.ts";
import type { Snapshots } from "./snapshots.ts";

const runnerParam = z.object({
  id: z
    .string()
    .min(1)
    .max(60)
    .openapi({ param: { name: "id", in: "path" } }),
});

const snapshotParam = z.object({
  id: z.string().openapi({ param: { name: "id", in: "path" } }),
  snapshot: z.coerce
    .number()
    .int()
    .openapi({ param: { name: "snapshot", in: "path" } }),
});

export function runnerRoutes(
  app: OpenAPIHono<Env>,
  s: { runners: Runners; snapshots: Snapshots; projects: Projects },
) {
  const { runners, snapshots } = s;

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/runners",
      tags: ["Runners"],
      summary: "The runners: the built-in one and those on other machines",
      responses: { 200: json(z.array(runnerSchema), "Runners"), ...errors },
    }),
    (c) => c.json(runners.list(), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/runners/join-tokens",
      tags: ["Runners"],
      summary: "A one-time token (an hour) and a compose file to add a runner on another machine",
      request: body(runnerJoinRequestSchema),
      responses: { 201: json(runnerJoinTokenSchema, "Join token"), ...errors },
    }),
    (c) => {
      const url = process.env.AGENTBOX_PUBLIC_URL?.replace(/\/+$/, "") || siteOf(c).origin;
      return c.json(runners.createJoin(c.req.valid("json").name, url, c.get("actor")), 201);
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/api/v1/runners/{id}",
      tags: ["Runners"],
      summary: "Rename a runner, or let it take no new boxes (draining)",
      request: { params: runnerParam, ...body(runnerPatchSchema) },
      responses: { 200: json(runnerSchema, "Runner"), ...errors },
    }),
    (c) =>
      c.json(runners.update(c.req.valid("param").id, c.req.valid("json"), c.get("actor")), 200),
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/runners/{id}",
      tags: ["Runners"],
      summary:
        "Remove a runner. With force, projects whose data is there start from their last snapshot",
      request: {
        params: runnerParam,
        query: z.object({ force: z.enum(["true", "false"]).optional() }),
      },
      responses: { 204: { description: "Removed" }, ...errors },
    }),
    (c) => {
      runners.remove(
        c.req.valid("param").id,
        c.req.valid("query").force === "true",
        c.get("actor"),
      );
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/projects/{id}/placement",
      tags: ["Runners"],
      summary: "Where the project runs, where it may run, and a move in progress",
      request: { params: idParam },
      responses: { 200: json(placementSchema, "Placement"), ...errors },
    }),
    (c) => c.json(snapshots.placement(c.req.valid("param").id), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/projects/{id}/placement",
      tags: ["Runners"],
      summary:
        "Pin the project to a runner (null: agentbox picks one), turn its snapshots on or off",
      request: { params: idParam, ...body(placementSetSchema) },
      responses: { 200: json(placementSchema, "Placement"), ...errors },
    }),
    (c) =>
      c.json(
        snapshots.setPlacement(c.req.valid("param").id, c.req.valid("json"), c.get("actor")),
        200,
      ),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/projects/{id}/move",
      tags: ["Runners"],
      summary:
        "Move the project to another runner: stop, snapshot, restore there, start again if it ran",
      request: { params: idParam, ...body(moveRequestSchema) },
      responses: { 202: json(moveStateSchema, "Moving"), ...errors },
    }),
    (c) => {
      const { to, fromSnapshot } = c.req.valid("json");
      return c.json(
        snapshots.move(c.req.valid("param").id, to, Boolean(fromSnapshot), c.get("actor")),
        202,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/projects/{id}/snapshots",
      tags: ["Runners"],
      summary: "The project's snapshots, newest first",
      request: { params: idParam },
      responses: { 200: json(z.array(snapshotSchema), "Snapshots"), ...errors },
    }),
    (c) => c.json(snapshots.list(c.req.valid("param").id), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/projects/{id}/snapshots",
      tags: ["Runners"],
      summary: "Take a snapshot now (the box must be stopped)",
      request: { params: idParam },
      responses: { 201: json(snapshotSchema, "Snapshot"), ...errors },
    }),
    async (c) =>
      c.json(await snapshots.snapshot(c.req.valid("param").id, "manual", c.get("actor")), 201),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/projects/{id}/snapshots/{snapshot}/restore",
      tags: ["Runners"],
      summary:
        "Restore a snapshot: the project's data is replaced with it (the box must be stopped)",
      request: { params: snapshotParam },
      responses: { 204: { description: "Restored" }, ...errors },
    }),
    async (c) => {
      const { id, snapshot } = c.req.valid("param");
      await snapshots.restore(id, snapshot, c.get("actor"));
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/settings/snapshots",
      tags: ["Runners"],
      summary: "When snapshots are taken and how many are kept",
      responses: { 200: json(snapshotSettingsSchema, "Snapshot settings"), ...errors },
    }),
    (c) => c.json(snapshots.config(), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/settings/snapshots",
      tags: ["Runners"],
      summary: "Change when snapshots are taken and how many are kept",
      request: body(snapshotSettingsSchema),
      responses: { 200: json(snapshotSettingsSchema, "Snapshot settings"), ...errors },
    }),
    (c) => c.json(snapshots.setConfig(c.req.valid("json"), c.get("actor")), 200),
  );
}
