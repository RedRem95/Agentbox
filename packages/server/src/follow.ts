import {
  type Actor,
  AGENT_IDS,
  type AgentboxFile,
  type AgentId,
  type AgentSettings,
  DEFAULT_BOX,
  DEFAULT_DESKTOP,
  DEFAULT_VSCODE,
  type Follow,
  formatMemoryLabel,
  type Helper,
  type HelperInput,
  type Project,
  parseAgentboxFile,
  parseMemoryGb,
  pendingSections,
  QUICKSTART_FILE,
  type Repo,
  repoKey,
  repoNameFromUrl,
  type SuggestionSection,
  type Suggestions,
  type VsCode,
} from "@agentbox/shared";
import { eq } from "drizzle-orm";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { projects as projectsTable } from "./db/schema.ts";
import { badRequest, notFound } from "./errors.ts";
import type { Helpers } from "./helpers.ts";
import type { Projects } from "./projects.ts";
import { type GitOptions, lsRemote, openRepo } from "./quickstart/git.ts";

/** What is stored in projects.follow. */
interface FollowState {
  /** null: off. */
  repoId: number | null;
  /** null: the repository's base branch. */
  branch: string | null;
  /** The file the project is up to date with (the "file as last read"). */
  commit: string | null;
  file: string | null;
  checkedAt: string | null;
  error: string | null;
  incoming: { commit: string; file: string; readAt: string } | null;
  offer: { repoId: number } | null;
  /** Last commit seen per repository, to notice a repository that gains the file. */
  seen: Record<string, string>;
}

type Section = SuggestionSection["key"];

interface RepoView {
  url: string;
  name?: string;
  baseBranch?: string;
  setup?: string | null;
  toolchains?: string[];
  inTasks?: boolean;
}
interface HelperView {
  plugin: string;
  shared: boolean;
  cpus?: number;
  memoryGb?: number;
}
interface View {
  box?: { cpus: number; memoryGb: number };
  repos: Map<string, RepoView>;
  helpers: Map<string, HelperView>;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const show = (v: unknown): string | null =>
  v === undefined || v === null ? null : Array.isArray(v) ? v.join(", ") || "none" : String(v);

function fileView(file: AgentboxFile, followedUrl: string): View {
  const repos = new Map<string, RepoView>();
  repos.set(repoKey(followedUrl), {
    url: followedUrl,
    ...(file.base_branch ? { baseBranch: file.base_branch } : {}),
    ...(file.setup !== undefined ? { setup: file.setup } : {}),
    ...(file.toolchains ? { toolchains: file.toolchains } : {}),
    ...(file.in_tasks !== undefined ? { inTasks: file.in_tasks } : {}),
  });
  for (const r of file.repos ?? []) {
    if (repoKey(r.url) === repoKey(followedUrl)) continue;
    repos.set(repoKey(r.url), {
      url: r.url,
      ...(r.name ? { name: r.name } : {}),
      ...(r.base_branch ? { baseBranch: r.base_branch } : {}),
      ...(r.setup !== undefined ? { setup: r.setup } : {}),
      ...(r.toolchains ? { toolchains: r.toolchains } : {}),
      ...(r.in_tasks !== undefined ? { inTasks: r.in_tasks } : {}),
    });
  }
  const helpers = new Map<string, HelperView>();
  for (const [name, h] of Object.entries(file.helpers ?? {})) {
    const mem = h.memory !== undefined ? parseMemoryGb(h.memory) : null;
    helpers.set(name, {
      plugin: h.plugin,
      shared: h.shared === true,
      ...(h.cpus ? { cpus: h.cpus } : {}),
      ...(mem ? { memoryGb: mem } : {}),
    });
  }
  const box = file.box
    ? {
        cpus: file.box.cpus ?? DEFAULT_BOX.cpus,
        memoryGb:
          (file.box.memory !== undefined ? parseMemoryGb(file.box.memory) : null) ??
          DEFAULT_BOX.memoryGb,
      }
    : undefined;
  return { box, repos, helpers };
}

function projectView(p: Project, helpers: Helper[]): View {
  return {
    box: p.box,
    repos: new Map(
      p.repos.map((r) => [
        repoKey(r.url),
        {
          url: r.url,
          name: r.name,
          baseBranch: r.baseBranch,
          setup: r.setup,
          toolchains: r.toolchains,
          inTasks: r.inTasks,
        },
      ]),
    ),
    helpers: new Map(
      helpers.map((h) => [
        h.name,
        { plugin: h.plugin, shared: h.shared, cpus: h.cpus, memoryGb: h.memoryGb },
      ]),
    ),
  };
}

interface Change {
  section: Section;
  label: string;
  current: string | null;
  next: string | null;
  conflict: boolean;
  apply: () => void;
}

const REPO_FIELDS = [
  ["baseBranch", "base branch"],
  ["setup", "setup"],
  ["toolchains", "toolchains"],
  ["inTasks", "in tasks"],
] as const;
const HELPER_FIELDS = [
  ["cpus", "CPUs"],
  ["memoryGb", "memory"],
] as const;

/**
 * Projects follow one `.agentbox.yaml`: its repository and a remote branch. A newer file is
 * compared with the one the project was last brought up to date with and with the project as it is
 * now; changes show as suggestions, or as conflicts where the project was changed too.
 */
export class Follows {
  private timer: ReturnType<typeof setInterval> | null = null;

