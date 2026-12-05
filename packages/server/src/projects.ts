import {
  type Actor,
  type AgentOverrides,
  DEFAULT_BASE_BRANCH,
  DEFAULT_BOX,
  DEFAULT_DESKTOP,
  DEFAULT_VSCODE,
  type Desktop,
  type FileEntry,
  MANUAL_SOURCE,
  type Project,
  type ProjectCreate,
  type ProjectPatch,
  type ProjectSource,
  RESERVED_PROJECT_IDS,
  type Repo,
  type RepoInput,
  type RepoPatch,
  repoKey,
  repoNameFromUrl,
  type SecretDecl,
  slugify,
  type VsCode,
} from "@agentbox/shared";
import { and, asc, eq, max, sql } from "drizzle-orm";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { projects, repos } from "./db/schema.ts";
import { badRequest, conflict, notFound } from "./errors.ts";
import type { Vault } from "./vault.ts";

/** Vault scope of a project's secrets. */
export const projectSecretScope = (id: string) => `project:${id}`;

type ProjectRow = typeof projects.$inferSelect;
type RepoRow = typeof repos.$inferSelect;

const nowIso = () => new Date().toISOString();

function toRepo(r: RepoRow): Repo {
  return {
    id: r.id,
    name: r.name,
    url: r.url,
    baseBranch: r.baseBranch,
    setup: r.setup,
    toolchains: r.toolchains,
    inTasks: r.inTasks,
  };
}

/** Reads the stored source; rows from before `kind` existed are repository quickstarts or manual. */
export function readSource(raw: unknown): ProjectSource {
  if (!raw || typeof raw !== "object") return MANUAL_SOURCE;
  if ("kind" in raw) return raw as ProjectSource;
  return { kind: "repo", ...(raw as Omit<Extract<ProjectSource, { kind: "repo" }>, "kind">) };
}

