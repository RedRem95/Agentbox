import { describe, expect, test } from "bun:test";
import { FakeDocker, LABEL } from "@agentbox/runner";
import { eq } from "drizzle-orm";
import { projects as projectsTable } from "../src/db/schema.ts";
import { login, makeApp } from "./helpers.ts";

async function setup(opts: { kvm?: boolean } = {}) {
  const docker = new FakeDocker();
  const made = await makeApp({ docker, kvm: opts.kvm });
  const s = await login(made.app);
  const sync = () => made.app.services.boxes.sync();
  const project = async (name: string) =>
    (
      await s.call("POST", "/api/v1/projects", {
        name,
        box: { cpus: 2, memoryGb: 4 },
        repos: [{ url: "https://github.com/your-org/app.git", toolchains: ["node@22"] }],
      })
    ).data;
  return { ...made, docker, s, sync, project };
}

describe("boxes", () => {
  test("a port outside a moved range is given a new one from the range", async () => {
    const { s, db, project } = await setup();
    await project("Demo");
    db.update(projectsTable).set({ sshPort: 2400 }).where(eq(projectsTable.id, "demo")).run();
    const started = await s.call("POST", "/api/v1/projects/demo/box/start");
    expect(started.data.sshPort).toBe(2222);
  });

  test("start, status, pending changes, recreate, stop", async () => {
    const { s, docker, project, app } = await setup();
    await project("Demo");
    expect(
      (await s.call("POST", "/api/v1/projects/demo/helpers", { name: "db", plugin: "postgres" }))
        .status,
    ).toBe(201);

    const started = await s.call("POST", "/api/v1/projects/demo/box/start");
    expect(started.status).toBe(200);
    expect(started.data).toMatchObject({
      desired: "running",
      state: "running",
      sshPort: 2222,
      pending: [],
    });
    expect(
      started.data.containers.map((c: { name: string; status: string }) => [c.name, c.status]),
    ).toEqual([
      ["agentbox-demo", "running"],
      ["agentbox-demo-db", "running"],
    ]);

    // The box gets the helper's environment and a description of it; the secret is stable.
    const env = docker.containers.get("agentbox-demo")?.spec.env ?? {};
    const spec = JSON.parse(env.AGENTBOX_SPEC ?? "{}");
    expect(env.DATABASE_URL).toMatch(/^postgres:\/\/agentbox:[\w-]{20,}@db:5432\/agentbox$/);
    expect(docker.containers.get("agentbox-demo-db")?.spec.env.POSTGRES_PASSWORD).toBe(
      env.DATABASE_URL?.split(":")[2]?.split("@")[0] as string,
    );
    expect(spec.repos).toEqual([
      { name: "app", url: "https://github.com/your-org/app.git", baseBranch: "main", setup: null },
    ]);
    expect(spec.toolchains).toEqual(["node@22"]);
    expect(spec.helpers[0]).toMatchObject({ name: "db", host: "db", plugin: "postgres" });
    expect(spec.packages).toEqual(["postgresql-client"]);
    expect(env.AGENTBOX_TOKEN).toStartWith("demo.");

    const list = await s.call("GET", "/api/v1/projects");
    expect(list.data[0].status).toBe("running");

    // A saved change doesn't touch the running box: it shows as pending.
    await s.call("PATCH", "/api/v1/projects/demo", { box: { cpus: 3, memoryGb: 4 } });
    await s.call("PUT", "/api/v1/settings/ssh-keys", {
      keys: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA me@laptop",
    });
    let st = await s.call("GET", "/api/v1/projects/demo/box");
    expect(st.data.pending).toEqual(["box resources", "SSH keys"]);
    expect(st.data.containers[0].pending).toBe(true);

    st = await s.call("POST", "/api/v1/projects/demo/box/recreate");
    expect(st.data.pending).toEqual([]);
    expect(docker.containers.get("agentbox-demo")?.spec.cpus).toBe(3);

    st = await s.call("POST", "/api/v1/projects/demo/box/stop");
    // a snapshot follows every stop
    expect(st.data).toMatchObject({ state: "stopping", detail: "Taking a snapshot" });
    expect(docker.containers.get("agentbox-demo")?.state.status).toBe("exited");
    await app.services.snapshots.jobs.get("demo");
    st = await s.call("GET", "/api/v1/projects/demo/box");
    expect(st.data.state).toBe("stopped");

    const audit = await s.call("GET", "/api/v1/audit?limit=20");
    const actions = audit.data.map((e: { action: string }) => e.action);
    expect(actions).toContain("box.start");
    expect(actions).toContain("box.recreate");
    expect(actions).toContain("box.stop");
  });

  test("setup steps: the box's own from its health check, then agentboxd's", async () => {
    const { s, docker, project, app } = await setup();
    await project("Demo");
    await s.call("POST", "/api/v1/projects/demo/box/start");
    const c = docker.containers.get("agentbox-demo");
    if (!c) throw new Error("no box");
    const out = (...states: string[]) =>
      `${JSON.stringify({
        steps: ["Install Node 22", "Clone app", "Set up app"].map((label, i) => ({
          label,
          state: states[i],
        })),
      })}\n`;
    const box = async () => (await s.call("GET", "/api/v1/projects/demo/box")).data;

    c.state = { ...c.state, health: "starting", healthOutput: out("done", "running", "pending") };
    await app.services.boxes.sync();
    let b = await box();
    expect(b.state).toBe("starting");
    expect(b.detail).toBe("Clone app (2 of 3)");
    expect(b.setup.map((x: { state: string }) => x.state)).toEqual(["done", "running", "pending"]);

    // between reconciles, boxes setting up are looked at more often
    c.state = { ...c.state, healthOutput: out("done", "done", "running") };
    await app.services.boxes.refreshSetup();
    expect((await box()).detail).toBe("Set up app (3 of 3)");

    // ready; agentboxd installs an agent: the box runs, the setup isn't done yet
    c.state = { ...c.state, health: "healthy", healthOutput: out("done", "done", "done") };
    await app.services.boxes.refreshSetup();
    const links = app.services.links;
    links.attach("demo", { send() {}, close() {} });
    const step = (state: string, detail: string | null = null) =>
      links.handle("demo", {
        t: "setup",
        steps: [{ label: "Install Claude Code", state: state as "running", detail }],
      });
    step("running");
    b = await box();
    expect(b.state).toBe("running");
    expect(b.setup.map((x: { label: string }) => x.label)).toEqual([
      "Install Node 22",
      "Clone app",
      "Set up app",
      "Install Claude Code",
    ]);
    step("failed", "npm install failed (1): E404");
    expect((await box()).setup.at(-1)).toEqual({
      label: "Install Claude Code",
      state: "failed",
      detail: "npm install failed (1): E404",
    });
    step("done");
    expect((await box()).setup).toEqual([]);

    // a failed step of the box's own stays while the box runs
    c.state = { ...c.state, healthOutput: out("done", "failed", "failed") };
    await app.services.boxes.sync();
    expect((await box()).setup.filter((x: { state: string }) => x.state === "failed")).toHaveLength(
      2,
    );

    // older box images print no steps
    c.state = { ...c.state, health: "starting", healthOutput: "" };
    await app.services.boxes.sync();
    b = await box();
    expect(b.detail).toBe("Installing toolchains and cloning repositories");
    expect(b.setup).toEqual([]);

    await s.call("POST", "/api/v1/projects/demo/box/stop");
    expect((await box()).setup).toEqual([]);
  });

  test("open pages hear when a box's state changes", async () => {
    const { s, project, app, sync } = await setup();
    await project("Demo");
    const heard: string[] = [];
    const off = app.services.hub.on("all", (m) => {
      if (m.type === "changed") heard.push(m.what);
    });
    await sync();
    heard.length = 0;
    await sync();
    expect(heard).toEqual([]);
    await s.call("POST", "/api/v1/projects/demo/box/start");
    await sync();
    expect(heard).toContain("projects");
    expect(heard).toContain("box");
    off();
  });

  test("a failing image shows as an error with the reason", async () => {
    const { s, docker, project } = await setup();
    docker.missingImages.add("agentbox-box:test");
    await project("Demo");
    const r = await s.call("POST", "/api/v1/projects/demo/box/start");
    expect(r.data.state).toBe("error");
    expect(r.data.detail).toBe("pull access denied for agentbox-box:test");
  });

  test("a box that fails is reported once, until it works again", async () => {
    const { app, s, docker, project, sync } = await setup();
    const failed: string[] = [];
    app.services.boxes.onFailed = (p, detail) => failed.push(`${p}: ${detail}`);
    docker.missingImages.add("agentbox-box:test");
    await project("Demo");
    await s.call("POST", "/api/v1/projects/demo/box/start");
    await sync();
    await sync();
    expect(failed).toEqual(["demo: pull access denied for agentbox-box:test"]);
    docker.missingImages.clear();
    await sync();
    expect((await s.call("GET", "/api/v1/projects/demo/box")).data.state).not.toBe("error");
    docker.missingImages.add("agentbox-box:test");
    await s.call("POST", "/api/v1/projects/demo/box/stop");
    await sync();
    expect(failed).toHaveLength(1);
  });

  test("shared helpers: one container, every user's network", async () => {
    const { s, docker, project } = await setup();
    await project("One");
    await project("Two");
    for (const p of ["one", "two"]) {
      const r = await s.call("POST", `/api/v1/projects/${p}/helpers`, {
        name: "pw",
        plugin: "playwright",
        shared: true,
      });
      expect(r.status).toBe(201);
    }
    const helpers = await s.call("GET", "/api/v1/projects/one/helpers");
    expect(helpers.data[0]).toMatchObject({ container: "agentbox-shared-pw", sharedWith: ["two"] });

    // The same name from another plugin is refused.
    await project("Three");
    const clash = await s.call("POST", "/api/v1/projects/three/helpers", {
      name: "pw",
      plugin: "postgres",
      shared: true,
    });
    expect(clash.status).toBe(409);

    await s.call("POST", "/api/v1/projects/one/box/start");
    await s.call("POST", "/api/v1/projects/two/box/start");
    const c = docker.containers.get("agentbox-shared-pw");
    expect([...(c?.networks ?? [])].sort()).toEqual(["agentbox-one", "agentbox-two"]);
    expect(c?.state.labels[LABEL.kind]).toBe("shared-helper");

    // Stops when nobody running uses it.
    await s.call("POST", "/api/v1/projects/one/box/stop");
    expect(docker.containers.get("agentbox-shared-pw")?.state.status).toBe("running");
    await s.call("POST", "/api/v1/projects/two/box/stop");
    expect(docker.containers.get("agentbox-shared-pw")?.state.status).toBe("exited");

    // Changing a shared helper changes it for both.
    await s.call("PATCH", "/api/v1/projects/two/helpers/pw", { cpus: 3 });
    expect((await s.call("GET", "/api/v1/projects/one/helpers")).data[0].cpus).toBe(3);
  });

  test("a shared postgres: each project gets its own role and database", async () => {
    const { app, s, docker, project } = await setup();
    const fake = docker as FakeDocker;
    await project("One");
    await project("Two");
    for (const p of ["one", "two"]) {
      await s.call("POST", `/api/v1/projects/${p}/helpers`, {
        name: "db",
        plugin: "postgres",
        shared: true,
      });
    }
    const listed = (await s.call("GET", "/api/v1/projects/one/helpers")).data[0];
    expect(listed.isolation).toBe("own");
    await s.call("POST", "/api/v1/projects/one/box/start");
    await s.call("POST", "/api/v1/projects/two/box/start");
    await app.services.boxes.sync();
    const ran = async (n: number) => {
      for (let i = 0; i < 100 && fake.runs.length < n; i++) await Bun.sleep(10);
      return fake.runs;
    };
    const runs = await ran(2);
    const scripts = runs.map((r) => r.cmd.join(" "));
    expect(runs.every((r) => r.name === "agentbox-shared-db")).toBe(true);
    expect(scripts.some((x) => x.includes('CREATE ROLE "one"'))).toBe(true);
    expect(scripts.some((x) => x.includes('CREATE DATABASE "two" OWNER "two"'))).toBe(true);

    // each box gets its own credentials, not the superuser's
    const env = (p: string) => docker.containers.get(`agentbox-${p}`)?.spec.env ?? {};
    expect(env("one").PGUSER).toBe("one");
    expect(env("one").DATABASE_URL).toMatch(/^postgres:\/\/one:[^@]+@db:5432\/one$/);
    expect(env("two").PGPASSWORD).not.toBe(env("one").PGPASSWORD);
    const secret = app.services.vault.get("helper:agentbox-shared-db", "password");
    expect(env("one").PGPASSWORD).not.toBe(secret);
    expect(app.services.agents.instructions(app.services.projects.get("one"))).toContain(
      "can't see other projects' data",
    );

    // a second reconcile doesn't attach again
    await app.services.boxes.sync();
    await Bun.sleep(30);
    expect(fake.runs.length).toBe(2);

    // leaving the helper drops the project's role and data
    await s.call("DELETE", "/api/v1/projects/one/helpers/db");
    await ran(3);
    expect(fake.runs[2]?.cmd.join(" ")).toContain('DROP ROLE IF EXISTS "one"');
    expect(app.services.spaces.list("one")).toEqual([]);
    expect(app.services.spaces.list("two")).toMatchObject([{ helper: "db", state: "attached" }]);
  });

  test("KVM plugins need KVM; non-shareable plugins can't be shared", async () => {
    const { s, project } = await setup({ kvm: false });
    await project("Demo");
    const emu = await s.call("POST", "/api/v1/projects/demo/helpers", {
      name: "phone",
      plugin: "android-emulator",
    });
    expect(emu.status).toBe(400);
    expect(emu.data.error.message).toContain("KVM");
    await s.call("PUT", "/api/v1/plugins/mailpit", {
      yaml: "name: mailpit\nservice: { image: axllent/mailpit }\n",
    });
    const shared = await s.call("POST", "/api/v1/projects/demo/helpers", {
      name: "mail",
      plugin: "mailpit",
      shared: true,
    });
    expect(shared.status).toBe(400);
  });

  test("deleting a project removes its containers, volumes and network", async () => {
    const { s, docker, project } = await setup();
    await project("Demo");
    await s.call("POST", "/api/v1/projects/demo/helpers", { name: "db", plugin: "postgres" });
    await s.call("POST", "/api/v1/projects/demo/box/start");
    expect(docker.volumes.size).toBeGreaterThan(0);
    expect((await s.call("DELETE", "/api/v1/projects/demo")).status).toBe(204);
    expect([...docker.containers.keys()]).toEqual([]);
    expect(
      [...docker.volumes.keys()].filter(
        (v) => v.startsWith("agentbox-demo-") && !v.startsWith("agentbox-demo-db"),
      ),
    ).toEqual([]);
    expect(docker.networks.has("agentbox-demo")).toBe(false);
  });

  test("clone copies helpers, not data", async () => {
    const { s, project } = await setup();
    await project("Demo");
    await s.call("POST", "/api/v1/projects/demo/helpers", {
      name: "db",
      plugin: "postgres",
      cpus: 2,
    });
    const copy = await s.call("POST", "/api/v1/projects/demo/clone", { name: "Demo copy" });
    expect(copy.status).toBe(201);
    const h = await s.call("GET", `/api/v1/projects/${copy.data.id}/helpers`);
    expect(h.data[0]).toMatchObject({ name: "db", plugin: "postgres", cpus: 2 });
  });

  test("without a runner, boxes can't start but projects work", async () => {
    const made = await makeApp({ docker: null });
    const s = await login(made.app);
    await s.call("POST", "/api/v1/projects", { name: "Demo" });
    const r = await s.call("POST", "/api/v1/projects/demo/box/start");
    expect(r.status).toBe(409);
    expect(r.data.error.code).toBe("no_runner");
    const m = await s.call("GET", "/api/v1/monitor");
    expect(m.data.checks[0]).toMatchObject({ label: "Docker", level: "error" });
  });
});

