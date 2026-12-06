import {
  type Actor,
  type BoxConfig,
  DEFAULT_GIT_IDENTITY,
  DEFAULT_PROJECT_GIT,
  type EffectiveGit,
  effectiveCoAuthors,
  type GitIdentity,
  gitIdentitySchema,
  type ProjectGit,
  type ProjectGitInfo,
  projectGitSchema,
} from "@agentbox/shared";
import { eq } from "drizzle-orm";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { projects } from "./db/schema.ts";
import { notFound } from "./errors.ts";
import type { GitHub } from "./github.ts";
import type { Settings } from "./vault.ts";

/** Who commits in the boxes and with which co-authors: defaults, and per project. */
export class Identity {
  /** Hosts of other forges the project has repositories on (set by the app). */
  forgeHosts: (project: string) => string[] = () => [];

  constructor(
    private db: Db,
    private settings: Settings,
    private github: GitHub,
  ) {}

  defaults(): GitIdentity {
    const raw = this.settings.get<unknown>("git");
    const parsed = gitIdentitySchema.safeParse(raw);
    return parsed.success ? parsed.data : DEFAULT_GIT_IDENTITY;
  }

  setDefaults(v: GitIdentity, actor: Actor): GitIdentity {
    this.settings.set("git", v);
    record(this.db, actor, "settings.git", null, {
      committer: v.committer.mode,
      coAuthors: v.coAuthors.map((c) => c.login ?? c.name),
    });
    return this.defaults();
  }

  private own(project: string): ProjectGit {
    const r = this.db
      .select({ git: projects.git })
      .from(projects)
      .where(eq(projects.id, project))
      .get();
    if (!r) throw notFound("Project");
    const parsed = projectGitSchema.safeParse(r.git);
    return parsed.success ? parsed.data : DEFAULT_PROJECT_GIT;
  }

  project(project: string): ProjectGitInfo {
    return {
      own: this.own(project),
      effective: this.effective(project),
      defaults: this.defaults(),
    };
  }

  setProject(project: string, v: ProjectGit, actor: Actor): ProjectGitInfo {
    this.own(project);
    this.db.update(projects).set({ git: v }).where(eq(projects.id, project)).run();
    record(this.db, actor, "project.git", project, {
      committer: v.committer?.mode ?? "default",
      coAuthors: v.coAuthors.mode,
    });
    return this.project(project);
  }

  effective(project: string): EffectiveGit {
    const d = this.defaults();
    const own = this.own(project);
    const c = own.committer ?? d.committer;
    const committer =
      c.mode === "custom"
        ? { name: c.name, email: c.email }
        : c.mode === "app"
          ? this.github.bot()
          : null;
    return { committer, coAuthors: effectiveCoAuthors(d.coAuthors, own.coAuthors) };
  }

  /** The `git` part of a box's configuration. */
  boxConfig(project: string): BoxConfig["git"] {
    const e = this.effective(project);
    return {
      committer: e.committer,
      coAuthors: e.coAuthors.map(({ name, email }) => ({ name, email })),
      github: this.github.connected() ? { host: this.github.host() } : null,
      forges: this.forgeHosts(project),
    };
  }
}
