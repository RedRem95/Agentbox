import { helperForBox, type Names } from "@agentbox/runner";
import {
  type Actor,
  AGENT_IDS,
  AGENTS,
  type AgentDefaults,
  type AgentId,
  type AgentInfo,
  type AgentModel,
  type AgentOverrides,
  type AgentSettings,
  type BoxConfig,
  DEFAULT_RUSTDESK,
  defaultAgentDefaults,
  effectiveAgent,
  type InstructionsSettings,
  type Project,
  type ProjectAgents,
  type RustDeskSettings,
} from "@agentbox/shared";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { badRequest } from "./errors.ts";
import type { Helpers } from "./helpers.ts";
import type { Projects } from "./projects.ts";
import type { Settings, Vault } from "./vault.ts";

/** Vault scope of the API keys agents use instead of a login. */
const KEY_SCOPE = "agent-keys";
const KNOWN_KEYS = new Set(Object.values(AGENTS).flatMap((a) => a.keys.map((k) => k.env)));

export const BROWSER_MCP_VERSION = "0.0.86";

export interface PlannedSession {
  agent: AgentId;
  name: string;
  cwd: string;
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "repo";

/**
 * Agent defaults (Settings › Agents), project overrides, API keys, instructions and files, and
 * the configuration a box gets over its link.
 */
/** Vault scope of a box's own secrets (token, RustDesk password). */
export const boxScope = (project: string) => `box:${project}`;

export class Agents {
  /** Agent plugins for a box (set by the app). */
  pluginsOf: (project: string, enabled: (a: AgentId) => boolean) => BoxConfig["plugins"] = () => [];
  /** Committer, co-authors and GitHub host for a box (set by the app). */
  gitOf: (project: string) => BoxConfig["git"] = () => ({
    committer: null,
    coAuthors: [],
    github: null,
  });
  /** The box's app ports (set by the app). */
  appPorts: (project: string) => number[] = () => [];
  /** The project's knowledge vaults and its `always` notes (set by the app). */
  knowledgeOf: (project: string) => {
    vaults: { id: string; name: string; level: string; own: boolean; head: string }[];
    always: string;
  } | null = () => null;
  /** Called when something changed that running boxes should get at once (null: all). */
  onChange: (project: string | null) => void = () => {};

  constructor(
    private db: Db,
    private settings: Settings,
    private vault: Vault,
    private projects: Projects,
    private helpers: Helpers,
    private opts: { names: Names; kvmGid: number | null; vscodeWeb?: boolean },
  ) {}

  // ---- defaults

  defaults(): AgentDefaults {
    const base = defaultAgentDefaults();
    const stored = this.settings.get<Partial<AgentDefaults>>("agentDefaults");
    if (!stored) return base;
    for (const id of AGENT_IDS) {
      const a = stored.agents?.[id];
      if (a) base.agents[id] = { ...base.agents[id], ...a };
    }
    if (typeof stored.browser === "boolean") base.browser = stored.browser;
    return base;
  }

  setDefaults(d: AgentDefaults, actor: Actor): AgentDefaults {
    this.settings.set("agentDefaults", d);
    record(this.db, actor, "agents.defaults", null, d);
    this.onChange(null);
    return this.defaults();
  }

  info(): AgentInfo[] {
    const set = new Set(this.vault.names(KEY_SCOPE));
    const logins = new Set(this.settings.get<string[]>("agentLogins") ?? []);
    const defaults = this.defaults();
    return AGENT_IDS.map((id) => {
      const a = AGENTS[id];
      return {
        id,
        name: a.name,
        packages: a.packages,
        install: a.install,
        login: a.login,
        note: a.note,
        keys: a.keys.map((k) => ({ ...k, set: set.has(k.env) })),
        loggedIn: logins.has(id),
        models: this.models(id),
        defaults: defaults.agents[id],
      };
    });
  }

