import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { cpus as osCpus, totalmem } from "node:os";
import { browserArgs } from "@agentbox/boxd/preview";
import {
  boxSpec,
  type ContainerSpec,
  type ContainerState,
  type DesiredContainer,
  type DiskUsage,
  type DockerApi,
  type ExecSession,
  GB,
  type HelperRun,
  type HostFacts,
  helperForBox,
  helperSpec,
  LABEL,
  type Names,
  purgeProject,
  reconcile,
  type Stats,
} from "@agentbox/runner";
import type {
  Actor,
  BoxState,
  BoxStatus,
  Check,
  ContainerInfo,
  ContainerStatus,
  Monitor,
  Project,
} from "@agentbox/shared";
import { eq } from "drizzle-orm";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { projects as projectsTable } from "./db/schema.ts";
import { HttpError, notFound } from "./errors.ts";
import type { Helpers } from "./helpers.ts";
import type { Leases } from "./leases.ts";
import type { Projects } from "./projects.ts";
import type { Settings, Vault } from "./vault.ts";

export interface PortRange {
  bind: string;
  from: number;
  to: number;
}

export interface BoxOptions {
  /** null: no runner (boxes can be configured, not started). */
  docker: DockerApi | null;
  names: Names;
  /** The box image, e.g. ghcr.io/redrem95/agentbox-box:0.4.0. */
  image: string;
  /** How boxes reach the server (for the box API). */
  serverUrl: string | null;
  /** When the server runs in a container: join each project network as "agentbox". */
  selfContainer: string | null;
  ssh: PortRange;
  /** Host ports for RustDesk's direct access. */
  rustdesk: PortRange;
  /** Host ports for the apps agents build, a few per box. */
  apps: PortRange;
  /** Image with headless Chromium for screenshots when a box has no browser. */
  previewImage: string;
  kvmGid: number | null;
  hostName: string;
  intervalMs?: number;
  /** Demo runner: host use comes from the containers, not from this machine. */
  demo?: boolean;
}

const AREAS_LABEL = "agentbox.areas";
const APP_PORTS_LABEL = "agentbox.app-ports";
const AREA_NAMES: Record<string, string> = {
  resources: "box resources",
  repos: "repositories",
  helpers: "helpers",
  ssh: "SSH keys",
  image: "box image",
  keys: "agent keys",
  secrets: "secrets",
  desktop: "desktop",
  ports: "app ports",
};

export const DEFAULT_APP_PORTS = 3;
export const PREVIEW_IMAGE = "chromedp/headless-shell:159.0.8154.33";

/** What the agent side adds to a box: environment, spec fields, areas for "pending". */
export interface BoxExtras {
  env: Record<string, string>;
  spec: Record<string, unknown>;
  areas: Record<string, unknown>;
  /** Publish RustDesk's direct-access port (21118 in the box). */
  rustdeskDirect?: boolean;
}

/** RustDesk's direct-access port inside the box. */
export const RUSTDESK_DIRECT_PORT = 21118;

const hash = (v: unknown) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 12);

const ACTIVE = new Set(["running", "restarting"]);

/** CPU use of the whole host from /proc/stat (Linux), as busy cores. */
class CpuSampler {
  private last: { idle: number; total: number } | null = null;
  busy: number | null = null;
  sample(): void {
    if (!existsSync("/proc/stat")) return;
    const line = readFileSync("/proc/stat", "utf8").split("\n")[0] ?? "";
    const n = line.split(/\s+/).slice(1).map(Number);
    const idle = (n[3] ?? 0) + (n[4] ?? 0);
    const total = n.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
    if (this.last && total > this.last.total) {
      const share = 1 - (idle - this.last.idle) / (total - this.last.total);
      this.busy = Math.max(0, share * osCpus().length);
    }
    this.last = { idle, total };
  }
}

