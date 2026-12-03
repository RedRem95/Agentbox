import { randomUUID } from "node:crypto";
import {
  type Actor,
  DEFAULT_RUSTDESK_AB,
  type RustDeskAbStatus,
  type RustDeskAddressBook,
  type RustDeskAddressBookInfo,
  rustdeskAddressBookSchema,
} from "@agentbox/shared";
import { record, SYSTEM } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { badRequest } from "./errors.ts";
import type { Settings, Vault } from "./vault.ts";

const SCOPE = "rustdesk-ab";

/** One entry agentbox wants in the address book. */
export interface AbEntry {
  /** The RustDesk ID, or host:port for direct connections. */
  id: string;
  alias: string;
  tags: string[];
  password: string | null;
}

interface Peer {
  id: string;
  alias?: string;
  tags?: string[] | string;
  password?: string;
}

/** What agentbox wrote, per account and address book: only these are ever changed or removed. */
type Owned = Record<string, string[]>;

/** The client API of a RustDesk API server, as the RustDesk app uses it. */
export class AbClient {
  private token: string | null = null;

  constructor(
    private base: string,
    private username: string,
    private password: string,
    private uuid: string,
    private fetchFn: (url: string, init?: RequestInit) => Promise<Response>,
  ) {}

  private async call<T>(method: string, path: string, body?: unknown, retry = true): Promise<T> {
    if (!this.token) await this.login();
    const res = await this.fetchFn(`${this.base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401 && retry) {
      this.token = null;
      return this.call(method, path, body, false);
    }
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const msg =
        (data as { error?: string; message?: string } | null)?.error ??
        (data as { message?: string } | null)?.message;
      throw new Error(`${method} ${path}: ${msg ?? res.status}`);
    }
    if (data && typeof data === "object" && "error" in data && (data as { error: unknown }).error) {
      throw new Error(`${method} ${path}: ${(data as { error: string }).error}`);
    }
    return data as T;
  }

  private async login(): Promise<void> {
    const res = await this.fetchFn(`${this.base}/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: this.username,
        password: this.password,
        id: "agentbox",
        uuid: this.uuid,
        type: "account",
        autoLogin: true,
        deviceInfo: { name: "agentbox", os: "linux", type: "server" },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json().catch(() => null)) as {
      access_token?: string;
      error?: string;
      type?: string;
    } | null;
    if (!res.ok || !data?.access_token) {
      throw new Error(
        data?.type === "email_check" || data?.type === "tfa_check"
          ? `${this.username} needs a second factor; use an account without it for agentbox`
          : `signing in as ${this.username}: ${data?.error ?? res.status}`,
      );
    }
    this.token = data.access_token;
  }

  /** The address book's guid: the personal one, or a shared one by name. null: legacy API only. */
  async book(target: "personal" | "shared", name: string): Promise<string | null> {
    if (target === "personal") {
      const p = await this.call<{ guid?: string } | null>("POST", "/api/ab/personal").catch(
        () => null,
      );
      return p?.guid ?? null;
    }
    const list = await this.call<{ data?: { guid: string; name: string }[] }>(
      "POST",
      "/api/ab/shared/profiles?current=1&pageSize=100",
    );
    const found = list.data?.find((b) => b.name === name);
    if (!found)
      throw new Error(`there is no shared address book "${name}" that ${this.username} can see`);
    return found.guid;
  }

  async peers(guid: string): Promise<Peer[]> {
    const r = await this.call<{ data?: Peer[] }>(
      "POST",
      `/api/ab/peers?ab=${encodeURIComponent(guid)}&current=1&pageSize=1000`,
    );
    return r.data ?? [];
  }

  async addTags(guid: string, tags: string[]): Promise<void> {
    for (const name of tags) {
      await this.call("POST", `/api/ab/tag/add/${guid}`, { name, color: 0 }).catch(() => {});
    }
  }

  async add(guid: string, e: AbEntry): Promise<void> {
    await this.call("POST", `/api/ab/peer/add/${guid}`, {
      id: e.id,
      alias: e.alias,
      tags: e.tags,
      ...(e.password ? { password: e.password } : {}),
      username: "",
      hostname: "",
      platform: "Linux",
    });
  }

