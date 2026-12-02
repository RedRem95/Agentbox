import { describe, expect, test } from "bun:test";
import { parseHelperPlugin } from "@agentbox/shared";
import {
  boxSpec,
  Demuxer,
  FakeDocker,
  helperForBox,
  helperSpec,
  LABEL,
  Names,
  purgeProject,
  reconcile,
  specHash,
} from "../src/index.ts";

const names = new Names();
const postgres = parseHelperPlugin(`
name: postgres
shareable: true
secrets: { password: generate }
service:
  image: postgres:17
  environment: { POSTGRES_PASSWORD: "{secret.password}" }
volumes: { data: /var/lib/postgresql/data }
capabilities:
  env: { DATABASE_URL: "postgres://agentbox:{secret.password}@{host}:5432/agentbox" }
  mcp: { name: pg, command: [pg-mcp], env: { URL: "{env.DATABASE_URL}" } }
agent_info: Postgres at {host}:5432.
`);
const emulator = parseHelperPlugin(`
name: android-emulator
requires: [kvm]
service:
  image: budtmo/docker-android:emulator_14.0
  entrypoint: "exec run --cores {cpus} --group {kvm_gid}"
capabilities: { adb: 5555 }
`);

const run = (over: Partial<Parameters<typeof helperSpec>[3]> = {}) => ({
  name: "db",
  shared: false,
  plugin: postgres,
  pluginRevision: 0,
  cpus: 1,
  memoryGb: 1,
  env: {},
  secrets: { password: "s3cret" },
  ...over,
});

const box = (over = {}) =>
  boxSpec(names, "srv", {
    project: "demo",
    image: "agentbox-box:test",
    cpus: 4,
    memoryGb: 8,
    env: { A: "1" },
    ssh: { port: 2222, bind: "127.0.0.1" },
    ...over,
  });

describe("layout", () => {
  test("box: volumes, network, SSH port, labels", () => {
    const s = box();
    expect(s.name).toBe("agentbox-demo");
    expect(s.mounts.map((m) => m.source)).toEqual([
      "agentbox-demo-home",
      "agentbox-demo-src",
      "agentbox-demo-tools",
      "agentbox-demo-sshd",
      "agentbox-logins",
    ]);
    expect(s.mounts.at(-1)).toMatchObject({ target: "/persist/logins", shared: true });
    expect(s.networks).toEqual([{ name: "agentbox-demo", aliases: ["box"] }]);
    expect(s.ports).toEqual([{ container: 22, host: 2222, hostIp: "127.0.0.1" }]);
    expect(s.labels[LABEL.kind]).toBe("box");
    expect(s.memoryBytes).toBe(8 * 1024 ** 3);
  });

  test("the spec hash changes with the config and only with it", () => {
    expect(box().labels[LABEL.spec]).toBe(box().labels[LABEL.spec] as string);
    expect(box({ cpus: 6 }).labels[LABEL.spec]).not.toBe(box().labels[LABEL.spec] as string);
    expect(box({ env: { A: "2" } }).labels[LABEL.spec]).not.toBe(
      box().labels[LABEL.spec] as string,
    );
  });

  test("helper: templates, volumes, alias as host name", () => {
    const s = helperSpec(names, "srv", "demo", run(), {
      kvmGid: null,
      networks: ["agentbox-demo"],
    });
    expect(s.name).toBe("agentbox-demo-db");
    expect(s.env.POSTGRES_PASSWORD).toBe("s3cret");
    expect(s.mounts).toEqual([
      { source: "agentbox-demo-db-data", target: "/var/lib/postgresql/data" },
    ]);
    expect(s.networks).toEqual([{ name: "agentbox-demo", aliases: ["db"] }]);
    expect(s.labels[LABEL.plugin]).toBe("postgres@0");
  });

  test("KVM: device, the host's group, {cpus} rounded up", () => {
    const s = helperSpec(
      names,
      "srv",
      "demo",
      run({ name: "phone", plugin: emulator, cpus: 1.5 }),
      {
        kvmGid: 993,
        networks: ["agentbox-demo"],
      },
    );
    expect(s.devices).toEqual(["/dev/kvm"]);
    expect(s.groupAdd).toEqual(["993"]);
    expect(s.entrypoint).toEqual(["/bin/sh", "-c", "exec run --cores 2 --group 993"]);
  });

  test("shared helpers: own name, hash ignores networks", () => {
    const a = helperSpec(names, "srv", "p1", run({ shared: true }), {
      kvmGid: null,
      networks: ["agentbox-p1"],
    });
    const b = helperSpec(names, "srv", "p2", run({ shared: true }), {
      kvmGid: null,
      networks: ["agentbox-p1", "agentbox-p2"],
    });
    expect(a.name).toBe("agentbox-shared-db");
    expect(a.labels[LABEL.spec]).toBe(b.labels[LABEL.spec] as string);
    expect(specHash(a)).not.toBe(specHash(b));
  });

  test("what the box is told about a helper", () => {
    const info = helperForBox(run(), "demo", null);
    expect(info.env.DATABASE_URL).toBe("postgres://agentbox:s3cret@db:5432/agentbox");
    expect(info.mcp).toEqual({
      name: "pg",
      command: ["pg-mcp"],
      env: { URL: "postgres://agentbox:s3cret@db:5432/agentbox" },
    });
    expect(info.info).toBe("Postgres at db:5432.");
  });
});

