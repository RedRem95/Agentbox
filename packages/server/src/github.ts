import { createSign, randomBytes } from "node:crypto";
import {
  type Actor,
  type GithubInstallation,
  type GithubRepo,
  type GithubStatus,
  type GithubUser,
  githubRepoOf,
  noreplyEmail,
} from "@agentbox/shared";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { badRequest, HttpError } from "./errors.ts";
import { apiBase } from "./review.ts";
import type { Vault } from "./vault.ts";

const SCOPE = "github";

/** The GitHub App agentbox created through the manifest flow. */
interface AppRecord {
  host: string;
  id: number;
  slug: string;
  name: string;
  owner: string;
  url: string;
  pem: string;
  bot: { name: string; email: string } | null;
}

interface TokenRecord {
  host: string;
  token: string;
  login: string | null;
}

/** What boxes may do with their token. */
const BOX_PERMISSIONS = {
  contents: "write",
  pull_requests: "write",
  checks: "read",
  metadata: "read",
} as const;

const MANIFEST_PERMISSIONS = { ...BOX_PERMISSIONS, members: "read" } as const;

export interface Credential {
  token: string;
  expiresAt: string | null;
}

const b64url = (b: Buffer | string) =>
  (typeof b === "string" ? Buffer.from(b) : b).toString("base64url");

/**
 * GitHub access for the server and the boxes: a GitHub App (preferred; created from Settings ›
 * Git with GitHub's manifest flow) or a personal access token. Boxes get installation tokens
 * that only reach their project's repositories and expire after an hour.
 */
export class GitHub {
  /** Tests replace this. */
  fetch: (url: string, init?: RequestInit) => Promise<Response> = (url, init) => fetch(url, init);
  private states = new Map<string, { at: number; host: string }>();
  private tokens = new Map<string, Credential>();
  private installs = new Map<string, number | null>();
  /** Whether a repository has an .agentbox.yaml, for ten minutes. */
  private files = new Map<string, { has: boolean; at: number }>();

  constructor(
    private db: Db,
    private vault: Vault,
  ) {}

  // ---- what is configured

  private app(): AppRecord | null {
    const raw = this.vault.get(SCOPE, "app");
    return raw ? (JSON.parse(raw) as AppRecord) : null;
  }

  private pat(): TokenRecord | null {
    const raw = this.vault.get(SCOPE, "token");
    return raw ? (JSON.parse(raw) as TokenRecord) : null;
  }

  host(): string {
    return this.app()?.host ?? this.pat()?.host ?? "github.com";
  }

  connected(): boolean {
    return this.app() !== null || this.pat() !== null;
  }

  async status(): Promise<GithubStatus> {
    const app = this.app();
    const pat = this.pat();
    let installations: GithubInstallation[] = [];
    let error: string | null = null;
    if (app) {
      try {
        installations = await this.installations();
      } catch (e) {
        error = (e as Error).message;
      }
    }
    return {
      host: this.host(),
      app: app
        ? {
            id: app.id,
            slug: app.slug,
            name: app.name,
            owner: app.owner,
            url: app.url,
            installUrl: `${app.url}/installations/new`,
            bot: app.bot,
            installations,
            error,
          }
        : null,
      token: pat ? { login: pat.login } : null,
    };
  }

  // ---- HTTP

