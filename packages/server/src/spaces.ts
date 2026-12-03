import {
  type DockerApi,
  type HelperRun,
  helperForBox,
  helperTemplateValues,
  type Names,
} from "@agentbox/runner";
import { type Actor, fillTemplate, type HelperSpace } from "@agentbox/shared";
import { and, eq } from "drizzle-orm";
import { record, SYSTEM } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { helperSpaces } from "./db/schema.ts";
import type { Helpers } from "./helpers.ts";

type Row = typeof helperSpaces.$inferSelect;

/**
 * Spaces on helpers (docs/CONCEPTS.md › Helpers): a project's own role and database on a shared
 * helper, a task's own database. agentbox runs the plugin's attach and detach commands in the
 * helper's container, so isolation doesn't depend on agents behaving.
 */
export class Spaces {
  private busy: Promise<void> = Promise.resolve();

  constructor(
    private db: Db,
    private helpers: Helpers,
    private names: Names,
    /** The Docker a container is on (a shared helper: the one on the project's runner). */
    private docker: (container: string, project: string) => DockerApi | null,
    private kvmGid: number | null,
    /** Whether a container runs right now (the runner's last look). */
    private running: (container: string, project: string) => boolean,
    /** Whether it exists at all: a space on a helper that is gone has nothing left to tear down. */
    private exists: (container: string, project: string) => boolean = () => true,
  ) {}

  private container(project: string, h: HelperRun): string {
    return h.shared ? this.names.sharedHelper(h.name) : this.names.helper(project, h.name);
  }

  private row(container: string, project: string, task: string): Row | undefined {
    return this.db
      .select()
      .from(helperSpaces)
      .where(
        and(
          eq(helperSpaces.container, container),
          eq(helperSpaces.projectId, project),
          eq(helperSpaces.task, task),
        ),
      )
      .get();
  }

  private async exec(container: string, project: string, script: string): Promise<string | null> {
    const docker = this.docker(container, project);
    if (!docker) return "No runner";
    try {
      const r = await docker.run(container, { cmd: ["sh", "-c", script], timeoutMs: 120_000 });
      return r.code === 0
        ? null
        : `exit ${r.code}: ${r.output.trim().split("\n").slice(-3).join(" ")}`;
    } catch (e) {
      return (e as Error).message;
    }
  }

  private values(project: string, h: HelperRun, task?: string) {
    const box = helperForBox(h, project, this.kvmGid);
    return {
      ...helperTemplateValues(h, project, this.kvmGid),
      project,
      projectSecrets: h.projectSecrets,
      env: box.env,
      ...(task ? { task } : {}),
    };
  }

  /** Attaches one space; records it with its filled detach command. */
  private async attach(
    project: string,
    h: HelperRun,
    space: HelperSpace,
    task: string,
    actor: Actor,
  ): Promise<string | null> {
    const container = this.container(project, h);
    const v = this.values(project, h, task || undefined);
    const err = await this.exec(container, project, fillTemplate(space.attach, v));
    const existing = this.row(container, project, task);
    if (err) {
      if (existing) {
        this.db
          .update(helperSpaces)
          .set({ error: err, updatedAt: new Date().toISOString() })
          .where(eq(helperSpaces.id, existing.id))
          .run();
      }
      return err;
    }
    const detach = fillTemplate(space.detach, v);
    if (existing) {
      this.db
        .update(helperSpaces)
        .set({ state: "attached", detach, error: null, updatedAt: new Date().toISOString() })
        .where(eq(helperSpaces.id, existing.id))
        .run();
    } else {
      this.db
        .insert(helperSpaces)
        .values({ container, helper: h.name, projectId: project, task, detach, state: "attached" })
        .run();
      record(this.db, actor, task ? "space.task" : "space.project", project, {
        helper: h.name,
        ...(task ? { task } : {}),
      });
    }
    return null;
  }

