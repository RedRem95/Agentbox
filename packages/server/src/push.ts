import type { Actor, PushSubscriptionInput } from "@agentbox/shared";
import { eq } from "drizzle-orm";
import * as webpush from "web-push";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { pushSubscriptions } from "./db/schema.ts";
import type { Vault } from "./vault.ts";

export interface PushMessage {
  title: string;
  body: string;
  /** Path in the web UI to open on click. */
  url: string;
  /** Same tag replaces an earlier notification. */
  tag?: string;
}

type Sender = (
  sub: { endpoint: string; keys: { p256dh: string; auth: string } },
  payload: string,
  vapid: { subject: string; publicKey: string; privateKey: string },
) => Promise<{ statusCode: number }>;

const SCOPE = "push";
// Push services want a contact; the project page, never anything personal.
const SUBJECT = "https://github.com/RedRem95/Agentbox";

/** Web push to every browser that turned notifications on (Settings › General). */
export class Push {
  /** Replaced in tests. */
  sender: Sender = (sub, payload, vapid) =>
    webpush.sendNotification(sub, payload, { vapidDetails: vapid, TTL: 3600 });

  constructor(
    private db: Db,
    private vault: Vault,
  ) {}

  private keys(): { publicKey: string; privateKey: string } {
    let publicKey = this.vault.get(SCOPE, "public");
    let privateKey = this.vault.get(SCOPE, "private");
    if (!publicKey || !privateKey) {
      const k = webpush.generateVAPIDKeys();
      publicKey = k.publicKey;
      privateKey = k.privateKey;
      this.vault.set(SCOPE, "public", publicKey);
      this.vault.set(SCOPE, "private", privateKey);
    }
    return { publicKey, privateKey };
  }

  publicKey(): string {
    return this.keys().publicKey;
  }

  subscribe(sub: PushSubscriptionInput, userAgent: string | null, actor: Actor): void {
    this.db
      .insert(pushSubscriptions)
      .values({ endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth, userAgent })
      .onConflictDoUpdate({
        target: pushSubscriptions.endpoint,
        set: { p256dh: sub.keys.p256dh, auth: sub.keys.auth, userAgent },
      })
      .run();
    record(this.db, actor, "push.subscribe", null, { device: userAgent?.slice(0, 80) ?? null });
  }

  unsubscribe(endpoint: string, actor: Actor): void {
    this.db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint)).run();
    record(this.db, actor, "push.unsubscribe", null);
  }

  count(): number {
    return this.db.select().from(pushSubscriptions).all().length;
  }

  /** Sends to every subscription; gone ones are removed. Never throws. */
  async send(msg: PushMessage): Promise<number> {
    const subs = this.db.select().from(pushSubscriptions).all();
    if (!subs.length) return 0;
    const vapid = { subject: SUBJECT, ...this.keys() };
    const payload = JSON.stringify(msg);
    let sent = 0;
    await Promise.all(
      subs.map(async (s) => {
        try {
          await this.sender(
            { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
            payload,
            vapid,
          );
          sent++;
        } catch (e) {
          const code = (e as { statusCode?: number }).statusCode;
          if (code === 404 || code === 410) {
            this.db
              .delete(pushSubscriptions)
              .where(eq(pushSubscriptions.endpoint, s.endpoint))
              .run();
          }
        }
      }),
    );
    return sent;
  }
}
