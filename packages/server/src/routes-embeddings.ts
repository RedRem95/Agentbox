import {
  embeddingSettingsInputSchema,
  embeddingSettingsSchema,
  embeddingTestSchema,
} from "@agentbox/shared";
import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import type { Embeddings } from "./embeddings.ts";
import { body, type Env, errors, json } from "./http.ts";

/** Settings › General › Embeddings: the optional external API for search by meaning. */
export function embeddingRoutes(app: OpenAPIHono<Env>, e: Embeddings) {
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/settings/embeddings",
      tags: ["Settings"],
      summary: "The embedding API for search by meaning (never the key) and how far it got",
      responses: { 200: json(embeddingSettingsSchema, "Embeddings"), ...errors },
    }),
    (c) => c.json(e.view(), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/settings/embeddings",
      tags: ["Settings"],
      summary:
        "Set up an OpenAI-compatible embedding API (base URL, model, key), or switch it off with baseUrl null",
      request: body(embeddingSettingsInputSchema),
      responses: { 200: json(embeddingSettingsSchema, "Embeddings"), ...errors },
    }),
    (c) => c.json(e.set(c.req.valid("json"), c.get("actor")), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/settings/embeddings/test",
      tags: ["Settings"],
      summary: "Embed one short text with the stored settings",
      responses: { 200: json(embeddingTestSchema, "Result"), ...errors },
    }),
    async (c) => c.json(await e.test(), 200),
  );
}
