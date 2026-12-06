import { afterAll, describe, expect, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { login, makeApp, makeRepos } from "./helpers.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

/** A made-up GitHub: answers by method and path, records what was asked. */
function fakeGithub() {
  const asked: { method: string; path: string; auth: string | null; body: unknown }[] = [];
  let tokens = 0;
  const handler = async (url: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const auth = headers.authorization ?? null;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = `${u.pathname}${u.search}`;
    asked.push({ method, path, auth, body });
    // the app's JWT must be signed with its key
    if (auth?.startsWith("Bearer ey")) {
      const [h, c, sig] = auth.slice(7).split(".") as [string, string, string];
      const v = createVerify("RSA-SHA256");
      v.update(`${h}.${c}`);
      if (!v.verify(publicKey, Buffer.from(sig, "base64url"))) {
        return Response.json({ message: "bad JWT" }, { status: 401 });
      }
    }
    if (path === "/app-manifests/code-1/conversions") {
      return Response.json({
        id: 42,
        slug: "agentbox-abc",
        name: "agentbox-abc",
        pem: PEM,
        html_url: "https://github.com/apps/agentbox-abc",
        owner: { login: "acme" },
      });
    }
    if (path === "/users/agentbox-abc%5Bbot%5D") return Response.json({ id: 999 });
    if (path.startsWith("/app/installations?")) {
      return Response.json([
        {
          id: 7,
          account: { login: "acme", type: "Organization" },
          repository_selection: "selected",
          html_url: "https://github.com/organizations/acme/settings/installations/7",
        },
      ]);
    }
    if (path === "/repos/acme/web/installation" || path === "/repos/acme/api/installation") {
      return Response.json({ id: 7 });
    }
    if (path === "/app/installations/7/access_tokens") {
      tokens++;
      return Response.json({
        token: `ghs_${tokens}`,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
      });
    }
    if (path.startsWith("/installation/repositories")) {
      return Response.json({
        repositories: ["web", "api", "docs"].map((n, i) => ({
          full_name: `acme/${n}`,
          clone_url: `https://github.com/acme/${n}.git`,
          private: n !== "docs",
          default_branch: "main",
          description: n === "docs" ? "Handbook" : null,
          pushed_at: `2026-11-0${i + 1}T00:00:00Z`,
        })),
      });
    }
    if (path === "/graphql") {
      const q = (body as { query: string }).query;
      const data: Record<string, unknown> = {};
      for (const m of q.matchAll(/(r\d+): repository\(owner: "acme", name: "(\w+)"\)/g)) {
        data[m[1] as string] = { object: m[2] === "web" || m[2] === "api" ? { id: "x" } : null };
      }
      return Response.json({ data });
    }
    if (path.startsWith("/search/users")) {
      return Response.json({ items: [{ login: "rita", id: 1234, avatar_url: "https://a/r.png" }] });
    }
    if (path === "/users/rita") return Response.json({ name: "Rita Schmidt" });
    if (path === "/user") return Response.json({ login: "me" });
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  return { asked, handler, tokens: () => tokens };
}

const repos = makeRepos({
  one: { ".agentbox.yaml": "version: 1\nproject: { name: One }\n", "package.json": "{}" },
  two: {
    ".agentbox.yaml": "version: 1\nproject: { name: Two, description: From two }\n",
    "go.mod": "module x\n\ngo 1.22\n",
  },
});
afterAll(() => repos.cleanup());

async function setup() {
  const { app } = await makeApp({ reposDir: repos.root });
  const s = await login(app);
  const gh = fakeGithub();
  app.services.github.fetch = gh.handler;
  return { app, s, gh };
}

describe("GitHub App", () => {
  test("created with the manifest flow; boxes get tokens only for their own repositories", async () => {
    const { app, s, gh } = await setup();
    const m = await s.call("POST", "/api/v1/github/app/manifest", { org: "acme" });
    expect(m.data.url).toMatch(
      /^https:\/\/github\.com\/organizations\/acme\/settings\/apps\/new\?state=[0-9a-f]{32}$/,
    );
    expect(m.data.manifest.redirect_url).toMatch(/\/api\/v1\/github\/app\/callback$/);
    expect(m.data.manifest.default_permissions).toMatchObject({
      contents: "write",
      pull_requests: "write",
    });
    const state = new URL(m.data.url).searchParams.get("state");

    // GitHub sends the browser back
    const back = await s.call("GET", `/api/v1/github/app/callback?code=code-1&state=${state}`);
    expect(back.status).toBe(302);
    expect(back.headers.get("location")).toBe("/settings?tab=git&github=created");
    const again = await s.call("GET", `/api/v1/github/app/callback?code=code-1&state=${state}`);
    expect(again.headers.get("location")).toContain("github=This%20link%20is%20old");

    const st = (await s.call("GET", "/api/v1/github")).data;
    expect(st.app).toMatchObject({
      slug: "agentbox-abc",
      owner: "acme",
      bot: { name: "agentbox-abc[bot]", email: "999+agentbox-abc[bot]@users.noreply.github.com" },
      installations: [{ id: 7, account: "acme", repositories: "selected" }],
    });

    // a project with two repositories of acme; its box asks for credentials
    await s.call("POST", "/api/v1/projects", {
      name: "Shop",
      repos: [{ url: "https://github.com/acme/web.git" }, { url: "git@github.com:acme/api.git" }],
    });
    await s.call("POST", "/api/v1/projects/shop/box/start");
    const box = `shop.${app.services.vault.get("box:shop", "token")}`;
    const cred = (path: string, host = "github.com") =>
      app.request(`/api/v1/box/git/credential?host=${host}&path=${encodeURIComponent(path)}`, {
        headers: { authorization: `Bearer ${box}` },
      });
    const r = await cred("acme/web");
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ username: "x-access-token", password: "ghs_1" });
    const minted = gh.asked.find((a) => a.path === "/app/installations/7/access_tokens");
    expect(minted?.body).toEqual({
      repositories: ["web", "api"],
      permissions: { contents: "write", pull_requests: "write", checks: "read", metadata: "read" },
    });
    // cached; the other repository of the project gets the same token
    expect(((await (await cred("acme/api.git")).json()) as { password: string }).password).toBe(
      "ghs_1",
    );
    expect(gh.tokens()).toBe(1);
    // not a repository of this project, another host
    expect((await cred("acme/secret")).status).toBe(403);
    expect((await cred("acme/web", "gitlab.com")).status).toBe(404);
    // the box config says GitHub is there
    expect(app.services.agents.boxConfig("shop").git.github).toEqual({ host: "github.com" });
    // tokens can't manage the app
    const t = await s.call("POST", "/api/v1/tokens", {
      name: "ci",
      rights: ["manage"],
      answers: "none",
      projects: null,
      expiresInDays: null,
    });
    const del = await app.request("/api/v1/github/app", {
      method: "DELETE",
      headers: { authorization: `Bearer ${t.data.secret}` },
    });
    expect(del.status).toBe(403);
  });

  test("repositories with .agentbox.yaml are marked; users come with their noreply address", async () => {
    const { s, gh } = await setup();
    const pat = await s.call("PUT", "/api/v1/github/token", { value: "github_pat_1234" });
    expect(pat.data.token).toEqual({ login: "me" });
    await s.call("PUT", "/api/v1/github/token", { value: null });
    const m = await s.call("POST", "/api/v1/github/app/manifest", { org: null });
    const state = new URL(m.data.url).searchParams.get("state");
    await s.call("GET", `/api/v1/github/app/callback?code=code-1&state=${state}`);
    const list = (await s.call("GET", "/api/v1/github/repos?q=")).data;
    expect(
      list.map((r: { fullName: string; agentboxFile: boolean }) => [r.fullName, r.agentboxFile]),
    ).toEqual([
      ["acme/docs", false],
      ["acme/api", true],
      ["acme/web", true],
    ]);
    expect((await s.call("GET", "/api/v1/github/repos?q=hand")).data).toHaveLength(1);
    const graphql = gh.asked.filter((a) => a.path === "/graphql");
    expect(graphql).toHaveLength(1);
    await s.call("GET", "/api/v1/github/repos?q=");
    expect(gh.asked.filter((a) => a.path === "/graphql")).toHaveLength(1);

    const users = (await s.call("GET", "/api/v1/github/users?q=rita")).data;
    expect(users).toEqual([
      {
        login: "rita",
        id: 1234,
        name: "Rita Schmidt",
        avatarUrl: "https://a/r.png",
        email: "1234+rita@users.noreply.github.com",
      },
    ]);
  });
});