  /**
   * The project's spaces on its shared helpers, for a running project whose helpers run. Called
   * after every reconcile; does nothing for spaces that exist.
   */
  async ensureProject(project: string): Promise<void> {
    for (const h of this.helpers.runs(project)) {
      const space = h.plugin.capabilities.per_project;
      if (!h.shared || !space) continue;
      const container = this.container(project, h);
      const r = this.row(container, project, "");
      if (r?.state === "attached" && !r.error) continue;
      if (!this.running(container, project)) continue;
      await this.attach(project, h, space, "", SYSTEM);
    }
  }

  /** A task's spaces (e.g. its database). Returns the environment for the task's session. */
  async attachTask(
    project: string,
    task: string,
    actor: Actor,
  ): Promise<{ env: Record<string, string>; errors: string[] }> {
    const env: Record<string, string> = {};
    const errors: string[] = [];
    for (const h of this.helpers.runs(project)) {
      const space = h.plugin.capabilities.per_task;
      if (!space) continue;
      const err = await this.attach(project, h, space, task, actor);
      if (err) {
        errors.push(`${h.name}: ${err}`);
        continue;
      }
      const v = this.values(project, h, task);
      for (const [k, val] of Object.entries(space.env)) env[k] = fillTemplate(val, v);
    }
    return { env, errors };
  }

  /** Marks spaces for teardown: a task's, a helper's in a project, or all of a project's. */
  release(project: string, opts: { task?: string; helper?: string } = {}): void {
    for (const r of this.db
      .select()
      .from(helperSpaces)
      .where(eq(helperSpaces.projectId, project))
      .all()) {
      if (opts.task !== undefined && r.task !== opts.task) continue;
      if (opts.helper !== undefined && r.helper !== opts.helper) continue;
      this.db
        .update(helperSpaces)
        .set({ state: "detach", updatedAt: new Date().toISOString() })
        .where(eq(helperSpaces.id, r.id))
        .run();
    }
    void this.work();
  }

  /** Tears down what is marked, where the container runs. */
  work(): Promise<void> {
    this.busy = this.busy.then(async () => {
      for (const r of this.db
        .select()
        .from(helperSpaces)
        .where(eq(helperSpaces.state, "detach"))
        .all()) {
        if (!this.exists(r.container, r.projectId)) {
          this.db.delete(helperSpaces).where(eq(helperSpaces.id, r.id)).run();
          continue;
        }
        if (!this.running(r.container, r.projectId)) continue;
        const err = await this.exec(r.container, r.projectId, r.detach);
        if (err) {
          this.db
            .update(helperSpaces)
            .set({ error: err, updatedAt: new Date().toISOString() })
            .where(eq(helperSpaces.id, r.id))
            .run();
          continue;
        }
        this.db.delete(helperSpaces).where(eq(helperSpaces.id, r.id)).run();
        record(this.db, SYSTEM, r.task ? "space.task.drop" : "space.project.drop", r.projectId, {
          helper: r.helper,
          ...(r.task ? { task: r.task } : {}),
        });
      }
    });
    return this.busy;
  }

  /**
   * The project moved to another runner: its spaces on shared helpers were on the old runner's
   * helper and are set up again on the new one.
   */
  forgetShared(project: string): void {
    for (const r of this.db
      .select()
      .from(helperSpaces)
      .where(eq(helperSpaces.projectId, project))
      .all()) {
      if (r.task === "" && r.container.includes("-shared-")) {
        this.db.delete(helperSpaces).where(eq(helperSpaces.id, r.id)).run();
      }
    }
  }

  /** For the UI: spaces of a project and their state. */
  list(
    project: string,
  ): { helper: string; task: string | null; state: string; error: string | null }[] {
    return this.db
      .select()
      .from(helperSpaces)
      .where(eq(helperSpaces.projectId, project))
      .all()
      .map((r) => ({ helper: r.helper, task: r.task || null, state: r.state, error: r.error }));
  }
}
