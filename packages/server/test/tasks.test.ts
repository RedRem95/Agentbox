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
    const pushed: string[] = [];
    const push = ctx.app.services.push;
    const realSend = push.send;
    push.send = async (m) => {
      pushed.push(m.event);
      return 0;
    };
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

    // In review until merged: the server asks GitHub with the token; comments are not passed on.
    const tasks = ctx.app.services.tasks;
    let pr: Record<string, unknown> = { state: "open", merged: false };
    const asked: string[] = [];
    const github = ctx.app.services.github;
    github.fetch = (async (url: string, init?: RequestInit) => {
      asked.push(`${url} ${(init?.headers as Record<string, string> | undefined)?.authorization}`);
      return Response.json(url.endsWith("/user") ? { login: "me" } : pr);
    }) as typeof github.fetch;
    const saved = await ctx.s.call("PUT", "/api/v1/github/token", { value: "github_pat_test1234" });
    expect(saved.data.token).toEqual({ login: "me" });
    asked.length = 0;
    const before = (await events(inReview.session)).length;
    await tasks.watchReviews();
    expect(asked).toEqual([
      "https://api.github.com/repos/your-org/demo-web/pulls/7 Bearer github_pat_test1234",
    ]);
    const watched = await get(working.id);
    expect(watched.state).toBe("in_review");
    expect(watched.review).toMatchObject({ via: "token", error: null });
    expect((await events(inReview.session)).length).toBe(before);

    // the user takes the review on in the chat; the task stays in review
    await ctx.s.call("POST", `/api/v1/tasks/${t.id}/follow-up`, {
      text: "Please read the review.",
    });
    expect((await get(working.id)).state).toBe("in_review");

    // Merged: done, worktrees gone.
    pr = { state: "closed", merged: true };
    await tasks.watchReviews();
    const merged = await get(working.id);
    expect(merged).toMatchObject({ state: "done", worktrees: "removed" });
    // Notifications: ready for review, then merged.
    expect(pushed.filter((e) => e === "task_review" || e === "pr_merged")).toEqual([
      "task_review",
      "pr_merged",
    ]);
    push.send = realSend;
    await ctx.s.call("PUT", "/api/v1/github/token", { value: null });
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
      "Run `git commit --no-verify -m wip`",
      "Run `git commit -n -am wip`",
    ])
      expect([t, d(t)]).toEqual([t, "reject"]);
  });
});