describe("plugins", () => {
  test("builtin, override, your own; YAML is checked", async () => {
    const { s } = await setup();
    const list = await s.call("GET", "/api/v1/plugins");
    expect(list.data.map((p: { name: string }) => p.name)).toEqual([
      "android-emulator",
      "playwright",
      "postgres",
    ]);
    const pg = list.data.find((p: { name: string }) => p.name === "postgres");
    expect(pg).toMatchObject({
      source: "builtin",
      revision: 0,
      shareable: true,
      defaults: { cpus: 1, memoryGb: 1 },
    });
    const emu = list.data.find((p: { name: string }) => p.name === "android-emulator");
    expect(emu).toMatchObject({
      available: false,
      unavailableReason: "Needs KVM, which no runner has",
    });

    const own = (pg.yaml as string).replace("postgres:17", "postgres:16");
    let r = await s.call("PUT", "/api/v1/plugins/postgres", { yaml: own });
    expect(r.data).toMatchObject({ source: "override", revision: 1, image: "postgres:16" });
    r = await s.call("PUT", "/api/v1/plugins/postgres", { yaml: own });
    expect(r.data.revision).toBe(2);
    expect((await s.call("DELETE", "/api/v1/plugins/postgres")).status).toBe(204);
    expect((await s.call("GET", "/api/v1/plugins/postgres")).data.source).toBe("builtin");
    expect((await s.call("DELETE", "/api/v1/plugins/postgres")).status).toBe(400);

    const bad = await s.call("PUT", "/api/v1/plugins/x", { yaml: "name: x\nservice: {}\n" });
    expect(bad.status).toBe(400);
    expect(bad.data.error.message).toContain("service.image");
    const wrongName = await s.call("PUT", "/api/v1/plugins/x", {
      yaml: "name: y\nservice: { image: a }\n",
    });
    expect(wrongName.status).toBe(400);
    const device = await s.call("PUT", "/api/v1/plugins/x", {
      yaml: "name: x\nservice: { image: a, devices: [/dev/sda] }\n",
    });
    expect(device.status).toBe(400);
  });

  test("a saved plugin change shows as pending on running helpers", async () => {
    const { s, project } = await setup();
    await project("Demo");
    await s.call("POST", "/api/v1/projects/demo/helpers", { name: "db", plugin: "postgres" });
    await s.call("POST", "/api/v1/projects/demo/box/start");
    const yaml = (await s.call("GET", "/api/v1/plugins/postgres")).data.yaml.replace(
      "postgres:17",
      "postgres:16",
    );
    await s.call("PUT", "/api/v1/plugins/postgres", { yaml });
    const st = await s.call("GET", "/api/v1/projects/demo/box");
    expect(st.data.pending).toEqual(["helpers"]);
  });

  test("from image: ports and volumes pre-filled", async () => {
    const { s } = await setup();
    const r = await s.call("POST", "/api/v1/plugins/from-image", { image: "mongo:8" });
    expect(r.status).toBe(200);
    expect(r.data.yaml).toContain("name: mongo");
    expect(r.data.yaml).toContain("db: /data/db");
    expect(r.data.yaml).toContain("{host}:27017");
    const saved = await s.call("PUT", "/api/v1/plugins/mongo", { yaml: r.data.yaml });
    expect(saved.status).toBe(200);
  });
});