describe("several repositories as one project", () => {
  test("whose .agentbox.yaml counts, or none", async () => {
    const { s } = await setup();
    const urls = ["https://git.example/your-org/one.git", "https://git.example/your-org/two.git"];
    const first = await s.call("POST", "/api/v1/drafts", { repoUrls: urls });
    expect(first.data.project.name).toBe("One");
    expect(first.data.project.repos.map((r: { url: string }) => r.url)).toEqual(urls);
    const second = await s.call("POST", "/api/v1/drafts", { repoUrls: urls, file: urls[1] });
    expect(second.data.project).toMatchObject({ name: "Two", description: "From two" });
    const none = await s.call("POST", "/api/v1/drafts", {
      repoUrls: urls,
      file: null,
      name: "Both",
    });
    expect(none.data.origin).toBe("detection");
    expect(none.data.project.name).toBe("Both");
    expect(none.data.notes[0]).toBe(".agentbox.yaml not used (one, two).");
    expect(none.data.project.repos[1].toolchains).toContain("go@1.22");
    const wrong = await s.call("POST", "/api/v1/drafts", {
      repoUrls: [urls[0]],
      file: urls[1],
    });
    expect(wrong.status).toBe(400);
  });
});

describe("commit identity", () => {
  test("defaults, a project's own, and what the box gets", async () => {
    const { app, s } = await setup();
    await s.call("POST", "/api/v1/projects", { name: "Demo", repos: [] });
    const rita = { name: "Rita", email: "1234+rita@users.noreply.github.com", login: "rita" };
    const sam = { name: "Sam", email: "sam@example.com", login: null };
    const saved = await s.call("PUT", "/api/v1/settings/git", {
      committer: { mode: "custom", name: "Agent", email: "agent@example.com" },
      coAuthors: [rita],
    });
    expect(saved.status).toBe(200);
    expect(app.services.agents.boxConfig("demo").git).toEqual({
      committer: { name: "Agent", email: "agent@example.com" },
      coAuthors: [{ name: "Rita", email: rita.email }],
      github: null,
      forges: [],
    });
    const added = await s.call("PUT", "/api/v1/projects/demo/git", {
      committer: null,
      coAuthors: { mode: "add", list: [sam, rita] },
    });
    expect(added.data.effective.coAuthors.map((c: { name: string }) => c.name)).toEqual([
      "Rita",
      "Sam",
    ]);
    const replaced = await s.call("PUT", "/api/v1/projects/demo/git", {
      committer: { mode: "unchanged" },
      coAuthors: { mode: "replace", list: [sam] },
    });
    expect(replaced.data.effective).toEqual({ committer: null, coAuthors: [sam] });
    // the app's bot can't commit without an app
    const bot = await s.call("PUT", "/api/v1/settings/git", {
      committer: { mode: "app" },
      coAuthors: [],
    });
    expect(bot.status).toBe(200);
    expect(app.services.identity.effective("demo").committer).toBeNull();
  });
});
