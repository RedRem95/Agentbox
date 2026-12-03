import type { Actor, ListeningPort, ProjectPorts } from "@agentbox/shared";
import { and, eq } from "drizzle-orm";
import { record } from "./audit.ts";
import type { Boxes } from "./boxes.ts";
import type { Db } from "./db/index.ts";
import { portLabels, projects as projectsTable } from "./db/schema.ts";
import { badRequest } from "./errors.ts";
import type { Links } from "./link.ts";
import type { Projects } from "./projects.ts";
import type { Settings } from "./vault.ts";

export type Device = "desktop" | "phone";
const SIZES: Record<Device, { width: number; height: number; mobile: boolean }> = {
  desktop: { width: 1280, height: 800, mobile: false },
  phone: { width: 390, height: 844, mobile: true },
};
const CACHE_MS = 5_000;

export interface Shot {
  png: Uint8Array;
  via: "box" | "container";
  at: string;
}

type ShotAnswer = { png: string; via: "box" | "container" } | { browser: false; cdp: number };

/**
 * App ports: the host ports each box publishes for what agents build, what listens in the box,
 * and screenshots of it (taken on the box's localhost, never published for that).
 */
export class Ports {
  private shots = new Map<string, Shot>();
  private inflight = new Map<string, Promise<Shot>>();

  constructor(
    private db: Db,
    private projects: Projects,
    private boxes: Boxes,
    private links: Links,
    private settings: Settings,
  ) {}

  defaultCount(): number {
    return this.boxes.defaultAppPortCount();
  }

  setDefaultCount(count: number, actor: Actor): void {
    this.settings.set("appPorts", { count });
    record(this.db, actor, "settings.app-ports", null, { count });
  }

  setCount(project: string, count: number | null, actor: Actor): void {
    this.projects.get(project);
    this.db
      .update(projectsTable)
      .set({ appPortCount: count })
      .where(eq(projectsTable.id, project))
      .run();
    record(this.db, actor, "project.app-ports", project, { count });
  }

  private labels(project: string): Map<number, { label: string; session: string | null }> {
    return new Map(
      this.db
        .select()
        .from(portLabels)
        .where(eq(portLabels.projectId, project))
        .all()
        .map((r) => [r.port, { label: r.label, session: r.session }]),
    );
  }

  /** What listens in the box; [] when it is not running. */
  async listening(project: string): Promise<ListeningPort[]> {
    if (!this.links.connected(project)) return [];
    const found = await this.links.request<Omit<ListeningPort, "label">[]>(
      project,
      { op: "ports" },
      15_000,
    );
    const labels = this.labels(project);
    return found
      .map((p) => {
        const l = labels.get(p.port);
        // the demo's boxes bring their labels along
        const own = (p as { label?: string | null }).label ?? null;
        return { ...p, label: l?.label ?? own, session: p.session ?? l?.session ?? null };
      })
      .sort((a, b) => Number(Boolean(b.label)) - Number(Boolean(a.label)) || a.port - b.port);
  }

  async list(project: string): Promise<ProjectPorts> {
    this.projects.get(project);
    const running = this.links.connected(project);
    const want = this.boxes.appPorts(project, false);
    const published = running ? this.boxes.publishedAppPorts(project) : want;
    const { count, isDefault } = this.boxes.appPortCount(project);
    return {
      published,
      listening: await this.listening(project).catch(() => []),
      running,
      count,
      countIsDefault: isDefault,
      pending:
        running && (JSON.stringify(published) !== JSON.stringify(want) || want.length !== count),
    };
  }

  announce(project: string, port: number, label: string, session: string | null): void {
    this.db
      .insert(portLabels)
      .values({ projectId: project, port, label, session })
      .onConflictDoUpdate({
        target: [portLabels.projectId, portLabels.port],
        set: { label, session, updatedAt: new Date().toISOString() },
      })
      .run();
  }

  forget(project: string, port: number): void {
    this.db
      .delete(portLabels)
      .where(and(eq(portLabels.projectId, project), eq(portLabels.port, port)))
      .run();
  }

  /**
   * A screenshot of http://localhost:<port>/ in the box: with the box's own browser if it has
   * one, otherwise with a short-lived browser container in the box's network. Cached briefly.
   */
  screenshot(project: string, port: number, device: Device, fresh = false): Promise<Shot> {
    if (port < 1 || port > 65535) throw badRequest("No such port");
    const key = `${project}:${port}:${device}`;
    const hit = this.shots.get(key);
    if (!fresh && hit && Date.now() - Date.parse(hit.at) < CACHE_MS) return Promise.resolve(hit);
    const running = this.inflight.get(key);
    if (running) return running;
    const p = this.take(project, port, device)
      .then((s) => {
        this.shots.set(key, s);
        return s;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private async take(project: string, port: number, device: Device): Promise<Shot> {
    const op = { op: "screenshot" as const, port, ...SIZES[device] };
    let r = await this.links.request<ShotAnswer>(project, op, 45_000);
    if ("browser" in r) {
      const remove = await this.boxes.previewBrowser(project, r.cdp);
      try {
        r = await this.links.request<ShotAnswer>(project, { ...op, cdp: r.cdp }, 60_000);
      } finally {
        await remove();
      }
    }
    if ("browser" in r) throw badRequest("No browser for the screenshot");
    return {
      png: new Uint8Array(Buffer.from(r.png, "base64")),
      via: r.via,
      at: new Date().toISOString(),
    };
  }

  /** Everything cached for a project (its box went away). */
  drop(project: string): void {
    for (const k of this.shots.keys()) if (k.startsWith(`${project}:`)) this.shots.delete(k);
  }
}
