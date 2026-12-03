import type { Actor } from "@agentbox/shared";
import { apiErrorSchema } from "@agentbox/shared";
import { z } from "@hono/zod-openapi";
import type { Access } from "./access.ts";
import type { SignedIn } from "./auth.ts";

export type Env = {
  Variables: {
    signedIn: SignedIn | null;
    actor: Actor;
    boxProject: string | null;
    access: Access;
  };
};

export const errorBody = (code: string, message: string) => ({ error: { code, message } });
export const json = <T extends z.ZodType>(schema: T, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
export const body = <T extends z.ZodType>(schema: T) => ({
  body: { content: { "application/json": { schema } }, required: true },
});
export const errors = {
  400: json(apiErrorSchema, "Invalid request"),
  401: json(apiErrorSchema, "Not signed in"),
  403: json(apiErrorSchema, "Not allowed"),
  404: json(apiErrorSchema, "Not found"),
};
export const idParam = z.object({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,39}$/)
    .openapi({ param: { name: "id", in: "path" } }),
});
export const repoParam = idParam.extend({
  repoId: z.coerce
    .number()
    .int()
    .openapi({ param: { name: "repoId", in: "path" } }),
});
