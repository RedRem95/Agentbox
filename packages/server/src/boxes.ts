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
import {
  type Actor,
  type BoxState,
  type BoxStatus,
  type Check,
  type ContainerInfo,
  type ContainerStatus,
  LOCAL_RUNNER,
  type Monitor,
  type Project,
  parseSetupSteps,
  type SetupStep,
  type VsCodeState,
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

/** What differs between runners: their machine, ports and how their boxes reach the server. */
export interface RunnerOptions {
  /** How people reach the machine (SSH, RustDesk, app ports). */
  hostName: string;
  /** How boxes reach the server (for the box API). */
  serverUrl: string | null;
  /** When the server runs in a container: join each project network as "agentbox". */
  selfContainer: string | null;
  ssh: PortRange;
  /** Host ports for RustDesk's direct access. */
  rustdesk: PortRange;
  /** Host ports for the apps agents build, a few per box. */
  apps: PortRange;
  kvmGid: number | null;
  kvm: boolean;
  gpu: boolean;
}

export interface BoxOptions extends RunnerOptions {
  /** The built-in runner's Docker; null: none (boxes start only on other runners). */
  docker: DockerApi | null;
  names: Names;
  /** The box image, e.g. ghcr.io/redrem95/agentbox-box:0.4.0. */
  image: string;
  /** Image with headless Chromium for screenshots when a box has no browser. */
  previewImage: string;
  intervalMs?: number;
  /** How often boxes that are setting up are looked at (default 3 s). */
  setupIntervalMs?: number;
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

/** One runner as Boxes sees it: its Docker (null while offline) and what it last saw there. */
class Slot {
  actual = new Map<string, ContainerState>();
  stats = new Map<string, Stats>();
  errors = new Map<string, string>();
  progress = new Map<string, string>();
  pending = new Set<string>();
  recreateNext = new Set<string>();
  facts: HostFacts | null = null;
  disk: { at: number; usage: DiskUsage } | null = null;
  diskBusy = false;
  dockerError: string | null = null;
  looked = false;
  joined = new Set<string>();
  running: Promise<void> | null = null;
  again = false;
  draining = false;

  constructor(
    readonly id: string,
    public name: string,
    public docker: DockerApi | null,
    public o: RunnerOptions,
  ) {}

  get local(): boolean {
    return this.id === LOCAL_RUNNER;
  }
}

/** A runner for other services: its Docker and options. */
export interface RunnerHandle {
  id: string;
  name: string;
  docker: DockerApi | null;
  o: RunnerOptions;
}

/**
 * Boxes and helpers: turns what the database says into containers through the runners, and
 * reports what is actually running. The built-in runner ("local") runs in this process; remote
 * runners get the same calls through their connection (RemoteDocker). A project's containers run
 * on the runner its data is on (`location`).
 */
export class Boxes {
  /** Set by the app: agent keys, project secrets, desktop. */
  extras: (p: Project) => BoxExtras = () => ({ env: {}, spec: {}, areas: {} });
  private slots = new Map<string, Slot>();
  /** Projects with a snapshot or restore in progress: their containers stay stopped. */
  private busy = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private setupTimer: ReturnType<typeof setInterval> | null = null;
  private cpu = new CpuSampler();
  /** Called after every sync with the projects whose box just became ready. */
  onStarted: (project: string) => void = () => {};
  /** After every reconcile (helper spaces, tasks). */
  afterSync: () => void = () => {};
  /** A box that was up is gone or stopped. */
  onStopped: (project: string) => void = () => {};
  /** A box that should run went into an error (crashed, out of memory, can't start). */
  onFailed: (project: string, detail: string) => void = () => {};
  /** Projects whose box is in an error now: each failure is reported once. */
  private failing = new Set<string>();
  /** A box went down because it was stopped (not because it is busy): time for a snapshot. */
  onBoxDown: (project: string, runner: string) => void = () => {};
  /**
   * A project without data anywhere is about to start on a runner: true when a restore of its
   * last snapshot was started (it places the project itself when done).
   */
  restoreOnPlace: (project: string, runner: string) => boolean = () => false;
  /** A box's state changed (stopped, starting, running, stopping, error). */
  onStateChange: () => void = () => {};
  private lastStates = new Map<string, BoxState>();
  /** agentboxd's setup steps for a project's box (agents, browser, plugins). */
  setupOf: (project: string) => SetupStep[] = () => [];
  /** The browser VS Code in a running box (from its link). */
  vscodeOf: (project: string) => VsCodeState | null = () => null;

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
    if (opts.docker) {
      this.slots.set(LOCAL_RUNNER, new Slot(LOCAL_RUNNER, opts.hostName, opts.docker, opts));
    }
  }

  /** Whether any runner is known (boxes can start somewhere). */
  get enabled(): boolean {
    return this.slots.size > 0;
  }

  get serverId(): string {
    return this.settings.serverId();
  }

  // ---- runners

  /** Adds or updates a runner; docker null: it is offline. */
  setRunner(
    id: string,
    name: string,
    docker: DockerApi | null,
    o: RunnerOptions,
    draining = false,
  ): void {
    let slot = this.slots.get(id);
    if (!slot) {
      slot = new Slot(id, name, docker, o);
      this.slots.set(id, slot);
    }
    const cameOnline = docker !== null && slot.docker !== docker;
    slot.name = name;
    slot.docker = docker;
    slot.o = o;
    slot.draining = draining;
    if (!docker) {
      slot.dockerError = "The runner is offline";
      slot.facts = null;
      slot.stats.clear();
    }
    if (cameOnline) {
      slot.facts = null;
      slot.joined.clear();
      void this.sync();
    }
  }

  dropRunner(id: string): void {
    this.slots.delete(id);
  }

  runner(id: string): RunnerHandle | null {
    const s = this.slots.get(id);
    return s ? { id: s.id, name: s.name, docker: s.docker, o: s.o } : null;
  }

  runnerIds(): string[] {
    return [...this.slots.keys()];
  }

  /** What a runner has: its facts (once looked at), what runs there. */
  runnerInfo(id: string): {
    facts: HostFacts | null;
    error: string | null;
    memoryAllocatedGb: number;
  } | null {
    const s = this.slots.get(id);
    if (!s) return null;
    let mem = 0;
    const specs = new Map(this.desired(s.id).map((d) => [d.spec.name, d.spec]));
    for (const c of s.actual.values()) {
      if (!ACTIVE.has(c.status)) continue;
      const d = specs.get(c.name);
      if (d) mem += d.memoryBytes / GB;
    }
    return {
      facts: s.facts,
      error: s.docker ? s.dockerError : "offline",
      memoryAllocatedGb: Math.round(mem * 10) / 10,
    };
  }

  /** KVM and a GPU: what at least one runner offers (helper plugins need them somewhere). */
  capabilities(): { kvm: boolean; gpu: boolean } {
    const all = [...this.slots.values()];
    return {
      kvm: all.some((s) => s.o.kvm),
      gpu: all.some((s) => s.o.gpu),
    };
  }

  /** The built-in runner's Docker, or the first runner that is online (image lookups). */
  anyDocker(): DockerApi | null {
    const local = this.slots.get(LOCAL_RUNNER)?.docker;
    if (local) return local;
    return [...this.slots.values()].find((s) => s.docker)?.docker ?? null;
  }

  private row(projectId: string) {
    return this.db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get();
  }

  /** The runner the project's data is on (null: none yet). */
  locationOf(projectId: string): string | null {
    return this.row(projectId)?.location ?? null;
  }

  setLocation(projectId: string, runner: string | null): void {
    this.db
      .update(projectsTable)
      .set({ location: runner })
      .where(eq(projectsTable.id, projectId))
      .run();
  }

  private slotOf(projectId: string): Slot | null {
    const loc = this.locationOf(projectId);
    return loc ? (this.slots.get(loc) ?? null) : null;
  }

  /** The options of the runner a project is on, or of the built-in one (or the defaults). */
  private optsOf(projectId: string): RunnerOptions {
    return (this.slotOf(projectId) ?? this.slots.get(LOCAL_RUNNER))?.o ?? this.opts;
  }

  /** The Docker of the runner a project is on, while it is online. */
  dockerOf(projectId: string): DockerApi | null {
    return this.slotOf(projectId)?.docker ?? null;
  }

  /** How people reach the machine a project runs on. */
  hostOf(projectId: string): string {
    return this.optsOf(projectId).hostName;
  }

  /** What a project needs from a machine, from its helpers' plugins. */
  needs(projectId: string): ("kvm" | "gpu")[] {
    const out = new Set<"kvm" | "gpu">();
    for (const h of this.helpers.runs(projectId)) for (const r of h.plugin.requires) out.add(r);
    return [...out].sort();
  }

  /** Why a project can't go to a runner, or null. */
  unfit(projectId: string, runnerId: string): string | null {
    const s = this.slots.get(runnerId);
    if (!s) return "unknown runner";
    if (!s.docker) return "offline";
    if (s.draining) return "takes no new boxes";
    const needs = this.needs(projectId);
    if (needs.includes("kvm") && !s.o.kvm) return "no KVM";
    if (needs.includes("gpu") && !s.o.gpu) return "no GPU";
    return null;
  }

  /** Where a project without data goes: its pinned runner, or the one with the most free memory. */
  choose(projectId: string): string {
    const pinned = this.row(projectId)?.runner ?? null;
    if (pinned) {
      const why = this.unfit(projectId, pinned);
      if (why) {
        const name = this.slots.get(pinned)?.name ?? pinned;
        throw new HttpError(409, "no_runner", `The project is pinned to ${name}: ${why}`);
      }
      return pinned;
    }
    const free = (s: Slot) =>
      (s.facts ? s.facts.memoryBytes / GB : 0) - (this.runnerInfo(s.id)?.memoryAllocatedGb ?? 0);
    const fits = [...this.slots.values()]
      .filter((s) => this.unfit(projectId, s.id) === null)
      .sort((a, b) => Number(b.local) - Number(a.local) || free(b) - free(a));
    // the built-in runner first while it has room, then the one with the most free memory
    const local = fits.find((s) => s.local);
    const best =
      local && free(local) >= (this.row(projectId)?.boxMemoryGb ?? 0)
        ? local
        : [...fits].sort((a, b) => free(b) - free(a))[0];
    if (!best) {
      if (!this.slots.size) {
        throw new HttpError(409, "no_runner", "This server has no runner, so boxes can't start");
      }
      const why = [...this.slots.values()]
        .map((s) => `${s.name}: ${this.unfit(projectId, s.id)}`)
        .join("; ");
      throw new HttpError(409, "no_runner", `No runner can take this box (${why})`);
    }
    return best.id;
  }

  // ---- busy projects (snapshots, restores)

  setBusy(projectId: string, what: string | null): void {
    if (what) this.busy.set(projectId, what);
    else this.busy.delete(projectId);
  }

  busyWith(projectId: string): string | null {
    return this.busy.get(projectId) ?? null;
  }

  /** Whether the project's box or helpers still run on its runner (as of the last look). */
  projectActive(projectId: string): boolean {
    const s = this.slotOf(projectId);
    if (!s) return false;
    for (const c of s.actual.values()) {
      if (c.labels[LABEL.project] === projectId && ACTIVE.has(c.status)) return true;
    }
    return false;
  }

  /** Removes a project's containers, volumes and network from a runner. */
  async clearProject(projectId: string, runnerId: string): Promise<void> {
    const s = this.slots.get(runnerId);
    if (!s?.docker) throw new HttpError(409, "runner_offline", `${s?.name ?? runnerId} is offline`);
    for (const c of await s.docker.list({ [LABEL.server]: this.serverId })) {
      if (c.labels[LABEL.project] === projectId) await s.docker.remove(c.name);
    }
    await purgeProject(s.docker, this.serverId, projectId, this.opts.names.network(projectId));
    s.actual = new Map([...s.actual].filter(([, c]) => c.labels[LABEL.project] !== projectId));
  }

  // ---- reconcile

  /** Starts the reconcile loop. */
  start(): void {
    if (this.timer) return;
    const every = this.opts.intervalMs ?? 15_000;
    this.timer = setInterval(() => void this.sync(), every);
    this.statsTimer = setInterval(() => void this.refreshStats(), Math.max(5_000, every / 2));
    this.setupTimer = setInterval(
      () => void this.refreshSetup(),
      this.opts.setupIntervalMs ?? 3000,
    );
    this.cpu.sample();
    void this.sync().then(() => this.refreshStats());
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.statsTimer) clearInterval(this.statsTimer);
    if (this.setupTimer) clearInterval(this.setupTimer);
    this.timer = null;
    this.statsTimer = null;
    this.setupTimer = null;
  }

  /** Runs a reconcile on every runner now (or right after the current one). */
  sync(): Promise<void> {
    return Promise.all([...this.slots.values()].map((s) => this.syncSlot(s))).then(() => {
      this.watchFailures();
      this.afterSync();
      this.checkStates();
    });
  }

  private watchFailures(): void {
    const now = new Set<string>();
    for (const r of this.db.select().from(projectsTable).all()) {
      if (r.desiredState !== "running" || !r.location) continue;
      const slot = this.slots.get(r.location);
      if (!slot?.docker || !slot.looked) continue;
      const { state, detail } = this.boxState(r.id);
      if (state !== "error") continue;
      now.add(r.id);
      if (!this.failing.has(r.id)) this.onFailed(r.id, detail ?? "The box stopped");
    }
    this.failing = now;
  }

  private syncSlot(slot: Slot): Promise<void> {
    if (!slot.docker) return Promise.resolve();
    if (slot.running) {
      slot.again = true;
      return slot.running;
    }
    slot.running = (async () => {
      do {
        slot.again = false;
        await this.syncOnce(slot);
      } while (slot.again);
    })().finally(() => {
      slot.running = null;
    });
    return slot.running;
  }

  private boxes(slot: Slot, filter: (c: ContainerState) => boolean): Set<string> {
    return new Set(
      [...slot.actual.values()]
        .filter((c) => c.labels[LABEL.kind] === "box" && filter(c))
        .map((c) => c.labels[LABEL.project] as string),
    );
  }

  private async syncOnce(slot: Slot): Promise<void> {
    const docker = slot.docker;
    if (!docker) return;
    const isReady = (c: ContainerState) => c.status === "running" && c.health !== "starting";
    const wasReady = this.boxes(slot, isReady);
    const wasActive = this.boxes(slot, (c) => ACTIVE.has(c.status));
    try {
      slot.facts ??= await docker.facts();
      const desired = this.desired(slot.id);
      const recreate = new Set(slot.recreateNext);
      slot.recreateNext.clear();
      for (const d of desired) if (recreate.has(d.spec.name)) d.recreate = true;
      const result = await reconcile(docker, this.serverId, desired, (name, what) => {
        if (what) slot.progress.set(name, what);
        else slot.progress.delete(name);
      });
      slot.errors.clear();
      for (const e of result.errors) slot.errors.set(e.container, e.message);
      slot.pending = new Set(result.pending);
      for (const a of result.actions) {
        console.log(`agentbox: ${slot.local ? "" : `${slot.name}: `}${a}`);
      }
      // Joining a network makes Docker briefly re-plumb this container's published port, which
      // would cut the request that is waiting for this sync. So it happens a moment later.
      if (slot.o.selfContainer) setTimeout(() => void this.joinProjectNetworks(slot), 1500);
      slot.actual = new Map(
        (await docker.list({ [LABEL.server]: this.serverId })).map((c) => [c.name, c]),
      );
      slot.dockerError = null;
      slot.looked = true;
    } catch (e) {
      if (slot.docker !== docker) return;
      slot.dockerError = (e as Error).message;
    }
    const ready = this.boxes(slot, isReady);
    for (const p of ready) if (!wasReady.has(p)) this.onStarted(p);
    for (const p of wasReady) if (!ready.has(p)) this.onStopped(p);
    const active = this.boxes(slot, (c) => ACTIVE.has(c.status));
    for (const p of wasActive) {
      if (active.has(p) || this.busy.has(p)) continue;
      const row = this.row(p);
      if (row?.desiredState === "stopped" && row.location === slot.id) this.onBoxDown(p, slot.id);
    }
  }

  /** The server joins each running project's network as "agentbox", for the box API. */
  private async joinProjectNetworks(slot: Slot): Promise<void> {
    const self = slot.o.selfContainer;
    if (!self || !slot.docker) return;
    for (const p of this.runningProjects(slot.id)) {
      const net = this.opts.names.network(p);
      if (slot.joined.has(net)) continue;
      try {
        await slot.docker.connect(net, self, ["agentbox"]);
        slot.joined.add(net);
      } catch {
        // Not fatal: the box can't reach the box API until the next try.
      }
    }
  }

  /** Tells onStateChange when any box's state differs from the last look. */
  private checkStates(): void {
    const now = new Map<string, BoxState>();
    for (const r of this.db.select({ id: projectsTable.id }).from(projectsTable).all()) {
      now.set(r.id, this.boxState(r.id).state);
    }
    const changed =
      now.size !== this.lastStates.size ||
      [...now].some(([id, state]) => this.lastStates.get(id) !== state);
    this.lastStates = now;
    if (changed) this.onStateChange();
  }

  /**
   * Boxes still setting up print their progress in their health check: look at them more often
   * than the reconcile loop does, so the web UI can follow step by step.
   */
  async refreshSetup(): Promise<void> {
    await Promise.all(
      [...this.slots.values()].map(async (slot) => {
        const docker = slot.docker;
        if (!docker) return;
        const starting = [...slot.actual.values()].filter(
          (c) =>
            c.labels[LABEL.kind] === "box" && c.status === "running" && c.health === "starting",
        );
        for (const c of starting) {
          try {
            const now = await docker.inspect(c.name);
            if (now && slot.actual.get(c.name)?.id === now.id) slot.actual.set(c.name, now);
          } catch {
            // the next reconcile looks again
          }
        }
      }),
    );
    this.checkStates();
  }

  private async refreshStats(): Promise<void> {
    this.cpu.sample();
    for (const slot of this.slots.values()) {
      const docker = slot.docker;
      if (!docker) continue;
      this.refreshDisk(slot);
      const running = [...slot.actual.values()].filter((c) => c.status === "running");
      const next = new Map<string, Stats>();
      await Promise.all(
        running.map(async (c) => {
          try {
            const st = await docker.stats(c.name);
            if (st) next.set(c.name, st);
          } catch {
            // gone in the meantime
          }
        }),
      );
      slot.stats = next;
    }
  }

  /** Projects whose box should run (on one runner, or anywhere). */
  private runningProjects(runner?: string): string[] {
    return this.db
      .select({ id: projectsTable.id, location: projectsTable.location })
      .from(projectsTable)
      .where(eq(projectsTable.desiredState, "running"))
      .all()
      .filter((r) => runner === undefined || r.location === runner)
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

  /** The box spec plus the helper specs of one project (for the runner it is on). */
  projectSpecs(projectId: string): {
    box: ContainerSpec;
    helpers: { run: HelperRun; spec: ContainerSpec }[];
  } {
    const p = this.projects.get(projectId);
    const { names } = this.opts;
    const o = this.optsOf(projectId);
    const runs = this.helpers.runs(projectId);
    const sshKeys = this.settings.get<string>("sshKeys") ?? "";
    const info = runs.map((h) => helperForBox(h, projectId, o.kvmGid));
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
      ? this.allocatePort(projectId, "rustdeskPort", o.rustdesk)
      : null;
    const row = this.row(projectId);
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
        ...(o.serverUrl
          ? { AGENTBOX_SERVER_URL: o.serverUrl, AGENTBOX_TOKEN: this.boxToken(p.id) }
          : {}),
      },
      ssh: row?.sshPort ? { port: row.sshPort, bind: o.ssh.bind } : null,
      ports: [
        ...(rdPort
          ? [{ container: RUSTDESK_DIRECT_PORT, host: rdPort, hostIp: o.rustdesk.bind }]
          : []),
        ...appPorts.map((port) => ({ container: port, host: port, hostIp: o.apps.bind })),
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
          kvmGid: o.kvmGid,
          networks: [names.network(projectId)],
        }),
      }));
    return { box, helpers };
  }

  /** What should exist on one runner (default: the built-in one). */
  desired(runner = LOCAL_RUNNER): DesiredContainer[] {
    const slot = this.slots.get(runner);
    const out: DesiredContainer[] = [];
    const rows = this.db
      .select()
      .from(projectsTable)
      .all()
      .filter((r) => r.location === runner);
    const here = new Set(rows.map((r) => r.id));
    const runningProjects = new Set(
      rows.filter((r) => r.desiredState === "running" && !this.busy.has(r.id)).map((r) => r.id),
    );
    for (const r of rows) {
      const run = runningProjects.has(r.id);
      const { box, helpers } = this.projectSpecs(r.id);
      for (const h of helpers) {
        const leased = this.leases.of(h.spec.name) !== null;
        out.push({
          spec: h.spec,
          run,
          applyChanges: !leased && !(slot && this.boxActive(slot, r.id)),
        });
      }
      out.push({ spec: box, run });
    }
    // Shared helpers: one per runner, running while a project here uses it, in their networks.
    for (const [name, all] of this.helpers.sharedUsers()) {
      const users = all.filter((u) => here.has(u));
      const first = users[0];
      if (!first) continue;
      const run = this.helpers.runs(first).find((h) => h.name === name && h.shared);
      if (!run) continue;
      const active = users.filter((u) => runningProjects.has(u));
      const spec = helperSpec(this.opts.names, this.serverId, first, run, {
        kvmGid: (slot?.o ?? this.opts).kvmGid,
        networks: (active.length ? active : users).map((u) => this.opts.names.network(u)),
      });
      out.push({ spec, run: active.length > 0, dynamicNetworks: true });
    }
    return out;
  }

  private boxActive(slot: Slot, project: string): boolean {
    const c = slot.actual.get(this.opts.names.box(project));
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
    const row = this.row(projectId);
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

  /** Finds one of this server's containers: on a given runner, or the first that has it. */
  private find(name: string, runner?: string | null): { slot: Slot; c: ContainerState } | null {
    for (const slot of this.slots.values()) {
      if (runner && slot.id !== runner) continue;
      const c = slot.actual.get(name);
      if (c) return { slot, c };
    }
    return null;
  }

  /** The slot of a container: the project's runner for project containers. */
  private slotForContainer(name: string, project?: string | null): Slot | null {
    if (project) return this.slotOf(project);
    return this.find(name)?.slot ?? null;
  }

  /** Whether one of this server's containers runs (as of the last reconcile). */
  containerRunning(name: string, project?: string | null): boolean {
    const slot = this.slotForContainer(name, project);
    return slot?.actual.get(name)?.status === "running";
  }

  /** Whether the container exists at all (running or not); true until Docker was asked once. */
  containerExists(name: string, project?: string | null): boolean {
    const slot = this.slotForContainer(name, project);
    if (!slot) return false;
    return !slot.looked || slot.actual.has(name);
  }

  /** The Docker a container is reached through (helper spaces). */
  dockerFor(name: string, project?: string | null): DockerApi | null {
    return this.slotForContainer(name, project)?.docker ?? null;
  }

  /** Projects whose box should run. */
  runningProjectIds(): string[] {
    return this.runningProjects();
  }

  appRange(): PortRange {
    return (this.slots.get(LOCAL_RUNNER)?.o ?? this.opts).apps;
  }

  defaultAppPortCount(): number {
    return this.settings.get<{ count: number }>("appPorts")?.count ?? DEFAULT_APP_PORTS;
  }

  /** How many app ports a project's box gets. */
  appPortCount(projectId: string): { count: number; isDefault: boolean } {
    const row = this.row(projectId);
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
    const row = this.row(projectId);
    if (!row) return [];
    const { from, to } = this.optsOf(projectId).apps;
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
    const c = this.slotOf(projectId)?.actual.get(this.opts.names.box(projectId));
    const raw = c?.labels[APP_PORTS_LABEL];
    if (!c || raw === undefined) return this.appPorts(projectId, false);
    return raw ? raw.split(",").map(Number) : [];
  }

  private requireDocker(projectId: string): DockerApi {
    const slot = this.slotOf(projectId);
    if (!slot) {
      throw new HttpError(409, "no_runner", "The box isn't on a runner yet: start it first");
    }
    if (!slot.docker) throw new HttpError(409, "runner_offline", `${slot.name} is offline`);
    return slot.docker;
  }

  /**
   * Starts headless Chromium in the box's network (it sees the box's localhost) with its debugging
   * port on cdpPort, for a screenshot when the box has no browser of its own. Returns a function
   * that removes it again.
   */
  async previewBrowser(projectId: string, cdpPort: number): Promise<() => Promise<void>> {
    const docker = this.requireDocker(projectId);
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
    return (this.slots.get(LOCAL_RUNNER)?.o ?? this.opts).rustdesk;
  }

  /** The host port for RustDesk's direct access, while it is on for the project. */
  rustdeskPort(projectId: string): number | null {
    if (!this.extras(this.projects.get(projectId)).rustdeskDirect) return null;
    return this.allocatePort(projectId, "rustdeskPort", this.optsOf(projectId).rustdesk);
  }

  async setDesired(
    projectId: string,
    desired: "running" | "stopped",
    actor: Actor,
  ): Promise<BoxStatus> {
    this.projects.get(projectId);
    if (!this.enabled) {
      throw new HttpError(409, "no_runner", "This server has no runner, so boxes can't start");
    }
    let restoring = false;
    if (desired === "running") {
      if (!this.locationOf(projectId)) {
        const target = this.choose(projectId);
        restoring = this.restoreOnPlace(projectId, target);
        if (!restoring) this.setLocation(projectId, target);
      }
      const o = this.optsOf(projectId);
      this.allocatePort(projectId, "sshPort", o.ssh);
      this.appPorts(projectId, true);
    }
    this.db
      .update(projectsTable)
      .set({ desiredState: desired })
      .where(eq(projectsTable.id, projectId))
      .run();
    record(this.db, actor, desired === "running" ? "box.start" : "box.stop", projectId);
    if (!restoring) await this.settle();
    return this.status(projectId);
  }

  /** Waits for the reconcile a moment; pulling images can take minutes, the status shows it. */
  private async settle(ms = 3000): Promise<void> {
    await Promise.race([this.sync(), Bun.sleep(ms)]);
  }

  /** Recreates the box and its changed helpers: volumes stay, sessions resume by name. */
  async recreate(projectId: string, actor: Actor): Promise<BoxStatus> {
    this.projects.get(projectId);
    this.requireDocker(projectId);
    const slot = this.slotOf(projectId) as Slot;
    const { box, helpers } = this.projectSpecs(projectId);
    slot.recreateNext.add(box.name);
    for (const h of helpers) if (slot.pending.has(h.spec.name)) slot.recreateNext.add(h.spec.name);
    record(this.db, actor, "box.recreate", projectId);
    await this.settle();
    return this.status(projectId);
  }

  /** Restarts one of this server's containers. */
  async restartContainer(name: string, actor: Actor, runner?: string | null): Promise<void> {
    const { slot, c } = await this.ownContainer(name, runner);
    if (!slot.docker) throw new HttpError(409, "runner_offline", `${slot.name} is offline`);
    await slot.docker.restart(name);
    record(this.db, actor, "container.restart", c.labels[LABEL.project] ?? null, {
      container: name,
      ...(slot.local ? {} : { runner: slot.name }),
    });
    await this.sync();
  }

  /** After a project was deleted: its containers, volumes, network and secrets go too. */
  async purge(projectId: string): Promise<void> {
    this.vault.dropScope(`box:${projectId}`);
    for (const slot of this.slots.values()) {
      for (const c of slot.actual.values()) {
        if (c.labels[LABEL.project] === projectId) this.vault.dropScope(`helper:${c.name}`);
      }
    }
    await this.sync();
    for (const slot of this.slots.values()) {
      if (!slot.docker) continue;
      await purgeProject(slot.docker, this.serverId, projectId, this.opts.names.network(projectId));
    }
  }

  // ---- status

  private containerInfo(
    slot: Slot | null,
    c: ContainerState | undefined,
    spec: ContainerSpec,
    projects: string[],
    agentControl: boolean,
  ): ContainerInfo {
    const kind = (spec.labels[LABEL.kind] ?? "box") as ContainerInfo["kind"];
    const st = slot?.stats.get(spec.name);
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
      error: slot?.errors.get(spec.name) ?? c?.error ?? null,
      cpu: st && c?.status === "running" ? Math.round(st.cpu * 100) / 100 : null,
      memoryGb:
        st && c?.status === "running" ? Math.round((st.memoryBytes / GB) * 100) / 100 : null,
      limits: { cpus: spec.cpus, memoryGb: Math.round((spec.memoryBytes / GB) * 1000) / 1000 },
      pending: slot?.pending.has(spec.name) ?? false,
      agentControl,
      lease: kind === "box" ? null : this.leases.of(spec.name),
      runner: slot?.id ?? LOCAL_RUNNER,
    };
  }

  private boxState(projectId: string): { state: BoxState; detail: string | null } {
    const row = this.row(projectId);
    const slot = this.slotOf(projectId);
    const name = this.opts.names.box(projectId);
    const c = slot?.actual.get(name);
    const busy = this.busy.get(projectId);
    if (row?.desiredState !== "running") {
      if (busy) return { state: "stopping", detail: busy };
      return c && ACTIVE.has(c.status)
        ? { state: "stopping", detail: null }
        : { state: "stopped", detail: null };
    }
    if (busy) return { state: "starting", detail: busy };
    if (!slot) {
      return row.location
        ? { state: "error", detail: "The runner it was on is gone: move it to another one" }
        : { state: "starting", detail: "Choosing a runner" };
    }
    if (!slot.docker) {
      return { state: "error", detail: `${slot.name} is offline` };
    }
    if (slot.dockerError)
      return { state: "error", detail: `Docker is not reachable: ${slot.dockerError}` };
    const err = slot.errors.get(name);
    if (err && !(c && ACTIVE.has(c.status))) return { state: "error", detail: err };
    const progress = [name, ...this.helpers.list(projectId).map((h) => h.container)]
      .map((n) => slot.progress.get(n))
      .find(Boolean);
    if (progress) return { state: "starting", detail: progress };
    if (!c) return { state: "starting", detail: "Preparing the box" };
    if (c.status === "running") {
      if (c.health === "starting") {
        const steps = parseSetupSteps(c.healthOutput);
        const i = steps.findIndex((s) => s.state === "running");
        return {
          state: "starting",
          detail:
            i >= 0
              ? `${steps[i]?.label} (${i + 1} of ${steps.length})`
              : // older box images print no steps
                c.healthOutput?.includes('"steps"')
                ? "Starting"
                : "Installing toolchains and cloning repositories",
        };
      }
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

  /** The box's own setup steps and agentboxd's, while there is something to show. */
  setup(projectId: string): SetupStep[] {
    const { state } = this.boxState(projectId);
    if (state !== "starting" && state !== "running") return [];
    const steps = [...this.boxSteps(projectId), ...this.setupOf(projectId)];
    return steps.every((s) => s.state === "done") ? [] : steps;
  }

  private boxSteps(projectId: string): SetupStep[] {
    const c = this.slotOf(projectId)?.actual.get(this.opts.names.box(projectId));
    return c?.status === "running" ? parseSetupSteps(c.healthOutput) : [];
  }

  status(projectId: string): BoxStatus {
    this.projects.get(projectId);
    const row = this.row(projectId);
    const { state, detail } = this.boxState(projectId);
    const slot = this.slotOf(projectId);
    const { box, helpers } = this.projectSpecs(projectId);
    const containers: ContainerInfo[] = [];
    containers.push(this.containerInfo(slot, slot?.actual.get(box.name), box, [projectId], false));
    for (const h of helpers) {
      containers.push(
        this.containerInfo(
          slot,
          slot?.actual.get(h.spec.name),
          h.spec,
          [projectId],
          h.run.plugin.capabilities.agent_control,
        ),
      );
    }
    const sharedUsers = this.helpers.sharedUsers();
    for (const run of this.helpers.runs(projectId).filter((h) => h.shared)) {
      const here = new Set(
        this.db
          .select({ id: projectsTable.id })
          .from(projectsTable)
          .where(eq(projectsTable.location, slot?.id ?? ""))
          .all()
          .map((r) => r.id),
      );
      const users = (sharedUsers.get(run.name) ?? [projectId]).filter(
        (u) => u === projectId || here.has(u),
      );
      const spec = helperSpec(this.opts.names, this.serverId, projectId, run, {
        kvmGid: this.optsOf(projectId).kvmGid,
        networks: [],
      });
      containers.push(
        this.containerInfo(
          slot,
          slot?.actual.get(spec.name),
          spec,
          users,
          run.plugin.capabilities.agent_control,
        ),
      );
    }
    // Which areas changed since the box was created.
    const pending: string[] = [];
    const cur = slot?.actual.get(box.name);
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
      runner: slot ? { id: slot.id, name: slot.name } : null,
      host: slot && !slot.local ? slot.o.hostName : null,
      setup: this.setup(projectId),
      vscode: state === "running" ? this.vscodeOf(projectId) : null,
      containers,
    };
  }

  // ---- monitor, logs, terminal

  /** Docker's disk use, refreshed in the background (`system df` can take seconds). */
  private refreshDisk(slot: Slot): void {
    const docker = slot.docker;
    if (!docker || (slot.disk && Date.now() - slot.disk.at < 120_000) || slot.diskBusy) return;
    slot.diskBusy = true;
    docker
      .diskUsage()
      .then((usage) => {
        slot.disk = { at: Date.now(), usage };
      })
      .catch(() => {})
      .finally(() => {
        slot.diskBusy = false;
      });
  }

  /** Host, Docker and checks of one runner (default: the built-in one), containers of all. */
  async monitor(hostKvm: boolean, runnerId?: string): Promise<Monitor> {
    const users = this.helpers.sharedUsers();
    const containers: ContainerInfo[] = [];
    for (const slot of this.slots.values()) {
      const byName = new Map(this.desired(slot.id).map((d) => [d.spec.name, d.spec]));
      for (const c of slot.actual.values()) {
        const spec = byName.get(c.name);
        if (!spec) continue;
        const kind = spec.labels[LABEL.kind];
        const projects =
          kind === "shared-helper"
            ? (users.get(spec.labels[LABEL.helper] ?? "") ?? []).filter(
                (u) => this.locationOf(u) === slot.id,
              )
            : [spec.labels[LABEL.project] ?? ""];
        const plugin = spec.labels[LABEL.plugin]?.split("@")[0];
        const agentControl = plugin
          ? (this.helpers.runs(projects[0] ?? "").find((h) => h.plugin.name === plugin)?.plugin
              .capabilities.agent_control ?? false)
          : false;
        containers.push(this.containerInfo(slot, c, spec, projects, agentControl));
      }
    }
    containers.sort((a, b) => a.name.localeCompare(b.name) || a.runner.localeCompare(b.runner));
    const slot =
      (runnerId ? this.slots.get(runnerId) : undefined) ??
      this.slots.get(LOCAL_RUNNER) ??
      [...this.slots.values()][0] ??
      null;
    const o = slot?.o ?? this.opts;
    const mine = containers.filter((c) => c.runner === (slot?.id ?? LOCAL_RUNNER));
    const running = mine.filter((c) => c.status === "running" || c.status === "starting");
    const facts = slot?.facts ?? null;
    const own = !slot || slot.local;
    const hostCpus = facts?.cpus ?? (own ? osCpus().length : 0);
    const hostMem = facts ? facts.memoryBytes / GB : own ? totalmem() / GB : 0;
    if (slot) this.refreshDisk(slot);
    const disk = slot?.disk?.usage ?? null;
    const gpu =
      (facts?.runtimes ?? []).includes("nvidia") ||
      (own ? !this.opts.demo && existsSync("/dev/dri") : o.gpu);
    const kvm = own ? hostKvm : o.kvm;
    const docker = slot?.docker ?? null;
    const image = docker ? await docker.hasImage(this.opts.image).catch(() => false) : false;
    const offline = slot && !docker;
    const checks: Check[] = [
      !slot || offline || slot.dockerError
        ? {
            label: "Docker",
            detail: !slot
              ? "No runner on this server"
              : offline
                ? `${slot.name} is offline`
                : `Not reachable: ${slot.dockerError}`,
            level: "error",
          }
        : {
            label: `Docker ${facts?.version ?? ""}`.trim(),
            detail: slot.local ? "Socket reachable" : "Reachable through the runner",
            level: "ok",
          },
      kvm
        ? {
            label: "KVM",
            detail: `/dev/kvm present${o.kvmGid != null ? `, group ${o.kvmGid} passed to emulators` : ""}`,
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
        detail: `${o.ssh.from}–${o.ssh.to} on ${o.ssh.bind}`,
        level: "ok",
      },
      {
        label: "RustDesk ports",
        detail: `${o.rustdesk.from}–${o.rustdesk.to} on ${o.rustdesk.bind}`,
        level: "ok",
      },
    ];
    const r1 = (n: number) => Math.round(n * 10) / 10;
    const sum = (k: "cpu" | "memoryGb") => running.reduce((n, c) => n + (c[k] ?? 0), 0);
    return {
      host: {
        name: o.hostName,
        cpus: hostCpus,
        memoryGb: r1(hostMem),
        cpuUsed: r1((own && !this.opts.demo ? this.cpu.busy : null) ?? sum("cpu")),
        memoryUsedGb: r1((own && !this.opts.demo ? memoryUsedGb() : null) ?? sum("memoryGb")),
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
      docker: {
        ok: Boolean(docker) && !slot?.dockerError,
        version: facts?.version ?? null,
      },
      runner: { id: slot?.id ?? LOCAL_RUNNER, name: slot?.name ?? o.hostName },
      runners: [...this.slots.values()].map((s) => ({
        id: s.id,
        name: s.name,
        online: s.docker !== null,
      })),
      checks,
      containers,
      leases: this.leases.list(),
    };
  }

  /** A container of this server (on a given runner, or the first that has it), or 404. */
  async ownContainer(
    name: string,
    runner?: string | null,
  ): Promise<{ slot: Slot; c: ContainerState }> {
    const known = this.find(name, runner);
    if (known) return known;
    for (const slot of this.slots.values()) {
      if (runner && slot.id !== runner) continue;
      const c = await slot.docker?.inspect(name).catch(() => null);
      if (c && c.labels[LABEL.server] === this.serverId) return { slot, c };
    }
    throw notFound(`Container "${name}"`);
  }

  async *logs(
    name: string,
    opts: { tail: number; follow: boolean; signal?: AbortSignal; runner?: string | null },
  ): AsyncIterable<string> {
    const { slot } = await this.ownContainer(name, opts.runner);
    if (!slot.docker) throw new HttpError(409, "runner_offline", `${slot.name} is offline`);
    yield* slot.docker.logs(name, opts);
  }

  async terminal(
    projectId: string,
    shell: "bash" | "herdr" | string[],
    size: { cols: number; rows: number },
  ): Promise<ExecSession> {
    const docker = this.requireDocker(projectId);
    const name = this.opts.names.box(projectId);
    const c = this.slotOf(projectId)?.actual.get(name) ?? (await docker.inspect(name));
    if (c?.status !== "running") {
      throw new HttpError(409, "not_running", "The box is not running");
    }
    return docker.exec(name, {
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
    await this.restartContainer(h.container, actor, this.locationOf(projectId));
  }
}
