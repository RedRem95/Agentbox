import { describe, expect, test } from "bun:test";
import { sign } from "../src/webhooks.ts";
import { login, makeApp } from "./helpers.ts";

async function setup() {
  const { app } = await makeApp();
  const s = await login(app);
  for (const name of ["Alpha", "Beta"]) {
    const r = await s.call("POST", "/api/v1/projects", { name, repos: [] });
    expect(r.status).toBe(201);
  }
  const as = (secret: string) => ({
    async call(method: string, path: string, body?: unknown) {
      const res = await app.request(path, {
        method,
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      // biome-ignore lint/suspicious/noExplicitAny: test convenience
      return { status: res.status, data: (await res.json().catch(() => null)) as any };
    },
  });
  const ask = (project: string, needsHuman = false) =>
    app.services.questions.ask(project, {
      session: null,
      kind: "ask",
      blocking: false,
      text: "Which database?",
      options: [
        { id: "pg", label: "Postgres", kind: null },
        { id: "my", label: "MySQL", kind: null },
      ],
      allowText: true,
      needsHuman,
    });
  return { app, s, as, ask };
}

describe("API tokens", () => {
  test("rights and projects are fixed at creation and enforced", async () => {
    const { s, as } = await setup();
    const created = await s.call("POST", "/api/v1/tokens", {
      name: "assistant",
      rights: ["read", "sessions"],
      answers: "options",
      projects: ["alpha"],
      expiresInDays: null,
    });
    expect(created.status).toBe(201);
    expect(created.data.secret).toStartWith("abx_");
    expect(created.data.prefix).toBe(created.data.secret.slice(0, 10));
    const t = as(created.data.secret);

    // only the projects it was given
    const list = await t.call("GET", "/api/v1/projects");
    expect(list.data.map((p: { id: string }) => p.id)).toEqual(["alpha"]);
    expect((await t.call("GET", "/api/v1/projects/beta")).status).toBe(403);
    expect((await t.call("GET", "/api/v1/projects/alpha")).status).toBe(200);
    // global things outside its projects
    expect((await t.call("GET", "/api/v1/audit")).status).toBe(403);
    expect((await t.call("GET", "/api/v1/monitor")).status).toBe(403);

    // a manage token limited to projects can't create new ones
    const limited = await s.call("POST", "/api/v1/tokens", {
      name: "limited-admin",
      rights: ["manage"],
      answers: "none",
      projects: ["alpha"],
      expiresInDays: null,
    });
    const la = as(limited.data.secret);
    expect((await la.call("POST", "/api/v1/projects", { name: "Gamma", repos: [] })).status).toBe(
      403,
    );
    expect((await la.call("PATCH", "/api/v1/projects/alpha", { description: "x" })).status).toBe(
      200,
    );
    expect((await la.call("PUT", "/api/v1/settings/app-ports", { count: 1 })).status).toBe(403);

    // no right to change projects, start boxes or touch tokens
    expect((await t.call("PATCH", "/api/v1/projects/alpha", { description: "x" })).status).toBe(
      403,
    );
    expect((await t.call("POST", "/api/v1/projects/alpha/box/start")).status).toBe(403);
    const own = await t.call("GET", "/api/v1/tokens");
    expect(own.status).toBe(403);
    expect(own.data.error.message).toContain("signed-in user");

    // the list hides the secret; revoking ends it at once
    const tokens = (await s.call("GET", "/api/v1/tokens")).data;
    expect(tokens[0].secret).toBeUndefined();
    expect(tokens[0].lastUsedAt).not.toBeNull();
    expect((await s.call("DELETE", `/api/v1/tokens/${tokens[0].id}`)).status).toBe(204);
    expect((await t.call("GET", "/api/v1/projects")).status).toBe(401);
  });

  test("manage covers changes; expired tokens stop working", async () => {
    const { s, as } = await setup();
    const admin = await s.call("POST", "/api/v1/tokens", {
      name: "ci",
      rights: ["manage"],
      answers: "none",
      projects: null,
      expiresInDays: 1,
    });
    const t = as(admin.data.secret);
    expect(
      (await t.call("PATCH", "/api/v1/projects/beta", { description: "From CI" })).status,
    ).toBe(200);
    const audit = (await s.call("GET", "/api/v1/audit?target=beta&action=project")).data;
    expect(audit[0].actor).toEqual({ kind: "token", name: "ci", via: "api" });
    expect((await s.call("GET", "/api/v1/audit/actors")).data).toContain("ci");
    // no project limit: it can create projects too
    expect((await t.call("POST", "/api/v1/projects", { name: "Gamma", repos: [] })).status).toBe(
      201,
    );
    // name taken
    const again = await s.call("POST", "/api/v1/tokens", {
      name: "ci",
      rights: ["read"],
      answers: "none",
      projects: null,
      expiresInDays: null,
    });
    expect(again.status).toBe(400);
  });

  test("answers: the token's right, narrowed by the project, never for needs-a-human", async () => {
    const { s, as, ask } = await setup();
    const created = await s.call("POST", "/api/v1/tokens", {
      name: "assistant",
      rights: ["read"],
      answers: "options",
      projects: null,
      expiresInDays: null,
    });
    const t = as(created.data.secret);
    const q1 = ask("alpha");
    const text = await t.call("POST", `/api/v1/questions/${q1.id}/answer`, { text: "Postgres" });
    expect(text.status).toBe(403);
    expect(text.data.error.message).toContain("offered options");
    const ok = await t.call("POST", `/api/v1/questions/${q1.id}/answer`, { option: "pg" });
    expect(ok.status).toBe(200);
    expect(ok.data.answeredBy).toEqual({ kind: "token", name: "assistant", via: "api" });

    const human = ask("alpha", true);
    expect(
      (await t.call("POST", `/api/v1/questions/${human.id}/answer`, { option: "pg" })).status,
    ).toBe(403);

    // the project narrows it to nothing; a project can't widen it
    const id = created.data.id;
    const limited = await s.call("PUT", `/api/v1/projects/beta/tokens/${id}`, { answers: "none" });
    expect(limited.data[0]).toMatchObject({ limit: "none", effective: "none" });
    const wider = await s.call("PUT", `/api/v1/projects/alpha/tokens/${id}`, { answers: "any" });
    expect(wider.data[0]).toMatchObject({ limit: "any", effective: "options" });
    const q2 = ask("beta");
    expect(
      (await t.call("POST", `/api/v1/questions/${q2.id}/answer`, { option: "pg" })).status,
    ).toBe(403);
    // the token itself can't change the limits
    expect(
      (await t.call("PUT", `/api/v1/projects/beta/tokens/${id}`, { answers: null })).status,
    ).toBe(403);
  });
});

describe("MCP server for external agents", () => {
  async function rpc(app: Awaited<ReturnType<typeof setup>>["app"], secret: string, body: unknown) {
    const res = await app.request("/api/v1/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
    });
    // biome-ignore lint/suspicious/noExplicitAny: test convenience
    return { status: res.status, data: (await res.json().catch(() => null)) as any };
  }

  test("tools go through the REST API with the token's rights", async () => {
    const { app, s, ask } = await setup();
    const created = await s.call("POST", "/api/v1/tokens", {
      name: "assistant",
      rights: ["read"],
      answers: "any",
      projects: ["alpha"],
      expiresInDays: null,
    });
    const secret = created.data.secret;
    const init = await rpc(app, secret, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    });
    expect(init.status).toBe(200);
    expect(init.data.result.serverInfo.name).toBe("agentbox");

    const tools = await rpc(app, secret, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const names = tools.data.result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain("list_projects");
    expect(names).toContain("answer_question");

    const call = (id: number, name: string, args: Record<string, unknown>) =>
      rpc(app, secret, {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      });
    const projects = await call(3, "list_projects", {});
    expect(
      JSON.parse(projects.data.result.content[0].text).map((p: { id: string }) => p.id),
    ).toEqual(["alpha"]);
    const start = await call(4, "start_box", { project: "alpha" });
    expect(start.data.result.isError).toBe(true);
    expect(start.data.result.content[0].text).toContain('right "boxes"');

    const q = ask("alpha");
    const answered = await call(5, "answer_question", { question: q.id, option: "MySQL" });
    expect(answered.data.result.content[0].text).toBe(`#${q.id} answered`);
    const got = (await s.call("GET", "/api/v1/questions?state=answered")).data[0];
    expect(got.answer.option).toBe("my");
    expect(got.answeredBy).toEqual({ kind: "token", name: "assistant", via: "mcp" });

    const anonymous = await app.request("/api/v1/mcp", { method: "POST", body: "{}" });
    expect(anonymous.status).toBe(401);
  });
});

describe("webhooks", () => {
  test("signed deliveries for the events and projects asked for", async () => {
    const { app, s, ask } = await setup();
    const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
    app.services.webhooks.retries = [];
    app.services.webhooks.fetch = async (url, init) => {
      sent.push({
        url,
        headers: init.headers as Record<string, string>,
        body: init.body as string,
      });
      return new Response("ok", { status: sent.length === 1 ? 200 : 500 });
    };
    const created = await s.call("POST", "/api/v1/webhooks", {
      name: "assistant",
      url: "https://hooks.example/agentbox",
      events: ["question.asked"],
      projects: ["alpha"],
      enabled: true,
    });
    expect(created.status).toBe(201);
    const secret = created.data.secret as string;

    ask("beta");
    ask("alpha");
    await Bun.sleep(20);
    expect(sent).toHaveLength(1);
    const d = sent[0];
    expect(d?.headers["x-agentbox-event"]).toBe("question.asked");
    expect(d?.headers["x-agentbox-signature"]).toBe(sign(secret, d?.body ?? ""));
    const payload = JSON.parse(d?.body ?? "{}");
    expect(payload).toMatchObject({ event: "question.asked", project: "alpha" });
    expect(payload.data.question.text).toBe("Which database?");

    const test = await s.call("POST", `/api/v1/webhooks/${created.data.webhook.id}/test`);
    expect(test.data).toMatchObject({ event: "ping", status: 500, error: "HTTP 500" });
    const hooks = (await s.call("GET", "/api/v1/webhooks")).data;
    expect(hooks[0].deliveries.map((x: { status: number }) => x.status)).toEqual([500, 200]);

    const renewed = await s.call("POST", `/api/v1/webhooks/${created.data.webhook.id}/secret`);
    expect(renewed.data.secret).not.toBe(secret);
  });
});
