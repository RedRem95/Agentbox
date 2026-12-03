import { timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { type ContainerSpec, GB, LABEL, type Names } from "@agentbox/runner";
import {
  type Actor,
  DEFAULT_SNAPSHOT_SETTINGS,
  type MoveState,
  type Placement,
  type Snapshot,
  type SnapshotSettings,
} from "@agentbox/shared";
import { and, desc, eq } from "drizzle-orm";
import { record, SYSTEM } from "./audit.ts";
import type { Boxes } from "./boxes.ts";
import type { Db } from "./db/index.ts";
import { projects as projectsTable, snapshots as snapshotsTable } from "./db/schema.ts";
import { HttpError, notFound } from "./errors.ts";
import type { Helpers } from "./helpers.ts";
import type { Runners } from "./runners.ts";
import type { Spaces } from "./spaces.ts";
import type { Settings, Vault } from "./vault.ts";

export const RESTIC_IMAGE = "restic/restic:0.18.0";

type Row = typeof snapshotsTable.$inferSelect;

/** A volume in a snapshot: its path under /data in the job container and its name. */
interface Part {
  part: string;
  volume: string;
}

const dateOf = (iso: string) => iso.slice(0, 16).replace("T", " ");

/**
 * Snapshots of projects with restic: the box's home (agent sessions, logins), /src (unpushed
 * work), its SSH host keys and the data of helpers whose plugin says `sync: true`. A short-lived
 * container on the project's runner runs restic against a repository per project that the server
 * keeps (`restic`'s REST protocol under /api/v1/snapshots/repo). Snapshots are taken when a box
 * stops, before a move and on request; restoring one is how a project moves to another runner.
 */
export class Snapshots {
  private moves = new Map<string, MoveState>();
  private errors = new Map<string, string>();
  /** For tests: a waiter that resolves when the background job for a project is done. */
  readonly jobs = new Map<string, Promise<void>>();

  constructor(
    private db: Db,
    private settings: Settings,
    private vault: Vault,
    private boxes: Boxes,
    private helpers: Helpers,
    private names: Names,
    private runners: Runners,
    private spaces: Spaces,
    /** Where the repositories live: <dir>/<project>. */
    readonly dir: string,
    readonly image = RESTIC_IMAGE,
  ) {
    boxes.onBoxDown = (project, runner) => this.onBoxDown(project, runner);
    boxes.restoreOnPlace = (project, runner) => this.placeFromSnapshot(project, runner);
  }

  config(): SnapshotSettings {
    return { ...DEFAULT_SNAPSHOT_SETTINGS, ...this.settings.get<SnapshotSettings>("snapshots") };
  }

  setConfig(c: SnapshotSettings, actor: Actor): SnapshotSettings {
    this.settings.set("snapshots", c);
    record(this.db, actor, "settings.snapshots", null, c);
    return this.config();
  }

  private project(id: string) {
    const r = this.db.select().from(projectsTable).where(eq(projectsTable.id, id)).get();
    if (!r) throw notFound(`Project "${id}"`);
    return r;
  }

  private toApi(r: Row): Snapshot {
    return {
      id: r.id,
      project: r.projectId,
      at: r.at,
      runner: this.boxes.runner(r.runner)?.name ?? r.runner,
      reason: r.reason,
      bytes: r.bytes,
      addedBytes: r.addedBytes,
      parts: r.parts,
    };
  }

  list(project: string): Snapshot[] {
    this.project(project);
    return this.rows(project).map((r) => this.toApi(r));
  }

  private rows(project: string): Row[] {
    return this.db
      .select()
      .from(snapshotsTable)
      .where(eq(snapshotsTable.projectId, project))
      .orderBy(desc(snapshotsTable.id))
      .all();
  }

  latest(project: string): Row | null {
    return this.rows(project)[0] ?? null;
  }

  // ---- the repository (restic's REST protocol)

  private repoToken(project: string): string {
    return this.vault.getOrCreate(`snapshot:${project}`, "token");
  }

  private repoPassword(project: string): string {
    return this.vault.getOrCreate(`snapshot:${project}`, "password");
  }

  /** Basic auth from a job container: user "restic", the project's repository token. */
  authorized(project: string, header: string | undefined): boolean {
    const m = header?.match(/^Basic\s+(.+)$/i);
    if (!m?.[1]) return false;
    const [user, pass] = Buffer.from(m[1], "base64").toString().split(":");
    const stored = this.vault.get(`snapshot:${project}`, "token");
    if (user !== "restic" || !pass || !stored) return false;
    const a = Buffer.from(pass);
    const b = Buffer.from(stored);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  repoDir(project: string): string {
    return join(this.dir, project);
  }

  /** Waits for the project's snapshot, restore or move to end. */
  async idle(project: string): Promise<void> {
    await this.jobs.get(project);
  }

  /** Removes a deleted project's snapshots and repository. */
  drop(project: string): void {
    this.db.delete(snapshotsTable).where(eq(snapshotsTable.projectId, project)).run();
    this.vault.dropScope(`snapshot:${project}`);
    rmSync(this.repoDir(project), { recursive: true, force: true });
  }

  /** The repository's size on disk. */
  repoBytes(project: string): number {
    const walk = (d: string): number => {
      if (!existsSync(d)) return 0;
      let n = 0;
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        n += e.isDirectory() ? walk(p) : statSync(p).size;
      }
      return n;
    };
    return walk(this.repoDir(project));
  }

  // ---- jobs

  private parts(project: string): Part[] {
    const n = this.names;
    const out: Part[] = [
      { part: "home", volume: n.boxVolume(project, "home") },
      { part: "src", volume: n.boxVolume(project, "src") },
      { part: "sshd", volume: n.boxVolume(project, "sshd") },
    ];
    for (const h of this.helpers.runs(project)) {
      if (h.shared || !h.plugin.capabilities.sync) continue;
      const container = n.helper(project, h.name);
      for (const key of Object.keys(h.plugin.volumes)) {
        out.push({ part: `helpers/${h.name}/${key}`, volume: n.helperVolume(container, key) });
      }
    }
    return out;
  }

  private partsOf(project: string, names: string[]): Part[] {
    const n = this.names;
    return names.map((part) => {
      const m = part.match(/^helpers\/([a-z0-9-]+)\/([a-z0-9-]+)$/);
      if (m) {
        return { part, volume: n.helperVolume(n.helper(project, m[1] as string), m[2] as string) };
      }
      return { part, volume: n.boxVolume(project, part as "home" | "src" | "sshd") };
    });
  }

  /** A restic job on the project's runner: in its network, so it reaches the server. */
  private async job(
    project: string,
    runnerId: string,
    script: string,
    parts: Part[],
    opts: { readOnly: boolean; env?: Record<string, string> },
  ): Promise<string> {
    const r = this.boxes.runner(runnerId);
    if (!r) throw new HttpError(409, "no_runner", `Unknown runner ${runnerId}`);
    const docker = r.docker;
    if (!docker) throw new HttpError(409, "runner_offline", `${r.name} is offline`);
    if (!r.o.serverUrl) {
      throw new HttpError(409, "no_server_url", `Boxes on ${r.name} can't reach the server`);
    }
    const serverId = this.settings.serverId();
    const network = this.names.network(project);
    await docker.ensureNetwork(network, { [LABEL.server]: serverId });
    if (r.o.selfContainer) {
      await docker.connect(network, r.o.selfContainer, ["agentbox"]).catch(() => {});
    }
    for (const p of parts) {
      await docker.ensureVolume(p.volume, {
        [LABEL.server]: serverId,
        [LABEL.project]: project,
      });
    }
    if (!(await docker.hasImage(this.image))) await docker.pull(this.image);
    const url = new URL(`${r.o.serverUrl.replace(/\/+$/, "")}/api/v1/snapshots/repo/${project}/`);
    url.username = "restic";
    url.password = this.repoToken(project);
    const spec: ContainerSpec = {
      name: `${this.names.prefix}-job-${project}-${Date.now().toString(36)}`,
      image: this.image,
      hostname: "snapshot",
      env: {
        RESTIC_REPOSITORY: `rest:${url.toString()}`,
        RESTIC_PASSWORD: this.repoPassword(project),
        RESTIC_CACHE_DIR: "/tmp/restic-cache",
        ...opts.env,
      },
      labels: { [LABEL.server]: serverId, [LABEL.kind]: "job", [LABEL.project]: project },
      entrypoint: ["/bin/sh", "-c"],
      cmd: [`set -e\n${script}`],
      mounts: parts.map((p) => ({
        source: p.volume,
        target: `/data/${p.part}`,
        readOnly: opts.readOnly,
      })),
      networks: [{ name: network, aliases: [] }],
      cpus: 1,
      memoryBytes: 2 * GB,
      devices: [],
      groupAdd: [],
      ports: [],
      extraHosts: ["host.docker.internal:host-gateway"],
      restart: "no",
    };
    const res = await docker.runOnce(spec, 6 * 3600_000);
    if (res.code !== 0) {
      const tail = res.output.trim().split("\n").slice(-3).join(" ").slice(0, 400);
      throw new HttpError(500, "restic_failed", `restic failed (exit ${res.code}): ${tail}`);
    }
    return res.output;
  }

  /** Runs one job per project at a time; others are refused while it runs. */
  private exclusive<T>(project: string, what: string, fn: () => Promise<T>): Promise<T> {
    if (this.boxes.busyWith(project)) {
      throw new HttpError(409, "busy", `The project is busy: ${this.boxes.busyWith(project)}`);
    }
    this.boxes.setBusy(project, what);
    this.errors.delete(project);
    const run = fn().finally(() => {
      this.boxes.setBusy(project, null);
    });
    this.jobs.set(
      project,
      run.then(
        () => {},
        () => {},
      ),
    );
    return run;
  }

  /** Takes a snapshot of a stopped project on the runner its data is on. */
  async snapshot(project: string, reason: Row["reason"], actor: Actor): Promise<Snapshot> {
    const row = this.project(project);
    if (!row.snapshots) {
      throw new HttpError(409, "snapshots_off", "Snapshots are off for this project");
    }
    const runner = row.location;
    if (!runner) throw new HttpError(409, "no_data", "The project has no data yet");
    if (row.desiredState === "running" || this.boxes.projectActive(project)) {
      throw new HttpError(409, "running", "Stop the box first: snapshots are taken while it rests");
    }
    return this.exclusive(project, "Taking a snapshot", async () => {
      const parts = this.parts(project);
      const out = await this.job(
        project,
        runner,
        [
          "restic cat config >/dev/null 2>&1 || restic init >/dev/null",
          `restic backup --json --quiet --host "$P" --tag "$REASON" ${parts.map((p) => `/data/${p.part}`).join(" ")}`,
          'restic forget --quiet --host "$P" --keep-last "$KEEP" --prune >/dev/null',
        ].join("\n"),
        parts,
        {
          readOnly: true,
          env: { P: project, REASON: reason, KEEP: String(this.config().keep) },
        },
      );
      const summary = out
        .split("\n")
        .map((l) => {
          try {
            return JSON.parse(l) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .find((j) => j?.message_type === "summary");
      if (!summary || typeof summary.snapshot_id !== "string") {
        throw new HttpError(500, "restic_failed", "restic didn't report a snapshot");
      }
      const inserted = this.db
        .insert(snapshotsTable)
        .values({
          projectId: project,
          runner,
          reason,
          resticId: summary.snapshot_id,
          bytes: Number(summary.total_bytes_processed ?? 0),
          addedBytes: Number(summary.data_added ?? 0),
          parts: parts.map((p) => p.part),
        })
        .returning()
        .get();
      // the same rule restic's forget applied
      for (const old of this.rows(project).slice(this.config().keep)) {
        this.db.delete(snapshotsTable).where(eq(snapshotsTable.id, old.id)).run();
      }
      record(this.db, actor, "snapshot.take", project, { reason, runner, id: inserted.id });
      return this.toApi(inserted);
    });
  }

  /** Puts a snapshot's data on a runner (replacing what the project has there). */
  private async restoreTo(project: string, runnerId: string, snap: Row): Promise<void> {
    await this.boxes.clearProject(project, runnerId);
    const parts = this.partsOf(project, snap.parts);
    await this.job(project, runnerId, `restic restore "$ID" --target /`, parts, {
      readOnly: false,
      env: { ID: snap.resticId },
    });
  }

  /** Restores a snapshot where the project is (its data there is replaced). */
  async restore(project: string, id: number, actor: Actor): Promise<void> {
    const row = this.project(project);
    const snap = this.db
      .select()
      .from(snapshotsTable)
      .where(and(eq(snapshotsTable.id, id), eq(snapshotsTable.projectId, project)))
      .get();
    if (!snap) throw notFound(`Snapshot ${id}`);
    if (row.desiredState === "running" || this.boxes.projectActive(project)) {
      throw new HttpError(409, "running", "Stop the box first");
    }
    const runner = row.location ?? this.boxes.choose(project);
    await this.exclusive(project, `Restoring the snapshot from ${dateOf(snap.at)}`, async () => {
      await this.restoreTo(project, runner, snap);
      this.boxes.setLocation(project, runner);
      record(this.db, actor, "snapshot.restore", project, { id, runner });
    });
    await this.boxes.sync();
  }

  /** A box stopped: a snapshot, when they are on (not while a move takes its own). */
  private onBoxDown(project: string, _runner: string): void {
    if (!this.config().onStop || this.moves.has(project)) return;
    const row = this.db.select().from(projectsTable).where(eq(projectsTable.id, project)).get();
    if (!row?.snapshots || this.boxes.busyWith(project)) return;
    void this.snapshot(project, "stop", SYSTEM).catch((e) => {
      this.errors.set(project, (e as Error).message);
      console.error(`agentbox: snapshot of ${project}: ${(e as Error).message}`);
    });
  }

  /** A project without data starts: restore its last snapshot first, if it has one. */
  private placeFromSnapshot(project: string, runner: string): boolean {
    const snap = this.latest(project);
    if (!snap) return false;
    void this.exclusive(project, `Restoring the snapshot from ${dateOf(snap.at)}`, async () => {
      await this.restoreTo(project, runner, snap);
      this.boxes.setLocation(project, runner);
      record(this.db, SYSTEM, "snapshot.restore", project, { id: snap.id, runner });
    })
      .then(() => this.boxes.sync())
      .catch((e) => {
        this.errors.set(project, (e as Error).message);
        this.db
          .update(projectsTable)
          .set({ desiredState: "stopped" })
          .where(eq(projectsTable.id, project))
          .run();
      });
    return true;
  }

  // ---- moving

  /** Moves a project's data to another runner; the box comes back up there if it ran. */
  move(project: string, to: string, fromSnapshot: boolean, actor: Actor): MoveState {
    const row = this.project(project);
    const from = row.location;
    if (from === to) throw new HttpError(400, "bad_request", "The project is already there");
    const target = this.boxes.runner(to);
    if (!target) throw notFound(`Runner "${to}"`);
    const why = this.boxes.unfit(project, to);
    if (why) throw new HttpError(409, "unfit", `${target.name} can't take it: ${why}`);
    if (this.moves.get(project) && this.moves.get(project)?.phase !== "failed") {
      throw new HttpError(409, "busy", "The project is moving already");
    }
    if (this.boxes.busyWith(project)) {
      throw new HttpError(409, "busy", `The project is busy: ${this.boxes.busyWith(project)}`);
    }
    const source = from ? this.boxes.runner(from) : null;
    const sourceOnline = Boolean(source?.docker);
    if (from && !row.snapshots) {
      throw new HttpError(
        409,
        "snapshots_off",
        "Snapshots are off for this project (local only), so its data can't move",
      );
    }
    const last = this.latest(project);
    if (from && !sourceOnline) {
      if (!last) {
        throw new HttpError(
          409,
          "offline",
          `${source?.name ?? from} is offline and there is no snapshot`,
        );
      }
      if (!fromSnapshot) {
        throw new HttpError(
          409,
          "offline",
          `${source?.name ?? from} is offline. Move from the snapshot of ${dateOf(last.at)} instead (later changes are lost).`,
        );
      }
    }
    const state: MoveState = {
      to,
      phase: "stopping",
      error: null,
      at: new Date().toISOString(),
    };
    this.moves.set(project, state);
    record(this.db, actor, "project.move", project, {
      from: from ? (source?.name ?? from) : null,
      to: target.name,
      ...(fromSnapshot ? { fromSnapshot: true } : {}),
    });
    const run = this.runMove(project, from, to, sourceOnline, row.desiredState === "running", actor)
      .then(() => {
        this.moves.delete(project);
      })
      .catch((e) => {
        state.phase = "failed";
        state.error = (e as Error).message;
        console.error(`agentbox: moving ${project}: ${state.error}`);
      });
    this.jobs.set(project, run);
    return { ...state };
  }

  private async runMove(
    project: string,
    from: string | null,
    to: string,
    sourceOnline: boolean,
    wasRunning: boolean,
    actor: Actor,
  ): Promise<void> {
    const state = this.moves.get(project) as MoveState;
    const setDesired = (d: "running" | "stopped") =>
      this.db
        .update(projectsTable)
        .set({ desiredState: d })
        .where(eq(projectsTable.id, project))
        .run();
    if (from && sourceOnline) {
      setDesired("stopped");
      for (let i = 0; i < 120; i++) {
        await this.boxes.sync();
        if (!this.boxes.projectActive(project)) break;
        await Bun.sleep(1000);
      }
      if (this.boxes.projectActive(project)) throw new Error("The box didn't stop");
      state.phase = "snapshot";
      await this.snapshot(project, "move", actor);
    } else if (from) {
      setDesired("stopped");
    }
    const snap = this.latest(project);
    state.phase = "restoring";
    if (snap) {
      await this.exclusive(project, `Moving to ${this.boxes.runner(to)?.name ?? to}`, () =>
        this.restoreTo(project, to, snap),
      );
    }
    if (from) {
      if (sourceOnline) {
        await this.boxes
          .clearProject(project, from)
          .catch(() => this.runners.purgeLater(from, project));
      } else {
        this.runners.purgeLater(from, project);
      }
    }
    this.spaces.forgetShared(project);
    this.boxes.setLocation(project, to);
    const row = this.project(project);
    if (row.runner && row.runner === from) {
      this.db.update(projectsTable).set({ runner: to }).where(eq(projectsTable.id, project)).run();
    }
    state.phase = "starting";
    if (wasRunning) setDesired("running");
    await this.boxes.sync();
  }

  // ---- placement

  placement(project: string): Placement {
    const row = this.project(project);
    return {
      runner: row.runner,
      location: row.location,
      snapshots: row.snapshots,
      busy: this.boxes.busyWith(project) ?? this.errors.get(project) ?? null,
      move: this.moves.get(project) ?? null,
      runners: this.boxes.runnerIds().map((id) => {
        const r = this.boxes.runner(id);
        return {
          id,
          name: r?.name ?? id,
          online: Boolean(r?.docker),
          unfit: this.boxes.unfit(project, id),
        };
      }),
      needs: this.boxes.needs(project),
    };
  }

  setPlacement(
    project: string,
    p: { runner?: string | null; snapshots?: boolean },
    actor: Actor,
  ): Placement {
    this.project(project);
    if (p.runner) {
      if (!this.boxes.runner(p.runner)) throw notFound(`Runner "${p.runner}"`);
    }
    this.db
      .update(projectsTable)
      .set({
        ...(p.runner !== undefined ? { runner: p.runner } : {}),
        ...(p.snapshots !== undefined ? { snapshots: p.snapshots } : {}),
      })
      .where(eq(projectsTable.id, project))
      .run();
    record(this.db, actor, "project.placement", project, p);
    return this.placement(project);
  }
}

// ---- restic's REST protocol, on files under the project's repository folder

const TYPES = new Set(["data", "keys", "locks", "snapshots", "index"]);
const V2 = "application/vnd.x.restic.rest.v2";

function fileOf(dir: string, type: string, name: string): string {
  return type === "data" ? join(dir, "data", name.slice(0, 2), name) : join(dir, type, name);
}

/**
 * Answers one request of restic's REST backend (https://restic.readthedocs.io, "REST Backend"):
 * `path` is what follows the repository's URL, e.g. "config", "keys/", "data/<id>".
 */
export async function resticRest(dir: string, req: Request, path: string): Promise<Response> {
  const method = req.method;
  if (path === "" && method === "POST") {
    if (!new URL(req.url).searchParams.has("create")) return new Response(null, { status: 400 });
    for (const t of TYPES) mkdirSync(join(dir, t), { recursive: true });
    for (let i = 0; i < 256; i++) {
      mkdirSync(join(dir, "data", i.toString(16).padStart(2, "0")), { recursive: true });
    }
    return new Response(null, { status: 200 });
  }
  if (path === "config") return file(join(dir, "config"), req);
  const m = path.match(/^([a-z]+)\/([0-9a-f]{64})?$/);
  const type = m?.[1];
  if (!m || !type || !TYPES.has(type)) return new Response(null, { status: 404 });
  const name = m[2];
  if (!name) {
    if (method !== "GET") return new Response(null, { status: 405 });
    const files: { name: string; size: number }[] = [];
    const base = join(dir, type);
    if (existsSync(base)) {
      const dirs = type === "data" ? readdirSync(base).map((d) => join(base, d)) : [base];
      for (const d of dirs) {
        if (!existsSync(d) || !statSync(d).isDirectory()) continue;
        for (const f of readdirSync(d)) {
          if (/^[0-9a-f]{64}$/.test(f)) files.push({ name: f, size: statSync(join(d, f)).size });
        }
      }
    } else if (!existsSync(dir)) {
      return new Response(null, { status: 404 });
    }
    const v2 = req.headers.get("accept")?.includes(V2);
    return new Response(JSON.stringify(v2 ? files : files.map((f) => f.name)), {
      headers: { "content-type": v2 ? V2 : "application/vnd.x.restic.rest.v1" },
    });
  }
  return file(fileOf(dir, type, name), req);
}

async function file(path: string, req: Request): Promise<Response> {
  const method = req.method;
  if (method === "POST") {
    if (existsSync(path) && !path.endsWith("/config")) {
      // restic never rewrites a file; the same name is the same content
      return new Response(null, { status: 200 });
    }
    mkdirSync(join(path, ".."), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
    await Bun.write(tmp, await req.arrayBuffer());
    const { renameSync } = await import("node:fs");
    renameSync(tmp, path);
    return new Response(null, { status: 200 });
  }
  if (method === "DELETE") {
    if (existsSync(path)) unlinkSync(path);
    return new Response(null, { status: 200 });
  }
  if (method !== "GET" && method !== "HEAD") return new Response(null, { status: 405 });
  if (!existsSync(path)) return new Response(null, { status: 404 });
  const size = statSync(path).size;
  const range = req.headers.get("range")?.match(/^bytes=(\d*)-(\d*)$/);
  if (range && method === "GET") {
    let start = range[1] ? Number(range[1]) : 0;
    let end = range[2] ? Number(range[2]) : size - 1;
    if (!range[1] && range[2]) {
      start = Math.max(0, size - Number(range[2]));
      end = size - 1;
    }
    end = Math.min(end, size - 1);
    if (start > end) {
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
    }
    return new Response(Bun.file(path).slice(start, end + 1), {
      status: 206,
      headers: {
        "content-range": `bytes ${start}-${end}/${size}`,
        "content-length": String(end - start + 1),
        "content-type": "application/octet-stream",
      },
    });
  }
  return new Response(method === "HEAD" ? null : Bun.file(path), {
    headers: { "content-length": String(size), "content-type": "application/octet-stream" },
  });
}
