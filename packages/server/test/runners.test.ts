import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DockerError,
  DockerServer,
  FakeDocker,
  guarded,
  LABEL,
  RemoteDocker,
  RunnerAgent,
} from "@agentbox/runner";
import type { RunnerHello } from "@agentbox/shared";
import { websocket } from "hono/bun";
import { resticRest } from "../src/snapshots.ts";
import { login, makeApp } from "./helpers.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

const hello = (hostName: string, extra: Partial<RunnerHello> = {}): RunnerHello => ({
  version: "test",
  hostName,
  arch: "x64",
  kvm: false,
  kvmGid: null,
  gpu: false,
  ssh: { bind: "0.0.0.0", from: 2300, to: 2309 },
  rustdesk: { bind: "0.0.0.0", from: 21300, to: 21309 },
  apps: { bind: "0.0.0.0", from: 8300, to: 8309 },
  boxServerUrl: "http://agentbox:8420",
  ...extra,
});

/** A server without a built-in runner, listening for real (runners dial in over WebSockets). */
async function setup() {
  const made = await makeApp({ docker: null });
  const srv = Bun.serve({ port: 0, fetch: made.app.fetch, websocket });
  cleanup.push(() => srv.stop(true));
  const s = await login(made.app);
  const url = `http://127.0.0.1:${srv.port}`;
  /** Adds a runner with its own (fake) Docker. */
  const addRunner = async (name: string, extra: Partial<RunnerHello> = {}) => {
    const join = await s.call("POST", "/api/v1/runners/join-tokens", { name });
    expect(join.status).toBe(201);
    const dir = mkdtempSync(join_(tmpdir(), "agentbox-runner-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const docker = new FakeDocker();
    const agent = new RunnerAgent({
      serverUrl: url,
      dataDir: dir,
      joinToken: join.data.token,
      name,
      docker,
      selfContainer: null,
      proxyPort: 0,
      hello: hello(`${name.toLowerCase()}.lan`, extra),
      log: () => {},
    });
    await agent.start();
    cleanup.push(() => agent.stop());
    await agent.connected;
    // the server registers the connection right after it welcomed the runner
    for (let i = 0; i < 50; i++) {
      const list = await s.call("GET", "/api/v1/runners");
      if (list.data.some((r: { name: string; online: boolean }) => r.name === name && r.online)) {
        break;
      }
      await Bun.sleep(20);
    }
    return { docker, agent, token: join.data.token as string, dir };
  };
  return { ...made, s, url, addRunner };
}
const join_ = join;

describe("runners", () => {
  test("a runner joins once, runs boxes, tunnels logs and terminals, reconnects", async () => {
    const { app, s, url, addRunner } = await setup();
    const nas = await addRunner("NAS");
    // the token is used up
    const again = await fetch(`${url}/api/v1/runner/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: nas.token, publicKey: "x", name: "x", hello: hello("x") }),
    });
    expect(again.status).toBe(401);

    const list = (await s.call("GET", "/api/v1/runners")).data;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: "nas",
      name: "NAS",
      local: false,
      online: true,
      hostName: "nas.lan",
      cpus: 16,
      dockerVersion: "29.0.4",
    });

    await s.call("POST", "/api/v1/projects", { name: "Demo", repos: [] });
    const started = await s.call("POST", "/api/v1/projects/demo/box/start");
    expect(started.status).toBe(200);
    await app.services.boxes.sync();
    const st = (await s.call("GET", "/api/v1/projects/demo/box")).data;
    expect(st).toMatchObject({
      state: "running",
      runner: { id: "nas", name: "NAS" },
      host: "nas.lan",
      sshPort: 2300,
    });
    // the box was created on the runner's machine, reaching the server through the runner
    const box = nas.docker.containers.get("agentbox-demo");
    expect(box?.spec.env.AGENTBOX_SERVER_URL).toBe("http://agentbox:8420");
    expect(box?.spec.ports.find((p) => p.container === 22)?.host).toBe(2300);
    expect(nas.docker.volumes.get("agentbox-demo-home")?.[LABEL.project]).toBe("demo");

    // logs come through the runner's connection
    const logs = await s.call("GET", "/api/v1/containers/agentbox-demo/logs?tail=10");
    expect(logs.data).toContain("[agentbox] ready");
    // and a terminal
    const term = await app.services.boxes.terminal("demo", "bash", { cols: 80, rows: 24 });
    const out: string[] = [];
    term.onData((c) => out.push(new TextDecoder().decode(c)));
    term.write("ls\r");
    for (let i = 0; i < 50 && !out.join("").includes("ls"); i++) await Bun.sleep(10);
    expect(out.join("")).toContain("dev@demo");
    term.close();

    // the monitor shows the runner's host and checks
    const m = (await s.call("GET", "/api/v1/monitor?runner=nas")).data;
    expect(m.runner).toEqual({ id: "nas", name: "NAS" });
    expect(m.host.name).toBe("nas.lan");
    expect(m.containers.map((c: { runner: string }) => c.runner)).toEqual(["nas"]);

    // offline: the box shows it; back online: it runs again
    await nas.agent.stop();
    for (let i = 0; i < 50; i++) {
      if ((await s.call("GET", "/api/v1/projects/demo/box")).data.state === "error") break;
      await Bun.sleep(20);
    }
    expect((await s.call("GET", "/api/v1/projects/demo/box")).data).toMatchObject({
      state: "error",
      detail: "NAS is offline",
    });
    const back = new RunnerAgent({
      serverUrl: url,
      dataDir: nas.dir,
      name: "NAS",
      docker: nas.docker,
      selfContainer: null,
      proxyPort: 0,
      hello: hello("nas.lan"),
      log: () => {},
    });
    await back.start();
    cleanup.push(() => back.stop());
    await back.connected;
    await Bun.sleep(50);
    await app.services.boxes.sync();
    expect((await s.call("GET", "/api/v1/projects/demo/box")).data.state).toBe("running");

    // the audit log says who joined
    const audit = (await s.call("GET", "/api/v1/audit?limit=50")).data;
    expect(audit.map((e: { action: string }) => e.action)).toContain("runner.join");
  });

  test("placement: pinned, needs, draining; snapshots on stop; moving a project", async () => {
    const { app, s, addRunner } = await setup();
    const nas = await addRunner("NAS");
    const laptop = await addRunner("Laptop", { kvm: true });

    await s.call("POST", "/api/v1/projects", { name: "Demo", repos: [] });
    await s.call("POST", "/api/v1/projects/demo/helpers", { name: "db", plugin: "postgres" });
    // an emulator needs KVM: only the laptop has it
    await s.call("POST", "/api/v1/projects", { name: "Phone", repos: [] });
    const helper = await s.call("POST", "/api/v1/projects/phone/helpers", {
      name: "phone",
      plugin: "android-emulator",
    });
    expect(helper.status).toBe(201);
    let pl = (await s.call("GET", "/api/v1/projects/phone/placement")).data;
    expect(pl.needs).toEqual(["kvm"]);
    expect(pl.runners.find((r: { id: string }) => r.id === "nas").unfit).toBe("no KVM");
    await s.call("POST", "/api/v1/projects/phone/box/start");
    expect(app.services.boxes.locationOf("phone")).toBe("laptop");

    // pinned to the NAS
    pl = (await s.call("PUT", "/api/v1/projects/demo/placement", { runner: "nas" })).data;
    expect(pl.runner).toBe("nas");
    await s.call("POST", "/api/v1/projects/demo/box/start");
    expect(app.services.boxes.locationOf("demo")).toBe("nas");
    expect(nas.docker.containers.has("agentbox-demo-db")).toBe(true);

    // a stop takes a snapshot on the NAS: home, src, SSH keys and Postgres (sync: true)
    await s.call("POST", "/api/v1/projects/demo/box/stop");
    await app.services.snapshots.jobs.get("demo");
    const snaps = (await s.call("GET", "/api/v1/projects/demo/snapshots")).data;
    expect(snaps).toHaveLength(1);
    expect(snaps[0]).toMatchObject({
      runner: "NAS",
      reason: "stop",
      parts: ["home", "src", "sshd", "helpers/db/data"],
    });
    const job = nas.docker.oneShots[0];
    expect(job?.labels[LABEL.kind]).toBe("job");
    expect(job?.mounts.every((m) => m.readOnly)).toBe(true);
    expect(job?.env.RESTIC_REPOSITORY).toStartWith("rest:http://restic:");
    expect(job?.env.RESTIC_REPOSITORY).toEndWith("@agentbox:8420/api/v1/snapshots/repo/demo/");

    // a manual snapshot needs the box stopped
    await s.call("POST", "/api/v1/projects/demo/box/start");
    const refused = await s.call("POST", "/api/v1/projects/demo/snapshots");
    expect(refused.status).toBe(409);

    // move to the laptop: stop, snapshot, restore there, start there, gone from the NAS
    const moving = await s.call("POST", "/api/v1/projects/demo/move", { to: "laptop" });
    expect(moving.status).toBe(202);
    await app.services.snapshots.jobs.get("demo");
    expect((await s.call("GET", "/api/v1/projects/demo/placement")).data).toMatchObject({
      location: "laptop",
      runner: "laptop",
      move: null,
    });
    await app.services.boxes.sync();
    expect((await s.call("GET", "/api/v1/projects/demo/box")).data).toMatchObject({
      state: "running",
      runner: { id: "laptop" },
    });
    expect([...nas.docker.containers.keys()].some((n) => n.startsWith("agentbox-demo"))).toBe(
      false,
    );
    expect([...nas.docker.volumes.keys()].some((n) => n.startsWith("agentbox-demo"))).toBe(false);
    const restore = laptop.docker.oneShots.find((j) => j.cmd?.join(" ").includes("restore"));
    expect(restore?.mounts.map((m) => m.target)).toContain("/data/helpers/db/data");
    expect(restore?.mounts.every((m) => !m.readOnly)).toBe(true);
    expect((await s.call("GET", "/api/v1/projects/demo/snapshots")).data[0].reason).toBe("move");

    // draining: no new boxes
    await s.call("PATCH", "/api/v1/runners/laptop", { draining: true });
    await s.call("POST", "/api/v1/projects", { name: "Third", repos: [] });
    await s.call("POST", "/api/v1/projects/third/box/start");
    expect(app.services.boxes.locationOf("third")).toBe("nas");

    // a runner with data can't go, unless forced
    const gone = await s.call("DELETE", "/api/v1/runners/laptop");
    expect(gone.status).toBe(409);
    expect((await s.call("DELETE", "/api/v1/runners/laptop?force=true")).status).toBe(204);
    expect(app.services.boxes.locationOf("demo")).toBe(null);

    // tokens can't add runners
    const t = await s.call("POST", "/api/v1/tokens", {
      name: "ci",
      rights: ["manage"],
      answers: "none",
      projects: null,
      expiresInDays: null,
    });
    const r = await app.request("/api/v1/runners/join-tokens", {
      method: "POST",
      headers: { authorization: `Bearer ${t.data.secret}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "x" }),
    });
    expect(r.status).toBe(403);
  });

  test("a runner only lets the server touch its own containers, volumes and networks", async () => {
    const docker = new FakeDocker();
    const g = guarded(docker, "srv1");
    await docker.ensureVolume("someone-else", {});
    await docker.ensureNetwork("other-net", {});
    await g.ensureNetwork("agentbox-x", {});
    await g.ensureVolume("agentbox-x-home", {});
    const spec = {
      name: "agentbox-x",
      image: "img",
      hostname: "x",
      env: {},
      labels: { [LABEL.server]: "srv1" },
      mounts: [{ source: "agentbox-x-home", target: "/home/dev" }],
      networks: [{ name: "agentbox-x", aliases: [] }],
      cpus: 1,
      memoryBytes: 1,
      devices: [],
      groupAdd: [],
      ports: [],
      extraHosts: [],
    };
    await g.create(spec);
    const refuse = async (p: Promise<unknown>, status: number) => {
      const e = await p.then(
        () => null,
        (x) => x,
      );
      expect(e).toBeInstanceOf(DockerError);
      expect((e as DockerError).status).toBe(status);
    };
    await refuse(g.create({ ...spec, name: "y", labels: { [LABEL.server]: "other" } }), 403);
    await refuse(
      g.create({ ...spec, name: "y", mounts: [{ source: "someone-else", target: "/x" }] }),
      404,
    );
    await refuse(g.create({ ...spec, name: "y", networks: [{ name: "host", aliases: [] }] }), 403);
    await refuse(
      g.create({ ...spec, name: "y", networks: [{ name: "other-net", aliases: [] }] }),
      404,
    );
    await refuse(g.create({ ...spec, name: "y", networks: [], networkMode: "host" }), 403);
    await refuse(g.create({ ...spec, name: "y", devices: ["/dev/sda"] }), 403);
    // someone else's container
    await docker.create({ ...spec, name: "theirs", labels: {} });
    await refuse(g.exec("theirs", { cmd: ["sh"] }), 404);
    await refuse(g.stop("theirs"), 404);
    expect(await g.inspect("theirs")).toBe(null);
    expect((await g.list({})).map((c) => c.name)).toEqual(["agentbox-x"]);
    await g.removeVolume("someone-else");
    expect(docker.volumes.has("someone-else")).toBe(true);
  });

  test("calls keep their optional arguments unset across the wire", async () => {
    const docker = new FakeDocker();
    const seen: unknown[] = [];
    docker.stop = async (_name: string, t?: number) => {
      seen.push(t);
    };
    let server: DockerServer | null = null;
    const remote = new RemoteDocker((m) => queueMicrotask(() => server?.receive(m)));
    server = new DockerServer(docker, (m) => queueMicrotask(() => remote.receive(m)));
    await remote.stop("x");
    await remote.stop("x", 5);
    expect(seen).toEqual([undefined, 5]);
    // a gone connection fails what waits, at once
    const pending = remote.inspect("x");
    remote.disconnect("test");
    await expect(pending).rejects.toThrow("Runner offline: test");
  });

  test("snapshot repositories speak restic's REST protocol", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentbox-repo-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const call = (method: string, path: string, init: RequestInit = {}) =>
      resticRest(
        dir,
        new Request(`http://x/repo/${path}`, { method, ...init }),
        path.split("?")[0] ?? "",
      );
    expect((await call("POST", "?create=true")).status).toBe(200);
    expect((await call("HEAD", "config")).status).toBe(404);
    await call("POST", "config", { body: "cfg" });
    expect(await (await call("GET", "config")).text()).toBe("cfg");
    const id = "ab".padEnd(64, "0");
    await call("POST", `data/${id}`, { body: "0123456789" });
    const part = await call("GET", `data/${id}`, { headers: { range: "bytes=2-5" } });
    expect(part.status).toBe(206);
    expect(await part.text()).toBe("2345");
    const listed = await call("GET", "data/", {
      headers: { accept: "application/vnd.x.restic.rest.v2" },
    });
    expect(await listed.json()).toEqual([{ name: id, size: 10 }]);
    expect(await (await call("GET", "keys/")).json()).toEqual([]);
    await call("DELETE", `data/${id}`);
    expect((await call("HEAD", `data/${id}`)).status).toBe(404);
    expect((await call("GET", "../etc/passwd")).status).toBe(404);
  });
});
