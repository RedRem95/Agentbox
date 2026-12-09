import { z } from "zod";
import { type AgentId, agentIdSchema } from "./agents.ts";

/**
 * Plugins for the agents themselves (docs/CONCEPTS.md › Agent plugins): Claude Code and Codex
 * marketplaces, Gemini and Qwen extensions, npm plugins for opencode and Cline. They come only
 * from plugin sources an admin allowed; each agent installs them with its own commands.
 */

/**
 * What a source is:
 * - marketplace: a Claude Code style marketplace (`.claude-plugin/marketplace.json`)
 * - codex-marketplace: a Codex marketplace
 * - git: extensions or plugins from git repositories under a URL prefix
 * - npm: npm packages matching a name or a pattern (`@acme/*`, `opencode-*`, `*` for any)
 */
export const PLUGIN_SOURCE_KINDS = ["marketplace", "codex-marketplace", "git", "npm"] as const;
export const agentPluginSourceKindSchema = z.enum(PLUGIN_SOURCE_KINDS);
export type AgentPluginSourceKind = z.infer<typeof agentPluginSourceKindSchema>;

export const agentPluginSourceSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
    kind: agentPluginSourceKindSchema,
    /** owner/repo, a git URL or a marketplace.json URL; a URL prefix for git; a pattern for npm. */
    url: z.string().trim().min(1).max(500),
    /** For marketplaces: the name in its marketplace.json (agents install `plugin@name`). */
    marketplace: z.string().trim().max(100).nullable(),
    /** Branch, tag or commit to stay on, where the agent supports it. */
    ref: z.string().trim().max(100).nullable(),
    description: z.string().max(300).default(""),
  })
  .meta({ id: "AgentPluginSource" });
export type AgentPluginSource = z.infer<typeof agentPluginSourceSchema>;

export const agentPluginSchema = z
  .object({
    agent: agentIdSchema,
    source: z.string(),
    /** The plugin in the marketplace, the npm package, or the git URL. */
    plugin: z.string().trim().min(1).max(500),
    /** A pinned version (npm) or ref (git); null: the latest. */
    version: z.string().trim().max(100).nullable(),
  })
  .meta({ id: "AgentPlugin" });
export type AgentPlugin = z.infer<typeof agentPluginSchema>;

/** One plugin of one agent, the same in defaults, projects and the box. */
export const pluginKey = (p: Pick<AgentPlugin, "agent" | "source" | "plugin">) =>
  `${p.agent}:${p.source}:${p.plugin}`;

export const pluginSettingsSchema = z
  .object({
    sources: z.array(agentPluginSourceSchema).max(50),
    /** Plugins every project gets. */
    plugins: z.array(agentPluginSchema).max(200),
  })
  .meta({ id: "PluginSettings" });
export type PluginSettings = z.infer<typeof pluginSettingsSchema>;

export const projectPluginsSchema = z
  .object({
    /** Plugins only this project gets. */
    add: z.array(agentPluginSchema).max(100),
    /** Keys of default plugins this project turns off. */
    off: z.array(z.string().max(700)).max(200),
  })
  .meta({ id: "ProjectPlugins" });
export type ProjectPlugins = z.infer<typeof projectPluginsSchema>;

export const PLUGIN_STATES = ["installing", "installed", "failed", "waiting"] as const;
export const pluginStatusSchema = z.object({
  key: z.string(),
  state: z.enum(PLUGIN_STATES),
  error: z.string().nullable(),
  at: z.string(),
});
export type PluginStatus = z.infer<typeof pluginStatusSchema>;

export const projectPluginsInfoSchema = z
  .object({
    own: projectPluginsSchema,
    /** What the box gets, with where each one comes from and how it went. */
    effective: z.array(
      agentPluginSchema.extend({
        key: z.string(),
        from: z.enum(["default", "project"]),
        status: pluginStatusSchema.nullable(),
      }),
    ),
    defaults: z.array(agentPluginSchema.extend({ key: z.string(), off: z.boolean() })),
  })
  .meta({ id: "ProjectPluginsInfo" });
export type ProjectPluginsInfo = z.infer<typeof projectPluginsInfoSchema>;

/** A plugin listed in a source (read from its marketplace.json). */
export const sourcePluginSchema = z
  .object({ name: z.string(), description: z.string(), version: z.string().nullable() })
  .meta({ id: "SourcePlugin" });
export type SourcePlugin = z.infer<typeof sourcePluginSchema>;

// ---------------------------------------------------------------- per agent

