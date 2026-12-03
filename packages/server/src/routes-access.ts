import {
  answerRightSchema,
  auditEventSchema,
  passkeySchema,
  projectTokenSchema,
  tokenCreatedSchema,
  tokenCreateSchema,
  tokenSchema,
  webhookDeliverySchema,
  webhookInputSchema,
  webhookSchema,
  webhookSecretSchema,
} from "@agentbox/shared";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import type { Context } from "hono";
import { setCookie } from "hono/cookie";
import { auditActors, listAudit, record } from "./audit.ts";
import { type Auth, SESSION_COOKIE, type SignedIn, sessionMaxAge } from "./auth.ts";
import type { Db } from "./db/index.ts";
import { HttpError } from "./errors.ts";
import { body, type Env, errors, idParam, json } from "./http.ts";
import type { Passkeys, Site } from "./passkeys.ts";
import type { Projects } from "./projects.ts";
import type { Tokens } from "./tokens.ts";
import type { Webhooks } from "./webhooks.ts";

export interface AccessServices {
  db: Db;
  auth: Auth;
  tokens: Tokens;
  passkeys: Passkeys;
  webhooks: Webhooks;
  projects: Projects;
}

const tokenParam = z.object({
  tokenId: z.coerce
    .number()
    .int()
    .openapi({ param: { name: "tokenId", in: "path" } }),
});
const webhookParam = z.object({
  webhookId: z.coerce
    .number()
    .int()
    .openapi({ param: { name: "webhookId", in: "path" } }),
});

/** The browser's view of this server, for WebAuthn: AGENTBOX_PUBLIC_URL or the request. */
export function siteOf(c: Context<Env>): Site {
  const pub = process.env.AGENTBOX_PUBLIC_URL;
  let origin: string;
  if (pub) {
    origin = new URL(pub).origin;
  } else {
    const url = new URL(c.req.url);
    const proto = c.req.header("x-forwarded-proto") ?? url.protocol.replace(":", "");
    const host = c.req.header("x-forwarded-host") ?? c.req.header("host") ?? url.host;
    origin = `${proto}://${host}`;
  }
  return { origin, rpId: new URL(origin).hostname };
}

function user(c: Context<Env>): SignedIn {
  const s = c.get("signedIn");
  if (!s) throw new HttpError(401, "unauthorized", "Sign in first");
  return s;
}

