import {
  type Actor,
  AGENT_PLUGIN_KINDS,
  type AgentPlugin,
  type AgentPluginSource,
  type BoxPlugin,
  type PluginSettings,
  type PluginStatus,
  type ProjectPlugins,
  type ProjectPluginsInfo,
  pluginKey,
  pluginSettingsSchema,
  projectPluginsSchema,
  type SourcePlugin,
  sourceAllows,
} from "@agentbox/shared";
import { eq } from "drizzle-orm";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { projects } from "./db/schema.ts";
import { badRequest, notFound } from "./errors.ts";
import { type GitOptions, openRepo } from "./quickstart/git.ts";
import type { Settings } from "./vault.ts";

const EMPTY: PluginSettings = { sources: [], plugins: [] };
const NONE: ProjectPlugins = { add: [], off: [] };

/** A marketplace's repository: owner/repo on GitHub, or a git URL. */
export function marketplaceRepo(url: string): string | null {
  if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(url)) return `https://github.com/${url}.git`;
  if (/^(https?|ssh):\/\/|^git@/.test(url) && !url.endsWith(".json")) return url;
  return null;
}

/**
 * Agent plugins: allowed sources and default plugins in Settings, per project additions and
 * plugins turned off, and what each box reports about installing them.
 */
export class AgentPlugins {
  /** What the boxes reported, by project and plugin key. */
  private status = new Map<string, Map<string, PluginStatus>>();

  constructor(
    private db: Db,
    private settings: Settings,
    private git: GitOptions,
  ) {}

  defaults(): PluginSettings {
    const parsed = pluginSettingsSchema.safeParse(this.settings.get("agentPlugins"));
    return parsed.success ? parsed.data : EMPTY;
  }

  private check(plugins: AgentPlugin[], sources: AgentPluginSource[]): void {
    const byId = new Map(sources.map((s) => [s.id, s]));
    for (const p of plugins) {
      const s = byId.get(p.source);
      if (!s) throw badRequest(`${p.plugin}: the source "${p.source}" is not allowed`);
      if (!AGENT_PLUGIN_KINDS[p.agent].includes(s.kind)) {
        throw badRequest(`${p.plugin}: ${p.agent} can't install plugins from ${s.id}`);
      }
      if (!sourceAllows(s, p.plugin)) {
        throw badRequest(`${p.plugin} doesn't come from the source ${s.id} (${s.url})`);
      }
    }
  }

  setDefaults(v: PluginSettings, actor: Actor): PluginSettings {
    const ids = new Set<string>();
    for (const s of v.sources) {
      if (ids.has(s.id)) throw badRequest(`Two sources are called ${s.id}`);
      ids.add(s.id);
    }
    this.check(v.plugins, v.sources);
    this.settings.set("agentPlugins", v);
    record(this.db, actor, "settings.agent-plugins", null, {
      sources: v.sources.map((s) => s.id),
      plugins: v.plugins.map(pluginKey),
    });
    return this.defaults();
  }

  private own(project: string): ProjectPlugins {
    const r = this.db
      .select({ p: projects.agentPlugins })
      .from(projects)
      .where(eq(projects.id, project))
      .get();
    if (!r) throw notFound("Project");
    const parsed = projectPluginsSchema.safeParse(r.p);
    return parsed.success ? parsed.data : NONE;
  }

  setProject(project: string, v: ProjectPlugins, actor: Actor): ProjectPluginsInfo {
    this.own(project);
    this.check(v.add, this.defaults().sources);
    this.db.update(projects).set({ agentPlugins: v }).where(eq(projects.id, project)).run();
    record(this.db, actor, "project.agent-plugins", project, {
      add: v.add.map(pluginKey),
      off: v.off,
    });
    return this.project(project);
  }

  /** The plugins a project's box gets: defaults minus the ones turned off, plus its own. */
  effective(project: string): (AgentPlugin & { from: "default" | "project" })[] {
    const d = this.defaults();
    const own = this.own(project);
    const off = new Set(own.off);
    const sources = new Set(d.sources.map((s) => s.id));
    const out = new Map<string, AgentPlugin & { from: "default" | "project" }>();
    for (const p of d.plugins) {
      if (!off.has(pluginKey(p))) out.set(pluginKey(p), { ...p, from: "default" });
    }
    for (const p of own.add) {
      if (sources.has(p.source)) out.set(pluginKey(p), { ...p, from: "project" });
    }
    return [...out.values()];
  }

  project(project: string): ProjectPluginsInfo {
    const own = this.own(project);
    const off = new Set(own.off);
    const status = this.status.get(project);
    return {
      own,
      effective: this.effective(project).map((p) => ({
        ...p,
        key: pluginKey(p),
        status: status?.get(pluginKey(p)) ?? null,
      })),
      defaults: this.defaults().plugins.map((p) => ({
        ...p,
        key: pluginKey(p),
        off: off.has(pluginKey(p)),
      })),
    };
  }

  /** The `plugins` part of a box's configuration, only for agents that are on. */
  boxPlugins(project: string, enabled: (agent: AgentPlugin["agent"]) => boolean): BoxPlugin[] {
    const sources = new Map(this.defaults().sources.map((s) => [s.id, s]));
    return this.effective(project)
      .filter((p) => enabled(p.agent))
      .flatMap((p) => {
        const s = sources.get(p.source);
        if (!s) return [];
        const marketplace = s.kind === "marketplace" || s.kind === "codex-marketplace";
        return [
          {
            key: pluginKey(p),
            agent: p.agent,
            kind: s.kind,
            url: marketplace ? s.url : p.plugin,
            marketplace: s.marketplace,
            plugin: p.plugin,
            version: p.version ?? (marketplace || s.kind === "git" ? s.ref : null),
          },
        ];
      });
  }

  /** A box told us how installing went. */
  report(project: string, list: PluginStatus[]): void {
    const m = new Map(list.map((s) => [s.key, s]));
    this.status.set(project, m);
  }

  forget(project: string): void {
    this.status.delete(project);
  }

  /** What a marketplace offers: read from its marketplace.json (and its name). */
  async inspect(
    s: Pick<AgentPluginSource, "kind" | "url" | "ref" | "marketplace"> & { id?: string },
  ): Promise<{ marketplace: string | null; plugins: SourcePlugin[] }> {
    if (s.kind !== "marketplace" && s.kind !== "codex-marketplace") {
      return { marketplace: null, plugins: [] };
    }
    const url = marketplaceRepo(s.url);
    if (!url) return { marketplace: s.marketplace, plugins: [] };
    const repo = await openRepo(url, s.ref ? { ...this.git, branch: s.ref } : this.git);
    try {
      const file =
        s.kind === "marketplace"
          ? ".claude-plugin/marketplace.json"
          : ".agents/plugins/marketplace.json";
      const text = (await repo.read(file)) ?? (await repo.read("marketplace.json"));
      if (!text) throw badRequest(`${s.url} has no ${file}`);
      const m = JSON.parse(text) as {
        name?: string;
        plugins?: { name: string; description?: string; version?: string }[];
      };
      return {
        marketplace: m.name ?? null,
        plugins: (m.plugins ?? []).map((p) => ({
          name: p.name,
          description: p.description ?? "",
          version: p.version ?? null,
        })),
      };
    } finally {
      await repo.close();
    }
  }
}
