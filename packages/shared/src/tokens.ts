import { z } from "zod";

/**
 * What an API token may do. Fixed when the token is created.
 * - read: everything a signed-in user can see, except secrets
 * - boxes: start, stop and recreate boxes
 * - tasks: create and cancel tasks
 * - sessions: start sessions, send messages, cancel and stop turns
 * - manage: change projects and settings (everything except tokens, passkeys and webhooks);
 *   includes all rights above
 */
export const TOKEN_RIGHTS = ["read", "boxes", "tasks", "sessions", "manage"] as const;
export const tokenRightSchema = z.enum(TOKEN_RIGHTS);
export type TokenRight = z.infer<typeof tokenRightSchema>;

export const TOKEN_RIGHT_LABELS: Record<TokenRight, string> = {
  read: "Read projects, sessions, questions and tasks",
  boxes: "Start and stop boxes",
  tasks: "Create and cancel tasks",
  sessions: "Write into sessions",
  manage: "Change projects and settings",
};

/** What a token may answer: nothing, only the options a question offers, or anything. */
export const ANSWER_RIGHTS = ["none", "options", "any"] as const;
export const answerRightSchema = z.enum(ANSWER_RIGHTS);
export type AnswerRight = z.infer<typeof answerRightSchema>;

export const ANSWER_RIGHT_LABELS: Record<AnswerRight, string> = {
  none: "Nothing",
  options: "Only the offered options",
  any: "Anything",
};

/** The narrower of two answer rights. */
export function narrowerAnswer(a: AnswerRight, b: AnswerRight): AnswerRight {
  return ANSWER_RIGHTS[Math.min(ANSWER_RIGHTS.indexOf(a), ANSWER_RIGHTS.indexOf(b))] ?? "none";
}

const projectId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);

export const tokenCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    rights: z.array(tokenRightSchema).min(1).max(TOKEN_RIGHTS.length),
    answers: answerRightSchema,
    /** null: all projects, also ones created later. */
    projects: z.array(projectId).min(1).max(200).nullable(),
    /** null: never expires. */
    expiresInDays: z.number().int().min(1).max(3650).nullable(),
  })
  .meta({ id: "TokenCreate" });
export type TokenCreate = z.infer<typeof tokenCreateSchema>;

export const tokenSchema = z
  .object({
    id: z.number().int(),
    name: z.string(),
    /** The first characters of the token, to recognise it. */
    prefix: z.string(),
    rights: z.array(tokenRightSchema),
    answers: answerRightSchema,
    projects: z.array(z.string()).nullable(),
    createdAt: z.string(),
    createdBy: z.string(),
    lastUsedAt: z.string().nullable(),
    expiresAt: z.string().nullable(),
  })
  .meta({ id: "Token" });
export type Token = z.infer<typeof tokenSchema>;

/** Only returned once, when the token is created. */
export const tokenCreatedSchema = tokenSchema
  .extend({ secret: z.string() })
  .meta({ id: "TokenCreated" });
export type TokenCreated = z.infer<typeof tokenCreatedSchema>;

/** A token that can reach a project, and what the project lets it answer. */
export const projectTokenSchema = z
  .object({
    token: tokenSchema,
    /** null: the token's own answer right applies. */
    limit: answerRightSchema.nullable(),
    effective: answerRightSchema,
  })
  .meta({ id: "ProjectToken" });
export type ProjectToken = z.infer<typeof projectTokenSchema>;

// ---------------------------------------------------------------- passkeys

export const passkeySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    createdAt: z.string(),
    lastUsedAt: z.string().nullable(),
  })
  .meta({ id: "Passkey" });
export type Passkey = z.infer<typeof passkeySchema>;

// ---------------------------------------------------------------- webhooks

export const WEBHOOK_EVENTS = [
  "question.asked",
  "question.answered",
  "task.created",
  "task.needs_you",
  "task.stalled",
  "task.in_review",
  "task.done",
  "task.cancelled",
  "session.error",
  "box.started",
  "box.stopped",
] as const;
export const webhookEventSchema = z.enum(WEBHOOK_EVENTS);
export type WebhookEvent = z.infer<typeof webhookEventSchema>;

export const WEBHOOK_EVENT_LABELS: Record<WebhookEvent, string> = {
  "question.asked": "An agent asks a question",
  "question.answered": "A question is answered",
  "task.created": "A task is created",
  "task.needs_you": "A task waits for an answer",
  "task.stalled": "A task stalled",
  "task.in_review": "A task's pull request waits for review",
  "task.done": "A task is done",
  "task.cancelled": "A task is cancelled",
  "session.error": "An agent crashed",
  "box.started": "A box started",
  "box.stopped": "A box stopped",
};

export const webhookInputSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    url: z
      .string()
      .trim()
      .url()
      .regex(/^https?:\/\//, "http or https"),
    events: z.array(webhookEventSchema).min(1),
    /** null: all projects. */
    projects: z.array(projectId).min(1).max(200).nullable(),
    enabled: z.boolean(),
  })
  .meta({ id: "WebhookInput" });
export type WebhookInput = z.infer<typeof webhookInputSchema>;

export const webhookDeliverySchema = z.object({
  at: z.string(),
  event: z.string(),
  status: z.number().int().nullable(),
  error: z.string().nullable(),
  ms: z.number().int(),
});
export type WebhookDelivery = z.infer<typeof webhookDeliverySchema>;

export const webhookSchema = webhookInputSchema
  .extend({
    id: z.number().int(),
    createdAt: z.string(),
    deliveries: z.array(webhookDeliverySchema),
  })
  .meta({ id: "Webhook" });
export type Webhook = z.infer<typeof webhookSchema>;

/** Returned once when a webhook is created or its secret is renewed. */
export const webhookSecretSchema = z.object({ secret: z.string() });
