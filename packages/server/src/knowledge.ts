import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  type Actor,
  atLeast,
  type KnowledgeGraph,
  type KnowledgeLevel,
  type KnowledgeProposal,
  type KnowledgeRule,
  type KnowledgeVault,
  MATCH_END,
  MATCH_START,
  type Note,
  type NoteSearchHit,
  type NoteSummary,
  notePathProblem,
  type ProjectVault,
  parseNote,
  secretIn,
} from "@agentbox/shared";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import {
  knowledgeNotes,
  knowledgeProposals,
  knowledgeRules,
  knowledgeVaults,
  projects,
} from "./db/schema.ts";
import type { Embeddings } from "./embeddings.ts";
import { badRequest, conflict, HttpError, notFound } from "./errors.ts";
import type { Questions } from "./sessions.ts";

/**
 * The knowledge net (docs/CONCEPTS.md › Knowledge). Each vault is a git repository under
 * `<data>/knowledge/<id>`, its notes Markdown in `notebook/` and `knowledge/`. agentbox is the only
 * writer of the working tree; people push through git (Obsidian) and the index is rebuilt then.
 * The table `knowledge_notes` mirrors the files for search, lists and links.
 */

const nowIso = () => new Date().toISOString();
const sha = (t: string) => createHash("sha1").update(t).digest("hex");
const MAX_NOTE = 200_000;
/** Characters of `always` notes that go into the instructions, per project. */
const ALWAYS_BUDGET = 12_000;

export const projectVaultId = (project: string) => `project-${project}`;

/** Who writes: a person or an agent; becomes the commit's author. */
export interface Writer {
  name: string;
  email: string;
  actor: Actor;
}

export function writerOf(actor: Actor): Writer {
  return { name: actor.name, email: `${actor.name.replace(/[^\w.-]/g, "-")}@agentbox`, actor };
}

/** An agent in a box: its project, and the session and agent when it says which. */
export interface AgentCaller {
  project: string;
  session: string | null;
  agent: string | null;
  task: string | null;
  label: string;
}

type VaultRow = typeof knowledgeVaults.$inferSelect;
type NoteRow = typeof knowledgeNotes.$inferSelect;
type ProposalRow = typeof knowledgeProposals.$inferSelect;

export class Knowledge {
  /** Something changed that boxes of a project (null: all) should get: the `always` notes. */
  onChange: (project: string | null) => void = () => {};
  /** Search by meaning, when an embedding API is set up (set by the app). */
  embeddings: Embeddings | null = null;
  /** The session's agent was told about a decision (set by the app). */
  onDecided: (p: KnowledgeProposal) => void = () => {};

  constructor(
    private db: Db,
    private root: string,
    private questions: Questions,
  ) {
    mkdirSync(root, { recursive: true });
  }

  // ---------------------------------------------------------------- git

  dir(id: string): string {
    return join(this.root, id);
  }

