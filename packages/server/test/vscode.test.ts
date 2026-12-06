import { describe, expect, test } from "bun:test";
import { websocket } from "hono/bun";
import { BoxBridge, CodeGate, codeApp, TICKET_PARAM } from "../src/code-proxy.ts";
import { login, makeApp } from "./helpers.ts";

describe("VS Code in the browser", () => {
  test("tickets are single-use, short-lived, for one project and one signed-in session", () => {
    let now = 1_000;
    const signedIn = new Set(["web-session"]);
    const gate = new CodeGate(
      (t) => signedIn.has(t),
      () => now,
    );
    const t1 = gate.issue("shop", "web-session");
    expect(gate.redeem(t1, "other")).toBeNull();
    // used up by the failed try
    expect(gate.redeem(t1, "shop")).toBeNull();

    const t2 = gate.issue("shop", "web-session");
    const session = gate.redeem(t2, "shop");
    expect(session).toBeString();
    expect(gate.redeem(t2, "shop")).toBeNull();
    expect(gate.check(session as string, "shop")).toBe(true);
    expect(gate.check(session as string, "other")).toBe(false);

    const t3 = gate.issue("shop", "web-session");
    now += 61_000;
    expect(gate.redeem(t3, "shop")).toBeNull();

    // signing out of the web UI ends the VS Code session too
    signedIn.delete("web-session");
    expect(gate.check(session as string, "shop")).toBe(false);
  });

  test("open: a ticket for the code port, only for the web UI and projects that have it on", async () => {
    const { app } = await makeApp({ code: { port: 8421, url: null } });
    const s = await login(app);
    await s.call("POST", "/api/v1/projects", { name: "Shop" });
    const open = (headers: Record<string, string>) =>
      app.request("/api/v1/projects/shop/code/open", { headers, redirect: "manual" });
    const cookie = { cookie: `agentbox_session=${s.token}` };

    expect((await open(cookie)).status).toBe(409);
    await s.call("PATCH", "/api/v1/projects/shop", { vscode: { browser: true } });

    const res = await open({ ...cookie, host: "nas-01:8420" });
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get("location") ?? "");
    expect(to.origin).toBe("http://nas-01:8421");
    expect(to.pathname).toBe("/code/shop/");
    expect(to.searchParams.get("folder")).toBe("/src");
    expect(to.searchParams.get(TICKET_PARAM)).toBeString();

    // API tokens don't open browser sessions; signed out is signed out
    expect((await open({ authorization: `Bearer ${s.token}` })).status).toBe(403);
    expect((await open({})).status).toBe(401);

    const audit = await s.call("GET", "/api/v1/audit?limit=1");
    expect(audit.data[0].action).toBe("vscode.open");

    const meta = await s.call("GET", "/api/v1/meta");
    expect(meta.data.vscodeWeb).toBe(true);
    const config = app.services.agents.boxConfig("shop");
    expect(config.vscode).toEqual({ engine: "openvscode" });
  });

  test("without a code port: nothing to open, and boxes don't run VS Code", async () => {
    const { app } = await makeApp();
    const s = await login(app);
    await s.call("POST", "/api/v1/projects", { name: "Shop", vscode: { browser: true } });
    const res = await app.request("/api/v1/projects/shop/code/open", {
      headers: { cookie: `agentbox_session=${s.token}` },
    });
    expect(res.status).toBe(409);
    expect(app.services.agents.boxConfig("shop").vscode).toBeNull();
    expect((await s.call("GET", "/api/v1/meta")).data.vscodeWeb).toBe(false);
  });

  test("the code port: ticket to cookie, then requests and WebSockets go to the box", async () => {
    // stands in for the VS Code server in the box
    const seen: { cookie: string | null; forwarded: string | null }[] = [];
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, server) {
        if (server.upgrade(req)) return;
        seen.push({
          cookie: req.headers.get("cookie"),
          forwarded: req.headers.get("x-forwarded-host"),
        });
        return new Response(`vscode ${new URL(req.url).pathname}`, {
          headers: { "set-cookie": "vscode-state=1; Path=/" },
        });
      },
      websocket: {
        message(ws, m) {
          ws.send(`echo ${m}`);
        },
      },
    });
    const gate = new CodeGate((t) => t === "web-session");
    const code = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: codeApp({
        gate,
        bridge: { port: () => upstream.port as number },
        enabled: (p) => p === "shop",
      }).fetch,
      websocket,
    });
    const base = `http://127.0.0.1:${code.port}`;
    try {
      // no ticket, no cookie: nothing reaches the box
      expect((await fetch(`${base}/code/shop/`)).status).toBe(401);
      expect((await fetch(`${base}/code/other/`)).status).toBe(404);

      const ticket = gate.issue("shop", "web-session");
      const first = await fetch(`${base}/code/shop/?folder=/src&${TICKET_PARAM}=${ticket}`, {
        redirect: "manual",
      });
      expect(first.status).toBe(302);
      expect(first.headers.get("location")).toBe("/code/shop/?folder=%2Fsrc");
      const setCookie = first.headers.get("set-cookie") ?? "";
      expect(setCookie).toContain("Path=/code/shop/");
      expect(setCookie).toContain("HttpOnly");
      const cookie = setCookie.split(";")[0] as string;

      const page = await fetch(`${base}/code/shop/static/x.js`, {
        headers: { cookie: `${cookie}; agentbox_session=web-session; theme=dark` },
      });
      expect(page.status).toBe(200);
      expect(await page.text()).toBe("vscode /code/shop/static/x.js");
      expect(page.headers.get("set-cookie")).toBe("vscode-state=1; Path=/");
      // agentbox's cookies stay with agentbox
      expect(seen.at(-1)).toEqual({ cookie: "theme=dark", forwarded: `127.0.0.1:${code.port}` });

      // a cookie for one project opens no other
      expect((await fetch(`${base}/code/other/`, { headers: { cookie } })).status).toBe(404);

      const ws = new WebSocket(`ws://127.0.0.1:${code.port}/code/shop/socket`, {
        headers: { cookie },
      } as unknown as string[]);
      const reply = await new Promise<string>((resolve, reject) => {
        ws.onopen = () => ws.send("hi");
        ws.onmessage = (m) => resolve(String(m.data));
        ws.onerror = () => reject(new Error("WebSocket failed"));
      });
      expect(reply).toBe("echo hi");
      ws.close();
    } finally {
      code.stop(true);
      upstream.stop(true);
    }
  });

  test("the bridge: a local port whose connections are tunnels into the box", async () => {
    const box = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => new Response(`box saw ${req.method} ${new URL(req.url).pathname}`),
    });
    const opened: number[] = [];
    // the link's tunnel, here a plain TCP connection to the "box"
    const bridge = new BoxBridge((_project, port, t) => {
      opened.push(port);
      const pending: Uint8Array[] = [];
      let sock: { write(d: Uint8Array): number; end(): void } | null = null;
      void Bun.connect({
        hostname: "127.0.0.1",
        port: box.port as number,
        socket: {
          data: (_s, d) => t.onData(new Uint8Array(d)),
          close: () => t.onClose(),
        },
      }).then((s) => {
        sock = s;
        for (const d of pending.splice(0)) s.write(d);
      });
      return {
        send: (d) => {
          if (sock) sock.write(d);
          else pending.push(d.slice());
        },
        close: () => sock?.end(),
      };
    });
    try {
      const port = bridge.port("shop");
      expect(bridge.port("shop")).toBe(port);
      const res = await fetch(`http://127.0.0.1:${port}/code/shop/`);
      expect(await res.text()).toBe("box saw GET /code/shop/");
      expect(opened).toEqual([13370]);
    } finally {
      box.stop(true);
    }
  });
});