  setKey(env: string, value: string | null, actor: Actor): void {
    if (!KNOWN_KEYS.has(env)) throw badRequest(`${env} is not a key any agent uses`);
    if (value === null) this.vault.remove(KEY_SCOPE, env);
    else this.vault.set(KEY_SCOPE, env, value);
    record(this.db, actor, value === null ? "agents.key.clear" : "agents.key.set", null, { env });
  }

  /** API keys as environment variables for every box. */
  keyEnv(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const env of this.vault.names(KEY_SCOPE)) {
      const v = this.vault.get(KEY_SCOPE, env);
      if (v) out[env] = v;
    }
    return out;
  }

  /** The models an agent offers, as a box last reported them. */
  models(id: AgentId): AgentModel[] {
    return this.settings.get<Partial<Record<AgentId, AgentModel[]>>>("agentModels")?.[id] ?? [];
  }

  /** Refuses a model the agent doesn't offer (once a box has reported its models). */
  checkModel(id: AgentId, model: string): void {
    const known = this.models(id);
    if (known.length && !known.some((m) => m.id === model)) {
      throw badRequest(
        `${AGENTS[id].name} doesn't offer the model ${model}; it offers ${known.map((m) => m.id).join(", ")}`,
      );
    }
  }

  /** A box reported the models an agent offers (kept for the pickers in the web UI). */
  recordModels(id: AgentId, models: AgentModel[]): void {
    if (!models.length) return;
    const all = this.settings.get<Partial<Record<AgentId, AgentModel[]>>>("agentModels") ?? {};
    if (JSON.stringify(all[id]) === JSON.stringify(models)) return;
    this.settings.set("agentModels", { ...all, [id]: models });
  }

  /** A box reported which agents have a stored login (logins are shared by all boxes). */
  recordLogins(ids: AgentId[]): void {
    const now = [...new Set(ids)].sort();
    const before = this.settings.get<string[]>("agentLogins") ?? [];
    if (JSON.stringify(before) !== JSON.stringify(now)) this.settings.set("agentLogins", now);
  }

  // ---- instructions and files

  // ---- RustDesk (Settings › General)

  rustdesk(): RustDeskSettings {
    return { ...DEFAULT_RUSTDESK, ...this.settings.get<Partial<RustDeskSettings>>("rustdesk") };
  }

  setRustdesk(r: RustDeskSettings, actor: Actor): RustDeskSettings {
    const clean: RustDeskSettings = {
      ...r,
      idServer: r.idServer.trim(),
      relayServer: r.relayServer.trim(),
      key: r.key.trim(),
      apiServer: r.apiServer.trim(),
    };
    this.settings.set("rustdesk", clean);
    record(this.db, actor, "settings.rustdesk", null, clean);
    return this.rustdesk();
  }

  /** A box's RustDesk password: the one for all boxes, or its own. */
  rustdeskPassword(project: string): string {
    return this.rustdesk().password === "shared"
      ? this.rustdeskSharedPassword()
      : this.vault.getOrCreate(boxScope(project), "rustdesk");
  }

  /** The one password for all boxes; generated on first use unless set. */
  rustdeskSharedPassword(): string {
    return this.vault.getOrCreate("rustdesk", "password");
  }

  rustdeskSharedPasswordSet(): boolean {
    return this.vault.get("rustdesk", "password") !== null;
  }

  setRustdeskSharedPassword(value: string, actor: Actor): void {
    if (value.length < 8) throw badRequest("The password needs at least 8 characters");
    this.vault.set("rustdesk", "password", value);
    record(this.db, actor, "settings.rustdesk.password", null);
  }

  instructionsSettings(): InstructionsSettings {
    return {
      instructions: this.settings.get<string>("instructions") ?? "",
      files: this.settings.get<InstructionsSettings["files"]>("files") ?? [],
    };
  }

