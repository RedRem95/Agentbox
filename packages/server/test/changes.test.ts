import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon, fakeAgentCommand } from "@agentbox/boxd";
import { reviewMessage } from "@agentbox/shared";
import { websocket } from "hono/bun";
import { login, makeApp } from "./helpers.ts";

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: ENV });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
}

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const { app } = await makeApp();
  const server = Bun.serve({ port: 0, fetch: app.fetch, websocket });
  const s = await login(app);
  await s.call("POST", "/api/v1/projects", {
    name: "Demo",
    repos: [{ url: "https://github.com/your-org/web.git" }],
  });
  await s.call("POST", "/api/v1/projects/demo/box/start");
  // the box's /src: the checkout of `web` with an uncommitted change
  const src = mkdtempSync(join(tmpdir(), "agentbox-src-"));
  const web = join(src, "web");
  mkdirSync(web);
  git(web, "init", "-q", "-b", "main");
  // git in the box has its identity from the box; CI runners have none
  git(web, "config", "user.name", "t");
  git(web, "config", "user.email", "t@example.com");
  writeFileSync(join(web, "app.ts"), "const a = 1;\n");
  git(web, "add", "-A");
  git(web, "commit", "-q", "-m", "init");
  writeFileSync(join(web, "app.ts"), "const a = 2;\n");
  const dir = mkdtempSync(join(tmpdir(), "agentboxd-changes-"));
  const daemon = new Daemon({
    serverUrl: `http://127.0.0.1:${server.port}`,
    token: `demo.${app.services.vault.get("box:demo", "token")}`,
    paths: { home: dir, tools: dir, logins: dir, run: dir },
    agentCommand: fakeAgentCommand,
    dryRun: true,
    src,
    log: () => {},
  });
  daemon.start();
  await daemon.connected;
  return { app, server, s, daemon, web };
}

beforeAll(async () => {
  ctx = await setup();
});
afterAll(async () => {
  await ctx.daemon.stop();
  ctx.server.stop(true);
});

describe("Project › Changes", () => {
  test("lists the checkouts' changes and diffs a file", async () => {
    const { s } = ctx;
    const res = await s.call("GET", "/api/v1/projects/demo/changes");
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ project: "demo", task: null, against: "working" });
    expect(res.data.repos[0]).toMatchObject({ repo: "web", branch: "main", uncommitted: 1 });
    expect(res.data.repos[0].files).toEqual([
      {
        path: "app.ts",
        oldPath: null,
        status: "modified",
        additions: 1,
        deletions: 1,
        binary: false,
      },
    ]);
    const d = await s.call("GET", "/api/v1/projects/demo/changes/diff?repo=web&path=app.ts");
    expect(d.data.diff).toContain("+const a = 2;");
    expect((await s.call("GET", "/api/v1/projects/demo/changes/diff?repo=x&path=a")).status).toBe(
      404,
    );
    expect(
      (await s.call("GET", "/api/v1/projects/demo/changes/diff?repo=web&path=../x")).status,
    ).toBe(400);
    expect((await s.call("GET", "/api/v1/projects/demo/changes?task=t1")).status).toBe(404);
  });

  test("review comments become one chat message to the chosen session", async () => {
    const { s, app } = ctx;
    const created = await s.call("POST", "/api/v1/projects/demo/sessions", {
      agent: "claude",
      cwd: "/src/web",
      name: "review",
    });
    expect(created.status).toBe(201);
    const session = created.data.id as string;
    const comments = [
      { repo: "web", path: "app.ts", line: 1, code: "const a = 2;", text: "Why 2?" },
    ];
    expect(
      (await s.call("POST", "/api/v1/projects/demo/changes/comments", { comments })).status,
    ).toBe(400);
    const res = await s.call("POST", "/api/v1/projects/demo/changes/comments", {
      session,
      comments,
    });
    expect(res.status).toBe(200);
    const sent = app.services.sessions
      .events(session)
      .find((e) => e.kind === "user" && String(e.data.text).startsWith("Review comments"));
    expect(sent?.data.text).toBe(reviewMessage([{ ...comments[0], side: "new" } as never]));
    expect(sent?.data.text).toContain("web/app.ts:1\n> const a = 2;\nWhy 2?");
  });

  test("commits and discards in a checkout, recorded in the audit log", async () => {
    const { s, web } = ctx;
    writeFileSync(join(web, "scratch.txt"), "tmp\n");
    const c = await s.call("POST", "/api/v1/projects/demo/changes/commit", {
      repo: "web",
      message: "Use 2",
      paths: ["app.ts"],
    });
    expect(c.status).toBe(200);
    expect(git(web, "log", "-1", "--format=%s")).toBe("Use 2");
    const d = await s.call("POST", "/api/v1/projects/demo/changes/discard", {
      repo: "web",
      paths: ["scratch.txt"],
    });
    expect(d.status).toBe(200);
    const after = await s.call("GET", "/api/v1/projects/demo/changes");
    expect(after.data.repos[0].files).toEqual([]);
    const audit = await s.call("GET", "/api/v1/audit?limit=2");
    expect(audit.data.map((a: { action: string }) => a.action)).toEqual([
      "changes.discard",
      "changes.commit",
    ]);
  });
});
