import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { and, eq } from "drizzle-orm";
import type { Db } from "./db/index.ts";
import { secrets, settings } from "./db/schema.ts";

/**
 * Secrets agentbox generates (helper passwords, box tokens), encrypted with AES-256-GCM. The key
 * lives in `<data>/server.key` (mode 600), or comes from AGENTBOX_SECRET_KEY (64 hex characters).
 */
export class Vault {
  constructor(
    private db: Db,
    private key: Buffer,
  ) {
    if (key.length !== 32) throw new Error("The secret key must be 32 bytes");
  }

  static keyFromFile(path: string): Buffer {
    const fromEnv = process.env.AGENTBOX_SECRET_KEY;
    if (fromEnv) return Buffer.from(fromEnv, "hex");
    if (existsSync(path)) return Buffer.from(readFileSync(path, "utf8").trim(), "hex");
    mkdirSync(dirname(path), { recursive: true });
    const key = randomBytes(32);
    writeFileSync(path, `${key.toString("hex")}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
    return key;
  }

  private encrypt(plain: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return [iv, c.getAuthTag(), data].map((b) => b.toString("base64url")).join(".");
  }

  private decrypt(stored: string): string {
    const [iv, tag, data] = stored.split(".").map((p) => Buffer.from(p, "base64url"));
    if (!iv || !tag || !data) throw new Error("Damaged secret");
    const d = createDecipheriv("aes-256-gcm", this.key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString("utf8");
  }

  get(scope: string, name: string): string | null {
    const row = this.db
      .select()
      .from(secrets)
      .where(and(eq(secrets.scope, scope), eq(secrets.name, name)))
      .get();
    return row ? this.decrypt(row.value) : null;
  }

  /** The stored value, or a new random one (24 bytes, base64url). */
  getOrCreate(scope: string, name: string): string {
    const found = this.get(scope, name);
    if (found !== null) return found;
    const value = randomBytes(24).toString("base64url");
    this.db
      .insert(secrets)
      .values({ scope, name, value: this.encrypt(value) })
      .run();
    return value;
  }

  set(scope: string, name: string, value: string): void {
    this.db
      .insert(secrets)
      .values({ scope, name, value: this.encrypt(value) })
      .onConflictDoUpdate({
        target: [secrets.scope, secrets.name],
        set: { value: this.encrypt(value) },
      })
      .run();
  }

  remove(scope: string, name: string): void {
    this.db
      .delete(secrets)
      .where(and(eq(secrets.scope, scope), eq(secrets.name, name)))
      .run();
  }

  names(scope: string): string[] {
    return this.db
      .select({ name: secrets.name })
      .from(secrets)
      .where(eq(secrets.scope, scope))
      .all()
      .map((r) => r.name);
  }

  dropScope(scope: string): void {
    this.db.delete(secrets).where(eq(secrets.scope, scope)).run();
  }
}

export class Settings {
  constructor(private db: Db) {}

  get<T>(key: string): T | undefined {
    const row = this.db.select().from(settings).where(eq(settings.key, key)).get();
    return row?.value as T | undefined;
  }

  set(key: string, value: unknown): void {
    this.db
      .insert(settings)
      .values({ key, value })
      .onConflictDoUpdate({ target: settings.key, set: { value } })
      .run();
  }

  /** Random ID of this installation; marks its containers in Docker. */
  serverId(): string {
    let id = this.get<string>("serverId");
    if (!id) {
      id = randomBytes(6).toString("hex");
      this.set("serverId", id);
    }
    return id;
  }
}
