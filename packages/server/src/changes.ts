import {
  type Actor,
  type ChangesAgainst,
  type ChangesCommit,
  type ChangesDiscard,
  type ChangesResult,
  type changesCommentsSchema,
  type FileDiff,
  type GitRepoRef,
  type ProjectChanges,
  type RepoChanges,
  reviewMessage,
  TASK_FINAL,
  type Task,
} from "@agentbox/shared";
import type { z } from "zod";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { HttpError } from "./errors.ts";
import type { Links } from "./link.ts";
import type { Projects } from "./projects.ts";
import type { Sessions } from "./sessions.ts";
import type { Tasks } from "./tasks.ts";

const conflict = (msg: string) => new HttpError(409, "conflict", msg);
const notFound = (msg: string) => new HttpError(404, "not_found", msg);

/**
 * Project › Changes: what changed in the checkouts in /src or in a task's worktrees, read from
 * the running box; review comments go to the agent as a chat message; the checkouts can be
 * committed, discarded and pushed from here.
 */
export class Changes {
  constructor(
    private s: {
      db: Db;
      projects: Projects;
      tasks: Tasks;
      links: Links;
      sessions: Sessions;
    },
  ) {}

  /** The repositories to look at: the checkouts, or the task's worktrees. */
  private refs(project: string, task?: string | null): { refs: GitRepoRef[]; task: Task | null } {
    const p = this.s.projects.get(project);
    const base = new Map(p.repos.map((r) => [r.name, r.baseBranch]));
    if (!task) {
      return {
        refs: p.repos.map((r) => ({ repo: r.name, dir: `/src/${r.name}`, base: r.baseBranch })),
        task: null,
      };
    }
    const t = this.task(project, task);
    if (t.worktrees !== "kept") {
      throw conflict(
        t.worktrees === "removed"
          ? "The task's worktrees were removed"
          : "The task has no worktrees yet",
      );
    }
    return {
      refs: t.repos.map((r) => ({ repo: r, dir: `${t.folder}/${r}`, base: base.get(r) ?? "main" })),
      task: t,
    };
  }

  private task(project: string, id: string): Task {
    let t: Task;
    try {
      t = this.s.tasks.get(id);
    } catch {
      throw notFound(`No task ${id}`);
    }
    if (t.project !== project) throw notFound(`No task ${id} in ${project}`);
    return t;
  }

  private ref(project: string, repo: string, task?: string | null): GitRepoRef {
    const r = this.refs(project, task).refs.find((x) => x.repo === repo);
    if (!r) throw notFound(`No repository ${repo}${task ? ` in task ${task}` : ""}`);
    return r;
  }

  async list(
    project: string,
    q: { task?: string | null; against?: ChangesAgainst },
  ): Promise<ProjectChanges> {
    const { refs } = this.refs(project, q.task);
    const against = q.against ?? (q.task ? "base" : "working");
    const repos = refs.length
      ? await this.s.links.request<RepoChanges[]>(
          project,
          { op: "git.changes", repos: refs, against },
          60_000,
        )
      : [];
    return { project, task: q.task ?? null, against, repos };
  }

  async diff(
    project: string,
    q: {
      task?: string | null;
      repo: string;
      path: string;
      oldPath?: string | null;
      against?: ChangesAgainst;
    },
  ): Promise<FileDiff> {
    const ref = this.ref(project, q.repo, q.task);
    const against = q.against ?? (q.task ? "base" : "working");
    const d = await this.s.links.request<Omit<FileDiff, "repo" | "path" | "against">>(project, {
      op: "git.diff",
      repo: ref,
      against,
      path: q.path,
      oldPath: q.oldPath ?? null,
    });
    return { repo: q.repo, path: q.path, against, ...d };
  }

  /**
   * Sends review comments to an agent as one chat message: a task's agent, or a session of the
   * project for the checkouts.
   */
  comments(project: string, body: z.output<typeof changesCommentsSchema>, actor: Actor): string {
    const text = reviewMessage(body.comments, body.note);
    let session: string;
    if (body.task) {
      const t = this.task(project, body.task);
      if (!t.session) throw conflict("The task has not started yet");
      if (TASK_FINAL.has(t.state)) {
        // over: the agent still gets it, the task stays as it is
        this.s.links.prompt(t.session, text, actor);
      } else {
        this.s.tasks.followUp(t.id, text, actor);
      }
      session = t.session;
    } else {
      if (!body.session) throw new HttpError(400, "invalid", "Choose the session to send them to");
      const r = this.s.sessions.row(body.session);
      if (r.projectId !== project) throw notFound(`No session ${body.session} in ${project}`);
      this.s.links.prompt(body.session, text, actor);
      session = body.session;
    }
    record(this.s.db, actor, "changes.comments", project, {
      session,
      task: body.task ?? null,
      comments: body.comments.length,
    });
    return session;
  }

  async commit(project: string, body: ChangesCommit, actor: Actor): Promise<ChangesResult> {
    const ref = this.ref(project, body.repo);
    const r = await this.s.links.request<ChangesResult>(
      project,
      {
        op: "git.commit",
        repo: ref,
        message: body.message,
        ...(body.paths ? { paths: body.paths } : {}),
      },
      150_000,
    );
    record(this.s.db, actor, "changes.commit", project, {
      repo: body.repo,
      commit: r.commit,
      files: body.paths?.length ?? null,
    });
    if (!body.push) return r;
    const pushed = await this.push(project, body.repo, actor);
    return { commit: r.commit, output: `${r.output}\n${pushed.output}`.trim() };
  }

  async discard(project: string, body: ChangesDiscard, actor: Actor): Promise<ChangesResult> {
    const ref = this.ref(project, body.repo);
    const r = await this.s.links.request<ChangesResult>(project, {
      op: "git.discard",
      repo: ref,
      paths: body.paths,
    });
    record(this.s.db, actor, "changes.discard", project, {
      repo: body.repo,
      paths: body.paths.slice(0, 50),
    });
    return r;
  }

  async push(project: string, repo: string, actor: Actor): Promise<ChangesResult> {
    const ref = this.ref(project, repo);
    const r = await this.s.links.request<ChangesResult>(
      project,
      { op: "git.push", repo: ref },
      150_000,
    );
    record(this.s.db, actor, "changes.push", project, { repo });
    return r;
  }
}