describe("reconcile", () => {
  test("creates, keeps, stops, recreates and removes", async () => {
    const d = new FakeDocker();
    const db = helperSpec(names, "srv", "demo", run(), {
      kvmGid: null,
      networks: ["agentbox-demo"],
    });
    let r = await reconcile(d, "srv", [
      { spec: db, run: true },
      { spec: box(), run: true },
    ]);
    expect(r.actions).toEqual(["create agentbox-demo-db", "create agentbox-demo"]);
    expect(d.networks.has("agentbox-demo")).toBe(true);
    expect([...d.volumes.keys()]).toContain("agentbox-demo-home");
    expect(d.volumes.get("agentbox-demo-home")?.[LABEL.project]).toBe("demo");

    // Same spec: nothing to do.
    r = await reconcile(d, "srv", [
      { spec: db, run: true },
      { spec: box(), run: true },
    ]);
    expect(r.actions).toEqual([]);

    // Changed while running: pending, not recreated.
    r = await reconcile(d, "srv", [
      { spec: db, run: true },
      { spec: box({ cpus: 6 }), run: true },
    ]);
    expect(r.pending).toEqual(["agentbox-demo"]);
    expect(r.actions).toEqual([]);

    // Recreate on request.
    r = await reconcile(d, "srv", [
      { spec: db, run: true },
      { spec: box({ cpus: 6 }), run: true, recreate: true },
    ]);
    expect(r.actions).toEqual(["recreate agentbox-demo"]);
    expect(r.pending).toEqual([]);

    // Stop keeps the containers.
    r = await reconcile(d, "srv", [
      { spec: db, run: false },
      { spec: box({ cpus: 6 }), run: false },
    ]);
    expect(r.actions).toEqual(["stop agentbox-demo-db", "stop agentbox-demo"]);
    expect((await d.inspect("agentbox-demo"))?.status).toBe("exited");

    // Changed while stopped: recreated on the next start.
    r = await reconcile(d, "srv", [
      { spec: db, run: true },
      { spec: box({ cpus: 2 }), run: true },
    ]);
    expect(r.actions).toEqual(["start agentbox-demo-db", "recreate agentbox-demo"]);

    // No longer wanted: removed. Other servers' containers are left alone.
    await d.create({ ...box(), name: "someone-else", labels: { [LABEL.server]: "other" } });
    r = await reconcile(d, "srv", []);
    expect(r.actions.sort()).toEqual(["remove agentbox-demo", "remove agentbox-demo-db"]);
    expect(d.containers.has("someone-else")).toBe(true);

    await purgeProject(d, "srv", "demo", "agentbox-demo");
    expect(d.networks.has("agentbox-demo")).toBe(false);
    expect(
      [...d.volumes.keys()].filter((v) => v.startsWith("agentbox-demo-") && !v.includes("-db-")),
    ).toEqual([]);
  });

  test("pulls missing images and reports failures per container", async () => {
    const d = new FakeDocker();
    d.missingImages.add("agentbox-box:test");
    const db = helperSpec(names, "srv", "demo", run(), {
      kvmGid: null,
      networks: ["agentbox-demo"],
    });
    const r = await reconcile(d, "srv", [
      { spec: db, run: true },
      { spec: box(), run: true },
    ]);
    expect(d.pulls).toEqual(["agentbox-box:test"]);
    expect(r.errors).toEqual([
      { container: "agentbox-demo", message: "pull access denied for agentbox-box:test" },
    ]);
    expect((await d.inspect("agentbox-demo-db"))?.status).toBe("running");
  });

  test("shared helpers join new networks without a recreate", async () => {
    const d = new FakeDocker();
    const one = helperSpec(names, "srv", "p1", run({ shared: true }), {
      kvmGid: null,
      networks: ["agentbox-p1"],
    });
    await reconcile(d, "srv", [{ spec: one, run: true, dynamicNetworks: true }]);
    const two = helperSpec(names, "srv", "p1", run({ shared: true }), {
      kvmGid: null,
      networks: ["agentbox-p1", "agentbox-p2"],
    });
    const r = await reconcile(d, "srv", [{ spec: two, run: true, dynamicNetworks: true }]);
    expect(r.actions).toEqual([]);
    expect([...(d.containers.get("agentbox-shared-db")?.networks ?? [])]).toEqual([
      "agentbox-p1",
      "agentbox-p2",
    ]);
  });
});

test("Demuxer splits Docker's stdout/stderr frames, also across chunks", () => {
  const frame = (stream: number, text: string) => {
    const body = new TextEncoder().encode(text);
    const f = new Uint8Array(8 + body.length);
    f[0] = stream;
    new DataView(f.buffer).setUint32(4, body.length);
    f.set(body, 8);
    return f;
  };
  const all = new Uint8Array([...frame(1, "hello "), ...frame(2, "world\n")]);
  const d = new Demuxer();
  expect(d.push(all.subarray(0, 10)) + d.push(all.subarray(10))).toBe("hello world\n");
});
