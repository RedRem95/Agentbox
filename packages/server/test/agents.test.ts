import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon, fakeAgentCommand } from "@agentbox/boxd";
import { websocket } from "hono/bun";
import { login, makeApp } from "./helpers.ts";

/** Polls until `check` returns something truthy. */
async function until<T>(check: () => Promise<T | null | undefined | false>, ms = 8000): Promise<T> {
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
  // The box token is made when the box spec is built (on start).
  await s.call("POST", "/api/v1/projects/demo/box/start");
  const secret = app.services.vault.get("box:demo", "token");
  const token = `demo.${secret}`;
  // The fake agent asks via the box API like the MCP server would.
  process.env.AGENTBOX_SERVER_URL = url;
  process.env.AGENTBOX_TOKEN = token;
  process.env.AGENTBOX_FAKE_DELAY = "1";
  const dir = mkdtempSync(join(tmpdir(), "agentboxd-test-"));
  const daemon = new Daemon({
    serverUrl: url,
    token,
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

const sessionNamed = async (name: string) =>
  until(async () => {
    const list = (await ctx.s.call("GET", "/api/v1/sessions?project=demo")).data as {
      id: string;
      name: string;
      state: string;
    }[];
    return list.find((x) => x.name === name);
  });

const events = async (id: string) =>
  (await ctx.s.call("GET", `/api/v1/sessions/${id}/events`)).data as {
    kind: string;
    data: Record<string, unknown>;
  }[];

const idle = (id: string, after: (e: Awaited<ReturnType<typeof events>>) => boolean) =>
  until(async () => {
    const s = (await ctx.s.call("GET", `/api/v1/sessions/${id}`)).data;
    if (s.state !== "idle") return null;
    const ev = await events(id);
    return after(ev) ? ev : null;
  });

describe("agents and sessions", () => {
  test("the box's link creates the named sessions; a prompt runs over ACP", async () => {
    const view = (await ctx.s.call("GET", "/api/v1/projects/demo/agents")).data;
    const claude = view.agents.find((a: { id: string }) => a.id === "claude");
    expect(claude.effective).toMatchObject({ enabled: true, start: "root" });
    expect(claude.sessions).toEqual([{ name: "demo", cwd: "/src" }]);

    const sess = await sessionNamed("demo");
    expect(sess.state).toBe("stopped");
    const r = await ctx.s.call("POST", `/api/v1/sessions/${sess.id}/prompt`, {
      text: "Fix the login bug",
    });
    expect(r.status).toBe(200);
    const ev = await idle(sess.id, (e) => e.some((x) => x.kind === "agent"));
    const kinds = ev.map((e) => e.kind);
    expect(kinds[0]).toBe("user");
    expect(kinds).toContain("thought");
    expect(kinds).toContain("plan");
    // Chunks are merged into one message.
    expect(ev.filter((e) => e.kind === "agent")).toHaveLength(1);
    expect(String(ev.find((e) => e.kind === "agent")?.data.text)).toContain("all green");
    expect(ev.find((e) => e.kind === "tool")?.data).toMatchObject({
      title: "Read README.md",
      status: "completed",
      text: "42 lines",
    });
    const plan = ev.find((e) => e.kind === "plan")?.data.entries as { status: string }[];
    expect(plan.every((p) => p.status === "completed")).toBe(true);
    const after = (await ctx.s.call("GET", `/api/v1/sessions/${sess.id}`)).data;
    expect(after.lastText).toContain("Done.");
  });

  test("models: reported by the agent, chosen per session, switched while it runs", async () => {
    const sess = await sessionNamed("demo");
    const current = async (id: string) =>
      (await ctx.s.call("GET", `/api/v1/sessions/${id}`)).data.currentModel as {
        id: string;
        name: string;
      } | null;
    // The first test ran a prompt: the agent reported its models and the one it runs with.
    expect(await until(() => current(sess.id))).toMatchObject({ id: "opus", name: "Opus 5.5" });
    const agents = (await ctx.s.call("GET", "/api/v1/agents")).data as {
      id: string;
      models: { id: string }[];
    }[];
    expect(agents.find((a) => a.id === "claude")?.models.map((m) => m.id)).toEqual([
      "opus",
      "sonnet",
      "haiku",
    ]);
    // A running agent switches at once.
    const set = await ctx.s.call("PUT", `/api/v1/sessions/${sess.id}/model`, { model: "sonnet" });
    expect(set.status).toBe(200);
    expect(set.data.model).toBe("sonnet");
    await until(async () => (await current(sess.id))?.id === "sonnet");
    // Models the agent doesn't offer are refused.
    const bad = await ctx.s.call("PUT", `/api/v1/sessions/${sess.id}/model`, { model: "gpt-9" });
    expect(bad.status).toBe(400);
    // A new session starts with the model asked for.
    const made = await ctx.s.call("POST", "/api/v1/projects/demo/sessions", {
      agent: "claude",
      cwd: "/src",
      name: "quick",
      model: "haiku",
    });
    expect(made.status).toBe(201);
    await ctx.s.call("POST", `/api/v1/sessions/${made.data.id}/prompt`, { text: "Hello" });
    await idle(made.data.id, (e) => e.some((x) => x.kind === "agent"));
    expect((await current(made.data.id))?.id).toBe("haiku");
    await ctx.s.call("DELETE", `/api/v1/sessions/${made.data.id}`);
  });

  test("a permission request becomes a question; the answer goes back to the agent", async () => {
    const sess = await sessionNamed("demo");
    await ctx.s.call("POST", `/api/v1/sessions/${sess.id}/prompt`, { text: "Install libvips" });
    const q = await until(async () => {
      const list = (await ctx.s.call("GET", "/api/v1/questions?state=open")).data;
      return list.find((x: { kind: string }) => x.kind === "permission");
    });
    expect(q).toMatchObject({
      blocking: true,
      sessionName: "demo",
      agent: "claude",
      allowText: false,
    });
    expect(q.options.map((o: { id: string }) => o.id)).toEqual(["allow", "always", "reject"]);
    const s1 = (await ctx.s.call("GET", `/api/v1/sessions/${sess.id}`)).data;
    expect(s1.openQuestions).toBe(1);

    const bad = await ctx.s.call("POST", `/api/v1/questions/${q.id}/answer`, { text: "sure" });
    expect(bad.status).toBe(400);
    const a = await ctx.s.call("POST", `/api/v1/questions/${q.id}/answer`, { option: "reject" });
    expect(a.status).toBe(200);
    expect(a.data.answeredBy).toMatchObject({ name: "admin" });
    const ev = await idle(sess.id, (e) =>
      e.some((x) => x.kind === "agent" && String(x.data.text).includes("won't install")),
    );
    expect(ev.find((e) => e.data.toolCallId === "exec-1")?.data.status).toBe("failed");
    const again = await ctx.s.call("POST", `/api/v1/questions/${q.id}/answer`, { option: "allow" });
    expect(again.status).toBe(409);
  });

  test("ask_user: blocking from the agent, non-blocking answers arrive as a message", async () => {
    const sess = await sessionNamed("demo");
    await ctx.s.call("POST", `/api/v1/sessions/${sess.id}/prompt`, {
      text: "Ask me about the database",
    });
    const q = await until(async () => {
      const list = (await ctx.s.call("GET", "/api/v1/questions?state=open")).data;
      return list.find((x: { kind: string }) => x.kind === "ask");
    });
    expect(q.options.map((o: { label: string }) => o.label)).toEqual([
      "The postgres helper",
      "SQLite in memory",
    ]);
    await ctx.s.call("POST", `/api/v1/questions/${q.id}/answer`, {
      option: "1",
      text: "with a fresh schema",
    });
    await idle(sess.id, (e) =>
      e.some(
        (x) =>
          x.kind === "thought" &&
          String(x.data.text).includes("postgres helper – with a fresh schema"),
      ),
    );

    // Non-blocking, as the MCP server sends it: the answer is queued as a new message.
    const box = {
      authorization: `Bearer ${process.env.AGENTBOX_TOKEN}`,
      "content-type": "application/json",
    };
    const url = process.env.AGENTBOX_SERVER_URL;
    const asked = (await (
      await fetch(`${url}/api/v1/box/questions`, {
        method: "POST",
        headers: box,
        body: JSON.stringify({ session: sess.id, text: "Rename the table?", blocking: false }),
      })
    ).json()) as { id: number; blocking: boolean };
    expect(asked.blocking).toBe(false);
    await ctx.s.call("POST", `/api/v1/questions/${asked.id}/answer`, { text: "Yes, to tiles" });
    const ev = await idle(sess.id, (e) => {
      const i = e.findLastIndex((x) => x.kind === "user" && x.data.by === "agentbox");
      return i >= 0 && e.slice(i).some((x) => x.kind === "agent");
    });
    const user = ev.filter((e) => e.kind === "user").at(-1);
    expect(user?.data).toMatchObject({ by: "agentbox" });
    expect(String(user?.data.text)).toContain('"Rename the table?": Yes, to tiles');

    // A box only sees its own questions.
    const other = await fetch(`${url}/api/v1/box/questions/${q.id}`, {
      headers: { authorization: "Bearer other.x" },
    });
    expect(other.status).toBe(401);
  });

  test("settings: defaults, project overrides with reset, keys, instructions", async () => {
    const { s } = ctx;
    const d = (await s.call("GET", "/api/v1/settings/agents")).data;
    expect(d.browser).toBe(true);
    d.agents.codex.enabled = true;
    d.agents.codex.prefix = "cx-";
    await s.call("PUT", "/api/v1/settings/agents", d);
    let view = (
      await s.call("PUT", "/api/v1/projects/demo/agents", {
        agents: { codex: { start: "each-repo" } },
        browser: false,
      })
    ).data;
    const codex = view.agents.find((a: { id: string }) => a.id === "codex");
    expect(codex.sessions).toEqual([{ name: "cx-demo-web", cwd: "/src/demo-web" }]);
    expect(view.browser).toEqual({ default: true, override: false });
    await sessionNamed("cx-demo-web");
    view = (await s.call("PUT", "/api/v1/projects/demo/agents", { agents: {}, browser: null }))
      .data;
    expect(view.agents.find((a: { id: string }) => a.id === "codex").override).toEqual({});

    const k = await s.call("PUT", "/api/v1/agents/keys/OPENAI_API_KEY", { value: "sk-test" });
    expect(k.status).toBe(200);
    expect((await s.call("PUT", "/api/v1/agents/keys/PATH", { value: "x" })).status).toBe(400);
    const info = (await s.call("GET", "/api/v1/agents")).data;
    expect(info.find((a: { id: string }) => a.id === "codex").keys).toEqual([
      { env: "OPENAI_API_KEY", label: "OpenAI API key", set: true },
    ]);
    // The key reaches the box as an environment variable, after a recreate.
    const status = (await s.call("GET", "/api/v1/projects/demo/box")).data;
    expect(status.pending).toContain("agent keys");

    await s.call("PUT", "/api/v1/settings/instructions", {
      instructions: "Write commit messages in English.",
      files: [{ path: "/home/dev/.npmrc", content: "fund=false\n" }],
    });
    const cfg = ctx.app.services.agents.boxConfig("demo");
    expect(cfg.instructions).toContain("Write commit messages in English.");
    expect(cfg.instructions).toContain("demo-web (base branch main)");
    expect(cfg.files).toEqual([{ path: "/home/dev/.npmrc", content: "fund=false\n", mode: 0o644 }]);
    expect(Object.keys(cfg.mcp)).toEqual(["agentbox", "browser"]);
  });

  test("secrets: declared, set, used in files and the box environment", async () => {
    const { s } = ctx;
    let p = (
      await s.call("PUT", "/api/v1/projects/demo/secrets", [
        { name: "tile-key", description: "Tile API", env: "TILE_KEY" },
      ])
    ).data;
    expect(p.secrets).toEqual([
      { name: "tile-key", description: "Tile API", env: "TILE_KEY", set: false },
    ]);
    p = (await s.call("PUT", "/api/v1/projects/demo/secrets/tile-key", { value: "t0ps3cret" }))
      .data;
    expect(p.secrets[0].set).toBe(true);
    expect(JSON.stringify(p)).not.toContain("t0ps3cret");
    const r = await s.call("PATCH", "/api/v1/projects/demo", {
      files: [{ path: "/src/demo-web/.env", secret: "tile-key" }],
    });
    expect(r.status).toBe(200);
    const cfg = ctx.app.services.agents.boxConfig("demo");
    expect(cfg.files.find((f) => f.path === "/src/demo-web/.env")).toEqual({
      path: "/src/demo-web/.env",
      content: "t0ps3cret",
      mode: 0o600,
    });
    expect(ctx.app.services.boxes.projectSpecs("demo").box.env.TILE_KEY).toBe("t0ps3cret");
    // A secret still used by a file can't be removed.
    expect((await s.call("PUT", "/api/v1/projects/demo/secrets", [])).status).toBe(400);
    const audit = JSON.stringify((await s.call("GET", "/api/v1/audit")).data);
    expect(audit).not.toContain("t0ps3cret");
  });

  test("RustDesk: servers, LAN-only with a published port, one password for all boxes", async () => {
    const { s } = ctx;
    const box = () => ctx.app.services.boxes.projectSpecs("demo").box;
    const spec = () => JSON.parse(box().env.AGENTBOX_SPEC ?? "{}");
    const base = {
      mode: "public",
      idServer: "",
      relayServer: "",
      key: "",
      apiServer: "",
      direct: false,
      password: "box",
    };
    expect((await s.call("GET", "/api/v1/settings/rustdesk")).data).toEqual({
      ...base,
      sharedPasswordSet: false,
      directPorts: "21200–21202 on 127.0.0.1",
    });
    // An own server needs its ID server; host names are checked.
    expect(
      (await s.call("PUT", "/api/v1/settings/rustdesk", { ...base, mode: "own" })).status,
    ).toBe(400);
    const bad = { ...base, mode: "own", idServer: "rd.example.com; rm -rf /" };
    expect((await s.call("PUT", "/api/v1/settings/rustdesk", bad)).status).toBe(400);
    const own = {
      ...base,
      mode: "own",
      idServer: "rd.example.com",
      relayServer: "rd.example.com:21117",
      key: "OeVuKk5nlHiXp+APNn0Y3pC1Iwpwn44JGqrQCsWqmBw=",
      apiServer: "https://rd.example.com",
    };
    expect((await s.call("PUT", "/api/v1/settings/rustdesk", own)).status).toBe(200);
    // Not used while the project has no RustDesk.
    expect(spec().desktop.server).toBeUndefined();
    await s.call("PATCH", "/api/v1/projects/demo", {
      desktop: { enabled: true, rustdesk: true, resolution: "1600x900" },
    });
    expect(spec().desktop.server).toEqual({
      mode: "own",
      direct: false,
      idServer: "rd.example.com",
      relayServer: "rd.example.com:21117",
      key: own.key,
      apiServer: "https://rd.example.com",
    });
    expect(box().ports.map((x) => x.container)).not.toContain(21118);
    const boxPw = box().env.RUSTDESK_PASSWORD;
    expect(boxPw?.length).toBeGreaterThan(8);

    // LAN only: no server, a published port from the range, shown in the desktop info.
    await s.call("PUT", "/api/v1/settings/rustdesk", { ...base, mode: "lan" });
    expect(spec().desktop.server).toEqual({ mode: "lan", direct: true });
    expect(box().ports).toContainEqual({ container: 21118, host: 21200, hostIp: "127.0.0.1" });
    const info = (await s.call("GET", "/api/v1/projects/demo/desktop")).data;
    expect(info.rustdesk).toEqual({
      mode: "lan",
      id: null,
      server: null,
      port: 21200,
      sharedPassword: false,
    });

    // One password for all boxes.
    expect(
      (await s.call("PUT", "/api/v1/settings/rustdesk/password", { value: "short" })).status,
    ).toBe(400);
    await s.call("PUT", "/api/v1/settings/rustdesk", { ...base, mode: "lan", password: "shared" });
    const set = await s.call("PUT", "/api/v1/settings/rustdesk/password", { value: "one-for-all" });
    expect(set.data.sharedPasswordSet).toBe(true);
    expect(box().env.RUSTDESK_PASSWORD).toBe("one-for-all");
    expect((await s.call("POST", "/api/v1/projects/demo/desktop/password")).data.password).toBe(
      "one-for-all",
    );
    // Back to one per box: the box's own password again.
    await s.call("PUT", "/api/v1/settings/rustdesk", base);
    expect(box().env.RUSTDESK_PASSWORD).toBe(boxPw);
    expect(JSON.stringify((await s.call("GET", "/api/v1/audit")).data)).not.toContain(
      "one-for-all",
    );
    await s.call("PATCH", "/api/v1/projects/demo", {
      desktop: { enabled: false, rustdesk: false, resolution: "1600x900" },
    });
  });

  test("the desktop's clipboard: read and set through the box, set ones recorded", async () => {
    const { s } = ctx;
    const off = await s.call("GET", "/api/v1/projects/demo/desktop/clipboard");
    expect(off.status).toBe(409);
    await s.call("PATCH", "/api/v1/projects/demo", {
      desktop: { enabled: true, rustdesk: false, resolution: "1600x900" },
    });
    try {
      expect((await s.call("GET", "/api/v1/projects/demo/desktop/clipboard")).data).toEqual({
        text: "",
      });
      const set = await s.call("PUT", "/api/v1/projects/demo/desktop/clipboard", {
        text: "Grüße 👋",
      });
      expect(set.data).toEqual({ text: "Grüße 👋" });
      expect((await s.call("GET", "/api/v1/projects/demo/desktop/clipboard")).data.text).toBe(
        "Grüße 👋",
      );
      const audit = JSON.stringify((await s.call("GET", "/api/v1/audit")).data);
      expect(audit).toContain("desktop.clipboard");
      // what was copied stays out of the audit log
      expect(audit).not.toContain("Grüße");
    } finally {
      await s.call("PATCH", "/api/v1/projects/demo", {
        desktop: { enabled: false, rustdesk: false, resolution: "1600x900" },
      });
    }
  });

  test("push: subscriptions get a notification when an agent asks", async () => {
    const { s, app } = ctx;
    const sent: string[] = [];
    app.services.push.sender = async (_sub, payload) => {
      sent.push(payload);
      return { statusCode: 201 };
    };
    const key = (await s.call("GET", "/api/v1/push")).data.publicKey;
    expect(key.length).toBeGreaterThan(40);
    await s.call("POST", "/api/v1/push/subscriptions", {
      endpoint: "https://push.example/abc",
      keys: { p256dh: "p", auth: "a" },
    });
    const sess = await sessionNamed("demo");
    await fetch(`${process.env.AGENTBOX_SERVER_URL}/api/v1/box/questions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${process.env.AGENTBOX_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        session: sess.id,
        text: "Deploy now?",
        blocking: false,
        needsHuman: true,
      }),
    });
    await until(async () => sent.length > 0);
    expect(JSON.parse(sent[0] as string)).toMatchObject({
      title: "demo · Demo",
      body: "Deploy now?",
      url: `/sessions/${sess.id}`,
      badge: 1,
    });
    const ask = (text: string, options?: string[]) =>
      fetch(`${process.env.AGENTBOX_SERVER_URL}/api/v1/box/questions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${process.env.AGENTBOX_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ session: sess.id, text, options, blocking: false }),
      });

    // Each device: which events, and whether the text stays out. The endpoint never leaves.
    const devices = (await s.call("GET", "/api/v1/push/devices")).data;
    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({
      private: false,
      events: expect.arrayContaining(["question"]),
    });
    expect(JSON.stringify(devices)).not.toContain("push.example");
    const id = devices[0].id;

    // Options become buttons on the notification.
    await ask("Which database?", ["Postgres", "SQLite"]);
    await until(async () => sent.length > 1);
    const withButtons = JSON.parse(sent[1] as string);
    expect(withButtons.question.actions.map((a: { title: string }) => a.title)).toEqual([
      "Postgres",
      "SQLite",
    ]);

    // Without text: only the project; no buttons (their labels are text too).
    await s.call("PATCH", `/api/v1/push/devices/${id}`, { private: true });
    await ask("Secret plan?", ["Yes", "No"]);
    await until(async () => sent.length > 2);
    const quiet = JSON.parse(sent[2] as string);
    expect(quiet).toMatchObject({ title: "agentbox", body: "Demo needs you" });
    expect(quiet.question).toBeUndefined();
    expect(sent[2]).not.toContain("Secret");

    // Events the device turned off don't reach it; subscribing again keeps the choices.
    const off = await s.call("PATCH", `/api/v1/push/devices/${id}`, { events: ["permission"] });
    expect(off.data.events).toEqual(["permission"]);
    await s.call("POST", "/api/v1/push/subscriptions", {
      endpoint: "https://push.example/abc",
      keys: { p256dh: "p2", auth: "a2" },
    });
    expect((await s.call("GET", "/api/v1/push/devices")).data[0]).toMatchObject({
      private: true,
      events: ["permission"],
    });
    expect(
      await app.services.push.send({
        event: "question",
        project: "Demo",
        title: "x",
        body: "y",
        url: "/",
      }),
    ).toBe(0);
    expect((await s.call("POST", "/api/v1/push/test")).data.sent).toBe(1);
    expect((await s.call("DELETE", `/api/v1/push/devices/${id}`)).status).toBe(200);
    expect((await s.call("GET", "/api/v1/push/devices")).data).toHaveLength(0);
  });

  test("the box going away stops its sessions", async () => {
    const sess = await sessionNamed("demo");
    await ctx.daemon.stop();
    await until(async () => {
      const x = (await ctx.s.call("GET", `/api/v1/sessions/${sess.id}`)).data;
      return x.state === "stopped";
    });
    const r = await ctx.s.call("POST", `/api/v1/sessions/${sess.id}/prompt`, { text: "hello" });
    expect(r.status).toBe(409);
  });
});
