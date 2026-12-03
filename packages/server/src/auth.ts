import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, gt, lt } from "drizzle-orm";
import type { Db } from "./db/index.ts";
import { authSessions, users } from "./db/schema.ts";
import { HttpError } from "./errors.ts";

export const SESSION_COOKIE = "agentbox_session";
const SESSION_DAYS = 30;
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 10 * 60 * 1000;

export interface SignedIn {
  sessionId: number;
  userId: number;
  username: string;
  client: "web" | "cli";
}

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Single-admin sign-in for M1. Passwords are hashed with argon2id; sessions are random tokens of
 * which only a SHA-256 hash is stored.
 */
export class Auth {
  /** One-time code that allows creating the admin account; printed in the server log. */
  setupCode: string | null = null;
  private failures = new Map<string, { count: number; since: number }>();
  private dummyHash: Promise<string> = Bun.password.hash(randomBytes(16).toString("hex"));

  constructor(private db: Db) {}

  hasUsers(): boolean {
    return this.db.select({ id: users.id }).from(users).limit(1).get() !== undefined;
  }

  /**
   * Called on start: creates the admin from the environment, or prepares a setup code.
   * Returns the setup code if the UI has to ask for it.
   */
  async bootstrap(admin?: { username: string; password: string }): Promise<string | null> {
    if (this.hasUsers()) return null;
    if (admin?.password) {
      await this.createUser(admin.username, admin.password);
      return null;
    }
    this.setupCode ??= randomBytes(9).toString("base64url");
    return this.setupCode;
  }

  async setup(code: string, username: string, password: string): Promise<void> {
    if (this.hasUsers()) throw new HttpError(409, "already_set_up", "agentbox is already set up");
    if (!this.setupCode || !safeEqual(code.trim(), this.setupCode)) {
      throw new HttpError(403, "bad_setup_code", "Wrong setup code");
    }
    await this.createUser(username, password);
    this.setupCode = null;
  }

  private async createUser(username: string, password: string): Promise<void> {
    const passwordHash = await Bun.password.hash(password, { algorithm: "argon2id" });
    this.db.insert(users).values({ username, passwordHash }).run();
  }

  async login(
    username: string,
    password: string,
    client: "web" | "cli",
    label: string | null,
    clientKey: string,
  ): Promise<{ token: string; username: string }> {
    const key = `${clientKey}|${username.toLowerCase()}`;
    const f = this.failures.get(key);
    if (f && Date.now() - f.since < FAILURE_WINDOW_MS && f.count >= MAX_FAILURES) {
      throw new HttpError(429, "too_many_attempts", "Too many failed sign-ins. Try again later.");
    }
    const user = this.db.select().from(users).where(eq(users.username, username)).get();
    const ok = await Bun.password.verify(password, user?.passwordHash ?? (await this.dummyHash));
    if (!user || !ok) {
      const fresh = !f || Date.now() - f.since >= FAILURE_WINDOW_MS;
      this.failures.set(key, {
        count: fresh ? 1 : f.count + 1,
        since: fresh ? Date.now() : f.since,
      });
      throw new HttpError(401, "bad_credentials", "Wrong user name or password");
    }
    this.failures.delete(key);
    return { token: this.startSession(user.id, client, label), username: user.username };
  }

  /** A new sign-in session for a user whose identity was checked (password or passkey). */
  startSession(userId: number, client: "web" | "cli", label: string | null): string {
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString();
    this.db
      .insert(authSessions)
      .values({ tokenHash: hashToken(token), userId, client, label, expiresAt })
      .run();
    return token;
  }

  resolve(token: string | undefined): SignedIn | null {
    if (!token) return null;
    const now = new Date().toISOString();
    const row = this.db
      .select({
        sessionId: authSessions.id,
        userId: users.id,
        username: users.username,
        client: authSessions.client,
        lastSeenAt: authSessions.lastSeenAt,
      })
      .from(authSessions)
      .innerJoin(users, eq(users.id, authSessions.userId))
      .where(and(eq(authSessions.tokenHash, hashToken(token)), gt(authSessions.expiresAt, now)))
      .get();
    if (!row) return null;
    if (Date.now() - Date.parse(row.lastSeenAt) > 60_000) {
      this.db
        .update(authSessions)
        .set({ lastSeenAt: now })
        .where(eq(authSessions.id, row.sessionId))
        .run();
    }
    return {
      sessionId: row.sessionId,
      userId: row.userId,
      username: row.username,
      client: row.client,
    };
  }

  logout(sessionId: number): void {
    this.db.delete(authSessions).where(eq(authSessions.id, sessionId)).run();
  }

  pruneExpired(): void {
    this.db.delete(authSessions).where(lt(authSessions.expiresAt, new Date().toISOString())).run();
  }
}

export const sessionMaxAge = SESSION_DAYS * 86_400;
