import { rustdeskAddressBookInfoSchema, rustdeskAddressBookSchema } from "@agentbox/shared";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { body, type Env, errors, idParam, json } from "./http.ts";
import type { Projects } from "./projects.ts";
import type { RustDeskAddressBookSync } from "./rustdesk-ab.ts";

export function rustdeskAbRoutes(
  app: OpenAPIHono<Env>,
  s: { ab: RustDeskAddressBookSync; projects: Projects },
) {
  const { ab } = s;
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/settings/rustdesk/address-book",
      tags: ["Desktop"],
      summary: "The RustDesk address book agentbox keeps in sync, and how the last sync went",
      responses: { 200: json(rustdeskAddressBookInfoSchema, "Address book"), ...errors },
    }),
    (c) => c.json(ab.info(), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/settings/rustdesk/address-book",
      tags: ["Desktop"],
      summary:
        "Change the address book: target, accounts (passwords are write-only), alias template, tags",
      request: body(rustdeskAddressBookSchema),
      responses: { 200: json(rustdeskAddressBookInfoSchema, "Address book"), ...errors },
    }),
    (c) => c.json(ab.setConfig(c.req.valid("json"), c.get("actor")), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/settings/rustdesk/address-book/sync",
      tags: ["Desktop"],
      summary: "Sync the address book now",
      responses: { 200: json(rustdeskAddressBookInfoSchema, "Address book"), ...errors },
    }),
    async (c) => {
      await ab.sync();
      return c.json(ab.info(), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/projects/{id}/rustdesk/address-book",
      tags: ["Desktop"],
      summary: "Keep this project's box out of the RustDesk address book, or back in",
      request: { params: idParam, ...body(z.object({ off: z.boolean() })) },
      responses: { 200: json(z.object({ off: z.boolean() }), "Done"), ...errors },
    }),
    (c) => {
      const id = c.req.valid("param").id;
      s.projects.get(id);
      const { off } = c.req.valid("json");
      ab.setOff(id, off, c.get("actor"));
      return c.json({ off }, 200);
    },
  );
}
