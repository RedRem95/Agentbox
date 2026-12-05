import type {
  ContainerSpec,
  ContainerState,
  DiskUsage,
  DockerApi,
  ExecOptions,
  ExecSession,
  HostFacts,
  ImageInfo,
  RunResult,
  Stats,
} from "./docker.ts";
import { LABEL } from "./layout.ts";

interface FakeContainer {
  spec: ContainerSpec;
  state: ContainerState;
  networks: Set<string>;
}

const hash = (s: string) => {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return (h >>> 0) / 2 ** 32;
};

const LOGS: Record<string, string[]> = {
  box: [
    "[agentbox] preparing user dev (uid 1000)",
    "[agentbox] toolchains: {toolchains}",
    "[agentbox] clone {repos}",
    "[agentbox] setup done",
    "[agentbox] herdr server started",
    "[agentbox] ready",
  ],
  postgres: [
    "PostgreSQL init process complete; ready for start up.",
    "LOG:  starting PostgreSQL 17.5 on x86_64-pc-linux-gnu",
    'LOG:  listening on IPv4 address "0.0.0.0", port 5432',
    "LOG:  database system is ready to accept connections",
  ],
  "android-emulator": [
    "Emulator is starting: Samsung Galaxy S10 (Android 14)",
    "INFO    | Boot completed in 41 s",
    "adb: device connected on port 5555",
  ],
  playwright: ["Listening on ws://0.0.0.0:3000/"],
};

/**
 * Docker in memory, for tests and the demo (screenshots without real containers). Containers
 * "run" as soon as they are started; stats and logs are made up but stable.
 */
export class FakeDocker implements DockerApi {
  containers = new Map<string, FakeContainer>();
  /** The health a started container reports (the demo: a box still setting up). */
  health?: (spec: ContainerSpec) => { status: string; output: string } | null;
  networks = new Map<string, Record<string, string>>();
  volumes = new Map<string, Record<string, string>>();
  images = new Set<string>();
  pulls: string[] = [];
  /** Images that fail to pull. */
  missingImages = new Set<string>();
  /** Fixed clock for stable output. */
  now = () => new Date().toISOString();
  /** Answers for the fake terminal: the line typed → output. */
  shell: (container: string, line: string) => string = (name, line) => this.demoShell(name, line);

