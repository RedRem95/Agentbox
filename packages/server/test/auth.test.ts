import { describe, expect, test } from "bun:test";
import { login, makeApp, PASSWORD } from "./helpers.ts";

const post = (body: unknown, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

describe("setup", () => {
  test("needs the setup code from the log, then signs in", async () => {
    const { app, auth } = await makeApp({ admin: false });
    const code = await auth.bootstrap();
    expect(code).toBeString();

    const state = await (await app.request("/api/v1/auth/state")).json();
    expect(state).toMatchObject({ setupRequired: true, user: null });

    const wrong = await app.request(
      "/api/v1/auth/setup",
      post({ setupCode: "nope", username: "admin", password: PASSWORD }),
    );
    expect(wrong.status).toBe(403);

    const short = await app.request(
      "/api/v1/auth/setup",
      post({ setupCode: code, username: "admin", password: "short" }),
    );
    expect(short.status).toBe(400);

    const ok = await app.request(
      "/api/v1/auth/setup",
      post({ setupCode: code, username: "admin", password: PASSWORD }),
    );
    expect(ok.status).toBe(200);
    const cookie = ok.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("agentbox_session=");
    expect(cookie).toContain("HttpOnly");

    const again = await app.request(
      "/api/v1/auth/setup",
      post({ setupCode: code, username: "x", password: PASSWORD }),
    );
    expect(again.status).toBe(409);

    const me = await app.request("/api/v1/auth/state", {
      headers: { cookie: cookie.split(";")[0] ?? "" },
    });
    expect(await me.json()).toMatchObject({ setupRequired: false, user: { name: "admin" } });
  });

  test("an admin from the environment skips the setup code", async () => {
    const { auth } = await makeApp();
    expect(await auth.bootstrap()).toBeNull();
    expect(auth.setupCode).toBeNull();
  });
});

describe("sign-in", () => {
  test("protects the API", async () => {
    const { app } = await makeApp();
    expect((await app.request("/api/v1/projects")).status).toBe(401);
    expect((await app.request("/api/v1/health")).status).toBe(200);
  });

  test("wrong password is refused, and attempts are limited", async () => {
    const { app } = await makeApp();
    for (let i = 0; i < 10; i++) {
      const r = await app.request("/api/v1/auth/login", post({ username: "admin", password: "x" }));
      expect(r.status).toBe(401);
    }
    const blocked = await app.request(
      "/api/v1/auth/login",
      post({ username: "admin", password: PASSWORD }),
    );
    expect(blocked.status).toBe(429);
  });

  test("CLI token works as bearer and logout ends it", async () => {
    const { app } = await makeApp();
    const s = await login(app);
    expect((await s.call("GET", "/api/v1/projects")).status).toBe(200);
    expect((await s.call("POST", "/api/v1/auth/logout")).status).toBe(204);
    expect((await s.call("GET", "/api/v1/projects")).status).toBe(401);
  });

  test("cookie requests from a foreign origin are refused", async () => {
    const { app } = await makeApp();
    const res = await app.request(
      "http://agentbox.local/api/v1/auth/login",
      post({ username: "admin", password: PASSWORD }),
    );
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const create = (origin: string) =>
      app.request(
        "http://agentbox.local/api/v1/projects",
        post({ name: "x" }, { cookie, origin, host: "agentbox.local" }),
      );
    expect((await create("https://evil.example")).status).toBe(403);
    expect((await create("http://agentbox.local")).status).toBe(201);
  });
});