  setInstructionsSettings(s: InstructionsSettings, actor: Actor): InstructionsSettings {
    if (s.files.some((f) => f.secret)) {
      throw badRequest("Global files can't use project secrets; add them to the project instead");
    }
    this.settings.set("instructions", s.instructions);
    this.settings.set("files", s.files);
    record(this.db, actor, "instructions.update", null, {
      instructions: `${s.instructions.length} characters`,
      files: s.files.map((f) => f.path),
    });
    this.onChange(null);
    return this.instructionsSettings();
  }

  // ---- projects

  effective(p: Project): Record<AgentId, AgentSettings> {
    const d = this.defaults();
    return Object.fromEntries(
      AGENT_IDS.map((id) => [id, effectiveAgent(d.agents[id], p.agents[id])]),
    ) as Record<AgentId, AgentSettings>;
  }

  browser(p: Project): boolean {
    return p.browser ?? this.defaults().browser;
  }

  /** Named sessions of one agent: `<prefix><project or repo><suffix>` in /src or a repository. */
  sessionsOf(p: Project, id: AgentId, s: AgentSettings): PlannedSession[] {
    if (!s.enabled) return [];
    const out: PlannedSession[] = [];
    const repoNames = p.repos.map((r) => slug(r.name));
    if (s.start === "root" || s.start === "both" || p.repos.length === 0) {
      // Only next to a repository session of the same name does the root one need a suffix.
      const root = s.start === "both" && repoNames.includes(p.id) ? `${p.id}-root` : p.id;
      out.push({ agent: id, name: `${s.prefix}${root}${s.suffix}`, cwd: "/src" });
    }
    if (s.start === "each-repo" || s.start === "both") {
      p.repos.forEach((r, i) => {
        out.push({
          agent: id,
          name: `${s.prefix}${repoNames[i]}${s.suffix}`,
          cwd: `/src/${r.name}`,
        });
      });
    }
    return out;
  }

  plan(projectId: string): PlannedSession[] {
    const p = this.projects.get(projectId);
    const eff = this.effective(p);
    return AGENT_IDS.flatMap((id) => this.sessionsOf(p, id, eff[id]));
  }

  project(projectId: string): ProjectAgents {
    const p = this.projects.get(projectId);
    const d = this.defaults();
    const eff = this.effective(p);
    return {
      agents: AGENT_IDS.map((id) => ({
        id,
        name: AGENTS[id].name,
        defaults: d.agents[id],
        override: p.agents[id] ?? {},
        effective: eff[id],
        sessions: this.sessionsOf(p, id, eff[id]).map(({ name, cwd }) => ({ name, cwd })),
      })),
      browser: { default: d.browser, override: p.browser },
    };
  }

