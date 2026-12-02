import {
  type Actor,
  type HelperPlugin,
  HelperPluginError,
  type PluginInfo,
  parseHelperPlugin,
  pluginDefaults,
} from "@agentbox/shared";
import { eq } from "drizzle-orm";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { helperPlugins, helpers, sharedHelpers } from "./db/schema.ts";
import { badRequest, conflict, notFound } from "./errors.ts";
import { BUILTIN_PLUGINS } from "./plugins/index.ts";

export interface ResolvedPlugin {
  plugin: HelperPlugin;
  yaml: string;
  revision: number;
  source: PluginInfo["source"];
}

export interface HostCapabilities {
  kvm: boolean;
  gpu: boolean;
}

/** Builtin helper plugins plus the user's own; a user copy with a builtin's name wins. */
export class Plugins {
  constructor(
    private db: Db,
    private host: () => HostCapabilities,
  ) {}

  private builtin(name: string) {
    return BUILTIN_PLUGINS.find((b) => b.plugin.name === name);
  }

  get(name: string): ResolvedPlugin | null {
    const row = this.db.select().from(helperPlugins).where(eq(helperPlugins.name, name)).get();
    const b = this.builtin(name);
    if (row) {
      return {
        plugin: parseHelperPlugin(row.yaml),
        yaml: row.yaml,
        revision: row.revision,
        source: b ? "override" : "yours",
      };
    }
    return b ? { plugin: b.plugin, yaml: b.yaml, revision: 0, source: "builtin" } : null;
  }

  require(name: string): ResolvedPlugin {
    const p = this.get(name);
    if (!p) throw notFound(`Helper plugin "${name}"`);
    return p;
  }

  names(): string[] {
    const own = this.db.select({ name: helperPlugins.name }).from(helperPlugins).all();
    return [
      ...new Set([...BUILTIN_PLUGINS.map((b) => b.plugin.name), ...own.map((r) => r.name)]),
    ].sort();
  }

  /** Why this host can't run the plugin, or null. */
  unavailable(p: HelperPlugin): string | null {
    const host = this.host();
    if (p.requires.includes("kvm") && !host.kvm) return "Needs KVM, which this host doesn't have";
    if (p.requires.includes("gpu") && !host.gpu) return "Needs a GPU, which this host doesn't have";
    return null;
  }

  private usedBy(name: string): string[] {
    const shared = new Set(
      this.db
        .select({ name: sharedHelpers.name })
        .from(sharedHelpers)
        .where(eq(sharedHelpers.plugin, name))
        .all()
        .map((r) => r.name),
    );
    const projects = this.db
      .select()
      .from(helpers)
      .all()
      .filter((h) => (h.shared ? shared.has(h.name) : h.plugin === name))
      .map((h) => h.projectId);
    return [...new Set(projects)].sort();
  }

  info(name: string): PluginInfo {
    const r = this.require(name);
    const reason = this.unavailable(r.plugin);
    return {
      name,
      description: r.plugin.description,
      source: r.source,
      revision: r.revision,
      image: r.plugin.service.image,
      shareable: r.plugin.shareable,
      requires: r.plugin.requires,
      agentControl: r.plugin.capabilities.agent_control,
      available: reason === null,
      unavailableReason: reason,
      defaults: pluginDefaults(r.plugin),
      yaml: r.yaml,
      usedBy: this.usedBy(name),
    };
  }

  list(): PluginInfo[] {
    return this.names().map((n) => this.info(n));
  }

  /** Saves a plugin (new, or your copy of a builtin one). The name in the YAML must match. */
  save(name: string, yaml: string, actor: Actor): PluginInfo {
    let plugin: HelperPlugin;
    try {
      plugin = parseHelperPlugin(yaml);
    } catch (e) {
      if (e instanceof HelperPluginError) throw badRequest(e.message);
      throw e;
    }
    if (plugin.name !== name) {
      throw badRequest(`The YAML says name: ${plugin.name}, but this is the plugin "${name}"`);
    }
    const row = this.db.select().from(helperPlugins).where(eq(helperPlugins.name, name)).get();
    if (row) {
      this.db
        .update(helperPlugins)
        .set({ yaml, revision: row.revision + 1, updatedAt: new Date().toISOString() })
        .where(eq(helperPlugins.name, name))
        .run();
    } else {
      this.db.insert(helperPlugins).values({ name, yaml, revision: 1 }).run();
    }
    record(this.db, actor, row ? "plugin.update" : "plugin.create", name, {
      image: plugin.service.image,
    });
    return this.info(name);
  }

  /** Removes your plugin, or your copy of a builtin one (the builtin one is used again). */
  remove(name: string, actor: Actor): void {
    const row = this.db.select().from(helperPlugins).where(eq(helperPlugins.name, name)).get();
    if (!row) {
      throw this.builtin(name)
        ? badRequest("Builtin plugins can't be removed")
        : notFound(`Helper plugin "${name}"`);
    }
    if (!this.builtin(name) && this.usedBy(name).length) {
      throw conflict(`Still used by ${this.usedBy(name).join(", ")}`);
    }
    this.db.delete(helperPlugins).where(eq(helperPlugins.name, name)).run();
    record(this.db, actor, "plugin.delete", name);
  }
}