  private async call<T>(
    host: string,
    method: string,
    path: string,
    auth: string | null,
    body?: unknown,
  ): Promise<T> {
    const res = await this.fetch(`${apiBase(host)}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "agentbox",
        "x-github-api-version": "2022-11-28",
        ...(auth ? { authorization: auth } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as { message?: string } | null;
      throw new HttpError(
        res.status === 404 ? 404 : 502,
        "github",
        `GitHub: ${data?.message ?? res.statusText} (${method} ${path})`,
      );
    }
    return (res.status === 204 ? null : await res.json()) as T;
  }

  /** The app's own JWT (RS256, ten minutes). */
  private jwt(app: AppRecord): string {
    const now = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: app.id }));
    const sign = createSign("RSA-SHA256");
    sign.update(`${head}.${claims}`);
    return `${head}.${claims}.${b64url(sign.sign(app.pem))}`;
  }

  // ---- the app: manifest flow

  /** Starts creating the app: what the browser posts to GitHub. */
  manifest(origin: string, org: string | null, host = "github.com") {
    const state = randomBytes(16).toString("hex");
    this.states.set(state, { at: Date.now(), host });
    for (const [k, v] of this.states) if (Date.now() - v.at > 30 * 60_000) this.states.delete(k);
    const base = host === "github.com" ? "https://github.com" : `https://${host}`;
    return {
      url: `${base}${org ? `/organizations/${encodeURIComponent(org)}` : ""}/settings/apps/new?state=${state}`,
      manifest: {
        name: `agentbox-${randomBytes(3).toString("hex")}`,
        url: origin,
        description: "Coding agents in boxes: clones, pushes and pull requests for agentbox.",
        redirect_url: `${origin}/api/v1/github/app/callback`,
        hook_attributes: { url: `${origin}/api/v1/github/hook`, active: false },
        public: false,
        default_permissions: MANIFEST_PERMISSIONS,
        default_events: [],
      },
    };
  }

  /** GitHub sent the browser back with a code: turn it into the app's credentials. */
  async finishManifest(code: string, state: string, actor: Actor): Promise<void> {
    const started = this.states.get(state);
    this.states.delete(state);
    if (!started) throw badRequest("This link is old. Start again in Settings.");
    const host = started.host;
    const r = await this.call<{
      id: number;
      slug: string;
      name: string;
      pem: string;
      html_url: string;
      owner: { login: string };
    }>(host, "POST", `/app-manifests/${encodeURIComponent(code)}/conversions`, null);
    const app: AppRecord = {
      host,
      id: r.id,
      slug: r.slug,
      name: r.name,
      owner: r.owner.login,
      url: r.html_url,
      pem: r.pem,
      bot: null,
    };
    try {
      const u = await this.call<{ id: number }>(host, "GET", `/users/${r.slug}%5Bbot%5D`, null);
      app.bot = { name: `${r.slug}[bot]`, email: noreplyEmail(u.id, `${r.slug}[bot]`, host) };
    } catch {
      // the bot user shows up a moment later; the committer falls back to unchanged
    }
    this.vault.set(SCOPE, "app", JSON.stringify(app));
    this.reset();
    record(this.db, actor, "github.app", r.slug, { owner: r.owner.login, host });
  }

  removeApp(actor: Actor): void {
    const app = this.app();
    this.vault.remove(SCOPE, "app");
    this.reset();
    record(this.db, actor, "github.app.remove", app?.slug ?? null);
  }

  async setToken(value: string | null, host: string, actor: Actor): Promise<void> {
    if (value === null) {
      this.vault.remove(SCOPE, "token");
      this.reset();
      record(this.db, actor, "github.token", null, { set: false });
      return;
    }
    const u = await this.call<{ login: string }>(host, "GET", "/user", `Bearer ${value}`).catch(
      () => {
        throw badRequest("GitHub doesn't accept this token");
      },
    );
    this.vault.set(SCOPE, "token", JSON.stringify({ host, token: value, login: u.login }));
    this.reset();
    record(this.db, actor, "github.token", null, { set: true, login: u.login });
  }

  private reset(): void {
    this.tokens.clear();
    this.installs.clear();
  }

  private async installations(): Promise<GithubInstallation[]> {
    const app = this.app();
    if (!app) return [];
    const list = await this.call<
      {
        id: number;
        account: { login: string; type: string };
        repository_selection: string;
        html_url: string;
      }[]
    >(app.host, "GET", "/app/installations?per_page=100", `Bearer ${this.jwt(app)}`);
    return list.map((i) => ({
      id: i.id,
      account: i.account.login,
      type: i.account.type,
      repositories: i.repository_selection,
      url: i.html_url,
    }));
  }

  /** The installation that covers an owner's repository (cached). */
  private async installationFor(
    app: AppRecord,
    owner: string,
    repo: string,
  ): Promise<number | null> {
    const key = `${owner}/${repo}`.toLowerCase();
    if (this.installs.has(key)) return this.installs.get(key) ?? null;
    try {
      const i = await this.call<{ id: number }>(
        app.host,
        "GET",
        `/repos/${owner}/${repo}/installation`,
        `Bearer ${this.jwt(app)}`,
      );
      this.installs.set(key, i.id);
      return i.id;
    } catch {
      this.installs.set(key, null);
      return null;
    }
  }

  /**
   * A token for some repositories of one owner: an installation token limited to them (cached
   * until five minutes before it expires), or the personal access token.
   */
  async tokenFor(owner: string, repos: string[]): Promise<Credential | null> {
    const app = this.app();
    if (app && repos.length) {
      const id = await this.installationFor(app, owner, repos[0] as string);
      if (id !== null) {
        const key = `${id}:${[...repos].sort().join(",").toLowerCase()}`;
        const hit = this.tokens.get(key);
        if (hit?.expiresAt && Date.parse(hit.expiresAt) - Date.now() > 5 * 60_000) return hit;
        const t = await this.call<{ token: string; expires_at: string }>(
          app.host,
          "POST",
          `/app/installations/${id}/access_tokens`,
          `Bearer ${this.jwt(app)}`,
          { repositories: repos, permissions: BOX_PERMISSIONS },
        );
        const cred = { token: t.token, expiresAt: t.expires_at };
        this.tokens.set(key, cred);
        return cred;
      }
    }
    const pat = this.pat();
    return pat ? { token: pat.token, expiresAt: null } : null;
  }

  /** A token for any of the installations (searching users, listing repositories). */
  private async anyToken(): Promise<
    { host: string; auth: string; kind: "installation" | "pat" }[]
  > {
    const app = this.app();
    const out: { host: string; auth: string; kind: "installation" | "pat" }[] = [];
    if (app) {
      for (const i of await this.installations()) {
        const key = `${i.id}:*`;
        let cred = this.tokens.get(key);
        if (!cred?.expiresAt || Date.parse(cred.expiresAt) - Date.now() < 5 * 60_000) {
          const t = await this.call<{ token: string; expires_at: string }>(
            app.host,
            "POST",
            `/app/installations/${i.id}/access_tokens`,
            `Bearer ${this.jwt(app)}`,
            { permissions: { metadata: "read", contents: "read" } },
          );
          cred = { token: t.token, expiresAt: t.expires_at };
          this.tokens.set(key, cred);
        }
        out.push({ host: app.host, auth: `Bearer ${cred.token}`, kind: "installation" });
      }
    }
    const pat = this.pat();
    if (pat) out.push({ host: pat.host, auth: `Bearer ${pat.token}`, kind: "pat" });
    return out;
  }

  // ---- for the server's own reading

  /** An Authorization header for git over https, for a GitHub repository URL. */
  async gitAuth(url: string): Promise<string | null> {
    const r = githubRepoOf(url, this.host());
    if (!r) return null;
    const cred = await this.tokenFor(r.owner, [r.repo]).catch(() => null);
    return cred ? `Basic ${Buffer.from(`x-access-token:${cred.token}`).toString("base64")}` : null;
  }

  /** GET on GitHub's API with whatever reaches the repository (pull requests of tasks). */
  async apiGet(host: string, path: string): Promise<unknown> {
    const m = path.match(/^\/repos\/([^/]+)\/([^/]+)\//);
    if (m) {
      const cred = await this.tokenFor(m[1] as string, [m[2] as string]);
      if (cred) return this.call(host, "GET", path, `Bearer ${cred.token}`);
    }
    throw new HttpError(409, "no_github", "No GitHub access for this repository");
  }

  /** Repositories the app or the token can see, newest push first, filtered by a search. */
  async repos(q: string): Promise<GithubRepo[]> {
    const seen = new Map<string, GithubRepo>();
    const authOf = new Map<string, { host: string; auth: string }>();
    let current: { host: string; auth: string } = { host: "", auth: "" };
    const add = (r: {
      full_name: string;
      clone_url: string;
      private: boolean;
      default_branch: string;
      description: string | null;
      pushed_at: string | null;
    }) => {
      seen.set(r.full_name.toLowerCase(), {
        fullName: r.full_name,
        url: r.clone_url,
        private: r.private,
        defaultBranch: r.default_branch,
        description: r.description ?? "",
        pushedAt: r.pushed_at,
        agentboxFile: null,
      });
      authOf.set(r.full_name.toLowerCase(), current);
    };
    for (const { host, auth, kind } of await this.anyToken()) {
      current = { host, auth };
      for (let page = 1; page <= 3; page++) {
        if (kind === "pat") {
          const list = await this.call<Parameters<typeof add>[0][]>(
            host,
            "GET",
            `/user/repos?per_page=100&sort=pushed&page=${page}`,
            auth,
          );
          list.forEach(add);
          if (list.length < 100) break;
        } else {
          const r = await this.call<{ repositories: Parameters<typeof add>[0][] }>(
            host,
            "GET",
            `/installation/repositories?per_page=100&page=${page}`,
            auth,
          );
          r.repositories.forEach(add);
          if (r.repositories.length < 100) break;
        }
      }
    }
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const list = [...seen.values()]
      .filter((r) =>
        words.every(
          (w) => r.fullName.toLowerCase().includes(w) || r.description.toLowerCase().includes(w),
        ),
      )
      .sort((a, b) => (b.pushedAt ?? "").localeCompare(a.pushedAt ?? ""))
      .slice(0, 100);
    await this.markFiles(list.slice(0, 40), authOf).catch(() => {});
    return list;
  }

  /** Marks repositories with an .agentbox.yaml: one GraphQL query per token, cached. */
  private async markFiles(
    list: GithubRepo[],
    authOf: Map<string, { host: string; auth: string }>,
  ): Promise<void> {
    const todo = new Map<string, { host: string; auth: string; repos: GithubRepo[] }>();
    for (const r of list) {
      const key = r.fullName.toLowerCase();
      const hit = this.files.get(key);
      if (hit && Date.now() - hit.at < 10 * 60_000) {
        r.agentboxFile = hit.has;
        continue;
      }
      const a = authOf.get(key);
      if (!a) continue;
      const k = `${a.host} ${a.auth}`;
      const group = todo.get(k) ?? { ...a, repos: [] };
      group.repos.push(r);
      todo.set(k, group);
    }
    await Promise.all(
      [...todo.values()].map(async ({ host, auth, repos }) => {
        const fields = repos
          .map((r, i) => {
            const [owner, name] = r.fullName.split("/");
            return `r${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { object(expression: "HEAD:.agentbox.yaml") { id } }`;
          })
          .join("\n");
        const url =
          host === "github.com" ? "https://api.github.com/graphql" : `https://${host}/api/graphql`;
        const res = await this.fetch(url, {
          method: "POST",
          headers: {
            authorization: auth,
            "content-type": "application/json",
            "user-agent": "agentbox",
          },
          body: JSON.stringify({ query: `query {\n${fields}\n}` }),
          signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) return;
        const body = (await res.json()) as { data?: Record<string, { object: unknown } | null> };
        repos.forEach((r, i) => {
          const has = Boolean(body.data?.[`r${i}`]?.object);
          r.agentboxFile = has;
          this.files.set(r.fullName.toLowerCase(), { has, at: Date.now() });
        });
      }),
    );
  }

  /** GitHub users for co-authors: login, name, and their noreply address. */
  async users(q: string): Promise<GithubUser[]> {
    const [first] = await this.anyToken();
    if (!first) throw new HttpError(409, "no_github", "Connect GitHub in Settings › Git first");
    const found = await this.call<{ items: { login: string; id: number; avatar_url: string }[] }>(
      first.host,
      "GET",
      `/search/users?per_page=8&q=${encodeURIComponent(`${q} in:login in:name`)}`,
      first.auth,
    );
    return Promise.all(
      found.items.map(async (u) => {
        const full = await this.call<{ name: string | null }>(
          first.host,
          "GET",
          `/users/${encodeURIComponent(u.login)}`,
          first.auth,
        ).catch(() => ({ name: null }));
        return {
          login: u.login,
          id: u.id,
          name: full.name,
          avatarUrl: u.avatar_url,
          email: noreplyEmail(u.id, u.login, first.host),
        };
      }),
    );
  }

  /** The app's bot as a committer, if there is an app. */
  bot(): { name: string; email: string } | null {
    return this.app()?.bot ?? null;
  }
}