  async update(guid: string, e: AbEntry): Promise<void> {
    await this.call("PUT", `/api/ab/peer/update/${guid}`, {
      id: e.id,
      alias: e.alias,
      tags: e.tags,
      ...(e.password ? { password: e.password } : {}),
    });
  }

  async remove(guid: string, ids: string[]): Promise<void> {
    if (ids.length) await this.call("DELETE", `/api/ab/peer/${guid}`, ids);
  }

  // ---- the older API: the whole address book as one JSON string

  async legacyGet(): Promise<{ tags: string[]; peers: Peer[]; tag_colors?: string }> {
    const r = await this.call<{ data?: string }>("GET", "/api/ab");
    return r.data ? JSON.parse(r.data) : { tags: [], peers: [] };
  }

  async legacyPut(ab: { tags: string[]; peers: Peer[]; tag_colors?: string }): Promise<void> {
    await this.call("POST", "/api/ab", { data: JSON.stringify(ab) });
  }
}

const tagsOf = (p: Peer): string[] =>
  Array.isArray(p.tags) ? p.tags : typeof p.tags === "string" && p.tags ? JSON.parse(p.tags) : [];

/**
 * Keeps the RustDesk address book in line with the boxes: adds, updates and removes the entries
 * agentbox wrote, and leaves every other entry alone.
 */