describe("tasks on other forges", () => {
  test("agentbox opens the pull request on a Gitea and watches it until merged", async () => {
    const forges = ctx.app.services.forges;
    const replies: Record<string, unknown> = {
      "GET https://git.example/api/v1/user": { login: "bot" },
      "GET https://git.example/api/v1/repos/your-org/demo-web/pulls?state=all&limit=50": [],
      "POST https://git.example/api/v1/repos/your-org/demo-web/pulls": {
        html_url: "https://git.example/your-org/demo-web/pulls/4",
      },
      "GET https://git.example/api/v1/repos/your-org/demo-web/pulls/4": {
        state: "closed",
        merged: true,
      },
    };
    const posted: string[] = [];
    forges.fetch = (async (url: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${url}`;
      if (init?.method === "POST") posted.push(String(init.body));
      return key in replies ? Response.json(replies[key]) : new Response("{}", { status: 404 });
    }) as typeof forges.fetch;
    const added = await ctx.s.call("POST", "/api/v1/forges", {
      kind: "gitea",
      url: "https://git.example",
      token: "gitea-token-1",
    });
    expect(added.status).toBe(201);
    const t = await task("Fix the other typo.");
    const stalled = await reach(t.id, "stalled");
    const first = (await events(stalled.session)).find((e) => e.startsWith("user:"));
    expect(first).toContain("agentbox opens it when you call task_complete");
    const links = ctx.app.services.links;
    const real = links.request.bind(links);
    links.request = (async (project: string, op: { op: string; cmd?: string[] }) =>
      op.op === "exec" && op.cmd?.join(" ").includes("rev-list")
        ? {
            code: 0,
            stdout:
              "demo-web|ahead|1\ndemo-web|dirty|0\ndemo-web|head|abc\ndemo-web|remote|abc\ndemo-web|pr|ERR\n",
            stderr: "",
          }
        : real(project, op as never)) as typeof links.request;
    try {
      const r = await ctx.app.services.tasks.complete("demo", t.id, { summary: "Fixed" });
      expect(r.ok).toBe(true);
    } finally {
      links.request = real;
    }
    const review = await get(t.id);
    expect(review.state).toBe("in_review");
    expect(review.result.pullRequests).toEqual([
      { repo: "demo-web", url: "https://git.example/your-org/demo-web/pulls/4", state: "OPEN" },
    ]);
    expect(JSON.parse(posted[0] ?? "{}")).toMatchObject({
      head: `task/${t.id}`,
      base: "main",
      title: "Fix the other typo.",
    });
    await ctx.app.services.tasks.watchReviews();
    expect((await get(t.id)).state).toBe("done");
    await ctx.s.call("DELETE", `/api/v1/forges/${added.data.id}`);
  });
});

describe("comparing agents", () => {
  test("one task for two agents, variants end with a branch, the picked one goes on", async () => {
    const { s } = ctx;
    expect(
      (
        await s.call("PUT", "/api/v1/projects/demo/agents", {
          agents: { codex: { enabled: true } },
          browser: null,
        })
      ).status,
    ).toBe(200);
    const twice = await s.call("POST", "/api/v1/projects/demo/task-groups", {
      prompt: "x",
      agents: ["claude", "claude"],
    });
    expect(twice.status).toBe(400);

    const res = await s.call("POST", "/api/v1/projects/demo/task-groups", {
      prompt: "Check that the docs are right and finish.",
      agents: ["claude", "codex"],
    });
    expect(res.status).toBe(201);
    const g = res.data as { id: string; tasks: { id: string; agent: string; group: string }[] };
    expect(g.tasks.map((t) => t.agent)).toEqual(["claude", "codex"]);
    expect(g.tasks.every((t) => t.group === g.id)).toBe(true);
    const [a, b] = await Promise.all(g.tasks.map((t) => reach(t.id, "done")));
    const first = (await events(a.session)).find((e) => e.startsWith("user:"));
    expect(first).toContain("don't open a pull request");
    expect(first).not.toContain("The task ends when the pull request is merged");

    const picked = await s.call("POST", `/api/v1/task-groups/${g.id}/pick`, { task: a.id });
    expect(picked.status).toBe(200);
    expect(picked.data.picked).toBe(a.id);
    expect((await get(b.id)).worktrees).toBe("removed");
    // the kept variant is asked for its pull request, in the same session
    expect(await events(a.session)).toContainEqual(
      expect.stringContaining("Your result was picked from 2 variants"),
    );
    expect((await s.call("POST", `/api/v1/task-groups/${g.id}/pick`, { task: b.id })).status).toBe(
      409,
    );
    const list = await s.call("GET", "/api/v1/task-groups?project=demo");
    expect(list.data.map((x: { id: string }) => x.id)).toContain(g.id);
    const audit = (await s.call("GET", "/api/v1/audit?target=demo&action=task")).data;
    const actions = audit.map((e: { action: string }) => e.action);
    expect(actions).toContain("task.compare");
    expect(actions).toContain("task.pick");
  });

  test("one agent with two models; each variant's session runs its model", async () => {
    const { s } = ctx;
    const res = await s.call("POST", "/api/v1/projects/demo/task-groups", {
      prompt: "Check the README and finish.",
      agents: [
        { agent: "claude", model: "opus" },
        { agent: "claude", model: "sonnet" },
      ],
    });
    expect(res.status).toBe(201);
    const g = res.data as { id: string; tasks: { id: string; agent: string; model: string }[] };
    expect(g.tasks.map((t) => `${t.agent}:${t.model}`)).toEqual(["claude:opus", "claude:sonnet"]);
    const done = await Promise.all(g.tasks.map((t) => reach(t.id, "done")));
    const models = await Promise.all(
      done.map(
        async (t) => (await s.call("GET", `/api/v1/sessions/${t.session}`)).data.currentModel?.id,
      ),
    );
    expect(models).toEqual(["opus", "sonnet"]);
    // a single task with a model the agent doesn't offer is refused
    const bad = await s.call("POST", "/api/v1/projects/demo/tasks", {
      prompt: "x",
      agent: "claude",
      model: "gpt-9",
    });
    expect(bad.status).toBe(400);
  });
});