  private git(id: string, args: string[], env: Record<string, string> = {}): string {
    const r = Bun.spawnSync(["git", ...args], {
      cwd: this.dir(id),
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: this.root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (r.exitCode !== 0) {
      throw new Error(
        `git ${args[0]}: ${r.stderr.toString().trim() || r.stdout.toString().trim()}`,
      );
    }
    return r.stdout.toString();
  }

  /** Creates the repository with its two areas, once. */
  private initRepo(v: { id: string; name: string; description: string }): void {
    const dir = this.dir(v.id);
    if (existsSync(join(dir, ".git"))) return;
    mkdirSync(dir, { recursive: true });
    this.git(v.id, ["init", "-q", "-b", "main"]);
    // people push into this working tree; agentbox keeps it clean
    this.git(v.id, ["config", "receive.denyCurrentBranch", "updateInstead"]);
    this.git(v.id, ["config", "core.quotePath", "false"]);
    writeFileSync(
      join(dir, "README.md"),
      `# ${v.name}\n\n${v.description ? `${v.description}\n\n` : ""}A knowledge vault of agentbox, readable with Obsidian.\n\n- \`notebook/\`: agents' scratch pad; they write and delete here freely.\n- \`knowledge/\`: what holds; agents propose changes, a person approves them.\n`,
    );
    for (const area of ["notebook", "knowledge"]) {
      mkdirSync(join(dir, area), { recursive: true });
      writeFileSync(join(dir, area, ".gitkeep"), "");
    }
    this.commit(v.id, ["."], "Create the vault", {
      name: "agentbox",
      email: "agentbox@agentbox",
      actor: { kind: "system", name: "agentbox", via: "system" },
    });
  }

  private commit(id: string, paths: string[], message: string, w: Writer): boolean {
    this.git(id, ["add", "-A", "--", ...paths]);
    const staged = Bun.spawnSync(["git", "diff", "--cached", "--quiet"], { cwd: this.dir(id) });
    if (staged.exitCode === 0) return false;
    this.git(id, ["commit", "-q", "-m", message], {
      GIT_AUTHOR_NAME: w.name,
      GIT_AUTHOR_EMAIL: w.email,
      GIT_COMMITTER_NAME: "agentbox",
      GIT_COMMITTER_EMAIL: "agentbox@agentbox",
    });
    return true;
  }

  // ---------------------------------------------------------------- vaults

  private vaultView(r: VaultRow): KnowledgeVault {
    const notes =
      this.db
        .select({ n: sql<number>`count(*)` })
        .from(knowledgeNotes)
        .where(eq(knowledgeNotes.vaultId, r.id))
        .get()?.n ?? 0;
    const open =
      this.db
        .select({ n: sql<number>`count(*)` })
        .from(knowledgeProposals)
        .where(and(eq(knowledgeProposals.vaultId, r.id), eq(knowledgeProposals.state, "open")))
        .get()?.n ?? 0;
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      kind: r.kind as KnowledgeVault["kind"],
      project: r.projectId,
      autoApprove: r.autoApprove,
      notes,
      openProposals: open,
      createdAt: r.createdAt,
    };
  }

  private row(id: string): VaultRow {
    let r = this.db.select().from(knowledgeVaults).where(eq(knowledgeVaults.id, id)).get();
    if (!r && id.startsWith("project-")) {
      // a project's vault is made when first needed
      const project = id.slice("project-".length);
      if (this.db.select().from(projects).where(eq(projects.id, project)).get()) {
        this.projectVault(project);
        r = this.db.select().from(knowledgeVaults).where(eq(knowledgeVaults.id, id)).get();
      }
    }
    if (!r) throw notFound(`Vault ${id}`);
    return r;
  }

  vault(id: string): KnowledgeVault {
    return this.vaultView(this.row(id));
  }

  vaults(): KnowledgeVault[] {
    this.ensureProjectVaults();
    return this.db
      .select()
      .from(knowledgeVaults)
      .orderBy(knowledgeVaults.kind, knowledgeVaults.name)
      .all()
      .map((r) => this.vaultView(r));
  }

  /** The project a vault belongs to (access checks), or null for a global one. */
  projectOf(id: string): string | null {
    return (
      this.db
        .select({ p: knowledgeVaults.projectId })
        .from(knowledgeVaults)
        .where(eq(knowledgeVaults.id, id))
        .get()?.p ?? null
    );
  }

  /** Every project has a vault; made when first needed. */
  projectVault(project: string): KnowledgeVault {
    const id = projectVaultId(project);
    const have = this.db
      .select()
      .from(knowledgeVaults)
      .where(eq(knowledgeVaults.projectId, project))
      .get();
    if (have) {
      this.initRepo(have);
      return this.vaultView(have);
    }
    const p = this.db.select().from(projects).where(eq(projects.id, project)).get();
    if (!p) throw notFound(`Project ${project}`);
    const v = { id, name: p.name, description: `What agents learn in ${p.name}.` };
    this.initRepo(v);
    this.db
      .insert(knowledgeVaults)
      .values({ ...v, kind: "project", projectId: project })
      .onConflictDoNothing()
      .run();
    return this.vault(id);
  }

  private ensureProjectVaults(): void {
    const have = new Set(
      this.db
        .select({ p: knowledgeVaults.projectId })
        .from(knowledgeVaults)
        .all()
        .map((r) => r.p),
    );
    for (const p of this.db.select({ id: projects.id }).from(projects).all()) {
      if (!have.has(p.id)) this.projectVault(p.id);
    }
  }

  createGlobal(
    input: { id: string; name: string; description: string },
    actor: Actor,
  ): KnowledgeVault {
    if (input.id.startsWith("project-")) throw badRequest('"project-" is kept for project vaults');
    if (this.db.select().from(knowledgeVaults).where(eq(knowledgeVaults.id, input.id)).get()) {
      throw conflict(`A vault ${input.id} exists already`);
    }
    this.initRepo(input);
    this.db
      .insert(knowledgeVaults)
      .values({ ...input, kind: "global", projectId: null })
      .run();
    // every project reads a new global vault until the rules say otherwise
    this.db
      .insert(knowledgeRules)
      .values({ vaultId: input.id, project: "*", agent: "*", level: "read" })
      .run();
    record(this.db, actor, "knowledge.vault.create", null, { vault: input.id });
    this.reindex(input.id);
    this.onChange(null);
    return this.vault(input.id);
  }

  update(
    id: string,
    patch: { name?: string; description?: string; autoApprove?: boolean },
    actor: Actor,
  ): KnowledgeVault {
    this.row(id);
    this.db.update(knowledgeVaults).set(patch).where(eq(knowledgeVaults.id, id)).run();
    record(this.db, actor, "knowledge.vault.update", this.projectOf(id), { vault: id, ...patch });
    return this.vault(id);
  }

  remove(id: string, actor: Actor): void {
    const r = this.row(id);
    if (r.kind === "project") throw badRequest("A project's vault goes with the project");
    this.cancelProposals(id);
    this.db.delete(knowledgeVaults).where(eq(knowledgeVaults.id, id)).run();
    rmSync(this.dir(id), { recursive: true, force: true });
    record(this.db, actor, "knowledge.vault.delete", null, { vault: id });
    this.onChange(null);
  }

  /** A project was deleted: its vault's files go too (the rows went with the project). */
  forgetProject(project: string): void {
    rmSync(this.dir(projectVaultId(project)), { recursive: true, force: true });
  }

  // ---------------------------------------------------------------- who may do what

  rules(id: string): KnowledgeRule[] {
    this.row(id);
    return this.db
      .select()
      .from(knowledgeRules)
      .where(eq(knowledgeRules.vaultId, id))
      .all()
      .map((r) => ({ project: r.project, agent: r.agent, level: r.level as KnowledgeLevel }));
  }

  setRules(id: string, rules: KnowledgeRule[], actor: Actor): KnowledgeRule[] {
    this.row(id);
    const seen = new Set<string>();
    for (const r of rules) {
      const key = `${r.project}/${r.agent}`;
      if (seen.has(key)) throw badRequest(`Two rules for ${r.project} and ${r.agent}`);
      seen.add(key);
    }
    this.db.transaction((tx) => {
      tx.delete(knowledgeRules).where(eq(knowledgeRules.vaultId, id)).run();
      if (rules.length)
        tx.insert(knowledgeRules)
          .values(rules.map((r) => ({ vaultId: id, ...r })))
          .run();
    });
    record(this.db, actor, "knowledge.rules", this.projectOf(id), {
      vault: id,
      rules: rules.length,
    });
    this.onChange(null);
    return this.rules(id);
  }

  /**
   * What an agent of a project may do in a vault. The most specific rule wins (project and agent,
   * project, agent, everyone); without one, a project's own vault allows proposals and every
   * other vault nothing.
   */
  level(id: string, project: string, agent: string | null): KnowledgeLevel {
    const v = this.row(id);
    const rules = this.rules(id);
    const find = (p: string, a: string) => rules.find((r) => r.project === p && r.agent === a);
    const hit =
      (agent ? find(project, agent) : undefined) ??
      find(project, "*") ??
      (agent ? find("*", agent) : undefined) ??
      find("*", "*");
    if (hit) return hit.level;
    return v.projectId === project ? "propose" : "none";
  }

  /** The vaults a project's agent may at least read, with what it may do there. */
  vaultsFor(project: string, agent: string | null): ProjectVault[] {
    this.projectVault(project);
    return this.vaults()
      .map((v) => ({ ...v, level: this.level(v.id, project, agent) }))
      .filter((v) => v.level !== "none")
      .sort((a, b) => (a.project === project ? -1 : b.project === project ? 1 : 0));
  }

  need(id: string, c: AgentCaller, level: KnowledgeLevel): void {
    const have = this.level(id, c.project, c.agent);
    if (!atLeast(have, level)) {
      throw new HttpError(
        403,
        "forbidden",
        have === "none"
          ? `This agent has no access to the vault ${id}`
          : `This agent may only ${have === "read" ? "read" : "write the notebook of"} the vault ${id}`,
      );
    }
  }

  // ---------------------------------------------------------------- notes

  private checkPath(path: string): void {
    const problem = notePathProblem(path);
    if (problem) throw badRequest(problem);
  }

  private file(id: string, path: string): string {
    this.checkPath(path);
    return join(this.dir(id), path);
  }

  private current(id: string, path: string): string | null {
    const f = this.file(id, path);
    return existsSync(f) ? readFileSync(f, "utf8") : null;
  }

  private summary(r: NoteRow): NoteSummary {
    return {
      vault: r.vaultId,
      path: r.path,
      title: r.title,
      tags: r.tags,
      always: r.always,
      updatedAt: r.updatedAt,
      updatedBy: r.updatedBy,
    };
  }

  list(id: string, opts: { area?: string; tag?: string } = {}): NoteSummary[] {
    this.row(id);
    return this.db
      .select()
      .from(knowledgeNotes)
      .where(
        and(
          eq(knowledgeNotes.vaultId, id),
          opts.area ? sql`${knowledgeNotes.path} LIKE ${`${opts.area}/%`}` : undefined,
        ),
      )
      .orderBy(knowledgeNotes.path)
      .all()
      .filter((r) => !opts.tag || r.tags.includes(opts.tag))
      .map((r) => this.summary(r));
  }

  /** The path a [[target]] means in a vault: by path, or by file name like Obsidian. */
  private resolver(id: string): (target: string) => string | null {
    const rows = this.db
      .select({ path: knowledgeNotes.path })
      .from(knowledgeNotes)
      .where(eq(knowledgeNotes.vaultId, id))
      .all();
    const byPath = new Map(rows.map((r) => [r.path.replace(/\.md$/, "").toLowerCase(), r.path]));
    const byName = new Map<string, string>();
    for (const r of rows) {
      const name = (r.path.split("/").pop() ?? "").replace(/\.md$/, "").toLowerCase();
      // knowledge/ wins over notebook/ when both have the name
      if (!byName.has(name) || r.path.startsWith("knowledge/")) byName.set(name, r.path);
    }
    return (target) => {
      const t = target.replace(/\.md$/, "").toLowerCase();
      return byPath.get(t) ?? byName.get(t.split("/").pop() ?? t) ?? null;
    };
  }

  read(id: string, path: string): Note {
    const r = this.db
      .select()
      .from(knowledgeNotes)
      .where(and(eq(knowledgeNotes.vaultId, id), eq(knowledgeNotes.path, path)))
      .get();
    const content = this.current(id, path);
    if (!r || content === null) throw notFound(`Note ${path}`);
    const resolve = this.resolver(id);
    const backlinks = this.db
      .select()
      .from(knowledgeNotes)
      .where(and(eq(knowledgeNotes.vaultId, id), sql`${knowledgeNotes.path} != ${path}`))
      .all()
      .filter((n) => n.links.some((l) => resolve(l) === path))
      .map((n) => ({ path: n.path, title: n.title }));
    return {
      ...this.summary(r),
      content,
      hash: sha(content),
      links: r.links.map((target) => ({ target, path: resolve(target) })),
      backlinks,
    };
  }

  private index(id: string, path: string, content: string | null, by: string): void {
    if (content === null) {
      this.db
        .delete(knowledgeNotes)
        .where(and(eq(knowledgeNotes.vaultId, id), eq(knowledgeNotes.path, path)))
        .run();
      return;
    }
    const n = parseNote(path, content);
    const values = {
      title: n.title,
      tags: n.tags,
      links: n.links,
      always: n.always && path.startsWith("knowledge/"),
      body: n.body.slice(0, MAX_NOTE),
      hash: sha(content),
      updatedAt: nowIso(),
      updatedBy: by,
    };
    const row = this.db
      .insert(knowledgeNotes)
      .values({ vaultId: id, path, ...values })
      .onConflictDoUpdate({ target: [knowledgeNotes.vaultId, knowledgeNotes.path], set: values })
      .returning({ id: knowledgeNotes.id })
      .get();
    // sections for search by meaning (kept up to date even while embeddings are off)
    this.embeddings?.noteChanged(row.id, id, values.title, values.body);
  }

  private checkContent(content: string): void {
    if (content.length > MAX_NOTE) throw badRequest("A note can have at most 200,000 characters");
    const secret = secretIn(content);
    if (secret) {
      throw badRequest(`This looks like it contains ${secret}; keep credentials out of notes`);
    }
  }

  /** Writes (or with null, deletes) a note and commits it. `base` guards against lost updates. */
  write(
    id: string,
    path: string,
    content: string | null,
    w: Writer,
    opts: { base?: string | null; message?: string } = {},
  ): NoteSummary | null {
    const v = this.row(id);
    const before = this.current(id, path);
    if (opts.base !== undefined && opts.base !== (before === null ? null : sha(before))) {
      throw conflict(`${path} changed in the meantime; read it again`);
    }
    if (content !== null) this.checkContent(content);
    if (content === null && before === null) throw notFound(`Note ${path}`);
    const f = this.file(id, path);
    if (content === null) rmSync(f);
    else {
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, content);
    }
    const verb = content === null ? "Delete" : before === null ? "Add" : "Update";
    this.commit(id, [path], opts.message?.trim() || `${verb} ${path}`, w);
    this.index(id, path, content, w.name);
    record(this.db, w.actor, `knowledge.${content === null ? "delete" : "write"}`, v.projectId, {
      vault: id,
      path,
    });
    // boxes pull their copy, and `always` notes reach the instructions
    this.onChange(v.projectId);
    if (content === null) return null;
    return this.summary(
      this.db
        .select()
        .from(knowledgeNotes)
        .where(and(eq(knowledgeNotes.vaultId, id), eq(knowledgeNotes.path, path)))
        .get() as NoteRow,
    );
  }

