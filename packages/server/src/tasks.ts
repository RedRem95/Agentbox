import { randomBytes } from "node:crypto";
import {
  type Actor,
  AGENT_IDS,
  type AgentId,
  DEFAULT_TASK_SETTINGS,
  githubRepoOf,
  type Question,
  repoHostPath,
  type Session,
  type SessionState,
  TASK_FINAL,
  type Task,
  type TaskComplete,
  type TaskCreate,
  type TaskGroup,
  type TaskGroupCreate,
  type TaskGroupPick,
  type TaskResult,
  type TaskSettings,
  type TaskState,
  taskPermission,
} from "@agentbox/shared";
import { and, desc, eq, sql } from "drizzle-orm";
import type { Agents } from "./agents.ts";
import { record, SYSTEM } from "./audit.ts";
import type { Boxes } from "./boxes.ts";
import type { Db } from "./db/index.ts";
import { taskGroups, tasks } from "./db/schema.ts";
import { badRequest, conflict, notFound } from "./errors.ts";
import type { Forges } from "./forges.ts";
import type { GitHub } from "./github.ts";
import type { Links } from "./link.ts";
import type { Projects } from "./projects.ts";
import type { Push } from "./push.ts";
import { type GithubGet, type PrRef, type PrState, parsePr, prState } from "./review.ts";
import type { Questions, Sessions } from "./sessions.ts";
import type { Spaces } from "./spaces.ts";
import type { Settings, Vault } from "./vault.ts";
import type { Webhooks } from "./webhooks.ts";

type Row = typeof tasks.$inferSelect;
type Verify = TaskSettings["verify"];

const PORT_FIRST = 20_000;
const PORTS_EACH = 10;
const START_TIMEOUT_MS = 15 * 60_000;
/** How often pull requests of tasks in review are looked at. */
const REVIEW_EVERY_MS = 3 * 60_000;

/** Review watching, kept with the task. */
interface ReviewRow {
  lastCheck: string | null;
  via: "token" | "box" | null;
  error: string | null;
}

const newId = () => `t${randomBytes(5).toString("hex").slice(0, 7)}`;
const nowIso = () => new Date().toISOString();
const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export interface TaskServices {
  db: Db;
  projects: Projects;
  boxes: Boxes;
  links: Links;
  sessions: Sessions;
  questions: Questions;
  agents: Agents;
  spaces: Spaces;
  settings: Settings;
  webhooks: Webhooks;
  push: Push;
  vault: Vault;
  github: GitHub;
  forges: Forges;
}

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Tasks: started in worktrees of their own, followed through their session, ended only when
 * agentbox has checked the result itself. One follow-up when a turn ends without a result, then
 * the task is stalled; a hard runtime limit; the box is stopped afterwards if the task started it.
 */
export class Tasks {
  private preparing = new Set<string>();
  private lastReview = 0;
  private ticking: Promise<void> | null = null;

  /** The demo uses counted IDs, so screenshots stay the same. */
  private nextId: () => string = newId;

  constructor(
    private s: TaskServices,
    opts: { countedIds?: boolean } = {},
  ) {
    if (opts.countedIds) {
      let n = 0;
      this.nextId = () => `t${(++n).toString(16).padStart(6, "0")}`;
    }
  }

  // ---- settings

  settings(): TaskSettings {
    return { ...DEFAULT_TASK_SETTINGS, ...this.s.settings.get<Partial<TaskSettings>>("tasks") };
  }

  /**
   * Who opens a repository's pull requests: the agent with gh (GitHub), agentbox through its
   * token (another forge, Settings › Git), or nobody (a host agentbox has no access to).
   */
  private hosting(url: string): "github" | "forge" | "none" {
    if (githubRepoOf(url, "github.com") || githubRepoOf(url, this.s.github.host())) return "github";
    return this.s.forges.forUrl(url) ? "forge" : "none";
  }

  /** What counts as done for a task: its own rule (comparison variants), else the settings'. */
  private verifyOf(r: Row): Verify {
    return (r.verify as Verify | null) ?? this.settings().verify;
  }

  setSettings(next: TaskSettings, actor: Actor): TaskSettings {
    this.s.settings.set("tasks", next);
    record(this.s.db, actor, "settings.tasks", null, next as unknown as Record<string, unknown>);
    return this.settings();
  }

  // ---- reading

  private view(r: Row): Task {
    return {
      id: r.id,
      project: r.projectId,
      agent: r.agent as AgentId,
      model: r.model,
      title: r.title,
      prompt: r.prompt,
      state: r.state as TaskState,
      detail: r.detail,
      session: r.sessionId,
      sessionName: `task-${r.id}`,
      branch: `task/${r.id}`,
      folder: `/src/.tasks/${r.id}`,
      repos: r.repos,
      portBase: r.portBase,
      result: (r.result as TaskResult | null) ?? null,
      review: (r.review as ReviewRow | null) ?? null,
      followUps: r.followUps,
      startedBox: r.startedBox,
      worktrees: r.worktrees as Task["worktrees"],
      createdBy: r.createdBy as Actor,
      createdAt: r.createdAt,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
      deadline: r.deadline,
      group: r.groupId ?? null,
    };
  }

