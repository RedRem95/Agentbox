import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon, fakeAgentCommand } from "@agentbox/boxd";
import type { FakeDocker } from "@agentbox/runner";
import { websocket } from "hono/bun";
import { login, makeApp } from "./helpers.ts";

async function until<T>(check: () => Promise<T | null | undefined | false>, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(25);
  }
}

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const { app, docker } = await makeApp();
  const server = Bun.serve({ port: 0, fetch: app.fetch, websocket });
  const url = `http://127.0.0.1:${server.port}`;
  const s = await login(app);
  for (const name of ["Demo", "Other"]) {
    expect((await s.call("POST", "/api/v1/projects", { name, repos: [] })).status).toBe(201);
  }
  await s.call("POST", "/api/v1/projects/demo/box/start");
  const secret = app.services.vault.get("box:demo", "token");
  const dir = mkdtempSync(join(tmpdir(), "agentboxd-ports-"));
  let noBrowser = false;
  const daemon = new Daemon({
    serverUrl: url,
    token: `demo.${secret}`,
    paths: { home: dir, tools: dir, logins: dir, run: dir },
    agentCommand: fakeAgentCommand,
    dryRun: true,
    demo: {
      ports: [
        {
          port: 8100,
          address: "0.0.0.0",
          pid: 41,
          command: "node server.js",
          cwd: "/src/web",
          origin: "agent",
          session: "demo",
          http: true,
        },
        {
          port: 5432,
          address: "127.0.0.1",
          pid: 42,
          command: "postgres",
          cwd: "/",
          origin: "terminal",
          session: null,
          http: false,
        },
      ],
      screenshot: (port, mobile) =>
        noBrowser || port !== 8100 ? null : mobile ? PNG.slice(0, 8) : PNG,
    },
    log: () => {},
  });
  daemon.start();
  await daemon.connected;
  return {
    app,
    docker: docker as FakeDocker,
    server,
    s,
    daemon,
    dir,
    url,
    boxToken: `demo.${secret}`,
    setNoBrowser: (v: boolean) => {
      noBrowser = v;
    },
  };
}

beforeAll(async () => {
  ctx = await setup();
});
afterAll(async () => {
  await ctx.daemon.stop();
  ctx.server.stop(true);
  rmSync(ctx.dir, { recursive: true, force: true });
});

describe("app ports", () => {
  test("each box gets ports from the range, published with the same number", async () => {
    const { app, s, docker } = ctx;
    const box = docker.containers.get("agentbox-demo")?.spec;
    const published = box?.ports.filter((p) => p.container >= 8100 && p.container <= 8105);
    expect(published).toEqual([
      { container: 8100, host: 8100, hostIp: "127.0.0.1" },
      { container: 8101, host: 8101, hostIp: "127.0.0.1" },
      { container: 8102, host: 8102, hostIp: "127.0.0.1" },
    ]);
    expect(box?.env.AGENTBOX_APP_PORTS).toBe("8100,8101,8102");
    // the second box gets the next free ones; the range has 6, so a third box gets none
    await s.call("POST", "/api/v1/projects/other/box/start");
    expect(app.services.boxes.appPorts("other", false)).toEqual([8103, 8104, 8105]);
    // agents learn about them
    expect(app.services.agents.instructions(app.services.projects.get("demo"))).toContain(
      "Ports 8100, 8101, 8102 are published",
    );

    // fewer ports for this project: pending until the box is recreated
    const changed = await s.call("PUT", "/api/v1/projects/demo/ports", { count: 1 });
    expect(changed.data).toMatchObject({ count: 1, countIsDefault: false });
    const status = (await s.call("GET", "/api/v1/projects/demo/box")).data;
    expect(status.pending).toContain("app ports");
    await s.call("POST", "/api/v1/projects/demo/box/recreate");
    expect(docker.containers.get("agentbox-demo")?.spec?.env.AGENTBOX_APP_PORTS).toBe("8100");
    await s.call("PUT", "/api/v1/projects/demo/ports", { count: null });

    const settings = await s.call("PUT", "/api/v1/settings/app-ports", { count: 2 });
    expect(settings.data).toEqual({ count: 2, range: "8100-8105", bind: "127.0.0.1" });
    await s.call("POST", "/api/v1/projects/other/box/stop");
  });

  test("the port list comes from the box, with what agents announced", async () => {
    const { s, url, boxToken } = ctx;
    const ports = await until(async () => {
      const r = (await s.call("GET", "/api/v1/projects/demo/ports")).data;
      return r.running && r.listening.length ? r : null;
    });
    expect(ports.listening.map((p: { port: number }) => p.port)).toEqual([5432, 8100]);
    const res = await fetch(`${url}/api/v1/box/ports`, {
      method: "POST",
      headers: { authorization: `Bearer ${boxToken}`, "content-type": "application/json" },
      body: JSON.stringify({ port: 8100, label: "web dev server", session: "demo" }),
    });
    expect(res.status).toBe(200);
    const again = (await s.call("GET", "/api/v1/projects/demo/ports")).data;
    expect(again.listening[0]).toMatchObject({ port: 8100, label: "web dev server", http: true });
    expect(again.listening[1]).toMatchObject({ port: 5432, label: null, http: false });
  });

  test("screenshots: the box's browser, else a browser container next to the box", async () => {
    const { app, s, docker } = ctx;
    const shot = await app.request("/api/v1/projects/demo/ports/8100/screenshot?device=phone", {
      headers: { authorization: `Bearer ${s.token}` },
    });
    expect(shot.status).toBe(200);
    expect(shot.headers.get("content-type")).toBe("image/png");
    expect(shot.headers.get("x-agentbox-via")).toBe("box");
    expect(new Uint8Array(await shot.arrayBuffer())).toEqual(PNG.slice(0, 8));

    // No browser in the box: the server starts one in the box's network and asks again.
    const links = app.services.links;
    const real = links.request.bind(links);
    const created: string[] = [];
    const create = docker.create.bind(docker);
    docker.create = async (spec) => {
      created.push(`${spec.name} ${spec.networkMode} ${spec.cmd?.join(" ")}`);
      return create(spec);
    };
    links.request = (async (project: string, op: { op: string; cdp?: number }) => {
      if (op.op !== "screenshot") return real(project, op as never);
      return op.cdp
        ? { png: Buffer.from(PNG).toString("base64"), via: "container" }
        : { browser: false, cdp: 9333 };
    }) as typeof links.request;
    try {
      const r = await app.request("/api/v1/projects/demo/ports/3000/screenshot?fresh=1", {
        headers: { authorization: `Bearer ${s.token}` },
      });
      expect(r.status).toBe(200);
      expect(r.headers.get("x-agentbox-via")).toBe("container");
    } finally {
      links.request = real;
      docker.create = create;
    }
    expect(created).toHaveLength(1);
    expect(created[0]).toContain("container:agentbox-demo");
    expect(created[0]).toContain("--remote-debugging-port=9333");
    // removed again
    expect((await docker.list({})).filter((c) => c.name.includes("preview"))).toEqual([]);
  });

  test("tokens need read for the list and the screenshots", async () => {
    const { s, as } = { s: ctx.s, as: ctx.app };
    const t = await s.call("POST", "/api/v1/tokens", {
      name: "viewer",
      rights: ["read"],
      answers: "none",
      projects: ["other"],
      expiresInDays: null,
    });
    const r = await as.request("/api/v1/projects/demo/ports/8100/screenshot", {
      headers: { authorization: `Bearer ${t.data.secret}` },
    });
    expect(r.status).toBe(403);
  });
});