function toProject(
  p: ProjectRow,
  rs: RepoRow[],
  status: Project["status"],
  setSecrets: Set<string>,
): Project {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    box: { cpus: p.boxCpus, memoryGb: p.boxMemoryGb },
    repos: rs.map(toRepo),
    status,
    source: readSource(p.source),
    agents: (p.agents ?? {}) as AgentOverrides,
    browser: p.browser ?? null,
    instructions: p.instructions,
    files: (p.files ?? []) as FileEntry[],
    secrets: ((p.secretDecls ?? []) as SecretDecl[]).map((d) => ({
      ...d,
      set: setSecrets.has(d.name),
    })),
    desktop: { ...DEFAULT_DESKTOP, ...((p.desktop as Desktop | null) ?? {}) },
    vscode: { ...DEFAULT_VSCODE, ...((p.vscode as VsCode | null) ?? {}) },
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

/** Picks a free name: `name`, `name-2`, `name-3`, … */
function freeName(base: string, taken: Set<string>, maxLen = 100): string {
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, maxLen - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export class Projects {
  /** Where a project's box stands; set by the box service. */
  statusOf: (id: string) => Project["status"] = () => "stopped";

  constructor(
    private db: Db,
    private vault: Vault,
  ) {}

  private storedSecrets(id: string): Set<string> {
    return new Set(this.vault.names(projectSecretScope(id)));
  }

  list(): Project[] {
    const ps = this.db.select().from(projects).orderBy(sql`lower(${projects.name})`).all();
    const rs = this.db.select().from(repos).orderBy(asc(repos.position)).all();
    return ps.map((p) =>
      toProject(
        p,
        rs.filter((r) => r.projectId === p.id),
        this.statusOf(p.id),
        this.storedSecrets(p.id),
      ),
    );
  }

  get(id: string): Project {
    const p = this.db.select().from(projects).where(eq(projects.id, id)).get();
    if (!p) throw notFound(`Project "${id}"`);
    const rs = this.db
      .select()
      .from(repos)
      .where(eq(repos.projectId, id))
      .orderBy(asc(repos.position))
      .all();
    return toProject(p, rs, this.statusOf(id), this.storedSecrets(id));
  }

  private takenIds(): Set<string> {
    const ids = new Set(
      this.db
        .select({ id: projects.id })
        .from(projects)
        .all()
        .map((r) => r.id),
    );
    for (const r of RESERVED_PROJECT_IDS) ids.add(r);
    return ids;
  }

  /** Suggests a free project ID for a name. */
  suggestId(name: string): string {
    return freeName(slugify(name), this.takenIds(), 40);
  }

  create(input: ProjectCreate, actor: Actor): Project {
    const taken = this.takenIds();
    let id: string;
    if (input.id) {
      if (taken.has(input.id)) throw conflict(`The project ID "${input.id}" is already taken`);
      id = input.id;
    } else {
      id = freeName(slugify(input.name), taken, 40);
    }
    const box = input.box ?? DEFAULT_BOX;
    this.db.transaction((tx) => {
      tx.insert(projects)
        .values({
          id,
          name: input.name,
          description: input.description ?? "",
          boxCpus: box.cpus,
          boxMemoryGb: box.memoryGb,
          source: input.source ?? MANUAL_SOURCE,
          agents: input.agents ?? {},
          browser: input.browser ?? null,
          instructions: input.instructions ?? "",
          files: input.files ?? [],
          secretDecls: (input.secrets ?? []).map(({ value: _v, ...d }) => d),
          desktop: input.desktop ?? null,
          vscode: input.vscode ? { ...DEFAULT_VSCODE, ...input.vscode } : null,
        })
        .run();
      const declared = new Set<string>();
      for (const s of input.secrets ?? []) {
        if (declared.has(s.name)) throw badRequest(`The secret ${s.name} is listed twice`);
        declared.add(s.name);
      }
      for (const f of input.files ?? []) {
        if (f.secret && !declared.has(f.secret)) {
          throw badRequest(`${f.path} uses the secret ${f.secret}, which is not declared`);
        }
      }
      const names = new Set<string>();
      const keys = new Set<string>();
      (input.repos ?? []).forEach((r, position) => {
        const key = repoKey(r.url);
        if (keys.has(key)) throw badRequest(`The repository ${r.url} is listed twice`);
        keys.add(key);
        const name = freeName(r.name ?? repoNameFromUrl(r.url), names);
        names.add(name);
        tx.insert(repos)
          .values(this.repoValues(id, position, name, r))
          .run();
      });
    });
    for (const s of input.secrets ?? []) {
      if (s.value) this.vault.set(projectSecretScope(id), s.name, s.value);
    }
    record(this.db, actor, "project.create", id, {
      name: input.name,
      repos: (input.repos ?? []).map((r) => r.url),
      origin: input.source?.kind ?? "manual",
      ...(input.source?.kind === "repo"
        ? { source: input.source.repo, commit: input.source.commit }
        : {}),
    });
    return this.get(id);
  }

  private repoValues(projectId: string, position: number, name: string, r: RepoInput) {
    return {
      projectId,
      position,
      name,
      url: r.url,
      baseBranch: r.baseBranch ?? DEFAULT_BASE_BRANCH,
      setup: r.setup ?? null,
      toolchains: r.toolchains ?? [],
      inTasks: r.inTasks ?? true,
    };
  }

  update(id: string, patch: ProjectPatch, actor: Actor): Project {
    const p = this.get(id);
    if (patch.files) this.checkFiles(patch.files, p.secrets);
    this.db
      .update(projects)
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.box ? { boxCpus: patch.box.cpus, boxMemoryGb: patch.box.memoryGb } : {}),
        ...(patch.instructions !== undefined ? { instructions: patch.instructions } : {}),
        ...(patch.files !== undefined ? { files: patch.files } : {}),
        ...(patch.desktop !== undefined ? { desktop: patch.desktop } : {}),
        ...(patch.vscode !== undefined
          ? { vscode: { ...this.get(id).vscode, ...patch.vscode } }
          : {}),
        updatedAt: nowIso(),
      })
      .where(eq(projects.id, id))
      .run();
    // The audit log gets what changed, not file contents.
    const { files, instructions, ...rest } = patch;
    record(this.db, actor, "project.update", id, {
      ...rest,
      ...(files ? { files: files.map((f) => f.path) } : {}),
      ...(instructions !== undefined ? { instructions: `${instructions.length} characters` } : {}),
    });
    return this.get(id);
  }

  private checkFiles(files: FileEntry[], secrets: SecretDecl[]): void {
    const names = new Set(secrets.map((s) => s.name));
    const paths = new Set<string>();
    for (const f of files) {
      if (paths.has(f.path)) throw badRequest(`${f.path} is listed twice`);
      paths.add(f.path);
      if (f.secret && !names.has(f.secret)) {
        throw badRequest(`${f.path} uses the secret ${f.secret}, which is not declared`);
      }
    }
  }

  setAgents(id: string, agents: AgentOverrides, browser: boolean | null, actor: Actor): Project {
    this.get(id);
    this.db
      .update(projects)
      .set({ agents, browser, updatedAt: nowIso() })
      .where(eq(projects.id, id))
      .run();
    record(this.db, actor, "project.agents", id, { agents, browser });
    return this.get(id);
  }

  /** Replaces the declared secrets; values of removed ones are deleted. */
  setSecrets(id: string, decls: SecretDecl[], actor: Actor): Project {
    const p = this.get(id);
    const names = new Set(decls.map((d) => d.name));
    if (names.size !== decls.length) throw badRequest("A secret is listed twice");
    const used = p.files.find((f) => f.secret && !names.has(f.secret));
    if (used) throw badRequest(`${used.path} still uses the secret ${used.secret}`);
    this.db
      .update(projects)
      .set({ secretDecls: decls, updatedAt: nowIso() })
      .where(eq(projects.id, id))
      .run();
    for (const s of p.secrets) {
      if (!names.has(s.name)) this.vault.remove(projectSecretScope(id), s.name);
    }
    record(this.db, actor, "project.secrets", id, { secrets: [...names] });
    return this.get(id);
  }

  setSecretValue(id: string, name: string, value: string | null, actor: Actor): Project {
    const p = this.get(id);
    if (!p.secrets.some((s) => s.name === name)) throw notFound(`Secret "${name}"`);
    if (value === null) this.vault.remove(projectSecretScope(id), name);
    else this.vault.set(projectSecretScope(id), name, value);
    record(this.db, actor, value === null ? "secret.clear" : "secret.set", id, { name });
    return this.get(id);
  }

  secretValue(id: string, name: string): string | null {
    return this.vault.get(projectSecretScope(id), name);
  }

  remove(id: string, actor: Actor): void {
    this.get(id);
    this.db.delete(projects).where(eq(projects.id, id)).run();
    record(this.db, actor, "project.delete", id);
  }

  /** Copies the configuration, never data. */
  clone(id: string, name: string, newId: string | undefined, actor: Actor): Project {
    const p = this.get(id);
    const copy = this.create(
      {
        ...(newId ? { id: newId } : {}),
        name,
        description: p.description,
        box: p.box,
        repos: p.repos.map(({ id: _id, ...r }) => r),
        source: p.source,
        agents: p.agents,
        browser: p.browser,
        instructions: p.instructions,
        files: p.files,
        // Declarations only: secret values stay with the original.
        secrets: p.secrets.map(({ set: _set, ...d }) => d),
        desktop: p.desktop,
        vscode: p.vscode,
      },
      actor,
    );
    record(this.db, actor, "project.clone", copy.id, { from: id });
    return copy;
  }

  addRepo(projectId: string, input: RepoInput, actor: Actor): Project {
    const p = this.get(projectId);
    if (p.repos.some((r) => repoKey(r.url) === repoKey(input.url))) {
      throw conflict("This repository is already part of the project");
    }
    const names = new Set(p.repos.map((r) => r.name));
    if (input.name && names.has(input.name)) {
      throw conflict(`A repository folder "${input.name}" already exists`);
    }
    const name = input.name ?? freeName(repoNameFromUrl(input.url), names);
    const pos =
      this.db
        .select({ m: max(repos.position) })
        .from(repos)
        .where(eq(repos.projectId, projectId))
        .get()?.m ?? -1;
    this.db
      .insert(repos)
      .values(this.repoValues(projectId, pos + 1, name, input))
      .run();
    this.touch(projectId);
    record(this.db, actor, "repo.add", projectId, { url: input.url, name });
    return this.get(projectId);
  }

  updateRepo(projectId: string, repoId: number, patch: RepoPatch, actor: Actor): Project {
    const p = this.get(projectId);
    const repo = p.repos.find((r) => r.id === repoId);
    if (!repo) throw notFound("Repository");
    if (patch.name && patch.name !== repo.name && p.repos.some((r) => r.name === patch.name)) {
      throw conflict(`A repository folder "${patch.name}" already exists`);
    }
    this.db
      .update(repos)
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.baseBranch !== undefined ? { baseBranch: patch.baseBranch } : {}),
        ...(patch.setup !== undefined ? { setup: patch.setup || null } : {}),
        ...(patch.toolchains !== undefined ? { toolchains: patch.toolchains } : {}),
        ...(patch.inTasks !== undefined ? { inTasks: patch.inTasks } : {}),
      })
      .where(and(eq(repos.id, repoId), eq(repos.projectId, projectId)))
      .run();
    this.touch(projectId);
    record(this.db, actor, "repo.update", projectId, { repo: repo.name, ...patch });
    return this.get(projectId);
  }

  removeRepo(projectId: string, repoId: number, actor: Actor): Project {
    const p = this.get(projectId);
    const repo = p.repos.find((r) => r.id === repoId);
    if (!repo) throw notFound("Repository");
    this.db
      .delete(repos)
      .where(and(eq(repos.id, repoId), eq(repos.projectId, projectId)))
      .run();
    this.touch(projectId);
    record(this.db, actor, "repo.remove", projectId, { repo: repo.name, url: repo.url });
    return this.get(projectId);
  }

  private touch(id: string): void {
    this.db.update(projects).set({ updatedAt: nowIso() }).where(eq(projects.id, id)).run();
  }
}