function memoryUsedGb(): number | null {
  if (!existsSync("/proc/meminfo")) return null;
  const text = readFileSync("/proc/meminfo", "utf8");
  const get = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+) kB`, "m").exec(text)?.[1] ?? 0);
  const total = get("MemTotal");
  const avail = get("MemAvailable");
  return total ? Math.round(((total - avail) / 1024 ** 2) * 10) / 10 : null;
}

/**
 * Boxes and helpers: turns what the database says into containers through the runner, and
 * reports what is actually running. The built-in local runner runs in this process; remote
 * runners (milestone 6) get the same desired state over the wire.
 */
export class Boxes {
  /** Set by the app: agent keys, project secrets, desktop. */
  extras: (p: Project) => BoxExtras = () => ({ env: {}, spec: {}, areas: {} });
  private actual = new Map<string, ContainerState>();
  private stats = new Map<string, Stats>();
  private errors = new Map<string, string>();
  private progress = new Map<string, string>();
  private pending = new Set<string>();
  private recreateNext = new Set<string>();
  private facts: HostFacts | null = null;
  private disk: { at: number; usage: DiskUsage } | null = null;
  private diskBusy = false;
  private dockerError: string | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private cpu = new CpuSampler();
  /** Called after every sync with the projects whose box just became ready. */
  onStarted: (project: string) => void = () => {};
  /** After every reconcile (helper spaces, tasks). */
  afterSync: () => void = () => {};
  /** A box that was up is gone or stopped. */
  onStopped: (project: string) => void = () => {};

  constructor(
    private db: Db,
    private projects: Projects,
    private helpers: Helpers,
    private leases: Leases,
    private settings: Settings,
    private vault: Vault,
    readonly opts: BoxOptions,
  ) {
    projects.statusOf = (id) => this.state(id);
  }

  get enabled(): boolean {
    return this.opts.docker !== null;
  }

  /** The runner's Docker, or null without one. */
  dockerApi(): DockerApi | null {
    return this.opts.docker;
  }

  private get docker(): DockerApi {
    return this.requireDocker();
  }

  private requireDocker(): DockerApi {
    if (!this.opts.docker) {
      throw new HttpError(409, "no_runner", "This server has no runner, so boxes can't start");
    }
    return this.opts.docker;
  }

  get serverId(): string {
    return this.settings.serverId();
  }

  /** Starts the reconcile loop. */
  start(): void {
    if (!this.opts.docker || this.timer) return;
    const every = this.opts.intervalMs ?? 15_000;
    this.timer = setInterval(() => void this.sync(), every);
    this.statsTimer = setInterval(() => void this.refreshStats(), Math.max(5_000, every / 2));
    this.cpu.sample();
    void this.sync().then(() => this.refreshStats());
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.timer = null;
    this.statsTimer = null;
  }

  /** Runs a reconcile now (or right after the current one). */
  sync(): Promise<void> {
    if (!this.opts.docker) return Promise.resolve();
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        await this.syncOnce();
      } while (this.again);
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async syncOnce(): Promise<void> {
    const docker = this.docker;
    const wasReady = new Set(
      [...this.actual.values()]
        .filter(
          (c) =>
            c.labels[LABEL.kind] === "box" && c.status === "running" && c.health !== "starting",
        )
        .map((c) => c.labels[LABEL.project] as string),
    );
    try {
      this.facts ??= await docker.facts();
      const desired = this.desired();
      const recreate = new Set(this.recreateNext);
      this.recreateNext.clear();
      for (const d of desired) if (recreate.has(d.spec.name)) d.recreate = true;
      const result = await reconcile(docker, this.serverId, desired, (name, what) => {
        if (what) this.progress.set(name, what);
        else this.progress.delete(name);
      });
      this.errors.clear();
      for (const e of result.errors) this.errors.set(e.container, e.message);
      this.pending = new Set(result.pending);
      for (const a of result.actions) console.log(`agentbox: ${a}`);
      // Joining a network makes Docker briefly re-plumb this container's published port, which
      // would cut the request that is waiting for this sync. So it happens a moment later.
      if (this.opts.selfContainer) setTimeout(() => void this.joinProjectNetworks(), 1500);
      this.actual = new Map(
        (await docker.list({ [LABEL.server]: this.serverId })).map((c) => [c.name, c]),
      );
      this.dockerError = null;
      this.looked = true;
    } catch (e) {
      this.dockerError = (e as Error).message;
    }
    const ready = new Set<string>();
    for (const c of this.actual.values()) {
      const p = c.labels[LABEL.project];
      if (
        c.labels[LABEL.kind] === "box" &&
        p &&
        c.status === "running" &&
        c.health !== "starting"
      ) {
        ready.add(p);
        if (!wasReady.has(p)) this.onStarted(p);
      }
    }
    for (const p of wasReady) if (!ready.has(p)) this.onStopped(p);
    this.afterSync();
  }

  private joined = new Set<string>();

  /** The server joins each running project's network as "agentbox", for the box API. */
  private async joinProjectNetworks(): Promise<void> {
    const self = this.opts.selfContainer;
    if (!self || !this.opts.docker) return;
    for (const p of this.runningProjects()) {
      const net = this.opts.names.network(p);
      if (this.joined.has(net)) continue;
      try {
        await this.docker.connect(net, self, ["agentbox"]);
        this.joined.add(net);
      } catch {
        // Not fatal: the box can't reach the box API until the next try.
      }
    }
  }

  private async refreshStats(): Promise<void> {
    if (!this.opts.docker) return;
    this.refreshDisk();
    this.cpu.sample();
    const running = [...this.actual.values()].filter((c) => c.status === "running");
    const next = new Map<string, Stats>();
    await Promise.all(
      running.map(async (c) => {
        try {
          const s = await this.docker.stats(c.name);
          if (s) next.set(c.name, s);
        } catch {
          // gone in the meantime
        }
      }),
    );
    this.stats = next;
  }

  private runningProjects(): string[] {
    return this.db
      .select({ id: projectsTable.id })
      .from(projectsTable)
      .where(eq(projectsTable.desiredState, "running"))
      .all()
      .map((r) => r.id);
  }

  // ---- desired state

  private boxToken(project: string): string {
    return `${project}.${this.vault.getOrCreate(`box:${project}`, "token")}`;
  }

  /** Checks a token sent by a box; returns its project. */
  resolveBoxToken(token: string): string | null {
    const dot = token.indexOf(".");
    if (dot < 1) return null;
    const project = token.slice(0, dot);
    const stored = this.vault.get(`box:${project}`, "token");
    if (!stored) return null;
    const a = Buffer.from(token.slice(dot + 1));
    const b = Buffer.from(stored);
    return a.length === b.length && timingSafeEqual(a, b) ? project : null;
  }

  /** Per-area fingerprints of what the box was created from, to name pending changes. */
  private areas(
    p: Project,
    runs: HelperRun[],
    sshKeys: string,
    extras: BoxExtras,
    appPorts: number[],
  ) {
    return {
      ...Object.fromEntries(Object.entries(extras.areas).map(([k, v]) => [k, hash(v)])),
      resources: hash(p.box),
      repos: hash(p.repos.map(({ id: _id, ...r }) => r)),
      helpers: hash(runs.map((h) => [h.name, h.plugin.name, h.pluginRevision, h.env, h.shared])),
      ssh: hash(sshKeys),
      image: hash(this.opts.image),
      ports: hash(appPorts),
    };
  }

  /** The box spec plus the helper specs of one project. */
  projectSpecs(projectId: string): {
    box: ContainerSpec;
    helpers: { run: HelperRun; spec: ContainerSpec }[];
  } {
    const p = this.projects.get(projectId);
    const { names } = this.opts;
    const runs = this.helpers.runs(projectId);
    const sshKeys = this.settings.get<string>("sshKeys") ?? "";
    const info = runs.map((h) => helperForBox(h, projectId, this.opts.kvmGid));
    const helperEnv: Record<string, string> = {};
    for (const h of info) Object.assign(helperEnv, h.env);
    const toolchains = [...new Set(p.repos.flatMap((r) => r.toolchains))];
    const extras = this.extras(p);
    const spec = {
      ...extras.spec,
      project: { id: p.id, name: p.name },
      repos: p.repos.map((r) => ({
        name: r.name,
        url: r.url,
        baseBranch: r.baseBranch,
        setup: r.setup,
      })),
      toolchains,
      helpers: info,
      packages: [...new Set(info.flatMap((h) => h.packages))],
      sshKeys,
    };
    const rdPort = extras.rustdeskDirect
      ? this.allocatePort(projectId, "rustdeskPort", this.opts.rustdesk)
      : null;
    const row = this.db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get();
    const appPorts = this.appPorts(projectId, row?.desiredState === "running");
    const box = boxSpec(names, this.serverId, {
      project: p.id,
      image: this.opts.image,
      cpus: p.box.cpus,
      memoryGb: p.box.memoryGb,
      env: {
        ...extras.env,
        ...helperEnv,
        AGENTBOX_PROJECT: p.id,
        AGENTBOX_APP_PORTS: appPorts.join(","),
        AGENTBOX_SPEC: JSON.stringify(spec),
        ...(this.opts.serverUrl
          ? { AGENTBOX_SERVER_URL: this.opts.serverUrl, AGENTBOX_TOKEN: this.boxToken(p.id) }
          : {}),
      },
      ssh: row?.sshPort ? { port: row.sshPort, bind: this.opts.ssh.bind } : null,
      ports: [
        ...(rdPort
          ? [{ container: RUSTDESK_DIRECT_PORT, host: rdPort, hostIp: this.opts.rustdesk.bind }]
          : []),
        ...appPorts.map((port) => ({ container: port, host: port, hostIp: this.opts.apps.bind })),
      ],
    });
    box.labels[AREAS_LABEL] = JSON.stringify(this.areas(p, runs, sshKeys, extras, appPorts));
    box.labels[APP_PORTS_LABEL] = appPorts.join(",");
    // The areas label is part of the spec: recompute the hash with it.
    box.labels[LABEL.spec] = createHash("sha256")
      .update(box.labels[LABEL.spec] + box.labels[AREAS_LABEL])
      .digest("hex")
      .slice(0, 16);
    const helpers = runs
      .filter((h) => !h.shared)
      .map((run) => ({
        run,
        spec: helperSpec(names, this.serverId, projectId, run, {
          kvmGid: this.opts.kvmGid,
          networks: [names.network(projectId)],
        }),
      }));
    return { box, helpers };
  }

  desired(): DesiredContainer[] {
    const out: DesiredContainer[] = [];
    const rows = this.db.select().from(projectsTable).all();
    const runningProjects = new Set(
      rows.filter((r) => r.desiredState === "running").map((r) => r.id),
    );
    for (const r of rows) {
      const run = r.desiredState === "running";
      const { box, helpers } = this.projectSpecs(r.id);
      for (const h of helpers) {
        const leased = this.leases.of(h.spec.name) !== null;
        out.push({ spec: h.spec, run, applyChanges: !leased && !this.boxActive(r.id) });
      }
      out.push({ spec: box, run });
    }
    // Shared helpers: run while any running project uses them, in each such project's network.
    for (const [name, users] of this.helpers.sharedUsers()) {
      const first = users[0];
      if (!first) continue;
      const run = this.helpers.runs(first).find((h) => h.name === name && h.shared);
      if (!run) continue;
      const active = users.filter((u) => runningProjects.has(u));
      const spec = helperSpec(this.opts.names, this.serverId, first, run, {
        kvmGid: this.opts.kvmGid,
        networks: (active.length ? active : users).map((u) => this.opts.names.network(u)),
      });
      out.push({ spec, run: active.length > 0, dynamicNetworks: true });
    }
    return out;
  }

  private boxActive(project: string): boolean {
    const c = this.actual.get(this.opts.names.box(project));
    return Boolean(c && ACTIVE.has(c.status));
  }

  // ---- actions

  /**
   * The project's host port from a range: kept while it is in the range, otherwise (none yet, or
   * the range moved) the first free one. null when the range is full.
   */
  private allocatePort(
    projectId: string,
    col: "sshPort" | "rustdeskPort",
    range: PortRange,
  ): number | null {
    const row = this.db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get();
    if (!row) return null;
    const cur = row[col];
    if (cur && cur >= range.from && cur <= range.to) return cur;
    const used = new Set(
      this.db
        .select({ port: projectsTable[col] })
        .from(projectsTable)
        .all()
        .map((r) => r.port),
    );
    for (let port = range.from; port <= range.to; port++) {
      if (!used.has(port)) {
        this.db
          .update(projectsTable)
          .set({ [col]: port })
          .where(eq(projectsTable.id, projectId))
          .run();
        return port;
      }
    }
    return null;
  }

  /** Whether one of this server's containers runs (as of the last reconcile). */
  containerRunning(name: string): boolean {
    return this.actual.get(name)?.status === "running";
  }

  /** Whether the container exists at all (running or not); true until Docker was asked once. */
  containerExists(name: string): boolean {
    return !this.looked || this.actual.has(name);
  }
  private looked = false;

  /** Projects whose box should run. */
  runningProjectIds(): string[] {
    return this.runningProjects();
  }

  appRange(): PortRange {
    return this.opts.apps;
  }

  defaultAppPortCount(): number {
    return this.settings.get<{ count: number }>("appPorts")?.count ?? DEFAULT_APP_PORTS;
  }

  /** How many app ports a project's box gets. */
  appPortCount(projectId: string): { count: number; isDefault: boolean } {
    const row = this.db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get();
    if (!row) throw notFound("Project");
    const def = this.defaultAppPortCount();
    return row.appPortCount === null
      ? { count: def, isDefault: true }
      : { count: row.appPortCount, isDefault: false };
  }

  /**
   * The project's app ports: kept while they are in the range, trimmed to the count; with
   * `allocate`, missing ones are taken from the range (first free, not used by any other port).
   */
  appPorts(projectId: string, allocate: boolean): number[] {
    const row = this.db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get();
    if (!row) return [];
    const { from, to } = this.opts.apps;
    const { count } = this.appPortCount(projectId);
    const ports = row.appPorts.filter((p) => p >= from && p <= to).slice(0, count);
    if (allocate && ports.length < count) {
      const used = new Set<number>();
      for (const r of this.db.select().from(projectsTable).all()) {
        if (r.id === projectId) continue;
        for (const p of r.appPorts) used.add(p);
        if (r.sshPort) used.add(r.sshPort);
        if (r.rustdeskPort) used.add(r.rustdeskPort);
      }
      for (let p = from; p <= to && ports.length < count; p++) {
        if (!used.has(p) && !ports.includes(p)) ports.push(p);
      }
      ports.sort((a, b) => a - b);
    }
    if (JSON.stringify(ports) !== JSON.stringify(row.appPorts)) {
      this.db
        .update(projectsTable)
        .set({ appPorts: ports })
        .where(eq(projectsTable.id, projectId))
        .run();
    }
    return ports;
  }

  /** The app ports the box was created with (they change only with a recreate). */
  publishedAppPorts(projectId: string): number[] {
    const c = this.actual.get(this.opts.names.box(projectId));
    const raw = c?.labels[APP_PORTS_LABEL];
    if (!c || raw === undefined) return this.appPorts(projectId, false);
    return raw ? raw.split(",").map(Number) : [];
  }

  /**
   * Starts headless Chromium in the box's network (it sees the box's localhost) with its debugging
   * port on cdpPort, for a screenshot when the box has no browser of its own. Returns a function
   * that removes it again.
   */
  async previewBrowser(projectId: string, cdpPort: number): Promise<() => Promise<void>> {
    this.requireDocker();
    const docker = this.docker;
    const box = this.opts.names.box(projectId);
    const image = this.opts.previewImage;
    if (!(await docker.hasImage(image))) await docker.pull(image);
    const name = `${this.opts.names.prefix}-preview-${projectId}-${Date.now().toString(36)}`;
    await docker.create({
      name,
      image,
      hostname: name,
      env: {},
      labels: {
        [LABEL.server]: this.serverId,
        [LABEL.kind]: "preview",
        [LABEL.project]: projectId,
      },
      entrypoint: ["/headless-shell/headless-shell"],
      cmd: browserArgs(cdpPort),
      mounts: [],
      networks: [],
      networkMode: `container:${box}`,
      restart: "no",
      cpus: 1,
      memoryBytes: GB,
      devices: [],
      groupAdd: [],
      ports: [],
      extraHosts: [],
      shmSizeBytes: 256 * 1024 * 1024,
    });
    await docker.start(name);
    return async () => {
      await docker.remove(name).catch(() => {});
    };
  }

  rustdeskRange(): PortRange {
    return this.opts.rustdesk;
  }

  /** The host port for RustDesk's direct access, while it is on for the project. */
  rustdeskPort(projectId: string): number | null {
    if (!this.extras(this.projects.get(projectId)).rustdeskDirect) return null;
    return this.allocatePort(projectId, "rustdeskPort", this.opts.rustdesk);
  }

  async setDesired(
    projectId: string,
    desired: "running" | "stopped",
    actor: Actor,
  ): Promise<BoxStatus> {
    this.projects.get(projectId);
    this.requireDocker();
    if (desired === "running") {
      this.allocatePort(projectId, "sshPort", this.opts.ssh);
      this.appPorts(projectId, true);
    }
    this.db
      .update(projectsTable)
      .set({ desiredState: desired })
      .where(eq(projectsTable.id, projectId))
      .run();
    record(this.db, actor, desired === "running" ? "box.start" : "box.stop", projectId);
    await this.settle();
    return this.status(projectId);
  }

  /** Waits for the reconcile a moment; pulling images can take minutes, the status shows it. */
  private async settle(ms = 3000): Promise<void> {
    await Promise.race([this.sync(), Bun.sleep(ms)]);
  }

  /** Recreates the box and its changed helpers: volumes stay, sessions resume by name. */
  async recreate(projectId: string, actor: Actor): Promise<BoxStatus> {
    this.projects.get(projectId);
    this.requireDocker();
    const { box, helpers } = this.projectSpecs(projectId);
    this.recreateNext.add(box.name);
    for (const h of helpers) if (this.pending.has(h.spec.name)) this.recreateNext.add(h.spec.name);
    record(this.db, actor, "box.recreate", projectId);
    await this.settle();
    return this.status(projectId);
  }

  /** Restarts one of this server's containers. */
  async restartContainer(name: string, actor: Actor): Promise<void> {
    const c = this.actual.get(name) ?? (await this.docker.inspect(name));
    if (!c || c.labels[LABEL.server] !== this.serverId) throw notFound(`Container "${name}"`);
    await this.docker.restart(name);
    record(this.db, actor, "container.restart", c.labels[LABEL.project] ?? null, {
      container: name,
    });
    await this.sync();
  }

  /** After a project was deleted: its containers, volumes, network and secrets go too. */
  async purge(projectId: string): Promise<void> {
    this.vault.dropScope(`box:${projectId}`);
    for (const c of this.actual.values()) {
      if (c.labels[LABEL.project] === projectId) this.vault.dropScope(`helper:${c.name}`);
    }
    if (!this.opts.docker) return;
    await this.sync();
    await purgeProject(this.docker, this.serverId, projectId, this.opts.names.network(projectId));
  }

  // ---- status

  private containerInfo(
    c: ContainerState | undefined,
    spec: ContainerSpec,
    projects: string[],
    agentControl: boolean,
  ): ContainerInfo {
    const kind = (spec.labels[LABEL.kind] ?? "box") as ContainerInfo["kind"];
    const st = this.stats.get(spec.name);
    const status: ContainerStatus = !c
      ? "missing"
      : c.status === "running" && c.health === "starting"
        ? "starting"
        : c.status === "removing"
          ? "exited"
          : c.status;
    return {
      name: spec.name,
      kind,
      projects,
      helper: spec.labels[LABEL.helper] ?? null,
      plugin: spec.labels[LABEL.plugin]?.split("@")[0] ?? null,
      image: spec.image,
      status,
      health: c?.health ?? null,
      startedAt: c?.startedAt ?? null,
      restarts: c?.restarts ?? 0,
      oomKilled: c?.oomKilled ?? false,
      exitCode: c?.exitCode ?? null,
      error: this.errors.get(spec.name) ?? c?.error ?? null,
      cpu: st && c?.status === "running" ? Math.round(st.cpu * 100) / 100 : null,
      memoryGb:
        st && c?.status === "running" ? Math.round((st.memoryBytes / GB) * 100) / 100 : null,
      limits: { cpus: spec.cpus, memoryGb: Math.round((spec.memoryBytes / GB) * 1000) / 1000 },
      pending: this.pending.has(spec.name),
      agentControl,
      lease: kind === "box" ? null : this.leases.of(spec.name),
    };
  }

  private boxState(projectId: string): { state: BoxState; detail: string | null } {
    const row = this.db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get();
    const name = this.opts.names.box(projectId);
    const c = this.actual.get(name);
    if (row?.desiredState !== "running") {
      return c && ACTIVE.has(c.status)
        ? { state: "stopping", detail: null }
        : { state: "stopped", detail: null };
    }
    if (this.dockerError)
      return { state: "error", detail: `Docker is not reachable: ${this.dockerError}` };
    const err = this.errors.get(name);
    if (err && !(c && ACTIVE.has(c.status))) return { state: "error", detail: err };
    const busy = [name, ...this.helpers.list(projectId).map((h) => h.container)]
      .map((n) => this.progress.get(n))
      .find(Boolean);
    if (busy) return { state: "starting", detail: busy };
    if (!c) return { state: "starting", detail: "Preparing the box" };
    if (c.status === "running") {
      if (c.health === "starting")
        return { state: "starting", detail: "Installing toolchains and cloning repositories" };
      if (c.health === "unhealthy")
        return { state: "error", detail: "The box didn't finish starting. See its logs." };
      return { state: "running", detail: null };
    }
    if (c.status === "restarting")
      return { state: "error", detail: "The box keeps restarting. See its logs." };
    if (c.oomKilled) return { state: "error", detail: "The box ran out of memory" };
    if (c.exitCode)
      return { state: "error", detail: `The box stopped with exit code ${c.exitCode}` };
    return { state: "starting", detail: "Starting" };
  }

  state(projectId: string): BoxState {
    return this.boxState(projectId).state;
  }

  status(projectId: string): BoxStatus {
    this.projects.get(projectId);
    const row = this.db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get();
    const { state, detail } = this.boxState(projectId);
    const { box, helpers } = this.projectSpecs(projectId);
    const containers: ContainerInfo[] = [];
    containers.push(this.containerInfo(this.actual.get(box.name), box, [projectId], false));
    for (const h of helpers) {
      containers.push(
        this.containerInfo(
          this.actual.get(h.spec.name),
          h.spec,
          [projectId],
          h.run.plugin.capabilities.agent_control,
        ),
      );
    }
    const sharedUsers = this.helpers.sharedUsers();
    for (const run of this.helpers.runs(projectId).filter((h) => h.shared)) {
      const users = sharedUsers.get(run.name) ?? [projectId];
      const spec = helperSpec(this.opts.names, this.serverId, projectId, run, {
        kvmGid: this.opts.kvmGid,
        networks: [],
      });
      containers.push(
        this.containerInfo(
          this.actual.get(spec.name),
          spec,
          users,
          run.plugin.capabilities.agent_control,
        ),
      );
    }
    // Which areas changed since the box was created.
    const pending: string[] = [];
    const cur = this.actual.get(box.name);
    if (cur && ACTIVE.has(cur.status) && cur.labels[LABEL.spec] !== box.labels[LABEL.spec]) {
      let was: Record<string, string> = {};
      try {
        was = JSON.parse(cur.labels[AREAS_LABEL] ?? "{}");
      } catch {
        // older box
      }
      const now = JSON.parse(box.labels[AREAS_LABEL] ?? "{}") as Record<string, string>;
      for (const [k, v] of Object.entries(now)) if (was[k] !== v) pending.push(AREA_NAMES[k] ?? k);
      if (!pending.length) pending.push("box settings");
    }
    if (containers.some((c) => c.kind !== "box" && c.pending) && !pending.includes("helpers")) {
      pending.push("helpers");
    }
    return {
      project: projectId,
      desired: row?.desiredState ?? "stopped",
      state,
      detail,
      pending,
      sshPort: row?.sshPort ?? null,
      containers,
    };
  }

  // ---- monitor, logs, terminal

  /** Docker's disk use, refreshed in the background (`system df` can take seconds). */
  private refreshDisk(): void {
    if (!this.opts.docker || (this.disk && Date.now() - this.disk.at < 120_000) || this.diskBusy)
      return;
    this.diskBusy = true;
    this.docker
      .diskUsage()
      .then((usage) => {
        this.disk = { at: Date.now(), usage };
      })
      .catch(() => {})
      .finally(() => {
        this.diskBusy = false;
      });
  }

  async monitor(hostKvm: boolean): Promise<Monitor> {
    const desired = this.enabled ? this.desired() : [];
    const byName = new Map(desired.map((d) => [d.spec.name, d.spec]));
    const users = this.helpers.sharedUsers();
    const containers: ContainerInfo[] = [];
    for (const c of this.actual.values()) {
      const spec = byName.get(c.name);
      if (!spec) continue;
      const kind = spec.labels[LABEL.kind];
      const projects =
        kind === "shared-helper"
          ? (users.get(spec.labels[LABEL.helper] ?? "") ?? [])
          : [spec.labels[LABEL.project] ?? ""];
      const plugin = spec.labels[LABEL.plugin]?.split("@")[0];
      const agentControl = plugin
        ? (this.helpers.runs(projects[0] ?? "").find((h) => h.plugin.name === plugin)?.plugin
            .capabilities.agent_control ?? false)
        : false;
      containers.push(this.containerInfo(c, spec, projects, agentControl));
    }
    containers.sort((a, b) => a.name.localeCompare(b.name));
    const running = containers.filter((c) => c.status === "running" || c.status === "starting");
    const facts = this.facts;
    const hostCpus = facts?.cpus ?? osCpus().length;
    const hostMem = facts ? facts.memoryBytes / GB : totalmem() / GB;
    this.refreshDisk();
    const disk = this.disk?.usage ?? null;
    const gpu =
      (facts?.runtimes ?? []).includes("nvidia") || (!this.opts.demo && existsSync("/dev/dri"));
    const image = this.enabled
      ? await this.docker.hasImage(this.opts.image).catch(() => false)
      : false;
    const checks: Check[] = [
      this.dockerError || !this.enabled
        ? {
            label: "Docker",
            detail: this.enabled
              ? `Not reachable: ${this.dockerError}`
              : "No runner on this server",
            level: "error",
          }
        : {
            label: `Docker ${facts?.version ?? ""}`.trim(),
            detail: "Socket reachable",
            level: "ok",
          },
      hostKvm
        ? {
            label: "KVM",
            detail: `/dev/kvm present${this.opts.kvmGid != null ? `, group ${this.opts.kvmGid} passed to emulators` : ""}`,
            level: "ok",
          }
        : { label: "KVM", detail: "Not found: emulator plugins are unavailable", level: "off" },
      gpu
        ? { label: "GPU", detail: "Found", level: "ok" }
        : { label: "GPU", detail: "None found: GPU plugins are unavailable", level: "off" },
      image
        ? { label: "Box image", detail: `${this.opts.image} is present`, level: "ok" }
        : {
            label: "Box image",
            detail: `${this.opts.image} is pulled on the first start`,
            level: "warn",
          },
      {
        label: "SSH ports",
        detail: `${this.opts.ssh.from}–${this.opts.ssh.to} on ${this.opts.ssh.bind}`,
        level: "ok",
      },
      {
        label: "RustDesk ports",
        detail: `${this.opts.rustdesk.from}–${this.opts.rustdesk.to} on ${this.opts.rustdesk.bind}`,
        level: "ok",
      },
    ];
    const r1 = (n: number) => Math.round(n * 10) / 10;
    return {
      host: {
        name: this.opts.hostName,
        cpus: hostCpus,
        memoryGb: r1(hostMem),
        cpuUsed: r1(
          (this.opts.demo ? null : this.cpu.busy) ?? running.reduce((n, c) => n + (c.cpu ?? 0), 0),
        ),
        memoryUsedGb: r1(
          (this.opts.demo ? null : memoryUsedGb()) ??
            running.reduce((n, c) => n + (c.memoryGb ?? 0), 0),
        ),
        cpuAllocated: r1(running.reduce((n, c) => n + c.limits.cpus, 0)),
        memoryAllocatedGb: r1(running.reduce((n, c) => n + c.limits.memoryGb, 0)),
        disk: disk
          ? {
              imagesGb: r1(disk.imagesBytes / GB),
              volumesGb: r1(disk.volumesBytes / GB),
              buildCacheGb: r1(disk.buildCacheBytes / GB),
            }
          : null,
      },
      docker: { ok: this.enabled && !this.dockerError, version: facts?.version ?? null },
      checks,
      containers,
      leases: this.leases.list(),
    };
  }

  /** A container of this server, or 404. */
  async ownContainer(name: string): Promise<ContainerState> {
    const c = this.actual.get(name) ?? (await this.docker.inspect(name));
    if (!c || c.labels[LABEL.server] !== this.serverId) throw notFound(`Container "${name}"`);
    return c;
  }

  async *logs(
    name: string,
    opts: { tail: number; follow: boolean; signal?: AbortSignal },
  ): AsyncIterable<string> {
    await this.ownContainer(name);
    yield* this.docker.logs(name, opts);
  }

  async terminal(
    projectId: string,
    shell: "bash" | "herdr" | string[],
    size: { cols: number; rows: number },
  ): Promise<ExecSession> {
    const name = this.opts.names.box(projectId);
    const c = await this.ownContainer(name);
    if (c.status !== "running") throw new HttpError(409, "not_running", "The box is not running");
    return this.docker.exec(name, {
      cmd: Array.isArray(shell) ? shell : shell === "herdr" ? ["herdr"] : ["bash", "-l"],
      user: "dev",
      workdir: "/src",
      env: {
        TERM: "xterm-256color",
        LANG: "C.UTF-8",
        COLORTERM: "truecolor",
        // what is started from here shows as "from a terminal" in the port list
        AGENTBOX_TERMINAL: "web",
      },
      ...size,
    });
  }

  /** Restart asked for from a box: only when the plugin allows it and nobody else holds it. */
  async helperRestart(
    projectId: string,
    helper: string,
    actor: Actor,
    opts: { holder?: string; force?: boolean } = {},
  ): Promise<void> {
    const h = this.helpers.get(projectId, helper);
    const run = this.helpers.runs(projectId).find((r) => r.name === helper);
    if (!run?.plugin.capabilities.agent_control) {
      throw new HttpError(
        403,
        "forbidden",
        `Agents may not restart ${helper}: its plugin doesn't allow it`,
      );
    }
    const lease = this.leases.of(h.container);
    if (lease && !opts.force && lease.holder !== opts.holder) {
      throw new HttpError(409, "leased", `${helper} is leased by ${lease.holder}`);
    }
    await this.restartContainer(h.container, actor);
  }
}
