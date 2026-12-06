import { randomBytes } from "node:crypto";
import {
  type Actor,
  type ChangeRequestRef,
  type Forge,
  type ForgeInput,
  type ForgeKind,
  parseChangeRequest,
  repoHostPath,
} from "@agentbox/shared";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { badRequest, conflict, notFound } from "./errors.ts";
import type { PrState } from "./review.ts";
import type { Settings, Vault } from "./vault.ts";

/**
 * Other forges (docs/CONCEPTS.md › Other forges): Gitea and Forgejo (one API, /api/v1) and GitLab
 * (/api/v4), each a web address and a token. The list is a setting, tokens are in the vault.
 * agentbox uses them to hand boxes git access to their repositories there, and to find, open and
 * watch tasks' pull and merge requests. GitHub stays with its own access (Settings › Git).
 */

const KEY = "forges";
const scope = (id: string) => `forge:${id}`;

type Stored = Omit<Forge, never>;

/** A found or opened pull or merge request. */
export interface ChangeRequest {
  url: string;
  state: "OPEN" | "MERGED" | "CLOSED";
}

export class Forges {
  /** Replaced in the demo and tests. */
  fetch: (url: string, init?: RequestInit) => Promise<Response> = (url, init) => fetch(url, init);

  constructor(
    private db: Db,
    private settings: Settings,
    private vault: Vault,
  ) {}

  list(): Forge[] {
    return this.settings.get<Stored[]>(KEY) ?? [];
  }

  private save(list: Stored[]): void {
    this.settings.set(KEY, list);
  }

  get(id: string): Forge {
    const f = this.list().find((x) => x.id === id);
    if (!f) throw notFound(`Forge ${id}`);
    return f;
  }

  /** The forge a repository URL is on, if agentbox has one for its host. */
  forUrl(repoUrl: string): Forge | null {
    const hp = repoHostPath(repoUrl);
    return hp ? (this.list().find((f) => f.host === hp.host) ?? null) : null;
  }

  forHost(host: string): Forge | null {
    const h = host.toLowerCase().split(":")[0];
    return this.list().find((f) => f.host === h) ?? null;
  }

  async add(input: ForgeInput, actor: Actor): Promise<Forge> {
    const host = new URL(input.url).hostname;
    if (this.list().some((f) => f.host === host)) {
      throw conflict(`${host} is set up already; change its token instead`);
    }
    const user = await this.whoami(input.kind, input.url, input.token).catch((e: Error) => {
      throw badRequest(`${input.url} didn't accept the token: ${e.message}`);
    });
    const f: Stored = {
      id: `f${randomBytes(4).toString("hex")}`,
      kind: input.kind,
      url: input.url,
      host,
      user,
      checkedAt: new Date().toISOString(),
      error: null,
      createdBy: actor,
      createdAt: new Date().toISOString(),
    };
    this.vault.set(scope(f.id), "token", input.token);
    this.save([...this.list(), f]);
    record(this.db, actor, "forge.add", null, { forge: f.id, kind: f.kind, host });
    return f;
  }

  async setToken(id: string, token: string, actor: Actor): Promise<Forge> {
    const f = this.get(id);
    const user = await this.whoami(f.kind, f.url, token).catch((e: Error) => {
      throw badRequest(`${f.url} didn't accept the token: ${e.message}`);
    });
    this.vault.set(scope(id), "token", token);
    const next = { ...f, user, checkedAt: new Date().toISOString(), error: null };
    this.save(this.list().map((x) => (x.id === id ? next : x)));
    record(this.db, actor, "forge.token", null, { forge: id, host: f.host });
    return next;
  }

  /** Tries the token again and keeps the result. */
  async check(id: string): Promise<Forge> {
    const f = this.get(id);
    let next: Stored;
    try {
      const user = await this.whoami(f.kind, f.url, this.token(f));
      next = { ...f, user, checkedAt: new Date().toISOString(), error: null };
    } catch (e) {
      next = { ...f, checkedAt: new Date().toISOString(), error: (e as Error).message };
    }
    this.save(this.list().map((x) => (x.id === id ? next : x)));
    return next;
  }

  remove(id: string, actor: Actor): void {
    const f = this.get(id);
    this.vault.remove(scope(id), "token");
    this.save(this.list().filter((x) => x.id !== id));
    record(this.db, actor, "forge.remove", null, { forge: id, host: f.host });
  }

  private token(f: Forge): string {
    const t = this.vault.get(scope(f.id), "token");
    if (!t) throw new Error(`No token for ${f.host}`);
    return t;
  }

  // ---- the forges' APIs

  private api(kind: ForgeKind, url: string): string {
    return kind === "gitlab" ? `${url}/api/v4` : `${url}/api/v1`;
  }

