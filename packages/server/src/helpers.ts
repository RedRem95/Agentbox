import type { HelperRun, Names } from "@agentbox/runner";
import {
  type Actor,
  type Helper,
  type HelperInput,
  type HelperPatch,
  pluginDefaults,
} from "@agentbox/shared";
import { and, eq } from "drizzle-orm";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { helpers, projects, sharedHelpers } from "./db/schema.ts";
import { badRequest, conflict, notFound } from "./errors.ts";
import type { Plugins } from "./plugins.ts";
import type { Vault } from "./vault.ts";

type Row = typeof helpers.$inferSelect;
type SharedRow = typeof sharedHelpers.$inferSelect;

/**
 * Helpers of projects. An exclusive helper belongs to one project. A shared helper is one
 * container for every project with a shared helper of that name; its plugin, limits and
 * environment live in shared_helpers, so changing them changes it for all.
 */
export class Helpers {
  constructor(
    private db: Db,
    private plugins: Plugins,
    private vault: Vault,
    private names: Names,
  ) {}

  private shared(name: string): SharedRow | undefined {
    return this.db.select().from(sharedHelpers).where(eq(sharedHelpers.name, name)).get();
  }

  private rows(projectId: string): Row[] {
    return this.db
      .select()
      .from(helpers)
      .where(eq(helpers.projectId, projectId))
      .all()
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private toHelper(r: Row): Helper {
    if (r.shared) {
      const s = this.shared(r.name);
      const users = this.db
        .select({ p: helpers.projectId })
        .from(helpers)
        .where(and(eq(helpers.name, r.name), eq(helpers.shared, true)))
        .all()
        .map((x) => x.p)
        .filter((p) => p !== r.projectId)
        .sort();
      return {
        name: r.name,
        plugin: s?.plugin ?? r.plugin,
        shared: true,
        cpus: s?.cpus ?? r.cpus,
        memoryGb: s?.memoryGb ?? r.memoryGb,
        env: s?.env ?? {},
        container: this.names.sharedHelper(r.name),
        sharedWith: users,
        isolation: this.plugins.get(s?.plugin ?? r.plugin)?.plugin.capabilities.per_project
          ? "own"
          : "full",
      };
    }
    return {
      name: r.name,
      plugin: r.plugin,
      shared: false,
      cpus: r.cpus,
      memoryGb: r.memoryGb,
      env: r.env,
      container: this.names.helper(r.projectId, r.name),
      sharedWith: [],
      isolation: null,
    };
  }

  list(projectId: string): Helper[] {
    return this.rows(projectId).map((r) => this.toHelper(r));
  }

  get(projectId: string, name: string): Helper {
    const r = this.db
      .select()
      .from(helpers)
      .where(and(eq(helpers.projectId, projectId), eq(helpers.name, name)))
      .get();
    if (!r) throw notFound(`Helper "${name}"`);
    return this.toHelper(r);
  }

  add(projectId: string, input: HelperInput, actor: Actor): Helper {
    if (!this.db.select().from(projects).where(eq(projects.id, projectId)).get()) {
      throw notFound(`Project "${projectId}"`);
    }
    if (this.rows(projectId).some((r) => r.name === input.name)) {
      throw conflict(`The project already has a helper "${input.name}"`);
    }
    const resolved = this.plugins.require(input.plugin);
    const reason = this.plugins.unavailable(resolved.plugin);
    if (reason) throw badRequest(`${input.plugin}: ${reason}`);
    const defaults = pluginDefaults(resolved.plugin);
    const shared = input.shared === true;
    if (shared && !resolved.plugin.shareable) {
      throw badRequest(`The plugin "${input.plugin}" can't be shared`);
    }
    const values = {
      cpus: input.cpus ?? defaults.cpus,
      memoryGb: input.memoryGb ?? defaults.memoryGb,
      env: input.env ?? {},
    };
    this.db.transaction((tx) => {
      if (shared) {
        const existing = this.shared(input.name);
        if (existing && existing.plugin !== input.plugin) {
          throw conflict(
            `There already is a shared helper "${input.name}" from the plugin "${existing.plugin}"`,
          );
        }
        if (!existing) {
          tx.insert(sharedHelpers)
            .values({ name: input.name, plugin: input.plugin, ...values })
            .run();
        }
      }
      tx.insert(helpers)
        .values({ projectId, name: input.name, plugin: input.plugin, shared, ...values })
        .run();
    });
    record(this.db, actor, "helper.add", projectId, {
      helper: input.name,
      plugin: input.plugin,
      shared,
    });
    return this.get(projectId, input.name);
  }

  update(projectId: string, name: string, patch: HelperPatch, actor: Actor): Helper {
    const h = this.get(projectId, name);
    const set = {
      ...(patch.cpus !== undefined ? { cpus: patch.cpus } : {}),
      ...(patch.memoryGb !== undefined ? { memoryGb: patch.memoryGb } : {}),
      ...(patch.env !== undefined ? { env: patch.env } : {}),
    };
    if (Object.keys(set).length) {
      if (h.shared) {
        this.db.update(sharedHelpers).set(set).where(eq(sharedHelpers.name, name)).run();
      } else {
        this.db
          .update(helpers)
          .set(set)
          .where(and(eq(helpers.projectId, projectId), eq(helpers.name, name)))
          .run();
      }
    }
    record(this.db, actor, "helper.update", projectId, { helper: name, ...patch });
    return this.get(projectId, name);
  }

  remove(projectId: string, name: string, actor: Actor): void {
    const h = this.get(projectId, name);
    this.db
      .delete(helpers)
      .where(and(eq(helpers.projectId, projectId), eq(helpers.name, name)))
      .run();
    if (h.shared && h.sharedWith.length === 0) {
      this.db.delete(sharedHelpers).where(eq(sharedHelpers.name, name)).run();
    }
    record(this.db, actor, "helper.remove", projectId, { helper: name });
    this.onRemoved(projectId, name);
  }

  /** A helper left a project (its spaces on the helper are torn down). */
  onRemoved: (project: string, helper: string) => void = () => {};

  /** Called after a project was deleted: drops shared helpers nobody uses any more. */
  pruneShared(): void {
    const used = new Set(
      this.db
        .select({ n: helpers.name })
        .from(helpers)
        .where(eq(helpers.shared, true))
        .all()
        .map((r) => r.n),
    );
    for (const s of this.db.select().from(sharedHelpers).all()) {
      if (!used.has(s.name))
        this.db.delete(sharedHelpers).where(eq(sharedHelpers.name, s.name)).run();
    }
  }

  /** What the runner needs to start a project's helpers (plugins resolved, secrets made). */
  runs(projectId: string): HelperRun[] {
    const out: HelperRun[] = [];
    for (const h of this.list(projectId)) {
      const resolved = this.plugins.get(h.plugin);
      if (!resolved) continue;
      const scope = `helper:${h.container}`;
      const secrets: Record<string, string> = {};
      for (const key of Object.keys(resolved.plugin.secrets)) {
        secrets[key] = this.vault.getOrCreate(scope, key);
      }
      const space = h.shared ? resolved.plugin.capabilities.per_project : undefined;
      let projectSecrets: Record<string, string> | undefined;
      if (space) {
        projectSecrets = {};
        for (const key of Object.keys(space.secrets)) {
          projectSecrets[key] = this.vault.getOrCreate(`${scope}:${projectId}`, key);
        }
      }
      out.push({
        name: h.name,
        shared: h.shared,
        plugin: resolved.plugin,
        pluginRevision: resolved.revision,
        cpus: h.cpus,
        memoryGb: h.memoryGb,
        env: h.env,
        secrets,
        ...(projectSecrets ? { projectSecrets } : {}),
      });
    }
    return out;
  }

  /** All shared helper names and the projects using them. */
  sharedUsers(): Map<string, string[]> {
    const m = new Map<string, string[]>();
    for (const r of this.db.select().from(helpers).where(eq(helpers.shared, true)).all()) {
      m.set(r.name, [...(m.get(r.name) ?? []), r.projectId]);
    }
    return m;
  }
}
