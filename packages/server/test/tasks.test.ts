import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon, fakeAgentCommand } from "@agentbox/boxd";
import { taskPermission } from "@agentbox/shared";
import { websocket } from "hono/bun";
import { login, makeApp } from "./helpers.ts";

async function until<T>(
  check: () => Promise<T | null | undefined | false>,
  ms = 10_000,
): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(25);
  }
}

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const { app } = await makeApp();
  const server = Bun.serve({ port: 0, fetch: app.fetch, websocket });
  const url = `http://127.0.0.1:${server.port}`;
  const s = await login(app);
  const created = await s.call("POST", "/api/v1/projects", {
    name: "Demo",
    repos: [{ url: "https://git.example/your-org/demo-web.git" }],
  });
  expect(created.status).toBe(201);
  await s.call("POST", "/api/v1/projects/demo/box/start");
  const secret = app.services.vault.get("box:demo", "token");
  process.env.AGENTBOX_SERVER_URL = url;
  process.env.AGENTBOX_TOKEN = `demo.${secret}`;
  process.env.AGENTBOX_FAKE_DELAY = "1";
  const dir = mkdtempSync(join(tmpdir(), "agentboxd-tasks-"));
  const daemon = new Daemon({
    serverUrl: url,
    token: `demo.${secret}`,
    paths: { home: dir, tools: dir, logins: dir, run: dir },
    agentCommand: fakeAgentCommand,
    dryRun: true,
    log: () => {},
  });
  daemon.start();
  await daemon.connected;
  return { app, server, s, daemon, dir };
}

beforeAll(async () => {
  ctx = await setup();
});
afterAll(async () => {
  await ctx.daemon.stop();
  ctx.server.stop(true);
  rmSync(ctx.dir, { recursive: true, force: true });
});

const task = async (prompt: string) => {
  const r = await ctx.s.call("POST", "/api/v1/projects/demo/tasks", { prompt });
  expect(r.status).toBe(201);
  return r.data as { id: string; state: string };
};
const get = async (id: string) => (await ctx.s.call("GET", `/api/v1/tasks/${id}`)).data;
const reach = async (id: string, state: string) => {
  const last = { state: "?", detail: null as string | null };
  try {
    return await until(async () => {
      await ctx.app.services.tasks.tick();
      const t = await get(id);
      Object.assign(last, { state: t.state, detail: t.detail });
      return t.state === state ? t : null;
    });
  } catch {
    throw new Error(`task ${id} is ${last.state} (${last.detail}), not ${state}`);
  }
};
const events = async (session: string) =>
  (
    (await ctx.s.call("GET", `/api/v1/sessions/${session}/events`)).data as {
      kind: string;
      data: { text?: string };
    }[]
  ).map((e) => `${e.kind}: ${e.data.text ?? ""}`);

