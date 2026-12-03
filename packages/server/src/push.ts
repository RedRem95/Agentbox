import { createHash } from "node:crypto";
import {
  type Actor,
  PUSH_EVENTS,
  type PushDevice,
  type PushDevicePatch,
  type PushEvent,
  type PushSubscriptionInput,
} from "@agentbox/shared";
import { eq } from "drizzle-orm";
import * as webpush from "web-push";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { pushSubscriptions } from "./db/schema.ts";
import { notFound } from "./errors.ts";
import type { Vault } from "./vault.ts";

export interface PushMessage {
  event: PushEvent;
  /** The project's name: all a notification without text says. */
  project: string;
  title: string;
  body: string;
  /** Path in the web UI to open on click. */
  url: string;
  /** Same tag replaces an earlier notification. */
  tag?: string;
  /** Buttons that answer the question right from the notification. */
  question?: { id: number; actions: { option: string; title: string }[] };
}

/** What the service worker gets (packages/ui/public/sw.js). */
interface Payload {
  title: string;
  body: string;
  url: string;
  tag?: string;
  question?: PushMessage["question"];
  /** Open questions, for the number on the app icon. */
  badge?: number;
}

type Row = typeof pushSubscriptions.$inferSelect;

/** A short, stable ID for a subscription: its endpoint is a secret URL and stays here. */
export const deviceId = (endpoint: string) =>
  createHash("sha256").update(endpoint).digest("hex").slice(0, 16);

/** "Chrome on Android" from a user agent. */
export function deviceName(ua: string | null): string {
  if (!ua) return "Unknown device";
  const browser = /Edg(A|iOS)?\//.test(ua)
    ? "Edge"
    : /OPR\//.test(ua)
      ? "Opera"
      : /Firefox\/|FxiOS\//.test(ua)
        ? "Firefox"
        : /Chrome\/|CriOS\//.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : "Browser";
  const os = /Android/.test(ua)
    ? "Android"
    : /iPhone|iPad|iPod/.test(ua)
      ? "iOS"
      : /Mac OS X/.test(ua)
        ? "macOS"
        : /Windows/.test(ua)
          ? "Windows"
          : /CrOS/.test(ua)
            ? "ChromeOS"
            : /Linux/.test(ua)
              ? "Linux"
              : null;
  return os ? `${browser} on ${os}` : browser;
}

/** The text of a notification without text. */
export function privateBody(msg: PushMessage): string {
  return msg.event === "pr_merged"
    ? `${msg.project}: a pull request was merged`
    : `${msg.project} needs you`;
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
  /** Open questions right now (the number on the app icon). */
  openQuestions: () => number | null = () => null;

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

  private view(r: Row): PushDevice {
    const events = r.events ? PUSH_EVENTS.filter((e) => r.events?.includes(e)) : [...PUSH_EVENTS];
    return {
      id: deviceId(r.endpoint),
      device: deviceName(r.userAgent),
      events,
      private: r.private,
      createdAt: r.createdAt,
    };
  }

  private rowById(id: string): Row {
    const r = this.db
      .select()
      .from(pushSubscriptions)
      .all()
      .find((x) => deviceId(x.endpoint) === id);
    if (!r) throw notFound("Device");
    return r;
  }

  /** Turns notifications on for a browser; an existing one keeps its choices. */
  subscribe(sub: PushSubscriptionInput, userAgent: string | null, actor: Actor): PushDevice {
    const known = this.db
      .select()
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.endpoint, sub.endpoint))
      .get();
    const r = this.db
      .insert(pushSubscriptions)
      .values({ endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth, userAgent })
      .onConflictDoUpdate({
        target: pushSubscriptions.endpoint,
        set: { p256dh: sub.keys.p256dh, auth: sub.keys.auth, userAgent },
      })
      .returning()
      .get();
    if (!known) {
      record(this.db, actor, "push.subscribe", null, { device: deviceName(userAgent) });
    }
    return this.view(r);
  }

  unsubscribe(endpoint: string, actor: Actor): void {
    this.db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint)).run();
    record(this.db, actor, "push.unsubscribe", null);
  }

  devices(): PushDevice[] {
    return this.db
      .select()
      .from(pushSubscriptions)
      .all()
      .map((r) => this.view(r));
  }

  updateDevice(id: string, patch: PushDevicePatch, actor: Actor): PushDevice {
    const r = this.rowById(id);
    const set: Partial<Row> = {};
    if (patch.events) {
      set.events = PUSH_EVENTS.every((e) => patch.events?.includes(e))
        ? null
        : PUSH_EVENTS.filter((e) => patch.events?.includes(e));
    }
    if (patch.private !== undefined) set.private = patch.private;
    const out = this.db
      .update(pushSubscriptions)
      .set(set)
      .where(eq(pushSubscriptions.endpoint, r.endpoint))
      .returning()
      .get();
    record(this.db, actor, "push.device.update", null, {
      device: deviceName(r.userAgent),
      ...patch,
    });
    return this.view(out ?? r);
  }

  removeDevice(id: string, actor: Actor): void {
    const r = this.rowById(id);
    this.db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, r.endpoint)).run();
    record(this.db, actor, "push.unsubscribe", null, { device: deviceName(r.userAgent) });
  }

  count(): number {
    return this.db.select().from(pushSubscriptions).all().length;
  }

  /** What one device gets: the full message, or only the project without text. */
  payload(msg: PushMessage, priv: boolean): Payload {
    const badge = this.openQuestions() ?? undefined;
    if (priv) {
      return { title: "agentbox", body: privateBody(msg), url: msg.url, tag: msg.tag, badge };
    }
    return {
      title: msg.title,
      body: msg.body,
      url: msg.url,
      tag: msg.tag,
      ...(msg.question?.actions.length ? { question: msg.question } : {}),
      badge,
    };
  }

  /** Sends to every device that wants this event; gone ones are removed. Never throws. */
  async send(msg: PushMessage, opts: { everyDevice?: boolean } = {}): Promise<number> {
    const subs = this.db
      .select()
      .from(pushSubscriptions)
      .all()
      .filter((s) => opts.everyDevice || !s.events || s.events.includes(msg.event));
    if (!subs.length) return 0;
    const vapid = { subject: SUBJECT, ...this.keys() };
    let sent = 0;
    await Promise.all(
      subs.map(async (s) => {
        try {
          await this.sender(
            { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
            JSON.stringify(this.payload(msg, s.private)),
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