export class RustDeskAddressBookSync {
  /** Tests replace this. */
  fetch: (url: string, init?: RequestInit) => Promise<Response> = (url, init) => fetch(url, init);
  private status = new Map<string, RustDeskAbStatus>();
  private running: Promise<void> | null = null;
  private again = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private db: Db,
    private settings: Settings,
    private vault: Vault,
    /** The API server's URL (Settings › General › RustDesk). */
    private apiServer: () => string,
    /** What should be in the address book. */
    private entries: (ab: RustDeskAddressBook) => AbEntry[],
  ) {}

  config(): RustDeskAddressBook {
    const parsed = rustdeskAddressBookSchema.safeParse(this.settings.get("rustdeskAb"));
    return parsed.success ? parsed.data : DEFAULT_RUSTDESK_AB;
  }

  off(): string[] {
    return this.settings.get<string[]>("rustdeskAbOff") ?? [];
  }

  info(): RustDeskAddressBookInfo {
    const c = this.config();
    return {
      ...c,
      accounts: c.accounts.map((a) => ({
        username: a.username,
        passwordSet: this.vault.get(SCOPE, a.username) !== null,
      })),
      status: c.accounts.map(
        (a) =>
          this.status.get(a.username) ?? {
            username: a.username,
            at: null,
            ok: false,
            error: null,
            entries: 0,
          },
      ),
      off: this.off(),
    };
  }

  setConfig(v: RustDeskAddressBook, actor: Actor): RustDeskAddressBookInfo {
    if (v.enabled && !v.accounts.length) throw badRequest("Add the account agentbox signs in with");
    if (v.enabled && v.target === "shared" && !v.sharedName) {
      throw badRequest("Name the shared address book");
    }
    for (const a of v.accounts) {
      if (a.password) this.vault.set(SCOPE, a.username, a.password);
      else if (this.vault.get(SCOPE, a.username) === null && v.enabled) {
        throw badRequest(`Enter the password of ${a.username}`);
      }
    }
    const before = this.config();
    // accounts that are gone: take agentbox's entries out of their books first
    const gone = before.accounts.filter((a) => !v.accounts.some((x) => x.username === a.username));
    this.settings.set("rustdeskAb", {
      ...v,
      accounts: v.accounts.map(({ username }) => ({ username })),
    });
    record(this.db, actor, "settings.rustdesk-ab", null, {
      enabled: v.enabled,
      target: v.target,
      accounts: v.accounts.map((a) => a.username),
    });
    void this.cleanup(
      gone.map((a) => a.username),
      before,
    ).finally(() => this.schedule(0));
    return this.info();
  }

  setOff(project: string, off: boolean, actor: Actor): void {
    const list = new Set(this.off());
    if (off) list.add(project);
    else list.delete(project);
    this.settings.set("rustdeskAbOff", [...list]);
    record(this.db, actor, "project.rustdesk-ab", project, { off });
    this.schedule();
  }

  /** Something changed (a box, a project, the settings): sync soon, once. */
  schedule(ms = 2000): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.sync();
    }, ms);
    this.timer.unref?.();
  }

  sync(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        await this.syncOnce().catch((e) => console.error("agentbox: rustdesk address book:", e));
      } while (this.again);
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private owned(): Owned {
    return this.settings.get<Owned>("rustdeskAbOwned") ?? {};
  }

  private client(username: string): AbClient | null {
    const pw = this.vault.get(SCOPE, username);
    const base = this.apiServer().replace(/\/+$/, "");
    if (!pw || !base) return null;
    const uuid = this.vault.get(SCOPE, "~uuid") ?? randomUUID();
    this.vault.set(SCOPE, "~uuid", uuid);
    return new AbClient(base, username, pw, uuid, this.fetch);
  }

  private async syncOnce(): Promise<void> {
    const c = this.config();
    const want = c.enabled && this.apiServer() ? this.entries(c) : [];
    const owned = this.owned();
    for (const a of c.accounts) {
      const key = `${a.username}@${c.target === "shared" ? c.sharedName : "personal"}`;
      const st: RustDeskAbStatus = {
        username: a.username,
        at: new Date().toISOString(),
        ok: false,
        error: null,
        entries: 0,
      };
      try {
        const client = this.client(a.username);
        if (!client) throw new Error("no API server or no password");
        owned[key] = await this.syncBook(client, c, want, owned[key] ?? []);
        st.ok = true;
        st.entries = owned[key].length;
      } catch (e) {
        st.error = (e as Error).message;
      }
      this.status.set(a.username, st);
      // with a shared book, one account writes it for everyone
      if (c.target === "shared" && st.ok) break;
    }
    this.settings.set("rustdeskAbOwned", owned);
  }

  /** One address book: returns the IDs agentbox owns there afterwards. */
  private async syncBook(
    client: AbClient,
    c: RustDeskAddressBook,
    want: AbEntry[],
    mine: string[],
  ): Promise<string[]> {
    const guid = await client.book(c.target, c.sharedName);
    const wanted = new Map(want.map((e) => [e.id, e]));
    if (guid === null) {
      // older servers: read the whole book, change agentbox's entries, write it back
      const ab = await client.legacyGet();
      const kept = (ab.peers ?? []).filter((p) => !mine.includes(p.id) && !wanted.has(p.id));
      const peers = [
        ...kept,
        ...want.map((e) => ({
          id: e.id,
          alias: e.alias,
          tags: e.tags,
          ...(e.password ? { password: e.password } : {}),
        })),
      ];
      const tags = [...new Set([...(ab.tags ?? []), ...c.tags])];
      await client.legacyPut({ ...ab, tags, peers });
      return want.map((e) => e.id);
    }
    await client.addTags(guid, c.tags);
    const present = new Map((await client.peers(guid)).map((p) => [p.id, p]));
    const now: string[] = [];
    for (const e of want) {
      const p = present.get(e.id);
      if (!p) {
        await client.add(guid, e);
      } else if (
        mine.includes(e.id) &&
        (p.alias !== e.alias ||
          JSON.stringify(tagsOf(p)) !== JSON.stringify(e.tags) ||
          (e.password && p.password !== e.password))
      ) {
        await client.update(guid, e);
      }
      // an entry someone made by hand for the same ID becomes agentbox's only if it was already
      if (!p || mine.includes(e.id)) now.push(e.id);
    }
    const stale = mine.filter((id) => !wanted.has(id) && present.has(id));
    await client.remove(guid, stale);
    return now;
  }

  /** Removes agentbox's entries from accounts that were taken out of the settings. */
  private async cleanup(usernames: string[], before: RustDeskAddressBook): Promise<void> {
    const owned = this.owned();
    for (const u of usernames) {
      const key = `${u}@${before.target === "shared" ? before.sharedName : "personal"}`;
      const client = this.client(u);
      if (client && owned[key]?.length) {
        try {
          const guid = await client.book(before.target, before.sharedName);
          if (guid) await client.remove(guid, owned[key]);
        } catch (e) {
          record(this.db, SYSTEM, "rustdesk-ab.cleanup-failed", null, {
            account: u,
            error: (e as Error).message,
          });
        }
      }
      delete owned[key];
      this.vault.remove(SCOPE, u);
      this.status.delete(u);
    }
    this.settings.set("rustdeskAbOwned", owned);
  }
}