  /** Reads the files again (after a git push): adds, updates and drops index rows. */
  reindex(id: string): void {
    const dir = this.dir(id);
    const found = new Map<string, string>();
    const walk = (rel: string) => {
      for (const name of readdirSync(join(dir, rel))) {
        if (name.startsWith(".")) continue;
        const r = rel ? `${rel}/${name}` : name;
        const st = statSync(join(dir, r));
        if (st.isDirectory()) walk(r);
        else if (name.endsWith(".md") && notePathProblem(r) === null && st.size <= MAX_NOTE) {
          found.set(r, readFileSync(join(dir, r), "utf8"));
        }
      }
    };
    for (const area of ["notebook", "knowledge"]) if (existsSync(join(dir, area))) walk(area);
    const have = new Map(
      this.db
        .select({ path: knowledgeNotes.path, hash: knowledgeNotes.hash })
        .from(knowledgeNotes)
        .where(eq(knowledgeNotes.vaultId, id))
        .all()
        .map((r) => [r.path, r.hash]),
    );
    const author = (path: string) => {
      try {
        return this.git(id, ["log", "-1", "--format=%an", "--", path]).trim() || "git";
      } catch {
        return "git";
      }
    };
    for (const [path, content] of found) {
      if (have.get(path) !== sha(content)) this.index(id, path, content, author(path));
    }
    for (const path of have.keys()) if (!found.has(path)) this.index(id, path, null, "git");
    this.onChange(this.projectOf(id));
  }

