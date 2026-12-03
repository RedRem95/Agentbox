import { createHmac, randomBytes } from "node:crypto";
import {
  type Actor,
  type Webhook,
  type WebhookDelivery,
  type WebhookEvent,
  type WebhookInput,
  webhookEventSchema,
} from "@agentbox/shared";
import { eq } from "drizzle-orm";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { webhooks } from "./db/schema.ts";
import { notFound } from "./errors.ts";
import type { Vault } from "./vault.ts";

const SCOPE = "webhook";
const KEEP = 20;
const TIMEOUT_MS = 10_000;
/** Waits before the 2nd and 3rd attempt. */
const RETRIES_MS = [5_000, 60_000];

type Row = typeof webhooks.$inferSelect;

export interface WebhookPayload {
  id: string;
  event: WebhookEvent | "ping";
  at: string;
  project: string | null;
  data: Record<string, unknown>;
}

/** HMAC-SHA256 of the body with the webhook's secret, as sent in X-Agentbox-Signature. */
export function sign(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

/** Posts events to the URLs the user registered, signed with a secret per webhook. */
export class Webhooks {
  /** Tests replace this. */
  fetch: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init);
  retries = RETRIES_MS;

  constructor(
    private db: Db,
    private vault: Vault,
  ) {}

  private view(r: Row): Webhook {
    return {
      id: r.id,
      name: r.name,
      url: r.url,
      events: r.events.map((e) => webhookEventSchema.parse(e)),
      projects: r.projects ?? null,
      enabled: r.enabled,
      createdAt: r.createdAt,
      deliveries: r.deliveries as WebhookDelivery[],
    };
  }

  private row(id: number): Row {
    const r = this.db.select().from(webhooks).where(eq(webhooks.id, id)).get();
    if (!r) throw notFound("Webhook");
    return r;
  }

  list(): Webhook[] {
    return this.db
      .select()
      .from(webhooks)
      .all()
      .map((r) => this.view(r));
  }

  get(id: number): Webhook {
    return this.view(this.row(id));
  }

  create(input: WebhookInput, actor: Actor): { webhook: Webhook; secret: string } {
    const r = this.db.insert(webhooks).values(input).returning().get();
    const secret = this.renew(r.id);
    record(this.db, actor, "webhook.create", input.name, { url: input.url, events: input.events });
    return { webhook: this.view(r), secret };
  }

  update(id: number, input: WebhookInput, actor: Actor): Webhook {
    this.row(id);
    this.db.update(webhooks).set(input).where(eq(webhooks.id, id)).run();
    record(this.db, actor, "webhook.update", input.name, { url: input.url, events: input.events });
    return this.get(id);
  }

  remove(id: number, actor: Actor): void {
    const r = this.row(id);
    this.db.delete(webhooks).where(eq(webhooks.id, id)).run();
    this.vault.remove(SCOPE, String(id));
    record(this.db, actor, "webhook.delete", r.name);
  }

  /** A new signing secret; the old one stops working at once. */
  renew(id: number, actor?: Actor): string {
    const secret = `whsec_${randomBytes(24).toString("base64url")}`;
    this.vault.set(SCOPE, String(id), secret);
    if (actor) record(this.db, actor, "webhook.secret", this.row(id).name);
    return secret;
  }

  /** Sends an event to every enabled webhook that wants it. Never throws, never waits. */
  emit(event: WebhookEvent, project: string | null, data: Record<string, unknown>): void {
    for (const r of this.db.select().from(webhooks).where(eq(webhooks.enabled, true)).all()) {
      if (!r.events.includes(event)) continue;
      if (project && r.projects && !r.projects.includes(project)) continue;
      void this.deliver(r.id, this.payload(event, project, data));
    }
  }

  /** A "ping" to one webhook, answered with the result of the first attempt. */
  async test(id: number): Promise<WebhookDelivery> {
    this.row(id);
    return this.attempt(id, this.payload("ping", null, { message: "Test from agentbox" }));
  }

  private payload(
    event: WebhookPayload["event"],
    project: string | null,
    data: Record<string, unknown>,
  ): WebhookPayload {
    return {
      id: randomBytes(9).toString("base64url"),
      event,
      at: new Date().toISOString(),
      project,
      data,
    };
  }

  private async deliver(id: number, payload: WebhookPayload): Promise<void> {
    for (let i = 0; ; i++) {
      const d = await this.attempt(id, payload);
      if (d.status !== null && d.status < 300) return;
      const wait = this.retries[i];
      if (wait === undefined) return;
      await Bun.sleep(wait);
      if (!this.db.select().from(webhooks).where(eq(webhooks.id, id)).get()?.enabled) return;
    }
  }

  private async attempt(id: number, payload: WebhookPayload): Promise<WebhookDelivery> {
    const r = this.db.select().from(webhooks).where(eq(webhooks.id, id)).get();
    const secret = this.vault.get(SCOPE, String(id));
    const started = Date.now();
    let delivery: WebhookDelivery;
    if (!r || !secret) {
      delivery = { at: payload.at, event: payload.event, status: null, error: "gone", ms: 0 };
      return delivery;
    }
    const body = JSON.stringify(payload);
    try {
      const res = await this.fetch(r.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "agentbox-webhook",
          "x-agentbox-event": payload.event,
          "x-agentbox-delivery": payload.id,
          "x-agentbox-signature": sign(secret, body),
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      delivery = {
        at: new Date().toISOString(),
        event: payload.event,
        status: res.status,
        error: res.status < 300 ? null : `HTTP ${res.status}`,
        ms: Date.now() - started,
      };
    } catch (e) {
      delivery = {
        at: new Date().toISOString(),
        event: payload.event,
        status: null,
        error: (e as Error).message,
        ms: Date.now() - started,
      };
    }
    const now = this.db.select().from(webhooks).where(eq(webhooks.id, id)).get();
    if (now) {
      const deliveries = [delivery, ...(now.deliveries as WebhookDelivery[])].slice(0, KEEP);
      this.db.update(webhooks).set({ deliveries }).where(eq(webhooks.id, id)).run();
    }
    return delivery;
  }
}