  setProject(
    projectId: string,
    agents: AgentOverrides,
    browser: boolean | null,
    actor: Actor,
  ): ProjectAgents {
    // Drop empty overrides so "reset" leaves nothing behind.
    const clean: AgentOverrides = {};
    for (const [id, o] of Object.entries(agents)) {
      const kept = Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== undefined));
      if (Object.keys(kept).length) clean[id as AgentId] = kept;
    }
    this.projects.setAgents(projectId, clean, browser, actor);
    this.onChange(projectId);
    return this.project(projectId);
  }

  // ---- what a box gets

  /** The agentbox block every agent reads: the box, then global, then project instructions. */
  instructions(p: Project): string {
    const runs = this.helpers.runs(p.id);
    const helpers = runs.map((h) => helperForBox(h, p.id, this.opts.kvmGid));
    const toolchains = [...new Set(p.repos.flatMap((r) => r.toolchains))];
    const browser = this.browser(p);
    const lines: string[] = [
      "# agentbox",
      "",
      `You work in the agentbox box of the project "${p.name}" (${p.id}), as user dev with sudo.`,
      "The user manages the box in the agentbox web UI; ask them when something there must change.",
      "",
      "## Layout",
      "",
      p.repos.length
        ? `- Repositories in /src: ${p.repos.map((r) => `${r.name} (base branch ${r.baseBranch})`).join(", ")}.`
        : "- /src has no repositories yet.",
      "- Your session name is in $AGENTBOX_SESSION_NAME. agentbox resumes the session by that name; don't rename it.",
      "- These survive restarts and recreates: /src, /home/dev, /opt/tools. Everything else (apt packages, /tmp, /etc) is lost on a recreate: tell the user what to add to the project instead.",
      toolchains.length
        ? `- Toolchains: ${toolchains.join(", ")} (in /opt/tools). Node, git, gh, jq and ripgrep are always there.`
        : "- Node, git, gh, jq and ripgrep are installed; more toolchains are set per repository in the project.",
      `- Limits: ${p.box.cpus} CPUs, ${p.box.memoryGb} GB memory. \`free\` and \`nproc\` show the host; the real limit is in /sys/fs/cgroup/memory.max.`,
      "",
      "## Talking to the user",
      "",
      "- The MCP server `agentbox` has `ask_user`: use it for decisions you can't make yourself. With `blocking: false` you keep working and the answer arrives later as a message. Set `needs_human: true` when only a person may answer.",
    ];
    if (helpers.length) {
      lines.push(
        "",
        "## Helpers",
        "",
        "Containers next to this box, reachable by name:",
        "",
        ...helpers.map(
          (h) =>
            `- \`${h.name}\` (${h.plugin}${h.shared ? ", shared with other projects" : ""}): ${h.info}`,
        ),
        "",
        "`agentbox` MCP tools: `helpers` lists them, `helper_logs` and `helper_restart` where the plugin allows it, `lease` and `release` reserve a shared helper before you change it. The same is available as the `agentbox-box` command.",
      );
    }
    const git = this.gitOf(p.id);
    if (git.github || git.forges?.length || git.committer || git.coAuthors.length) {
      lines.push("", "## Git", "");
      if (git.github) {
        lines.push(
          `- git and gh are signed in to ${git.github.host} for this project's repositories (agentbox renews the token). Other repositories are not reachable.`,
        );
      }
      if (git.forges?.length) {
        lines.push(
          `- git is signed in to ${git.forges.join(", ")} for this project's repositories there. Tasks don't open pull or merge requests on these hosts themselves: agentbox does when they call task_complete.`,
        );
      }
      if (git.committer) {
        lines.push(`- You commit as ${git.committer.name} <${git.committer.email}>.`);
      }
      if (git.coAuthors.length) {
        lines.push(
          `- Every commit gets Co-authored-by trailers for ${git.coAuthors.map((c) => c.name).join(", ")}; a git hook adds them. Don't remove them or commit with --no-verify.`,
        );
      }
    }
    const appPorts = this.appPorts(p.id);
    lines.push("", "## Trying what you build", "");
    if (appPorts.length) {
      lines.push(
        `- Ports ${appPorts.join(", ")} are published on the host with the same number: run an app the user should try on 0.0.0.0:<port> and give them http://<host>:<port> (they know the host).`,
        "- `app_ports` in the MCP server `agentbox` says which of them are free; other sessions use them too.",
      );
    } else {
      lines.push("- No ports are published for this box; the user sees apps through the preview.");
    }
    lines.push(
      '- The user sees every port you listen on in the web UI with a screenshot taken on localhost in this box. `announce_port` tells them what runs there ("dev server of web").',
    );
    if (browser) {
      lines.push(
        "",
        "## Browser",
        "",
        "The MCP server `browser` (Playwright) opens pages, also on localhost in this box: click through what you build, take screenshots, read the console.",
      );
    }
    if (p.desktop.enabled) {
      lines.push(
        "",
        "## Desktop",
        "",
        "A desktop runs on DISPLAY=:0; GUI apps you start show up there and the user can watch it in the web UI.",
      );
    }
    const knowledge = this.knowledgeOf(p.id);
    if (knowledge?.vaults.length) {
      const own = knowledge.vaults.find((v) => v.own);
      lines.push(
        "",
        "## Knowledge",
        "",
        "Vaults of Markdown notes ([[wiki links]], frontmatter, #tags) that outlive this session and reach other projects. The MCP server `agentbox` has `knowledge_search`, `knowledge_list`, `knowledge_read` and `knowledge_vaults`; read before you start on something, so you don't learn it twice.",
        `- Vaults: ${knowledge.vaults.map((v) => `${v.id} (${v.name}: ${v.level === "read" ? "read" : v.level === "notebook" ? "read, notebook" : "read, notebook, proposals"})`).join(", ")}.`,
        "- `notebook/` is your scratch pad: `notebook_write` and `notebook_delete` freely (findings, plans, open questions).",
        "- `knowledge/` is what holds (decisions and why, how to build and run things, pitfalls, conventions, contracts between repositories): change it with `knowledge_propose`; a person approves it. One note per topic, link related notes with [[…]], say which repositories a note is about (frontmatter `repos:`).",
        "- Never put credentials or personal data into notes.",
      );
      if (own) lines.push(`- This project's own vault is ${own.id}.`);
      lines.push(
        "- A read-only copy of every vault you may read is in ~/knowledge/<vault id> (updated within a minute of a change), for grep and reading many notes at once. Don't edit it: write with the tools.",
      );
      if (knowledge.always.trim()) {
        lines.push("", "### Always applies", "", knowledge.always.trim());
      }
    }
    const global = this.instructionsSettings().instructions.trim();
    if (global) lines.push("", "## Instructions", "", global);
    if (p.instructions.trim()) lines.push("", "## Project instructions", "", p.instructions.trim());
    return `${lines.join("\n")}\n`;
  }

  boxConfig(projectId: string): BoxConfig {
    const p = this.projects.get(projectId);
    const eff = this.effective(p);
    const runs = this.helpers.runs(projectId);
    const mcp: BoxConfig["mcp"] = {
      agentbox: { command: "agentboxd", args: ["mcp"], env: {} },
    };
    for (const h of runs.map((r) => helperForBox(r, projectId, this.opts.kvmGid))) {
      if (!h.mcp) continue;
      const [command, ...args] = h.mcp.command ?? [];
      mcp[h.mcp.name] = h.mcp.url
        ? { url: h.mcp.url }
        : { command: command ?? "true", args, env: h.mcp.env ?? {} };
    }
    const browser = this.browser(p);
    if (browser) {
      mcp.browser = {
        command: "npx",
        args: [
          "-y",
          `@playwright/mcp@${BROWSER_MCP_VERSION}`,
          ...(p.desktop.enabled ? [] : ["--headless"]),
          "--browser",
          "chromium",
        ],
        env: {
          PLAYWRIGHT_BROWSERS_PATH: "/opt/tools/ms-playwright",
          ...(p.desktop.enabled ? { DISPLAY: ":0" } : {}),
        },
      };
    }
    const files: BoxConfig["files"] = [];
    for (const f of [...this.instructionsSettings().files, ...p.files]) {
      if (f.secret) {
        const v = this.projects.secretValue(projectId, f.secret);
        if (v !== null) files.push({ path: f.path, content: v, mode: 0o600 });
      } else {
        files.push({ path: f.path, content: f.content ?? "", mode: 0o644 });
      }
    }
    return {
      project: { id: p.id, name: p.name },
      agents: AGENT_IDS.map((id) => ({
        id,
        enabled: eff[id].enabled,
        packages: AGENTS[id].packages,
        install: AGENTS[id].install,
        credentials: AGENTS[id].credentials,
        instructions: AGENTS[id].instructions,
        mcp: AGENTS[id].mcp,
      })),
      instructions: this.instructions(p),
      files,
      git: this.gitOf(projectId),
      plugins: this.pluginsOf(projectId, (a) => eff[a].enabled),
      mcp,
      browser,
      desktop: p.desktop,
      vscode: this.opts.vscodeWeb && p.vscode.browser ? { engine: p.vscode.engine } : null,
      knowledge: (this.knowledgeOf(projectId)?.vaults ?? []).map((v) => ({
        id: v.id,
        head: v.head,
      })),
    };
  }
}