  /** The vault's current commit (boxes pull when it changes). */
  head(id: string): string {
    return this.git(id, ["rev-parse", "HEAD"]).trim();
  }

  history(
    id: string,
    path: string,
  ): { commit: string; at: string; author: string; message: string }[] {
    this.checkPath(path);
    const out = this.git(id, ["log", "-n", "50", "--format=%H%x09%aI%x09%an%x09%s", "--", path]);
    return out
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [commit = "", at = "", author = "", ...msg] = l.split("\t");
        return { commit, at, author, message: msg.join("\t") };
      });
  }

  /** A note as it was in a commit. */
  at(id: string, path: string, commit: string): string {
    this.checkPath(path);
    if (!/^[0-9a-f]{7,40}$/.test(commit)) throw badRequest("Not a commit");
    return this.git(id, ["show", `${commit}:${path}`]);
  }

  /** Full-text hits (trigram FTS5), best first. */
  private textSearch(q: string, vaults: string[], limit: number) {
    const words = q
      .split(/\s+/)
      .map((w) => w.trim())
      .filter((w) => [...w].length >= 3);
    if (!words.length || !vaults.length) return [];
    const fts = words.map((w) => `"${w.replace(/"/g, '""')}"`).join(" ");
    return this.db.all<{
      id: number;
      vault: string;
      path: string;
      title: string;
      snippet: string;
    }>(sql`
      SELECT n.id AS id, n.vault_id AS vault, n.path AS path, n.title AS title,
             snippet(search_notes, 1, ${MATCH_START}, ${MATCH_END}, '…', 24) AS snippet
      FROM search_notes JOIN knowledge_notes n ON n.id = search_notes.rowid
      WHERE search_notes MATCH ${fts} AND n.vault_id IN (${sql.join(
        vaults.map((v) => sql`${v}`),
        sql`, `,
      )})
      ORDER BY rank LIMIT ${limit}`);
  }

  /**
   * Notes for a query: full text, and by meaning when embeddings are set up. Both lists are
   * merged by reciprocal rank, so exact words and related ideas both come up.
   */
  async search(q: string, vaults: string[], limit = 30): Promise<NoteSearchHit[]> {
    const n = Math.min(Math.max(limit, 1), 100);
    const text = this.textSearch(q, vaults, n);
    const meaning = (await this.embeddings?.search(q, vaults, n)) ?? null;
    if (!meaning?.length) return text.map(({ id: _, ...h }) => ({ ...h, match: "text" as const }));
    const score = new Map<number, number>();
    const add = (id: number, rank: number) => {
      score.set(id, (score.get(id) ?? 0) + 1 / (60 + rank));
    };
    for (const [i, h] of text.entries()) add(h.id, i);
    for (const [i, h] of meaning.entries()) add(h.noteId, i);
    const byText = new Map(text.map((h) => [h.id, h]));
    const byMeaning = new Map(meaning.map((h) => [h.noteId, h]));
    const ids = [...score.keys()]
      .sort((a, b) => (score.get(b) ?? 0) - (score.get(a) ?? 0))
      .slice(0, n);
    const rows = this.db
      .select({
        id: knowledgeNotes.id,
        vault: knowledgeNotes.vaultId,
        path: knowledgeNotes.path,
        title: knowledgeNotes.title,
      })
      .from(knowledgeNotes)
      .where(inArray(knowledgeNotes.id, ids))
      .all();
    const row = new Map(rows.map((r) => [r.id, r]));
    return ids.flatMap((id) => {
      const r = row.get(id);
      if (!r) return [];
      const t = byText.get(id);
      const m = byMeaning.get(id);
      // a section found by meaning: its text without the title line
      const excerpt = (m?.text ?? "").split("\n").slice(1).join(" ").replace(/\s+/g, " ").trim();
      return [
        {
          vault: r.vault,
          path: r.path,
          title: r.title,
          snippet: t?.snippet ?? (excerpt.length > 180 ? `${excerpt.slice(0, 179)}…` : excerpt),
          match: t && m ? ("both" as const) : t ? ("text" as const) : ("meaning" as const),
        },
      ];
    });
  }

  graph(id: string): KnowledgeGraph {
    const rows = this.db.select().from(knowledgeNotes).where(eq(knowledgeNotes.vaultId, id)).all();
    const resolve = this.resolver(id);
    const edges: KnowledgeGraph["edges"] = [];
    for (const r of rows) {
      for (const l of r.links) {
        const to = resolve(l);
        if (to && to !== r.path) edges.push({ from: r.path, to });
      }
    }
    return {
      nodes: rows.map((r) => ({ path: r.path, title: r.title, area: r.path.split("/")[0] ?? "" })),
      edges,
    };
  }

  /** knowledge/ notes marked `always` in the vaults a project's agents read, for the instructions. */
  alwaysFor(project: string): string {
    const out: string[] = [];
    let left = ALWAYS_BUDGET;
    for (const v of this.vaultsFor(project, null)) {
      const notes = this.db
        .select()
        .from(knowledgeNotes)
        .where(and(eq(knowledgeNotes.vaultId, v.id), eq(knowledgeNotes.always, true)))
        .orderBy(knowledgeNotes.path)
        .all();
      for (const n of notes) {
        const text = `### ${n.title} (${v.name}: ${n.path})\n\n${n.body.trim()}\n`;
        if (text.length > left) {
          out.push(`(More notes marked always in ${v.name}; read them with knowledge_read.)`);
          return out.join("\n");
        }
        out.push(text);
        left -= text.length;
      }
    }
    return out.join("\n");
  }

  // ---------------------------------------------------------------- proposals

  private proposalView(r: ProposalRow): KnowledgeProposal {
    return {
      id: r.id,
      vault: r.vaultId,
      path: r.path,
      action: r.action as KnowledgeProposal["action"],
      content: r.content,
      before: r.before,
      reason: r.reason,
      state: r.state as KnowledgeProposal["state"],
      project: r.projectId,
      session: r.sessionId,
      task: r.taskId,
      agent: r.agent,
      question: r.questionId,
      decidedBy: r.decidedBy ?? null,
      createdAt: r.createdAt,
      decidedAt: r.decidedAt,
    };
  }

  proposal(id: number): KnowledgeProposal {
    const r = this.db.select().from(knowledgeProposals).where(eq(knowledgeProposals.id, id)).get();
    if (!r) throw notFound(`Proposal ${id}`);
    return this.proposalView(r);
  }

  proposals(
    filter: { vault?: string; state?: string; vaults?: string[] } = {},
  ): KnowledgeProposal[] {
    if (filter.vaults && !filter.vaults.length) return [];
    return this.db
      .select()
      .from(knowledgeProposals)
      .where(
        and(
          filter.vault ? eq(knowledgeProposals.vaultId, filter.vault) : undefined,
          filter.vaults ? inArray(knowledgeProposals.vaultId, filter.vaults) : undefined,
          filter.state ? eq(knowledgeProposals.state, filter.state) : undefined,
        ),
      )
      .orderBy(desc(knowledgeProposals.id))
      .limit(200)
      .all()
      .map((r) => this.proposalView(r));
  }

  /**
   * An agent wants to change knowledge/: applied at once in a vault with auto-approve, otherwise a
   * question for a person with the diff.
   */
  propose(
    id: string,
    c: AgentCaller,
    input: { path: string; content: string | null; reason: string; base?: string | null },
  ): KnowledgeProposal {
    if (!input.path.startsWith("knowledge/")) {
      throw badRequest("Proposals are for knowledge/; write notebook/ directly");
    }
    this.checkPath(input.path);
    this.need(id, c, "propose");
    const v = this.row(id);
    const before = this.current(id, input.path);
    if (input.content !== null) this.checkContent(input.content);
    if (input.content === null && before === null) throw notFound(`Note ${input.path}`);
    if (input.base !== undefined && input.base !== (before === null ? null : sha(before))) {
      throw conflict(`${input.path} changed in the meantime; read it again`);
    }
    const r = this.db
      .insert(knowledgeProposals)
      .values({
        vaultId: id,
        path: input.path,
        action: input.content === null ? "delete" : "write",
        content: input.content,
        before,
        baseHash: before === null ? null : sha(before),
        reason: input.reason.trim().slice(0, 2000),
        projectId: c.project,
        sessionId: c.session,
        taskId: c.task,
        agent: c.agent,
      })
      .returning()
      .get();
    if (v.autoApprove) {
      return this.decide(r.id, true, { kind: "system", name: "auto-approve", via: "system" });
    }
    const verb = input.content === null ? "delete" : before === null ? "add" : "change";
    const q = this.questions.ask(c.project, {
      session: c.session,
      kind: "permission",
      blocking: false,
      text: `${c.label} wants to ${verb} ${input.path} in the knowledge vault ${v.name}`,
      detail: `${input.reason.trim() ? `${input.reason.trim()}\n\n` : ""}${diffText(before, input.content)}`,
      options: [
        { id: "approve", label: "Approve", kind: "allow_once" },
        { id: "reject", label: "Reject", kind: "reject_once" },
      ],
      allowText: false,
      needsHuman: true,
      request: `${c.project}:knowledge:${r.id}`,
    });
    this.db
      .update(knowledgeProposals)
      .set({ questionId: q.id })
      .where(eq(knowledgeProposals.id, r.id))
      .run();
    return this.proposal(r.id);
  }

  /** Approves (applies) or rejects a proposal; a note changed since then makes it a conflict. */
  decide(pid: number, approve: boolean, actor: Actor): KnowledgeProposal {
    const r = this.db.select().from(knowledgeProposals).where(eq(knowledgeProposals.id, pid)).get();
    if (!r) throw notFound(`Proposal ${pid}`);
    if (r.state !== "open") throw conflict("This proposal was decided already");
    let state: KnowledgeProposal["state"] = approve ? "applied" : "rejected";
    if (approve) {
      const now = this.current(r.vaultId, r.path);
      if ((now === null ? null : sha(now)) !== r.baseHash) state = "conflict";
      else {
        const label = r.agent ? `${r.agent} (approved by ${actor.name})` : actor.name;
        this.write(
          r.vaultId,
          r.path,
          r.action === "delete" ? null : (r.content ?? ""),
          {
            name: label,
            email: `${(r.agent ?? "agent").replace(/[^\w.-]/g, "-")}@agentbox`,
            actor,
          },
          { message: r.reason.split("\n")[0]?.slice(0, 120) || undefined },
        );
      }
    }
    this.db
      .update(knowledgeProposals)
      .set({ state, decidedBy: actor, decidedAt: nowIso() })
      .where(eq(knowledgeProposals.id, pid))
      .run();
    record(this.db, actor, `knowledge.proposal.${state}`, r.projectId, {
      vault: r.vaultId,
      path: r.path,
      proposal: pid,
    });
    if (r.questionId && actor.via !== "system") {
      // decided outside the question (Knowledge tab): close it
      try {
        if (this.questions.get(r.questionId).state === "open") this.questions.cancel(r.questionId);
      } catch {
        // gone with its session
      }
    }
    const p = this.proposal(pid);
    this.onDecided(p);
    return p;
  }

  /** The question of a proposal was answered. */
  answered(request: string, option: string | null, actor: Actor): void {
    const id = Number(request.split(":knowledge:")[1]);
    if (!id) return;
    const r = this.db.select().from(knowledgeProposals).where(eq(knowledgeProposals.id, id)).get();
    if (r?.state !== "open") return;
    this.decide(id, option === "approve", {
      ...actor,
      via: actor.via === "system" ? "web" : actor.via,
    });
  }

  private cancelProposals(vault: string): void {
    for (const p of this.proposals({ vault, state: "open" })) {
      if (p.question) this.questions.cancel(p.question);
    }
  }
}

/** A plain line diff for the approval question (the web UI shows its own). */
export function diffText(before: string | null, after: string | null): string {
  if (before === null) return `New note:\n\n${after ?? ""}`.slice(0, 6000);
  if (after === null) return `Delete the note:\n\n${before}`.slice(0, 6000);
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  const out = [
    `@@ line ${start + 1} @@`,
    ...a.slice(Math.max(0, start - 2), start).map((l) => `  ${l}`),
    ...a.slice(start, endA + 1).map((l) => `- ${l}`),
    ...b.slice(start, endB + 1).map((l) => `+ ${l}`),
    ...a.slice(endA + 1, endA + 3).map((l) => `  ${l}`),
  ];
  return out.join("\n").slice(0, 6000);
}