  private headers(kind: ForgeKind, token: string): Record<string, string> {
    return kind === "gitlab"
      ? { "private-token": token, accept: "application/json" }
      : { authorization: `token ${token}`, accept: "application/json" };
  }

  private async call<T>(
    f: { kind: ForgeKind; url: string },
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const res = await this.fetch(`${this.api(f.kind, f.url)}${path}`, {
      method,
      headers: {
        ...this.headers(f.kind, token),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let msg = text.slice(0, 200);
      try {
        const j = JSON.parse(text) as { message?: unknown; error?: unknown };
        msg = String(j.message ?? j.error ?? msg);
      } catch {
        // not JSON
      }
      throw new Error(`${res.status} ${msg}`.trim());
    }
    return (await res.json()) as T;
  }

  private async whoami(kind: ForgeKind, url: string, token: string): Promise<string> {
    const u = await this.call<{ login?: string; username?: string }>(
      { kind, url },
      token,
      "GET",
      "/user",
    );
    const name = u.login ?? u.username;
    if (!name) throw new Error("no user for this token");
    return name;
  }

  /** git's username and password for a repository on this forge. */
  credential(f: Forge): { username: string; password: string } {
    return {
      username: f.kind === "gitlab" ? "oauth2" : (f.user ?? "agentbox"),
      password: this.token(f),
    };
  }

  private repoPath(f: Forge, path: string): string {
    return f.kind === "gitlab"
      ? `/projects/${encodeURIComponent(path)}`
      : `/repos/${path.split("/").map(encodeURIComponent).join("/")}`;
  }

  /** The pull or merge request for a branch, if there is one. */
  async findChangeRequest(f: Forge, path: string, branch: string): Promise<ChangeRequest | null> {
    const token = this.token(f);
    if (f.kind === "gitlab") {
      const list = await this.call<{ web_url: string; state: string }[]>(
        f,
        token,
        "GET",
        `${this.repoPath(f, path)}/merge_requests?source_branch=${encodeURIComponent(branch)}&state=all&order_by=created_at`,
      );
      const mr = list[0];
      return mr ? { url: mr.web_url, state: gitlabState(mr.state) } : null;
    }
    const list = await this.call<
      { html_url: string; state: string; merged: boolean; head: { ref: string } }[]
    >(f, token, "GET", `${this.repoPath(f, path)}/pulls?state=all&limit=50`);
    const pr = list.find((p) => p.head.ref === branch);
    return pr
      ? {
          url: pr.html_url,
          state: pr.merged ? "MERGED" : pr.state === "closed" ? "CLOSED" : "OPEN",
        }
      : null;
  }

  /** Opens a pull or merge request from a pushed branch. */
  async openChangeRequest(
    f: Forge,
    path: string,
    o: { branch: string; base: string; title: string; body: string },
  ): Promise<ChangeRequest> {
    const token = this.token(f);
    if (f.kind === "gitlab") {
      const mr = await this.call<{ web_url: string }>(
        f,
        token,
        "POST",
        `${this.repoPath(f, path)}/merge_requests`,
        {
          source_branch: o.branch,
          target_branch: o.base,
          title: o.title,
          description: o.body,
          remove_source_branch: true,
        },
      );
      return { url: mr.web_url, state: "OPEN" };
    }
    const pr = await this.call<{ html_url: string }>(
      f,
      token,
      "POST",
      `${this.repoPath(f, path)}/pulls`,
      { head: o.branch, base: o.base, title: o.title, body: o.body },
    );
    return { url: pr.html_url, state: "OPEN" };
  }

  /** Whether a pull or merge request on one of these forges is open, merged or closed; null: not ours. */
  stateOf(url: string): Promise<PrState> | null {
    const ref = parseChangeRequest(url);
    const f = ref ? this.forHost(ref.host) : null;
    if (!ref || !f || ref.style === "github") return null;
    return this.state(f, ref);
  }

  private async state(f: Forge, ref: ChangeRequestRef): Promise<PrState> {
    const token = this.token(f);
    if (f.kind === "gitlab") {
      const mr = await this.call<{ state: string }>(
        f,
        token,
        "GET",
        `${this.repoPath(f, ref.path)}/merge_requests/${ref.number}`,
      );
      const s = gitlabState(mr.state);
      return s === "MERGED" ? "merged" : s === "CLOSED" ? "closed" : "open";
    }
    const pr = await this.call<{ state: string; merged: boolean }>(
      f,
      token,
      "GET",
      `${this.repoPath(f, ref.path)}/pulls/${ref.number}`,
    );
    return pr.merged ? "merged" : pr.state === "closed" ? "closed" : "open";
  }
}

function gitlabState(s: string): ChangeRequest["state"] {
  return s === "merged" ? "MERGED" : s === "closed" || s === "locked" ? "CLOSED" : "OPEN";
}