describe("monitor, logs, leases and the box API", () => {
  test("monitor lists containers with stats and checks", async () => {
    const { s, project, app } = await setup();
    await project("Demo");
    await s.call("POST", "/api/v1/projects/demo/helpers", { name: "db", plugin: "postgres" });
    await s.call("POST", "/api/v1/projects/demo/box/start");
    // biome-ignore lint/suspicious/noExplicitAny: reaching into the service for the stats tick
    await (app.services.boxes as any).refreshStats();
    const m = await s.call("GET", "/api/v1/monitor");
    expect(m.status).toBe(200);
    expect(m.data.containers.map((c: { name: string }) => c.name)).toEqual([
      "agentbox-demo",
      "agentbox-demo-db",
    ]);
    expect(m.data.containers[0].cpu).toBeGreaterThan(0);
    expect(m.data.host.cpuAllocated).toBe(3);
    expect(m.data.checks.map((c: { label: string }) => c.label)).toEqual([
      "Docker 29.0.4",
      "KVM",
      "GPU",
      "Box image",
      "SSH ports",
      "RustDesk ports",
    ]);
    const logs = await s.call("GET", "/api/v1/containers/agentbox-demo-db/logs?tail=2");
    expect(logs.data).toContain("ready to accept connections");
    expect((await s.call("GET", "/api/v1/containers/postgres-elsewhere/logs")).status).toBe(404);
  });

  test("agents in the box: helpers, leases, restarts – only with the box token", async () => {
    const { s, docker, app, project } = await setup();
    await project("Demo");
    await s.call("POST", "/api/v1/projects/demo/helpers", { name: "db", plugin: "postgres" });
    await s.call("PUT", "/api/v1/plugins/cache", {
      yaml: "name: cache\nservice: { image: redis:8 }\n",
    });
    await s.call("POST", "/api/v1/projects/demo/helpers", { name: "cache", plugin: "cache" });
    await s.call("POST", "/api/v1/projects/demo/box/start");
    const token = docker.containers.get("agentbox-demo")?.spec.env.AGENTBOX_TOKEN as string;
    const box = async (method: string, path: string, body?: unknown) => {
      const r = await app.request(path, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await r.text();
      let data: unknown = text;
      try {
        data = JSON.parse(text);
      } catch {}
      // biome-ignore lint/suspicious/noExplicitAny: test convenience
      return { status: r.status, data: data as any };
    };

    // The box token opens the box API and nothing else; the user's token doesn't open it.
    expect((await box("GET", "/api/v1/projects")).status).toBe(401);
    expect((await s.call("GET", "/api/v1/box/helpers")).status).toBe(401);
    const wrong = await app.request("/api/v1/box/helpers", {
      headers: { authorization: "Bearer demo.nope" },
    });
    expect(wrong.status).toBe(401);

    const helpers = await box("GET", "/api/v1/box/helpers");
    expect(
      helpers.data.map((h: { name: string; agentControl: boolean }) => [h.name, h.agentControl]),
    ).toEqual([
      ["cache", false],
      ["db", true],
    ]);

    const lease = await box("POST", "/api/v1/box/leases", {
      helper: "db",
      holder: "claude@app",
      purpose: "migration test",
    });
    expect(lease.status).toBe(200);
    expect(lease.data).toMatchObject({ helper: "db", holder: "claude@app", project: "demo" });
    const busy = await box("POST", "/api/v1/box/leases", { helper: "db", holder: "codex@app" });
    expect(busy.status).toBe(409);
    expect(busy.data.error.message).toContain("claude@app");

    expect(
      (await box("POST", "/api/v1/box/helpers/db/restart", { holder: "codex@app" })).status,
    ).toBe(409);
    expect(
      (await box("POST", "/api/v1/box/helpers/db/restart", { holder: "claude@app" })).status,
    ).toBe(204);
    expect((await box("POST", "/api/v1/box/helpers/cache/restart", {})).status).toBe(403);
    expect((await box("GET", "/api/v1/box/helpers/cache/logs")).status).toBe(403);
    expect((await box("GET", "/api/v1/box/helpers/db/logs?tail=1")).data).toContain("ready");

    const m = await s.call("GET", "/api/v1/monitor");
    expect(
      m.data.containers.find((c: { name: string }) => c.name === "agentbox-demo-db").lease.holder,
    ).toBe("claude@app");
    expect((await box("DELETE", "/api/v1/box/leases/db?holder=codex@app")).status).toBe(409);
    expect((await box("DELETE", "/api/v1/box/leases/db?holder=claude@app")).status).toBe(204);

    // The user can release anyone's lease.
    await box("POST", "/api/v1/box/leases", { helper: "db", holder: "claude@app" });
    const id = (await s.call("GET", "/api/v1/leases")).data[0].id;
    expect((await s.call("DELETE", `/api/v1/leases/${id}`)).status).toBe(204);

    const audit = await s.call("GET", "/api/v1/audit?limit=50");
    const byBox = audit.data.filter(
      (e: { actor: { name: string } }) => e.actor.name === "box:demo",
    );
    expect(byBox.map((e: { action: string }) => e.action)).toContain("container.restart");
  });

  test("SSH keys are checked", async () => {
    const { s } = await setup();
    expect((await s.call("PUT", "/api/v1/settings/ssh-keys", { keys: "not a key" })).status).toBe(
      400,
    );
    const ok = await s.call("PUT", "/api/v1/settings/ssh-keys", {
      keys: "# laptop\nssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA me@laptop\n",
    });
    expect(ok.status).toBe(200);
  });
});