/** A plugin as the box gets it: everything an agent's commands need. */
export interface BoxPlugin {
  key: string;
  agent: AgentId;
  kind: AgentPluginSourceKind;
  /** The source's URL (marketplace) or the plugin's own (git URL, npm package). */
  url: string;
  marketplace: string | null;
  plugin: string;
  /** version for npm, ref for git and marketplaces */
  version: string | null;
}

/** Which kinds of sources each agent installs from. */
export const AGENT_PLUGIN_KINDS: Record<AgentId, AgentPluginSourceKind[]> = {
  claude: ["marketplace"],
  codex: ["codex-marketplace"],
  // Qwen reads Claude Code marketplaces and Gemini style extensions.
  qwen: ["marketplace", "git"],
  gemini: ["git"],
  // agy installs plugins too, but its sources aren't wired up yet.
  antigravity: [],
  opencode: ["npm"],
  cline: ["npm", "git"],
};

/** The name an agent knows an installed plugin by (for updating and removing it). */
export function installedName(p: BoxPlugin): string {
  if (p.kind === "marketplace" || p.kind === "codex-marketplace") {
    return p.agent === "qwen" ? p.plugin : `${p.plugin}@${p.marketplace ?? ""}`;
  }
  if (p.kind === "git") return (p.plugin.split("/").pop() ?? p.plugin).replace(/\.git$/, "");
  return p.plugin.replace(/@[^@/]+$/, "");
}

/**
 * The commands that install, update and remove a plugin, per agent. Kept as data: where an agent
 * changes its CLI, this is the one place to follow it.
 */
export function pluginCommands(p: BoxPlugin): {
  install: string[][];
  update: string[][];
  remove: string[][];
} | null {
  const name = installedName(p);
  const ref = p.version ? ["--ref", p.version] : [];
  switch (p.agent) {
    case "claude":
      if (p.kind !== "marketplace") return null;
      return {
        install: [
          ["claude", "plugin", "marketplace", "add", p.url],
          ["claude", "plugin", "install", name, "--scope", "user"],
        ],
        update: [
          ["claude", "plugin", "marketplace", "update", p.marketplace ?? ""],
          ["claude", "plugin", "update", name],
        ],
        remove: [["claude", "plugin", "uninstall", name]],
      };
    case "codex":
      if (p.kind !== "codex-marketplace") return null;
      return {
        install: [
          ["codex", "plugin", "marketplace", "add", p.url, ...ref],
          ["codex", "plugin", "install", name],
        ],
        update: [["codex", "plugin", "marketplace", "upgrade", p.marketplace ?? ""]],
        remove: [["codex", "plugin", "uninstall", name]],
      };
    case "qwen":
      if (p.kind === "marketplace") {
        return {
          install: [["qwen", "extensions", "install", `${p.url}:${p.plugin}`]],
          update: [["qwen", "extensions", "update", name]],
          remove: [["qwen", "extensions", "uninstall", name]],
        };
      }
      if (p.kind !== "git") return null;
      return {
        install: [["qwen", "extensions", "install", p.plugin, ...ref]],
        update: [["qwen", "extensions", "update", name]],
        remove: [["qwen", "extensions", "uninstall", name]],
      };
    case "gemini":
      if (p.kind !== "git") return null;
      return {
        install: [["gemini", "extensions", "install", p.plugin, ...ref, "--consent"]],
        update: [["gemini", "extensions", "update", name]],
        remove: [["gemini", "extensions", "uninstall", name]],
      };
    case "antigravity":
      return null;
    case "cline": {
      const spec =
        p.kind === "npm"
          ? ["--npm", p.version ? `${p.plugin}@${p.version}` : p.plugin]
          : [p.plugin];
      if (p.kind !== "npm" && p.kind !== "git") return null;
      return {
        install: [["cline", "plugin", "install", ...spec]],
        update: [["cline", "plugin", "install", ...spec]],
        remove: [["cline", "plugin", "uninstall", name]],
      };
    }
    case "opencode":
      // opencode reads its plugins from its config file; agentboxd edits that (see setup).
      return null;
  }
}

/** Whether a source's plugin name is allowed by the source (npm patterns, git URL prefixes). */
export function sourceAllows(source: AgentPluginSource, plugin: string): boolean {
  if (source.kind === "npm") {
    // patterns: a package, `@acme/*`, `opencode-*`, `*`; `*` never crosses a scope's slash
    const name = plugin.replace(/(.)@[^@/]+$/, "$1");
    const re = source.url
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join("[^/]*");
    return new RegExp(`^${re}$`).test(name) || (source.url === "*" && /^@[^/]+\/[^/]+$/.test(name));
  }
  if (source.kind === "git") return plugin.startsWith(source.url);
  return /^[A-Za-z0-9._-]+$/.test(plugin);
}