export function accessRoutes(app: OpenAPIHono<Env>, s: AccessServices) {
  const { tokens, passkeys, webhooks, db } = s;

  // ---- API tokens
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/tokens",
      tags: ["Tokens"],
      summary: "API tokens (never their secret)",
      responses: { 200: json(z.array(tokenSchema), "Tokens"), ...errors },
    }),
    (c) => c.json(tokens.list(), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/tokens",
      tags: ["Tokens"],
      summary: "Create a token. Its rights can't be changed later; the secret is shown only now.",
      request: body(tokenCreateSchema),
      responses: { 201: json(tokenCreatedSchema, "Token with its secret"), ...errors },
    }),
    (c) => c.json(tokens.create(c.req.valid("json"), c.get("actor")), 201),
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/tokens/{tokenId}",
      tags: ["Tokens"],
      summary: "Revoke a token; it stops working at once",
      request: { params: tokenParam },
      responses: { 204: { description: "Revoked" }, ...errors },
    }),
    (c) => {
      tokens.revoke(c.req.valid("param").tokenId, c.get("actor"));
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/projects/{id}/tokens",
      tags: ["Tokens"],
      summary: "Tokens that reach this project and what they may answer in it",
      request: { params: idParam },
      responses: { 200: json(z.array(projectTokenSchema), "Tokens"), ...errors },
    }),
    (c) => {
      const id = c.req.valid("param").id;
      s.projects.get(id);
      return c.json(tokens.forProject(id), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/projects/{id}/tokens/{tokenId}",
      tags: ["Tokens"],
      summary: "Narrow what a token may answer in this project (null: the token's own right)",
      request: {
        params: idParam.merge(tokenParam),
        ...body(z.object({ answers: answerRightSchema.nullable() })),
      },
      responses: { 200: json(z.array(projectTokenSchema), "Tokens"), ...errors },
    }),
    (c) => {
      const { id, tokenId } = c.req.valid("param");
      s.projects.get(id);
      tokens.setLimit(id, tokenId, c.req.valid("json").answers, c.get("actor"));
      return c.json(tokens.forProject(id), 200);
    },
  );

  // ---- passkeys
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/auth/passkeys",
      tags: ["Auth"],
      summary: "Your passkeys",
      responses: { 200: json(z.array(passkeySchema), "Passkeys"), ...errors },
    }),
    (c) => c.json(passkeys.list(user(c).userId), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/auth/passkeys/options",
      tags: ["Auth"],
      summary: "Start adding a passkey: WebAuthn creation options for the browser",
      responses: { 200: json(z.record(z.string(), z.unknown()), "Options"), ...errors },
    }),
    async (c) => {
      const u = user(c);
      const options = await passkeys.registrationOptions(
        { id: u.userId, name: u.username },
        String(u.sessionId),
        siteOf(c),
      );
      return c.json(options as unknown as Record<string, unknown>, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/auth/passkeys",
      tags: ["Auth"],
      summary: "Finish adding a passkey with the browser's answer",
      request: {
        ...body(
          z.object({
            name: z.string().trim().max(60),
            response: z.record(z.string(), z.unknown()),
          }),
        ),
      },
      responses: { 201: json(passkeySchema, "Passkey"), ...errors },
    }),
    async (c) => {
      const u = user(c);
      const input = c.req.valid("json");
      const p = await passkeys.register(
        { id: u.userId, name: u.username },
        String(u.sessionId),
        siteOf(c),
        input.name,
        input.response as unknown as RegistrationResponseJSON,
        c.get("actor"),
      );
      return c.json(p, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/auth/passkeys/{passkeyId}",
      tags: ["Auth"],
      summary: "Remove a passkey",
      request: {
        params: z.object({
          passkeyId: z
            .string()
            .max(1024)
            .openapi({ param: { name: "passkeyId", in: "path" } }),
        }),
      },
      responses: { 204: { description: "Removed" }, ...errors },
    }),
    (c) => {
      passkeys.remove(user(c).userId, c.req.valid("param").passkeyId, c.get("actor"));
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/auth/passkey/options",
      tags: ["Auth"],
      summary: "Start signing in with a passkey",
      responses: {
        200: json(
          z.object({ id: z.string(), options: z.record(z.string(), z.unknown()) }),
          "Challenge",
        ),
      },
    }),
    async (c) => {
      const r = await passkeys.signInOptions(siteOf(c));
      return c.json({ id: r.id, options: r.options as unknown as Record<string, unknown> }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/auth/passkey",
      tags: ["Auth"],
      summary: "Sign in with a passkey; the web UI gets a cookie",
      request: body(
        z.object({ id: z.string().max(100), response: z.record(z.string(), z.unknown()) }),
      ),
      responses: {
        200: json(z.object({ user: z.object({ name: z.string() }) }), "Signed in"),
        401: errors[401],
      },
    }),
    async (c) => {
      const input = c.req.valid("json");
      const r = await passkeys.signIn(
        input.id,
        siteOf(c),
        input.response as unknown as AuthenticationResponseJSON,
      );
      const token = s.auth.startSession(r.userId, "web", null);
      setCookie(c, SESSION_COOKIE, token, {
        httpOnly: true,
        sameSite: "Lax",
        secure: siteOf(c).origin.startsWith("https:"),
        path: "/",
        maxAge: sessionMaxAge,
      });
      record(db, { kind: "user", name: r.username, via: "web" }, "auth.passkey", r.passkey);
      return c.json({ user: { name: r.username } }, 200);
    },
  );

  // ---- webhooks
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/webhooks",
      tags: ["Webhooks"],
      summary: "Webhooks and their last deliveries",
      responses: { 200: json(z.array(webhookSchema), "Webhooks"), ...errors },
    }),
    (c) => c.json(webhooks.list(), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/webhooks",
      tags: ["Webhooks"],
      summary: "Add a webhook; its signing secret is shown only now",
      request: body(webhookInputSchema),
      responses: {
        201: json(z.object({ webhook: webhookSchema, secret: z.string() }), "Webhook"),
        ...errors,
      },
    }),
    (c) => c.json(webhooks.create(c.req.valid("json"), c.get("actor")), 201),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/webhooks/{webhookId}",
      tags: ["Webhooks"],
      summary: "Change a webhook",
      request: { params: webhookParam, ...body(webhookInputSchema) },
      responses: { 200: json(webhookSchema, "Webhook"), ...errors },
    }),
    (c) =>
      c.json(
        webhooks.update(c.req.valid("param").webhookId, c.req.valid("json"), c.get("actor")),
        200,
      ),
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/webhooks/{webhookId}",
      tags: ["Webhooks"],
      summary: "Remove a webhook",
      request: { params: webhookParam },
      responses: { 204: { description: "Removed" }, ...errors },
    }),
    (c) => {
      webhooks.remove(c.req.valid("param").webhookId, c.get("actor"));
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/webhooks/{webhookId}/secret",
      tags: ["Webhooks"],
      summary: "A new signing secret; the old one stops working",
      request: { params: webhookParam },
      responses: { 200: json(webhookSecretSchema, "Secret"), ...errors },
    }),
    (c) => c.json({ secret: webhooks.renew(c.req.valid("param").webhookId, c.get("actor")) }, 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/webhooks/{webhookId}/test",
      tags: ["Webhooks"],
      summary: "Send a ping and return how it went",
      request: { params: webhookParam },
      responses: { 200: json(webhookDeliverySchema, "Delivery"), ...errors },
    }),
    async (c) => c.json(await webhooks.test(c.req.valid("param").webhookId), 200),
  );

  // ---- audit
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/audit",
      tags: ["Audit"],
      summary: "Who did what, newest first",
      request: {
        query: z.object({
          limit: z.coerce.number().int().min(1).max(500).default(100),
          before: z.coerce.number().int().optional(),
          target: z.string().max(200).optional(),
          actor: z.string().max(200).optional(),
          action: z.string().max(100).optional(),
        }),
      },
      responses: { 200: json(z.array(auditEventSchema), "Events"), ...errors },
    }),
    (c) => c.json(listAudit(db, c.req.valid("query")), 200),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/audit/actors",
      tags: ["Audit"],
      summary: "Everyone who appears in the audit log",
      responses: { 200: json(z.array(z.string()), "Names"), ...errors },
    }),
    (c) => c.json(auditActors(db), 200),
  );
}