  private demoShell(name: string, line: string): string {
    const spec = (() => {
      try {
        return JSON.parse(this.containers.get(name)?.spec.env.AGENTBOX_SPEC ?? "{}") as {
          repos?: { name: string }[];
          helpers?: { name: string; plugin: string }[];
        };
      } catch {
        return {};
      }
    })();
    const cmd = line.trim();
    if (cmd === "ls") return (spec.repos ?? []).map((r) => `\x1b[1;34m${r.name}\x1b[0m`).join("  ");
    if (cmd === "agentbox-box helpers") {
      const rows = [
        ["HELPER", "PLUGIN", "STATE", "LEASE"],
        ...(spec.helpers ?? []).map((h) => [h.name, h.plugin, "running", "-"]),
      ];
      const w = rows[0]?.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length))) ?? [];
      return rows
        .map((r) =>
          r
            .map((c, i) => c.padEnd(w[i] ?? 0))
            .join("  ")
            .trimEnd(),
        )
        .join("\n");
    }
    if (cmd === "") return "";
    return `${cmd.split(" ")[0]}: done`;
  }

  async facts(): Promise<HostFacts> {
    return {
      name: "docker-host",
      version: "29.0.4",
      cpus: 16,
      memoryBytes: 64 * 1024 ** 3,
      runtimes: ["runc"],
    };
  }

  async diskUsage(): Promise<DiskUsage> {
    const gb = 1024 ** 3;
    return { imagesBytes: 23.4 * gb, volumesBytes: 41.8 * gb, buildCacheBytes: 3.1 * gb };
  }

  async list(labels: Record<string, string>): Promise<ContainerState[]> {
    return [...this.containers.values()]
      .filter((c) => Object.entries(labels).every(([k, v]) => c.state.labels[k] === v))
      .map((c) => ({ ...c.state }));
  }

  async inspect(name: string): Promise<ContainerState | null> {
    const c = this.containers.get(name);
    return c ? { ...c.state } : null;
  }

  async create(spec: ContainerSpec): Promise<void> {
    if (this.containers.has(spec.name)) throw new Error(`Conflict: ${spec.name} exists`);
    this.containers.set(spec.name, {
      spec,
      networks: new Set(spec.networks.map((n) => n.name)),
      state: {
        id: `fake-${spec.name}`,
        name: spec.name,
        image: spec.image,
        labels: { ...spec.labels },
        status: "created",
        health: null,
        healthOutput: null,
        startedAt: null,
        restarts: 0,
        oomKilled: false,
        exitCode: null,
        error: null,
        tty: false,
      },
    });
  }

  private get(name: string): FakeContainer {
    const c = this.containers.get(name);
    if (!c) throw new Error(`No such container: ${name}`);
    return c;
  }

  async start(name: string): Promise<void> {
    const c = this.get(name);
    c.state.status = "running";
    c.state.startedAt = this.now();
    c.state.exitCode = null;
    const h = this.health?.(c.spec) ?? null;
    c.state.health = h?.status ?? null;
    c.state.healthOutput = h?.output ?? null;
  }

  async stop(name: string): Promise<void> {
    const c = this.containers.get(name);
    if (!c) return;
    c.state.status = "exited";
    c.state.exitCode = 0;
  }

  async restart(name: string): Promise<void> {
    const c = this.get(name);
    c.state.status = "running";
    c.state.startedAt = this.now();
  }

  async remove(name: string): Promise<void> {
    this.containers.delete(name);
  }

  async stats(name: string): Promise<Stats | null> {
    const c = this.containers.get(name);
    if (c?.state.status !== "running") return null;
    const f = hash(name);
    return {
      cpu: Math.round(c.spec.cpus * (0.08 + f * 0.4) * 100) / 100,
      memoryBytes: Math.round(c.spec.memoryBytes * (0.18 + f * 0.45)),
    };
  }

  async *logs(name: string, opts: { tail: number }): AsyncIterable<string> {
    const c = this.containers.get(name);
    if (!c) return;
    const kind =
      c.state.labels[LABEL.kind] === "box"
        ? "box"
        : ((c.state.labels[LABEL.plugin] ?? "").split("@")[0] ?? "");
    let spec: { toolchains?: string[]; repos?: { name: string }[] } = {};
    try {
      spec = JSON.parse(c.spec.env.AGENTBOX_SPEC ?? "{}");
    } catch {
      // not a box
    }
    const lines = (LOGS[kind] ?? ["started"]).map((l) =>
      l
        .replace("{toolchains}", spec.toolchains?.join(", ") || "none")
        .replace("{repos}", spec.repos?.map((r) => r.name).join(", ") || "nothing"),
    );
    yield `${lines.slice(-opts.tail).join("\n")}\n`;
  }

  async hasImage(ref: string): Promise<boolean> {
    return !this.missingImages.has(ref);
  }

  async pull(ref: string): Promise<void> {
    this.pulls.push(ref);
    if (this.missingImages.has(ref)) throw new Error(`pull access denied for ${ref}`);
    this.images.add(ref);
  }

  async inspectImage(ref: string): Promise<ImageInfo | null> {
    if (this.missingImages.has(ref)) return null;
    if (ref.startsWith("mongo")) {
      return {
        ports: [27017],
        volumes: ["/data/configdb", "/data/db"],
        env: { GOSU_VERSION: "1.17" },
        cmd: ["mongod"],
        entrypoint: ["docker-entrypoint.sh"],
        user: null,
      };
    }
    return { ports: [8080], volumes: ["/data"], env: {}, cmd: null, entrypoint: null, user: null };
  }

  async ensureNetwork(name: string, labels: Record<string, string>): Promise<void> {
    if (!this.networks.has(name)) this.networks.set(name, labels);
  }

  async connect(network: string, container: string): Promise<void> {
    this.get(container).networks.add(network);
  }

  async removeNetwork(name: string): Promise<void> {
    for (const c of this.containers.values()) c.networks.delete(name);
    this.networks.delete(name);
  }

  async ensureVolume(name: string, labels: Record<string, string>): Promise<void> {
    if (!this.volumes.has(name)) this.volumes.set(name, labels);
  }

  async removeVolume(name: string): Promise<void> {
    this.volumes.delete(name);
  }

  async listVolumes(labels: Record<string, string>): Promise<string[]> {
    return [...this.volumes.entries()]
      .filter(([, l]) => Object.entries(labels).every(([k, v]) => l[k] === v))
      .map(([n]) => n)
      .sort();
  }

  async listNetworks(labels: Record<string, string>): Promise<string[]> {
    return [...this.networks.entries()]
      .filter(([, l]) => Object.entries(labels).every(([k, v]) => l[k] === v))
      .map(([n]) => n)
      .sort();
  }

  /** Containers run with `runOnce` (tests look at them); `onRunOnce` decides the answer. */
  oneShots: ContainerSpec[] = [];
  onRunOnce: (spec: ContainerSpec) => RunResult = (spec) => {
    const script = [...(spec.entrypoint ?? []), ...(spec.cmd ?? [])].join(" ");
    if (!script.includes("restic")) return { code: 0, output: "" };
    // a made-up snapshot, the same for the same containers
    const id = hash(spec.name).toString(16).slice(2, 10).padEnd(8, "0");
    const bytes = 1_200_000_000 + Math.round(hash(spec.labels[LABEL.project] ?? "") * 9e8);
    return {
      code: 0,
      output: script.includes(" backup ")
        ? `${JSON.stringify({ message_type: "summary", snapshot_id: `${id}${"0".repeat(56)}`, total_bytes_processed: bytes, data_added: Math.round(bytes / 40), files_new: 12 })}\n`
        : "",
    };
  };

  async runOnce(spec: ContainerSpec): Promise<RunResult> {
    for (const m of spec.mounts) {
      if (!this.volumes.has(m.source)) throw new Error(`No such volume: ${m.source}`);
    }
    this.oneShots.push(spec);
    return this.onRunOnce(spec);
  }

  /** Commands run with `run` (tests look at them); `onRun` decides the answer. */
  runs: { name: string; cmd: string[]; user?: string }[] = [];
  onRun: (name: string, cmd: string[]) => RunResult = () => ({ code: 0, output: "" });

  async run(name: string, opts: ExecOptions): Promise<RunResult> {
    const c = this.get(name);
    if (c.state.status !== "running") throw new Error(`Container ${name} is not running`);
    this.runs.push({ name, cmd: opts.cmd, user: opts.user });
    return this.onRun(name, opts.cmd);
  }

  async exec(name: string, opts: ExecOptions): Promise<ExecSession> {
    const c = this.get(name);
    const enc = new TextEncoder();
    const dataCbs: ((c: Uint8Array) => void)[] = [];
    const exitCbs: (() => void)[] = [];
    const host = c.spec.hostname;
    const prompt = `\x1b[1;32mdev@${host}\x1b[0m:\x1b[1;34m${opts.workdir ?? "/src"}\x1b[0m$ `;
    let line = "";
    const pending: Uint8Array[] = [];
    const out = (s: string) => {
      if (!dataCbs.length) pending.push(enc.encode(s));
      for (const cb of dataCbs) cb(enc.encode(s));
    };
    queueMicrotask(() => out(prompt));
    return {
      write: (data) => {
        const text = typeof data === "string" ? data : new TextDecoder().decode(data);
        for (const ch of text) {
          if (ch === "\r") {
            const answer = this.shell(name, line);
            out(`\r\n${answer ? `${answer.replace(/\n/g, "\r\n")}\r\n` : ""}${prompt}`);
            line = "";
          } else if (ch === "\x7f") {
            if (line) {
              line = line.slice(0, -1);
              out("\b \b");
            }
          } else {
            line += ch;
            out(ch);
          }
        }
      },
      resize: async () => {},
      onData: (cb) => {
        dataCbs.push(cb);
        for (const p of pending.splice(0)) cb(p);
      },
      onExit: (cb) => {
        exitCbs.push(cb);
      },
      close: () => {
        for (const cb of exitCbs) cb();
      },
    };
  }
}