  private row(id: string): Row {
    const r = this.s.db.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!r) throw notFound("Task");
    return r;
  }

  get(id: string): Task {
    return this.view(this.row(id));
  }

  list(filter: { project?: string; state?: TaskState } = {}): Task[] {
    return this.s.db
      .select()
      .from(tasks)
      .where(
        and(
          filter.project ? eq(tasks.projectId, filter.project) : undefined,
          filter.state ? eq(tasks.state, filter.state) : undefined,
        ),
      )
      .orderBy(desc(tasks.createdAt))
      .all()
      .map((r) => this.view(r));
  }

  /** The task a session belongs to, if any. */
  private bySession(session: string): Row | undefined {
    return this.s.db.select().from(tasks).where(eq(tasks.sessionId, session)).get();
  }

  private update(id: string, set: Partial<Row>): Task {
    this.s.db.update(tasks).set(set).where(eq(tasks.id, id)).run();
    return this.get(id);
  }

  /** Moves a task to a new state, with the events that go with it. */
  private to(id: string, state: TaskState, detail: string | null = null, extra: Partial<Row> = {}) {
    const before = this.row(id);
    if (before.state === state && before.detail === detail && !Object.keys(extra).length) return;
    const final = TASK_FINAL.has(state);
    const t = this.update(id, {
      state,
      detail,
      ...(final && !before.finishedAt ? { finishedAt: nowIso() } : {}),
      ...extra,
    });
    if (before.state === state) return;
    record(this.s.db, SYSTEM, `task.${state}`, t.project, {
      task: t.id,
      ...(detail ? { detail } : {}),
    });
    const event =
      state === "needs_you"
        ? "task.needs_you"
        : state === "stalled"
          ? "task.stalled"
          : state === "in_review"
            ? "task.in_review"
            : state === "done"
              ? "task.done"
              : state === "cancelled"
                ? "task.cancelled"
                : null;
    if (event) this.s.webhooks.emit(event, t.project, { task: t });
    const project = this.projectName(t.project);
    const url = t.session ? `/sessions/${t.session}` : `/projects/${t.project}?tab=tasks`;
    if (state === "stalled" || state === "failed") {
      void this.s.push.send({
        event: "task_stalled",
        project,
        title: `Task ${state === "failed" ? "failed" : "stalled"} · ${project}`,
        body: `${t.title}: ${detail ?? "it needs you"}`,
        url,
        tag: `task-${t.id}`,
      });
    }
    if (state === "in_review") {
      const prs = t.result?.pullRequests ?? [];
      void this.s.push.send({
        event: "task_review",
        project,
        title: `Ready for review · ${project}`,
        body: prs.length
          ? `${t.title}: ${prs.map((p) => p.url.replace(/^https?:\/\/[^/]+\//, "")).join(", ")}`
          : t.title,
        url: `/projects/${t.project}?tab=tasks`,
        tag: `task-${t.id}`,
      });
    }
    if (state === "done" && before.state === "in_review") {
      void this.s.push.send({
        event: "pr_merged",
        project,
        title: `Merged · ${project}`,
        body: t.title,
        url: `/projects/${t.project}?tab=tasks`,
        tag: `task-${t.id}`,
      });
    }
    if (final || state === "in_review") void this.afterFinal(t);
  }

  private projectName(id: string): string {
    try {
      return this.s.projects.get(id).name;
    } catch {
      return id;
    }
  }

  // ---- creating and steering

  create(
    project: string,
    input: TaskCreate,
    actor: Actor,
    variant?: { group: string; verify: Verify | null },
  ): Task {
    const p = this.s.projects.get(project);
    const eff = this.s.agents.effective(p);
    const agent =
      input.agent ?? (["claude", ...AGENT_IDS] as AgentId[]).find((a) => eff[a]?.enabled) ?? null;
    if (!agent) throw badRequest("Turn on an agent for this project first");
    if (!eff[agent]?.enabled) throw badRequest(`${agent} is off in this project`);
    if (input.model) this.s.agents.checkModel(agent, input.model);
    const repos = p.repos.filter((r) => r.inTasks).map((r) => r.name);
    const id = this.nextId();
    const title = (input.title || input.prompt.split("\n")[0] || "Task").slice(0, 120);
    this.s.db
      .insert(tasks)
      .values({
        id,
        projectId: project,
        agent,
        model: input.model ?? null,
        title,
        prompt: input.prompt,
        repos,
        createdBy: actor,
        runtimeMinutes: input.runtimeMinutes ?? null,
        groupId: variant?.group ?? null,
        verify: variant?.verify ?? null,
      })
      .run();
    record(this.s.db, actor, "task.create", project, {
      task: id,
      agent,
      ...(input.model ? { model: input.model } : {}),
      title,
      ...(variant ? { group: variant.group } : {}),
    });
    const t = this.get(id);
    this.s.webhooks.emit("task.created", project, { task: t });
    void this.tick();
    return t;
  }

  cancel(id: string, actor: Actor): Task {
    const r = this.row(id);
    if (TASK_FINAL.has(r.state as TaskState)) throw conflict("The task is over already");
    if (r.sessionId) {
      try {
        this.s.links.cancel(r.sessionId, actor);
      } catch {
        // the box is gone; nothing to stop
      }
    }
    record(this.s.db, actor, "task.cancel", r.projectId, { task: id });
    this.to(id, "cancelled", null);
    return this.get(id);
  }

  // ---- comparing agents: one task, a variant per agent

  /**
   * Starts the same task for several agents. Each variant is a normal task (own worktrees,
   * branch, ports, database) that ends with a pushed branch; the user picks one afterwards.
   */
  createGroup(project: string, input: TaskGroupCreate, actor: Actor): TaskGroup {
    const seen = new Set<string>();
    const variants: { agent: AgentId; model: string | null }[] = [];
    for (const v of input.agents) {
      const one =
        typeof v === "string"
          ? { agent: v, model: null }
          : { agent: v.agent, model: v.model ?? null };
      const key = `${one.agent}/${one.model ?? ""}`;
      if (!seen.has(key)) variants.push(one);
      seen.add(key);
    }
    if (variants.length < 2) {
      throw badRequest("Pick at least two different agents or models to compare");
    }
    const max = this.settings().maxVariants;
    if (variants.length > max) {
      throw badRequest(`At most ${max} variants at once (Settings › Tasks)`);
    }
    const p = this.s.projects.get(project);
    const eff = this.s.agents.effective(p);
    const off = [...new Set(variants.map((v) => v.agent).filter((a) => !eff[a]?.enabled))];
    if (off.length)
      throw badRequest(`${off.join(", ")} ${off.length === 1 ? "is" : "are"} off in this project`);
    for (const v of variants) if (v.model) this.s.agents.checkModel(v.agent, v.model);
    const agents = variants.map((v) => (v.model ? `${v.agent}:${v.model}` : v.agent));
    const id = `g${this.nextId().slice(1)}`;
    const title = (input.title || input.prompt.split("\n")[0] || "Task").slice(0, 120);
    this.s.db
      .insert(taskGroups)
      .values({ id, projectId: project, title, prompt: input.prompt, createdBy: actor })
      .run();
    record(this.s.db, actor, "task.compare", project, { group: id, agents });
    // variants stop at a pushed branch; the picked one goes on to the pull request
    const verify: Verify | null = this.settings().verify === "pull_request" ? "pushed" : null;
    for (const v of variants) {
      this.create(
        project,
        {
          prompt: input.prompt,
          agent: v.agent,
          ...(v.model ? { model: v.model } : {}),
          title,
          runtimeMinutes: input.runtimeMinutes,
        },
        actor,
        { group: id, verify },
      );
    }
    return this.group(id);
  }

  group(id: string): TaskGroup {
    const g = this.s.db.select().from(taskGroups).where(eq(taskGroups.id, id)).get();
    if (!g) throw notFound("Comparison");
    const variants = this.s.db
      .select()
      .from(tasks)
      .where(eq(tasks.groupId, id))
      // in the order the agents were asked for (IDs are random)
      .orderBy(sql`rowid`)
      .all()
      .map((r) => this.view(r));
    return {
      id: g.id,
      project: g.projectId,
      title: g.title,
      prompt: g.prompt,
      picked: g.picked,
      createdBy: g.createdBy as Actor,
      createdAt: g.createdAt,
      tasks: variants,
    };
  }

  groups(project?: string): TaskGroup[] {
    return this.s.db
      .select({ id: taskGroups.id })
      .from(taskGroups)
      .where(project ? eq(taskGroups.projectId, project) : undefined)
      .orderBy(desc(taskGroups.createdAt))
      .all()
      .map((g) => this.group(g.id));
  }

  /** The project a comparison belongs to (for access checks), or null. */
  projectOfGroup(id: string): string | null {
    return (
      this.s.db
        .select({ p: taskGroups.projectId })
        .from(taskGroups)
        .where(eq(taskGroups.id, id))
        .get()?.p ?? null
    );
  }

  /**
   * Keeps one variant: the others are cancelled and their worktrees removed (and their pushed
   * branches deleted, if asked). The kept one goes on to a pull request when Settings › Tasks wants
   * one: its agent is asked to open it, in the same session.
   */
  async pick(id: string, input: TaskGroupPick, actor: Actor): Promise<TaskGroup> {
    const g = this.group(id);
    if (g.picked) throw conflict("A result was picked already");
    const winner = g.tasks.find((t) => t.id === input.task);
    if (!winner) throw notFound(`No variant ${input.task} in this comparison`);
    if (winner.state === "cancelled" || winner.state === "failed") {
      throw conflict("This variant didn't finish: pick another one");
    }
    if (!this.s.links.connected(g.project)) {
      throw conflict("Start the box first: cleaning up the other variants happens in it");
    }
    this.s.db.update(taskGroups).set({ picked: winner.id }).where(eq(taskGroups.id, id)).run();
    record(this.s.db, actor, "task.pick", g.project, {
      group: id,
      task: winner.id,
      deleteBranches: Boolean(input.deleteBranches),
    });
    for (const t of g.tasks.filter((x) => x.id !== winner.id)) {
      if (!TASK_FINAL.has(t.state)) this.cancel(t.id, actor);
      if (input.deleteBranches) {
        const lines = t.repos.map(
          (repo) =>
            `git -C ${sh(`/src/${repo}`)} push --no-verify --quiet origin --delete ${sh(t.branch)} 2>/dev/null || true`,
        );
        if (lines.length) await this.exec(g.project, lines.join("\n"), 120_000).catch(() => {});
      }
      if (this.row(t.id).worktrees === "kept") {
        await this.removeWorktrees(t.id, actor).catch((e) =>
          console.error(`agentbox: task ${t.id}: removing worktrees:`, e),
        );
      }
    }
    // the kept variant: on to the pull request, if the settings want one
    const r = this.row(winner.id);
    this.update(winner.id, { verify: null });
    if (this.settings().verify === "pull_request" && r.sessionId && r.repos.length) {
      const reopen = TASK_FINAL.has(r.state as TaskState);
      if (reopen) {
        this.update(winner.id, { state: "working", detail: null, finishedAt: null, followUps: 0 });
      }
      this.s.links.prompt(
        r.sessionId,
        `Your result was picked from ${g.tasks.length} variants. Open a pull request for task/${r.id} against the base branch now (gh pr create), then call task_complete again with the pull request URLs.`,
        actor,
      );
    }
    return this.group(id);
  }

  /** A message from the user to a task's agent; a stalled task works again. */
  followUp(id: string, text: string, actor: Actor): Task {
    const r = this.row(id);
    if (TASK_FINAL.has(r.state as TaskState)) throw conflict("The task is over already");
    if (!r.sessionId) throw conflict("The task has not started yet");
    this.s.links.prompt(r.sessionId, text, actor);
    if (r.state === "stalled") this.to(id, "working", null, { followUps: 0 });
    return this.get(id);
  }

  /** Removes the task's worktrees, its branch in the box and its spaces (e.g. database). */
  async removeWorktrees(id: string, actor: Actor): Promise<Task> {
    const r = this.row(id);
    if (!TASK_FINAL.has(r.state as TaskState) && r.state !== "stalled") {
      throw conflict("Cancel the task first");
    }
    if (r.worktrees === "kept") {
      const folder = `/src/.tasks/${r.id}`;
      const lines = r.repos.map(
        (repo) =>
          `git -C ${sh(`/src/${repo}`)} worktree remove --force ${sh(`${folder}/${repo}`)} 2>/dev/null || true; ` +
          `git -C ${sh(`/src/${repo}`)} branch -D ${sh(`task/${r.id}`)} 2>/dev/null || true`,
      );
      const res = await this.exec(r.projectId, [...lines, `rm -rf ${sh(folder)}`].join("\n"));
      if (res.code !== 0) throw conflict(`Removing the worktrees failed: ${res.stderr.trim()}`);
    }
    this.s.spaces.release(r.projectId, { task: r.id });
    record(this.s.db, actor, "task.remove-worktrees", r.projectId, { task: r.id });
    return this.update(id, { worktrees: "removed" });
  }

  private exec(project: string, script: string, timeoutMs = 180_000): Promise<ExecResult> {
    return this.s.links.request<ExecResult>(
      project,
      { op: "exec", cmd: ["bash", "-lc", script], cwd: "/src", timeoutMs },
      timeoutMs + 10_000,
    );
  }

  // ---- the state machine

  /** Advances every task that isn't over. Safe to call often. */
  tick(): Promise<void> {
    this.ticking ??= this.step().finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  private async step(): Promise<void> {
    const open = this.s.db
      .select()
      .from(tasks)
      .all()
      .filter((r) => !TASK_FINAL.has(r.state as TaskState));
    const set = this.settings();
    for (const r of open) {
      try {
        await this.advance(r, set);
      } catch (e) {
        console.error(`agentbox: task ${r.id}:`, e);
      }
    }
    if (Date.now() - this.lastReview > REVIEW_EVERY_MS) {
      this.lastReview = Date.now();
      await this.watchReviews().catch((e) => console.error("agentbox: reviews:", e));
    }
  }

  private async advance(r: Row, set: TaskSettings): Promise<void> {
    const project = r.projectId;
    if (r.state === "queued") {
      const running = this.s.boxes.runningProjectIds().includes(project);
      let startedBox = false;
      if (!running) {
        try {
          await this.s.boxes.setDesired(project, "running", SYSTEM);
        } catch (e) {
          this.to(r.id, "failed", (e as Error).message);
          return;
        }
        startedBox = true;
      }
      this.to(r.id, "starting", "Waiting for the box", {
        startedBox,
        startedAt: nowIso(),
      });
      return;
    }
    if (r.state === "starting") {
      if (!this.s.links.connected(project)) {
        if (r.startedAt && Date.now() - Date.parse(r.startedAt) > START_TIMEOUT_MS) {
          this.to(r.id, "failed", "The box didn't come up in 15 minutes");
        }
        return;
      }
      if (this.preparing.has(r.id)) return;
      this.preparing.add(r.id);
      void this.prepare(r.id).finally(() => this.preparing.delete(r.id));
      return;
    }
    if (r.state === "in_review") return;
    // working, needs_you, stalled
    if (r.deadline && Date.now() > Date.parse(r.deadline) && r.state !== "stalled") {
      if (r.sessionId) {
        try {
          this.s.links.cancel(r.sessionId, SYSTEM);
        } catch {
          // box gone
        }
      }
      this.to(r.id, "stalled", "The runtime limit is reached");
      return;
    }
    if (
      r.state === "needs_you" &&
      r.waitingSince &&
      Date.now() - Date.parse(r.waitingSince) > set.questionMinutes * 60_000
    ) {
      this.to(r.id, "stalled", `No answer for ${set.questionMinutes} minutes`);
    }
  }

  /** Worktrees, ports, spaces, the session and the first prompt. */
  private async prepare(id: string): Promise<void> {
    const r = this.row(id);
    if (r.state !== "starting") return;
    const p = this.s.projects.get(r.projectId);
    const folder = `/src/.tasks/${r.id}`;
    const branch = `task/${r.id}`;
    this.update(id, { detail: "Making the worktrees" });
    const hook = [
      "#!/bin/sh",
      `# agentbox task ${r.id}: pushes only to ${branch}, never forced or deleting`,
      "z=0000000000000000000000000000000000000000",
      "input=$(cat)",
      'printf "%s\\n" "$input" | while read -r lref lsha rref rsha; do',
      '  [ -n "$rref" ] || continue',
      `  [ "$rref" = "refs/heads/${branch}" ] || { echo "agentbox: this task pushes only to ${branch}" >&2; exit 1; }`,
      `  [ "$lsha" = "$z" ] && { echo "agentbox: tasks don't delete branches" >&2; exit 1; }`,
      `  if [ "$rsha" != "$z" ] && ! git merge-base --is-ancestor "$rsha" "$lsha" 2>/dev/null; then`,
      `    echo "agentbox: tasks don't force-push" >&2; exit 1`,
      "  fi",
      "done || exit 1",
      "# then agentbox's hook and the repository's own pre-push",
      'if command -v agentboxd >/dev/null; then printf "%s\\n" "$input" | exec agentboxd git-hook pre-push "$@"; fi',
    ].join("\n");
    const lines = [
      "set -euo pipefail",
      `mkdir -p ${sh(`${folder}/.hooks`)}`,
      // agentbox's hooks (co-authors, then the repository's own), and the task's pre-push
      `cp ~/.config/agentbox/hooks/* ${sh(`${folder}/.hooks/`)} 2>/dev/null || true`,
      `cat > ${sh(`${folder}/.hooks/pre-push`)} <<'AGENTBOX_HOOK'\n${hook}\nAGENTBOX_HOOK`,
      `chmod +x ${sh(`${folder}/.hooks/pre-push`)}`,
    ];
    for (const repo of p.repos.filter((x) => r.repos.includes(x.name))) {
      const src = sh(`/src/${repo.name}`);
      const wt = sh(`${folder}/${repo.name}`);
      lines.push(
        `git -C ${src} fetch --quiet origin ${sh(repo.baseBranch)}`,
        `git -C ${src} config extensions.worktreeConfig true`,
        `[ -d ${wt} ] || git -C ${src} worktree add --quiet -B ${sh(branch)} ${wt} ${sh(`origin/${repo.baseBranch}`)}`,
        `git -C ${wt} config --worktree core.hooksPath ${sh(`${folder}/.hooks`)}`,
      );
    }
    let res: ExecResult;
    try {
      res = await this.exec(r.projectId, lines.join("\n"));
    } catch (e) {
      this.update(id, { detail: `Waiting for the box: ${(e as Error).message}` });
      return;
    }
    if (res.code !== 0) {
      const why = (res.stderr || res.stdout).trim().split("\n").slice(-2).join(" ");
      // Repositories are still being cloned on a fresh box: try again on the next tick.
      if (r.startedAt && Date.now() - Date.parse(r.startedAt) < START_TIMEOUT_MS) {
        this.update(id, { detail: `Making the worktrees: ${why}` });
      } else {
        this.to(id, "failed", `The worktrees could not be made: ${why}`);
      }
      return;
    }
    const spaces = await this.s.spaces.attachTask(r.projectId, r.id, SYSTEM);
    const portBase = this.freePortBase(r.projectId);
    const env: Record<string, string> = {
      AGENTBOX_TASK: r.id,
      AGENTBOX_PORT_BASE: String(portBase),
      ...spaces.env,
    };
    const session = this.s.sessions.create(
      r.projectId,
      { agent: r.agent as AgentId, cwd: folder, name: `task-${r.id}`, model: r.model },
      null,
    );
    const runtime = r.runtimeMinutes ?? this.settings().runtimeMinutes;
    this.to(id, "working", spaces.errors.length ? spaces.errors.join("; ") : null, {
      sessionId: session.id,
      env,
      portBase,
      worktrees: r.repos.length ? "kept" : "none",
      deadline: new Date(Date.now() + runtime * 60_000).toISOString(),
    });
    this.s.links.prompt(
      session.id,
      this.firstPrompt(this.get(id), p, Boolean(spaces.env.DATABASE_URL), this.verifyOf(r)),
      r.createdBy as Actor,
    );
  }

  private freePortBase(project: string): number {
    const used = new Set(
      this.list({ project })
        .filter((t) => !TASK_FINAL.has(t.state) && t.portBase !== null)
        .map((t) => t.portBase),
    );
    for (let base = PORT_FIRST; ; base += PORTS_EACH) if (!used.has(base)) return base;
  }

  /** What the agent does about pull requests, by where the repositories are. */
  private prRules(t: Task, repos: ReturnType<Projects["get"]>["repos"], verify: Verify): string[] {
    if (!repos.length) return [];
    if (t.group) {
      return [
        `Other agents work on the same task in folders of their own; the user compares the results and keeps one. Commit your changes and push ${t.branch}, but don't open a pull request: if your result is picked, you'll be asked to.`,
      ];
    }
    // hosts agentbox has no token for: gh in the box may still reach them
    const by = { github: [] as string[], forge: [] as string[] };
    for (const r of repos) by[this.hosting(r.url) === "forge" ? "forge" : "github"].push(r.name);
    const out: string[] = [`Commit your changes and push ${t.branch}.`];
    if (verify !== "pull_request") return out;
    if (by.github.length) {
      out.push(
        `${by.forge.length ? `For ${by.github.join(", ")}: open` : "Open"} a pull request against the base branch (gh pr create).`,
      );
    }
    if (by.forge.length) {
      out.push(
        `For ${by.forge.join(", ")}: don't open a pull request yourself; agentbox opens it when you call task_complete.`,
      );
    }
    return out;
  }

  private firstPrompt(
    t: Task,
    p: ReturnType<Projects["get"]>,
    database: boolean,
    verify: Verify,
  ): string {
    const repos = p.repos.filter((r) => t.repos.includes(r.name));
    const where = repos.length
      ? `Work only in ${t.folder}: it has worktrees of ${repos.map((r) => `${r.name} (from origin/${r.baseBranch})`).join(", ")} on the branch ${t.branch}. The repositories in /src are the user's own checkouts: don't touch them.`
      : `Work in ${t.folder}. This project has no repositories in tasks.`;
    const rules = [
      where,
      ...this.prRules(t, repos, verify),
      `Ports $AGENTBOX_PORT_BASE to $AGENTBOX_PORT_BASE+9 (${t.portBase}–${(t.portBase ?? 0) + 9}) are yours for servers and tests.`,
      database ? "$DATABASE_URL is this task's own database; it is dropped after the task." : null,
      "When you are done, call `task_complete` (MCP server `agentbox`) with a short summary and the pull request URLs. If nothing had to change, call it with `no_changes: true`. If you are stuck, ask with `ask_user`.",
      repos.length && verify === "pull_request"
        ? "The task ends when the pull request is merged; the user may come back to you here with review comments."
        : null,
      "Pushing other branches, force pushes and merging are refused. Installing packages and sudo ask the user.",
    ].filter((l): l is string => l !== null);
    return [
      `This is agentbox task ${t.id} in the project "${p.name}".`,
      "",
      ...rules.map((l) => `- ${l}`),
      "",
      "The task:",
      "",
      t.prompt,
    ].join("\n");
  }

  // ---- from the box and the sessions

  /** Environment of a task session's agent. */
  envOf(session: string): Record<string, string> | null {
    const r = this.bySession(session);
    return r ? r.env : null;
  }

  /** The permission profile, for a task session's permission requests. */
  decide(
    session: string,
    text: string,
    detail: string | null,
  ): { allow: boolean; why: string } | null {
    const r = this.bySession(session);
    if (!r) return null;
    const d = taskPermission(text, detail, {
      branch: `task/${r.id}`,
      folder: `/src/.tasks/${r.id}`,
    });
    if (d === "ask") return null;
    return {
      allow: d === "allow",
      why:
        d === "allow"
          ? `Allowed by the task's permission profile: ${text}`
          : `Refused by the task's permission profile: ${text}`,
    };
  }

  onSessionState(s: Session, previous: SessionState): void {
    const r = this.bySession(s.id);
    if (!r || TASK_FINAL.has(r.state as TaskState) || r.state === "in_review") return;
    if (s.state === "error") {
      this.to(r.id, "stalled", `The agent stopped: ${s.error ?? "error"}`);
      return;
    }
    if (s.state !== "idle" || (previous !== "working" && previous !== "starting")) return;
    if (s.openQuestions > 0 || s.queued > 0) return;
    // The turn ended without task_complete.
    if (r.state === "stalled") return;
    if (r.followUps < 1) {
      this.update(r.id, { followUps: r.followUps + 1 });
      this.s.links.prompt(
        s.id,
        `You ended your turn without calling task_complete. If the work is done, push task/${r.id}, open the pull request and call task_complete. If nothing had to change, call it with no_changes: true. If you are stuck, ask with ask_user.`,
        SYSTEM,
      );
      return;
    }
    this.to(r.id, "stalled", "The agent stopped twice without finishing");
  }

  onQuestion(q: Question): void {
    if (!q.session) return;
    const r = this.bySession(q.session);
    if (!r || TASK_FINAL.has(r.state as TaskState)) return;
    const open = this.s.questions.list({ session: q.session, state: "open" }).length;
    if (open > 0 && r.state === "working") {
      this.to(r.id, "needs_you", q.text, { waitingSince: nowIso() });
    } else if (open === 0 && (r.state === "needs_you" || r.state === "stalled")) {
      this.to(r.id, "working", null, { waitingSince: null });
    }
  }

  /**
   * task_complete from the agent: checked in the box (commits, pushed branch, pull request)
   * before the task counts as done. Returns why not, so the agent can fix it.
   */
  async complete(
    project: string,
    id: string,
    input: TaskComplete,
  ): Promise<{ ok: true; task: Task } | { ok: false; reasons: string[] }> {
    const r = this.row(id);
    if (r.projectId !== project) throw notFound("Task");
    if (TASK_FINAL.has(r.state as TaskState)) return { ok: true, task: this.get(id) };
    const verify = this.verifyOf(r);
    const folder = `/src/.tasks/${r.id}`;
    const branch = `task/${r.id}`;
    const p = this.s.projects.get(project);
    const emails = this.s.agents.gitOf(project).coAuthors.map((c) => c.email.toLowerCase());
    const lines = p.repos
      .filter((x) => r.repos.includes(x.name))
      .map((repo) => {
        const wt = sh(`${folder}/${repo.name}`);
        const n = repo.name;
        return [
          `cd ${wt} || { echo "${n}|missing|1"; exit 0; }`,
          `echo "${n}|ahead|$(git rev-list --count ${sh(`origin/${repo.baseBranch}`)}..HEAD 2>/dev/null || echo 0)"`,
          `echo "${n}|dirty|$(git status --porcelain | wc -l)"`,
          `echo "${n}|head|$(git rev-parse HEAD)"`,
          `echo "${n}|remote|$(git ls-remote origin ${sh(`refs/heads/${branch}`)} 2>/dev/null | cut -f1)"`,
          `echo "${n}|pr|$(gh pr list --head ${sh(branch)} --state all --json url,state --jq '.[0] | "\\(.url) \\(.state)"' 2>/dev/null || echo ERR)"`,
          ...(emails.length
            ? [
                `m=0; for c in $(git rev-list ${sh(`origin/${repo.baseBranch}`)}..HEAD 2>/dev/null); do b=$(git log -1 --format=%B "$c" | tr 'A-Z' 'a-z'); for e in ${emails.map(sh).join(" ")}; do case "$b" in *"<$e>"*) ;; *) m=$((m+1)); break ;; esac; done; done; echo "${n}|nocoauthor|$m"`,
              ]
            : []),
        ].join("\n");
      });
    const facts = new Map<string, Record<string, string>>();
    if (lines.length) {
      const res = await this.exec(project, lines.map((l) => `( ${l} )`).join("\n"), 60_000);
      for (const line of res.stdout.split("\n")) {
        const [repo, key, ...rest] = line.split("|");
        if (!repo || !key) continue;
        facts.set(repo, { ...facts.get(repo), [key]: rest.join("|").trim() });
      }
    }
    const reasons: string[] = [];
    const checks: string[] = [];
    const prs: TaskResult["pullRequests"] = [];
    let changed = 0;
    for (const repo of r.repos) {
      const f = facts.get(repo) ?? {};
      const ahead = Number(f.ahead || 0);
      const dirty = Number(f.dirty || 0);
      if (f.missing) {
        reasons.push(`${repo}: the worktree is gone`);
        continue;
      }
      if (ahead === 0 && dirty === 0) {
        checks.push(`${repo}: no changes`);
        continue;
      }
      changed++;
      if (input.noChanges) {
        reasons.push(
          `${repo}: you said nothing had to change, but it has ${ahead} commits and ${dirty} uncommitted files`,
        );
        continue;
      }
      if (dirty > 0 && verify !== "none") {
        reasons.push(`${repo}: ${dirty} files are not committed`);
      }
      if (verify === "none") {
        checks.push(`${repo}: ${ahead} commits`);
        continue;
      }
      const pushed = Boolean(f.remote) && f.remote === f.head;
      if (!pushed) {
        reasons.push(`${repo}: ${branch} is not pushed with its latest commit`);
        continue;
      }
      checks.push(`${repo}: ${ahead} commits, pushed`);
      const lacking = Number(f.nocoauthor || 0);
      if (lacking > 0) {
        reasons.push(
          `${repo}: ${lacking} commits miss the co-authors (${emails.join(", ")}); the commit-msg hook adds them, don't commit with --no-verify`,
        );
      }
      const repoRow = p.repos.find((x) => x.name === repo);
      const hosting = repoRow ? this.hosting(repoRow.url) : "none";
      if (verify === "pull_request" && hosting === "forge" && repoRow) {
        const forge = this.s.forges.forUrl(repoRow.url);
        const path = repoHostPath(repoRow.url)?.path;
        if (!forge || !path) continue;
        try {
          let cr = await this.s.forges.findChangeRequest(forge, path, branch);
          if (!cr && !reasons.length) {
            cr = await this.s.forges.openChangeRequest(forge, path, {
              branch,
              base: repoRow.baseBranch,
              title: r.title,
              body: `${input.summary}\n\n(agentbox task ${r.id})`,
            });
            record(this.s.db, SYSTEM, "task.open-pr", project, { task: id, url: cr.url });
          }
          if (cr?.state === "CLOSED") {
            reasons.push(`${repo}: the pull request ${cr.url} is closed`);
          } else if (cr) {
            prs.push({ repo, url: cr.url, state: cr.state });
            checks.push(`${repo}: pull request ${cr.url} (${cr.state.toLowerCase()})`);
          }
        } catch (e) {
          reasons.push(
            `${repo}: agentbox couldn't open the pull request on ${forge.host}: ${(e as Error).message}`,
          );
        }
        continue;
      }
      if (verify === "pull_request" && hosting === "none" && f.pr === "ERR") {
        // gh can't look there and agentbox has no token for the host: the branch is the result
        checks.push(`${repo}: no pull request (agentbox has no access to its host)`);
        continue;
      }
      if (verify === "pull_request") {
        const pr = f.pr && f.pr !== "ERR" ? f.pr : "";
        const given = (input.pullRequests ?? []).find((u) => u.includes(`/${repo}/pull/`));
        if (pr) {
          const [url = "", state = ""] = pr.split(" ");
          if (state === "CLOSED") {
            reasons.push(`${repo}: the pull request ${url} is closed`);
          } else {
            prs.push({ repo, url, state });
            checks.push(`${repo}: pull request ${url} (${state.toLowerCase()})`);
          }
        } else if (f.pr === "ERR") {
          reasons.push(
            `${repo}: gh can't look up pull requests in the box (is gh signed in?)${given ? `; ${given} could not be checked` : ""}`,
          );
        } else {
          reasons.push(`${repo}: no pull request for ${branch}`);
        }
      }
    }
    if (!input.noChanges && changed === 0 && verify !== "none" && r.repos.length) {
      reasons.push(
        "Nothing changed in any repository. If that is right, call task_complete with no_changes: true.",
      );
    }
    if (reasons.length) {
      record(this.s.db, SYSTEM, "task.check-failed", project, { task: id, reasons });
      return { ok: false, reasons };
    }
    const result: TaskResult = {
      summary: input.summary,
      pullRequests: prs,
      noChanges: Boolean(input.noChanges),
      checks,
    };
    // With pull requests, the task is in review until they are merged.
    if (verify === "pull_request" && prs.length) {
      const review: ReviewRow = { lastCheck: null, via: null, error: null };
      this.to(id, "in_review", null, { result, review, followUps: 0 });
      // look soon, then every few minutes
      this.lastReview = Math.min(this.lastReview, Date.now() - REVIEW_EVERY_MS + 30_000);
    } else {
      this.to(id, "done", null, { result });
    }
    return { ok: true, task: this.get(id) };
  }

  // ---- review

  /** Where to ask GitHub for a project's pull requests: the server's access, else gh in the box. */
  private github(project: string): { get: GithubGet; via: "token" | "box" } | null {
    if (this.s.github.connected()) {
      return { get: (host, path) => this.s.github.apiGet(host, path), via: "token" };
    }
    if (!this.s.links.connected(project)) return null;
    return {
      via: "box",
      get: async (host, path) => {
        const res = await this.exec(project, `gh api --hostname ${sh(host)} ${sh(path)}`, 60_000);
        if (res.code !== 0) throw new Error(res.stderr.trim().split("\n").pop() || "gh failed");
        return JSON.parse(res.stdout);
      },
    };
  }

  /** Looks at the pull requests of every task in review. */
  async watchReviews(): Promise<void> {
    for (const r of this.s.db.select().from(tasks).where(eq(tasks.state, "in_review")).all()) {
      await this.watch(r).catch((e) => {
        const review = {
          ...(r.review as ReviewRow),
          error: (e as Error).message,
          lastCheck: nowIso(),
        };
        this.update(r.id, { review });
      });
    }
  }

  private async watch(r: Row): Promise<void> {
    const review = r.review as ReviewRow;
    const urls = ((r.result as TaskResult | null)?.pullRequests ?? []).map((p) => p.url);
    // pull requests on other forges: agentbox's token
    const onForges = urls.map((u) => this.s.forges.stateOf(u));
    const prs = urls
      .filter((_, i) => !onForges[i])
      .map((u) => parsePr(u))
      .filter((p): p is PrRef => p !== null);
    if (!prs.length && !onForges.some(Boolean)) return;
    const gh = prs.length ? this.github(r.projectId) : null;
    if (prs.length && !gh) {
      this.update(r.id, {
        review: {
          ...review,
          error: "The box is off and agentbox has no GitHub access (Settings › Git)",
        },
      });
      return;
    }
    const states = await Promise.all([
      ...onForges.filter((x): x is Promise<PrState> => x !== null),
      ...prs.map((pr) => prState((gh as NonNullable<typeof gh>).get, pr)),
    ]);
    const checked: ReviewRow = { lastCheck: nowIso(), via: gh?.via ?? "token", error: null };
    if (states.every((x) => x === "merged")) {
      this.to(r.id, "done", null, { review: checked });
      await this.removeWorktrees(r.id, SYSTEM).catch(() => {});
      return;
    }
    if (states.every((x) => x !== "open")) {
      this.to(r.id, "cancelled", "The pull request was closed without merging", {
        review: checked,
      });
      return;
    }
    this.update(r.id, { review: checked });
  }

  /** After a task: stop the box it started, if nobody else is busy in it. */
  private async afterFinal(t: Task): Promise<void> {
    if (!t.startedBox || !this.settings().stopBox) return;
    // a comparison waits for a pick, which cleans up in the box
    if (t.group && !this.group(t.group).picked) return;
    const others = this.list({ project: t.project }).filter(
      (x) => x.id !== t.id && !TASK_FINAL.has(x.state) && x.state !== "in_review",
    );
    if (others.length) return;
    const busy = this.s.sessions
      .list(t.project)
      .some(
        (s) =>
          s.id !== t.session &&
          (s.state === "working" || s.state === "starting" || s.state === "terminal"),
      );
    if (busy) return;
    await this.s.boxes.setDesired(t.project, "stopped", SYSTEM).catch(() => {});
  }
}