  /** Agent settings as they apply to a project (defaults plus its changes); set by the app. */
  effectiveAgents: (p: Project) => { agents: Record<AgentId, AgentSettings>; browser: boolean } =
    () => {
      throw new Error("not wired");
    };

  constructor(
    private db: Db,
    private projects: Projects,
    private helpers: Helpers,
    private git: GitOptions,
  ) {}

  /** Checks every project every few hours. */
  start(everyMs = 6 * 3600_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.checkAll(), everyMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private load(p: Project): FollowState {
    const row = this.db
      .select({ follow: projectsTable.follow })
      .from(projectsTable)
      .where(eq(projectsTable.id, p.id))
      .get();
    const stored = row?.follow as FollowState | null | undefined;
    if (stored) return { ...stored, seen: stored.seen ?? {}, offer: stored.offer ?? null };
    // Default: a project made from a repository follows that repository's base branch.
    const src = p.source;
    const repo =
      src.kind === "repo" ? p.repos.find((r) => repoKey(r.url) === repoKey(src.repo)) : undefined;
    return {
      repoId: repo?.id ?? null,
      branch: null,
      commit: src.kind === "repo" && repo ? src.commit : null,
      file: src.kind === "repo" && repo ? src.file : null,
      checkedAt: null,
      error: null,
      incoming: null,
      offer: null,
      seen: {},
    };
  }

  private save(id: string, s: FollowState): void {
    this.db.update(projectsTable).set({ follow: s }).where(eq(projectsTable.id, id)).run();
  }

  private repoOf(p: Project, s: FollowState): Repo | null {
    return s.repoId === null ? null : (p.repos.find((r) => r.id === s.repoId) ?? null);
  }

  project(id: string): Project {
    return this.projects.get(id);
  }

  view(id: string): Follow {
    const p = this.projects.get(id);
    const s = this.load(p);
    const repo = this.repoOf(p, s);
    if (s.repoId !== null && !repo) {
      // The followed repository was removed from the project.
      s.repoId = null;
      s.incoming = null;
      s.error = "The followed repository was removed from the project, so following stopped.";
      this.save(id, s);
    }
    const offered = s.offer ? p.repos.find((r) => r.id === s.offer?.repoId) : undefined;
    return {
      repoId: repo?.id ?? null,
      repoName: repo?.name ?? null,
      branch: repo ? (s.branch ?? repo.baseBranch) : null,
      commit: s.commit,
      checkedAt: s.checkedAt,
      error: s.error,
      incoming: s.incoming ? { commit: s.incoming.commit, readAt: s.incoming.readAt } : null,
      offer: !repo && offered ? { repoId: offered.id, repoName: offered.name } : null,
    };
  }

  /** Starts, changes or stops following. */
  async set(
    id: string,
    input: { repoId: number | null; branch?: string },
    actor: Actor,
  ): Promise<Follow> {
    const p = this.projects.get(id);
    const s = this.load(p);
    if (input.repoId === null) {
      Object.assign(s, { repoId: null, incoming: null, error: null });
      this.save(id, s);
      record(this.db, actor, "follow.stop", id);
      return this.view(id);
    }
    const repo = p.repos.find((r) => r.id === input.repoId);
    if (!repo) throw notFound("Repository");
    const branch = input.branch && input.branch !== repo.baseBranch ? input.branch : null;
    if (s.repoId !== repo.id || s.branch !== branch) {
      // Another file: there is no earlier version to compare with.
      Object.assign(s, {
        repoId: repo.id,
        branch,
        commit: null,
        file: null,
        incoming: null,
        error: null,
        offer: null,
      });
    }
    this.save(id, s);
    record(this.db, actor, "follow.set", id, {
      repo: repo.name,
      branch: branch ?? repo.baseBranch,
    });
    return this.check(id);
  }

  /** Reads the followed file if its branch moved. Never throws; errors land in `error`. */
  async check(id: string): Promise<Follow> {
    const p = this.projects.get(id);
    const s = this.load(p);
    const repo = this.repoOf(p, s);
    s.checkedAt = new Date().toISOString();
    try {
      if (!repo) {
        await this.lookForOffers(p, s);
      } else {
        const branch = s.branch ?? repo.baseBranch;
        const commit = await lsRemote(repo.url, branch, this.git);
        if (!commit) throw new Error(`There is no branch ${branch} in ${repo.name}`);
        if (commit !== s.commit && commit !== s.incoming?.commit) {
          const file = await this.readFile(repo.url, branch);
          if (file === null) throw new Error(`${repo.name} has no ${QUICKSTART_FILE} on ${branch}`);
          parseAgentboxFile(file);
          if (file === s.file) {
            s.commit = commit;
            s.incoming = null;
          } else {
            s.incoming = { commit, file, readAt: new Date().toISOString() };
          }
        }
        s.error = null;
      }
    } catch (e) {
      s.error = (e as Error).message;
    }
    this.save(id, s);
    return this.view(id);
  }

  async checkAll(): Promise<void> {
    for (const p of this.projects.list()) await this.check(p.id);
  }

  private async readFile(url: string, branch: string): Promise<string | null> {
    const repo = await openRepo(url, { ...this.git, branch });
    try {
      return await repo.read(QUICKSTART_FILE);
    } finally {
      await repo.close();
    }
  }

  /** Not following: notice when one of the repositories gets a file. */
  private async lookForOffers(p: Project, s: FollowState): Promise<void> {
    for (const r of p.repos.slice(0, 10)) {
      const commit = await lsRemote(r.url, r.baseBranch, this.git).catch(() => null);
      if (!commit || s.seen[r.id] === commit) continue;
      s.seen[r.id] = commit;
      if ((await this.readFile(r.url, r.baseBranch).catch(() => null)) !== null) {
        s.offer = { repoId: r.id };
        return;
      }
    }
  }

  // ---- suggestions

  private changes(
    p: Project,
    s: FollowState,
    actor: Actor,
  ): { changes: Change[]; kept: string[] } | null {
    const repo = this.repoOf(p, s);
    if (!repo || !s.incoming) return null;
    const next = fileView(parseAgentboxFile(s.incoming.file).file, repo.url);
    let oldFile: AgentboxFile | null = null;
    try {
      oldFile = s.file ? parseAgentboxFile(s.file).file : null;
    } catch {
      oldFile = null;
    }
    const old = oldFile ? fileView(oldFile, repo.url) : null;
    const helpers = this.helpers.list(p.id);
    const cur = projectView(p, helpers);
    const changes: Change[] = [];
    /** Three-way: changed in the file only → suggestion, on both sides → conflict. */
    const decide = (oldV: unknown, nextV: unknown, curV: unknown) => {
      if (old && same(oldV, nextV)) return null;
      if (same(curV, nextV)) return null;
      return { conflict: Boolean(old) && !same(curV, oldV) };
    };

    // Box resources
    if (next.box) {
      const d = decide(old?.box, next.box, cur.box);
      if (d) {
        const box = next.box;
        changes.push({
          section: "box",
          label: "CPUs and memory",
          current: cur.box ? `${cur.box.cpus} CPUs, ${formatMemoryLabel(cur.box.memoryGb)}` : null,
          next: `${box.cpus} CPUs, ${formatMemoryLabel(box.memoryGb)}`,
          conflict: d.conflict,
          apply: () => this.projects.update(p.id, { box }, actor),
        });
      }
    }

    // Repositories
    for (const [key, n] of next.repos) {
      const c = cur.repos.get(key);
      const o = old?.repos.get(key);
      const name = c?.name ?? n.name ?? repoNameFromUrl(n.url);
      if (!c) {
        if (old && o) continue; // removed in the project on purpose
        changes.push({
          section: "repos",
          label: `Add ${name}`,
          current: null,
          next: n.url,
          conflict: false,
          apply: () =>
            this.projects.addRepo(
              p.id,
              {
                url: n.url,
                ...(n.name ? { name: n.name } : {}),
                ...(n.baseBranch ? { baseBranch: n.baseBranch } : {}),
                ...(n.setup !== undefined ? { setup: n.setup } : {}),
                ...(n.toolchains ? { toolchains: n.toolchains } : {}),
                ...(n.inTasks !== undefined ? { inTasks: n.inTasks } : {}),
              },
              actor,
            ),
        });
        continue;
      }
      const repoId = p.repos.find((r) => repoKey(r.url) === key)?.id as number;
      for (const [field, label] of REPO_FIELDS) {
        if (n[field] === undefined) continue;
        const d = decide(o?.[field], n[field], c[field]);
        if (!d) continue;
        changes.push({
          section: "repos",
          label: `${name}: ${label}`,
          current: show(c[field]),
          next: show(n[field]),
          conflict: d.conflict,
          apply: () => this.projects.updateRepo(p.id, repoId, { [field]: n[field] }, actor),
        });
      }
    }
    if (old) {
      for (const [key, o] of old.repos) {
        const c = cur.repos.get(key);
        if (next.repos.has(key) || !c) continue;
        const repoId = p.repos.find((r) => repoKey(r.url) === key)?.id as number;
        changes.push({
          section: "repos",
          label: `Remove ${c.name ?? repoNameFromUrl(o.url)}`,
          current: c.url,
          next: null,
          conflict: false,
          apply: () => this.projects.removeRepo(p.id, repoId, actor),
        });
      }
    }

    // Helpers
    for (const [name, n] of next.helpers) {
      const c = cur.helpers.get(name);
      const o = old?.helpers.get(name);
      const input: HelperInput = {
        name,
        plugin: n.plugin,
        shared: n.shared,
        ...(n.cpus ? { cpus: n.cpus } : {}),
        ...(n.memoryGb ? { memoryGb: n.memoryGb } : {}),
      };
      const what = `${n.plugin}${n.shared ? ", shared" : ""}`;
      if (!c) {
        if (old && o) continue;
        changes.push({
          section: "helpers",
          label: `Add ${name}`,
          current: null,
          next: what,
          conflict: false,
          apply: () => this.helpers.add(p.id, input, actor),
        });
        continue;
      }
      const kindChanged = decide(
        o && { plugin: o.plugin, shared: o.shared },
        { plugin: n.plugin, shared: n.shared },
        {
          plugin: c.plugin,
          shared: c.shared,
        },
      );
      if (kindChanged) {
        changes.push({
          section: "helpers",
          label: `${name}: plugin`,
          current: `${c.plugin}${c.shared ? ", shared" : ""}`,
          next: what,
          conflict: kindChanged.conflict,
          apply: () => {
            this.helpers.remove(p.id, name, actor);
            this.helpers.add(p.id, input, actor);
          },
        });
        continue;
      }
      for (const [field, label] of HELPER_FIELDS) {
        if (n[field] === undefined) continue;
        const d = decide(o?.[field], n[field], c[field]);
        if (!d) continue;
        const fmt = (v: number | undefined) =>
          v === undefined ? null : field === "memoryGb" ? formatMemoryLabel(v) : String(v);
        changes.push({
          section: "helpers",
          label: `${name}: ${label}`,
          current: fmt(c[field]),
          next: fmt(n[field]),
          conflict: d.conflict,
          apply: () => this.helpers.update(p.id, name, { [field]: n[field] }, actor),
        });
      }
    }
    if (old) {
      for (const [name, o] of old.helpers) {
        if (next.helpers.has(name) || !cur.helpers.has(name)) continue;
        changes.push({
          section: "helpers",
          label: `Remove ${name}`,
          current: o.plugin,
          next: null,
          conflict: false,
          apply: () => this.helpers.remove(p.id, name, actor),
        });
      }
    }

    // Agents, browser, desktop, declared secrets
    const nextFile = parseAgentboxFile(s.incoming.file).file;
    const eff = this.effectiveAgents(p);
    const fresh = () => this.projects.get(p.id);
    const AGENT_FIELDS = ["enabled", "start", "resume", "prefix", "suffix"] as const;
    for (const id of AGENT_IDS) {
      const n = nextFile.agents?.[id];
      if (!n) continue;
      const o = oldFile?.agents?.[id];
      for (const f of AGENT_FIELDS) {
        if (n[f] === undefined) continue;
        // Not in the earlier file and not changed in the project: it was the default.
        const was = o?.[f] ?? (p.agents[id]?.[f] === undefined ? eff.agents[id][f] : undefined);
        const d = decide(was, n[f], eff.agents[id][f]);
        if (!d) continue;
        changes.push({
          section: "agents",
          label: `${id}: ${f}`,
          current: show(eff.agents[id][f]),
          next: show(n[f]),
          conflict: d.conflict,
          apply: () => {
            const q = fresh();
            this.projects.setAgents(
              p.id,
              { ...q.agents, [id]: { ...q.agents[id], [f]: n[f] } },
              q.browser,
              actor,
            );
          },
        });
      }
    }
    if (nextFile.browser !== undefined) {
      const was = oldFile?.browser ?? (p.browser === null ? eff.browser : undefined);
      const d = decide(was, nextFile.browser, eff.browser);
      if (d) {
        const b = nextFile.browser;
        changes.push({
          section: "agents",
          label: "Browser for agents",
          current: eff.browser ? "on" : "off",
          next: b ? "on" : "off",
          conflict: d.conflict,
          apply: () => {
            const q = fresh();
            this.projects.setAgents(p.id, q.agents, b, actor);
          },
        });
      }
    }
    if (nextFile.desktop) {
      const nd = { ...DEFAULT_DESKTOP, ...nextFile.desktop };
      const od = { ...DEFAULT_DESKTOP, ...(oldFile?.desktop ?? {}) };
      const d = decide(od, nd, p.desktop);
      if (d && /^\d{3,4}x\d{3,4}$/.test(nd.resolution)) {
        const label = (x: typeof nd) =>
          x.enabled ? `on, ${x.resolution}${x.rustdesk ? ", RustDesk" : ""}` : "off";
        changes.push({
          section: "agents",
          label: "Desktop",
          current: label(p.desktop),
          next: label(nd),
          conflict: d.conflict,
          apply: () => this.projects.update(p.id, { desktop: nd }, actor),
        });
      }
    }
    if (nextFile.vscode) {
      const nv = { ...DEFAULT_VSCODE, ...nextFile.vscode };
      const ov = { ...DEFAULT_VSCODE, ...(oldFile?.vscode ?? {}) };
      const d = decide(ov, nv, p.vscode);
      if (d) {
        changes.push({
          section: "agents",
          label: "VS Code",
          current: vscodeLabel(p.vscode),
          next: vscodeLabel(nv),
          conflict: d.conflict,
          apply: () => this.projects.update(p.id, { vscode: nv }, actor),
        });
      }
    }
    for (const sec of nextFile.secrets ?? []) {
      if (p.secrets.some((x) => x.name === sec.name)) continue;
      if (oldFile?.secrets?.some((x) => x.name === sec.name)) continue; // removed on purpose
      changes.push({
        section: "agents",
        label: `Add secret ${sec.name}`,
        current: null,
        next: sec.env ? `env ${sec.env}` : sec.name,
        conflict: false,
        apply: () => {
          const q = fresh();
          this.projects.setSecrets(
            p.id,
            [
              ...q.secrets.map(({ set: _s, ...d }) => d),
              { name: sec.name, description: sec.description ?? "", env: sec.env ?? null },
            ],
            actor,
          );
        },
      });
    }

    // Sections agentbox doesn't apply from a followed file: only reported.
    const reported = (f: AgentboxFile) => [
      ...pendingSections(f),
      ...(f.instructions ? [{ section: "Instructions", items: [f.instructions] }] : []),
      ...(f.files?.length
        ? [{ section: "Files", items: f.files.map((x) => JSON.stringify(x)) }]
        : []),
    ];
    const keptNext = reported(nextFile);
    const keptOld = oldFile ? reported(oldFile) : [];
    const kept = keptNext
      .filter(
        (k) =>
          !same(
            k,
            keptOld.find((o) => o.section === k.section),
          ),
      )
      .map((k) => k.section);
    for (const o of keptOld)
      if (!keptNext.some((k) => k.section === o.section)) kept.push(o.section);
    return { changes, kept };
  }

  suggestions(id: string): Suggestions | null {
    const p = this.projects.get(id);
    const s = this.load(p);
    if (!s.incoming) return null;
    const result = this.changes(p, s, { kind: "system", name: "agentbox", via: "system" });
    if (!result) return null;
    const titles: Record<Section, string> = {
      box: "Box",
      repos: "Repositories",
      helpers: "Helpers",
      agents: "Agents",
    };
    const sections: SuggestionSection[] = (["box", "repos", "helpers", "agents"] as const)
      .map((key) => {
        const items = result.changes.filter((c) => c.section === key);
        return {
          key,
          title: titles[key],
          conflict: items.some((i) => i.conflict),
          items: items.map(({ label, current, next, conflict }) => ({
            label,
            current,
            next,
            conflict,
          })),
        };
      })
      .filter((x) => x.items.length > 0);
    return { commit: s.incoming.commit, readAt: s.incoming.readAt, sections, kept: result.kept };
  }

  /**
   * Takes the chosen sections from the new file; the others keep the project's values. Afterwards
   * the new file is the one the project is up to date with.
   */
  apply(id: string, sections: Section[], actor: Actor): { notes: string[] } {
    const p = this.projects.get(id);
    const s = this.load(p);
    if (!s.incoming) throw badRequest("There are no suggestions to apply");
    const result = this.changes(p, s, actor);
    const notes: string[] = [];
    for (const c of result?.changes ?? []) {
      if (!sections.includes(c.section)) continue;
      try {
        c.apply();
      } catch (e) {
        notes.push(`${c.label}: ${(e as Error).message}`);
      }
    }
    record(this.db, actor, "follow.apply", id, { commit: s.incoming.commit, sections, notes });
    s.commit = s.incoming.commit;
    s.file = s.incoming.file;
    s.incoming = null;
    this.save(id, s);
    return { notes };
  }
}

/** "browser (OpenVSCode Server), Remote-SSH", or "off". */
function vscodeLabel(v: VsCode): string {
  const parts = [
    ...(v.browser
      ? [`browser (${v.engine === "microsoft" ? "Microsoft VS Code" : "OpenVSCode Server"})`]
      : []),
    ...(v.remote ? ["Remote-SSH"] : []),
  ];
  return parts.length ? parts.join(", ") : "off";
}