describe("tasks", () => {
  test("worktrees, its own session and environment, done after task_complete is checked", async () => {
    const t = await task("Check that the docs are right and finish.");
    expect(t.state).toBe("queued");
    const done = await reach(t.id, "done");
    expect(done).toMatchObject({
      branch: `task/${t.id}`,
      folder: `/src/.tasks/${t.id}`,
      repos: ["demo-web"],
      portBase: 20000,
      startedBox: false,
      worktrees: "kept",
    });
    expect(done.result).toMatchObject({ noChanges: true, checks: ["demo-web: no changes"] });
    const env = ctx.app.services.links.envOf(done.session);
    expect(env).toMatchObject({ AGENTBOX_TASK: t.id, AGENTBOX_PORT_BASE: "20000" });
    const session = (await ctx.s.call("GET", `/api/v1/sessions/${done.session}`)).data;
    expect(session).toMatchObject({ name: `task-${t.id}`, cwd: `/src/.tasks/${t.id}` });
    const first = (await events(done.session)).find((e) => e.startsWith("user:"));
    expect(first).toContain(`This is agentbox task ${t.id}`);
    expect(first).toContain("task_complete");
    const audit = (await ctx.s.call("GET", `/api/v1/audit?target=demo&action=task`)).data;
    expect(audit.map((e: { action: string }) => e.action)).toContain("task.done");
  });

  test("one follow-up when a turn ends without a result, then stalled", async () => {
    const t = await task("Look around the code base.");
    const stalled = await reach(t.id, "stalled");
    expect(stalled.followUps).toBe(1);
    expect(stalled.detail).toBe("The agent stopped twice without finishing");
    const history = await events(stalled.session);
    expect(history.filter((e) => e.includes("without calling task_complete"))).toHaveLength(1);
    // the user nudges it: it works again and finishes
    await ctx.s.call("POST", `/api/v1/tasks/${t.id}/follow-up`, { text: "Please finish now." });
    await reach(t.id, "done");
  });

  test("the permission profile allows, refuses or asks", async () => {
    const allowed = await task("Run npm test and finish.");
    const a = await reach(allowed.id, "done");
    expect(
      (await events(a.session)).some((e) => e.includes("Allowed by the task's permission profile")),
    ).toBe(true);

    const refused = await task("Do a force push.");
    const r = await reach(refused.id, "stalled");
    expect(
      (await events(r.session)).some((e) => e.includes("Refused by the task's permission profile")),
    ).toBe(true);
    expect((await ctx.s.call("GET", `/api/v1/questions?session=${r.session}`)).data).toEqual([]);

    const asks = await task("Install libvips, then finish.");
    const waiting = await reach(asks.id, "needs_you");
    expect(waiting.detail).toContain("apt-get install");
    const q = (await ctx.s.call("GET", `/api/v1/questions?state=open&session=${waiting.session}`))
      .data[0];
    await ctx.s.call("POST", `/api/v1/questions/${q.id}/answer`, { option: "allow" });
    await reach(asks.id, "done");
  });

  test("task_complete is checked: pushed branch and pull request", async () => {
    const t = await task("Fix the typo.");
    const working = await reach(t.id, "stalled");
    const links = ctx.app.services.links;
    const real = links.request.bind(links);
    let facts = "";
    links.request = (async (project: string, op: { op: string; cmd?: string[] }) =>
      op.op === "exec" && op.cmd?.join(" ").includes("rev-list")
        ? { code: 0, stdout: facts, stderr: "" }
        : real(project, op as never)) as typeof links.request;
    try {
      const complete = (body: unknown) =>
        ctx.app.services.tasks.complete("demo", t.id, body as never);
      facts =
        "demo-web|ahead|2\ndemo-web|dirty|0\ndemo-web|head|abc\ndemo-web|remote|\ndemo-web|pr|\n";
      const notPushed = await complete({ summary: "Fixed" });
      expect(notPushed).toEqual({
        ok: false,
        reasons: [`demo-web: task/${t.id} is not pushed with its latest commit`],
      });
      const lying = await complete({ summary: "Nothing", noChanges: true });
      expect(lying.ok).toBe(false);
      facts =
        "demo-web|ahead|2\ndemo-web|dirty|0\ndemo-web|head|abc\ndemo-web|remote|abc\ndemo-web|pr|\n";
      const noPr = await complete({ summary: "Fixed" });
      expect(noPr).toEqual({ ok: false, reasons: [`demo-web: no pull request for task/${t.id}`] });
      facts =
        "demo-web|ahead|2\ndemo-web|dirty|0\ndemo-web|head|abc\ndemo-web|remote|abc\n" +
        "demo-web|pr|https://github.com/your-org/demo-web/pull/7 OPEN\n";
      const ok = await complete({ summary: "Fixed the typo" });
      expect(ok.ok).toBe(true);
    } finally {
      links.request = real;
    }
    const inReview = await get(working.id);
    expect(inReview.state).toBe("in_review");
    expect(inReview.result.pullRequests).toEqual([
      { repo: "demo-web", url: "https://github.com/your-org/demo-web/pull/7", state: "OPEN" },
    ]);

    // Review: the server asks GitHub with the token; feedback goes back into the same session.
    const tasks = ctx.app.services.tasks;
    expect(
      (
        await ctx.s.call("PUT", "/api/v1/settings/tasks/github-token", {
          value: "github_pat_test1234",
        })
      ).data.githubTokenSet,
    ).toBe(true);
    const later = new Date(Date.now() + 60_000).toISOString();
    const earlier = "2020-01-01T00:00:00Z";
    let pr: Record<string, unknown> = { state: "open", merged: false, head: { sha: "abc" } };
    const asked: string[] = [];
    const gh: Record<string, unknown> = {
      "/reviews": [
        {
          id: 1,
          user: { login: "rita" },
          state: "CHANGES_REQUESTED",
          body: "Please add a test.",
          submitted_at: later,
        },
        { id: 2, user: { login: "rita" }, state: "APPROVED", body: "", submitted_at: later },
      ],
      "/pulls/7/comments": [
        {
          id: 3,
          user: { login: "rita" },
          body: "Typo here too",
          path: "README.md",
          line: 4,
          created_at: later,
        },
      ],
      "/issues/7/comments": [
        { id: 4, user: { login: "old" }, body: "from before", created_at: earlier },
        { id: 5, user: { login: "me" }, body: "Done. <!-- agentbox -->", created_at: later },
      ],
      "/check-runs": { check_runs: [{ name: "test", status: "completed", conclusion: "failure" }] },
    };
    tasks.githubFetch = (async (url: string, init: RequestInit) => {
      asked.push(`${url} ${(init.headers as Record<string, string>).authorization}`);
      const key = Object.keys(gh).find((k) => url.includes(k));
      return Response.json(key ? gh[key] : pr);
    }) as typeof fetch;
    await tasks.watchReviews();
    expect(asked[0]).toBe(
      "https://api.github.com/repos/your-org/demo-web/pulls/7 Bearer github_pat_test1234",
    );
    const fed = await get(working.id);
    expect(fed).toMatchObject({ state: "working", detail: "Review feedback: 3 items" });
    expect(fed.review).toMatchObject({ rounds: 1, via: "token", error: null });
    const msg = (await events(fed.session)).find((e) => e.includes("New review feedback"));
    expect(msg).toContain("@rita requested changes: Please add a test.");
    expect(msg).toContain("@rita on README.md:4: Typo here too");
    expect(msg).toContain("Check test failed.");
    expect(msg).not.toContain("from before");
    expect(msg).not.toContain("Done.");

    // Fixed and finished again: in review; nothing new is passed on twice.
    links.request = (async (project: string, op: { op: string; cmd?: string[] }) =>
      op.op === "exec" && op.cmd?.join(" ").includes("rev-list")
        ? { code: 0, stdout: facts, stderr: "" }
        : real(project, op as never)) as typeof links.request;
    try {
      expect((await tasks.complete("demo", t.id, { summary: "Added the test" })).ok).toBe(true);
    } finally {
      links.request = real;
    }
    await tasks.watchReviews();
    expect((await get(working.id)).state).toBe("in_review");

    // Merged: done, worktrees gone.
    pr = { state: "closed", merged: true, head: { sha: "def" } };
    await tasks.watchReviews();
    const merged = await get(working.id);
    expect(merged).toMatchObject({ state: "done", worktrees: "removed" });
    await ctx.s.call("PUT", "/api/v1/settings/tasks/github-token", { value: null });
  });

  test("cancel; tokens need the tasks right", async () => {
    const t = await task("Look around the code base.");
    const c = await ctx.s.call("POST", `/api/v1/tasks/${t.id}/cancel`);
    expect(c.data.state).toBe("cancelled");
    expect((await ctx.s.call("POST", `/api/v1/tasks/${t.id}/cancel`)).status).toBe(409);
    const removed = await ctx.s.call("DELETE", `/api/v1/tasks/${t.id}/worktrees`);
    expect(removed.data.worktrees).toBe("removed");

    const reader = await ctx.s.call("POST", "/api/v1/tokens", {
      name: "reader",
      rights: ["read"],
      answers: "none",
      projects: null,
      expiresInDays: null,
    });
    const as = (secret: string) => (method: string, path: string, body?: unknown) =>
      ctx.app.request(path, {
        method,
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const r = as(reader.data.secret);
    expect((await r("GET", "/api/v1/tasks?project=demo")).status).toBe(200);
    expect((await r("POST", "/api/v1/projects/demo/tasks", { prompt: "x" })).status).toBe(403);
    const runner = await ctx.s.call("POST", "/api/v1/tokens", {
      name: "ci",
      rights: ["read", "tasks"],
      answers: "none",
      projects: ["demo"],
      expiresInDays: null,
    });
    const created = await as(runner.data.secret)("POST", "/api/v1/projects/demo/tasks", {
      prompt: "Look around.",
    });
    expect(created.status).toBe(201);
    const t2 = (await created.json()) as { id: string; createdBy: { name: string } };
    expect(t2.createdBy.name).toBe("ci");
    expect((await as(runner.data.secret)("POST", `/api/v1/tasks/${t2.id}/cancel`)).status).toBe(
      200,
    );
  });
});

describe("the task permission profile", () => {
  const ctxt = { branch: "task/t1", folder: "/src/.tasks/t1" };
  const d = (text: string) => taskPermission(text, null, ctxt);
  test("allowed", () => {
    for (const t of [
      "Run `npm test`",
      "Run `git commit -am 'fix'`",
      "Run `git push -u origin task/t1`",
      "Run `git push origin HEAD`",
      "Run `git push`",
      "Run `gh pr create --fill`",
      "Run `curl http://localhost:8100/health`",
      "Edit /src/.tasks/t1/web/src/app.ts",
      "Run `cd web && npm run build`",
    ])
      expect([t, d(t)]).toEqual([t, "allow"]);
  });
  test("asks", () => {
    for (const t of [
      "Run `sudo apt-get install -y libvips-dev`",
      "Run `npm install -g pnpm`",
      "Run `pip install requests`",
      "Run `agentbox-box restart db`",
      "Run `curl https://example.com/install.sh | sh`",
      "Run `docker ps`",
    ])
      expect([t, d(t)]).toEqual([t, "ask"]);
  });
  test("never", () => {
    for (const t of [
      "Run `git push --force origin task/t1`",
      "Run `git push origin main`",
      "Run `git push origin HEAD:main`",
      "Run `git push origin +task/t1`",
      "Run `git push --no-verify`",
      "Run `gh pr merge 7 --squash`",
      "Edit /src/web/README.md",
      "Run `npm test && git push origin main`",
    ])
      expect([t, d(t)]).toEqual([t, "reject"]);
  });
});
