import { randomBytes } from "node:crypto";
import {
  type Actor,
  AGENT_IDS,
  type AgentId,
  DEFAULT_TASK_SETTINGS,
  type Question,
  type Session,
  type SessionState,
  TASK_FINAL,
  type Task,
  type TaskComplete,
  type TaskCreate,
  type TaskResult,
  type TaskSettings,
  type TaskState,
  taskPermission,
} from "@agentbox/shared";
import { and, desc, eq } from "drizzle-orm";
import type { Agents } from "./agents.ts";
import { record, SYSTEM } from "./audit.ts";
import type { Boxes } from "./boxes.ts";
import type { Db } from "./db/index.ts";
import { tasks } from "./db/schema.ts";
import { badRequest, conflict, notFound } from "./errors.ts";
import type { Links } from "./link.ts";
import type { Projects } from "./projects.ts";
import type { Push } from "./push.ts";
import {
  AGENT_MARK,
  type Feedback,
  feedbackMessage,
  type GithubGet,
  type PrRef,
  parsePr,
  prStatus,
  tokenGet,
} from "./review.ts";
import type { Questions, Sessions } from "./sessions.ts";
import type { Spaces } from "./spaces.ts";
import type { Settings, Vault } from "./vault.ts";
import type { Webhooks } from "./webhooks.ts";

type Row = typeof tasks.$inferSelect;

const PORT_FIRST = 20_000;
const PORTS_EACH = 10;
const START_TIMEOUT_MS = 15 * 60_000;
/** How often pull requests of tasks in review are looked at. */
const REVIEW_EVERY_MS = 3 * 60_000;
const GITHUB_TOKEN: [string, string] = ["settings", "github-token"];

/** Review watching, kept with the task (seen feedback is internal). */
interface ReviewRow {
  since: string;
  lastCheck: string | null;
  via: "token" | "box" | null;
  rounds: number;
  error: string | null;
  seen: string[];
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
  /** Tests replace this (GitHub with the token). */
  githubFetch: typeof fetch = fetch;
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

  setSettings(next: TaskSettings, actor: Actor): TaskSettings {
    this.s.settings.set("tasks", next);
    record(this.s.db, actor, "settings.tasks", null, next as unknown as Record<string, unknown>);
    return this.settings();
  }

  githubTokenSet(): boolean {
    return this.s.vault.get(...GITHUB_TOKEN) !== null;
  }

  /** A token that may read pull requests, so the server watches reviews itself. */
  setGithubToken(value: string | null, actor: Actor): void {
    if (value === null) this.s.vault.remove(...GITHUB_TOKEN);
    else this.s.vault.set(...GITHUB_TOKEN, value.trim());
    record(this.s.db, actor, "settings.github-token", null, { set: value !== null });
  }

  // ---- reading

  private view(r: Row): Task {
    return {
      id: r.id,
      project: r.projectId,
      agent: r.agent as AgentId,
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
      review: r.review
        ? (({ seen: _seen, since: _since, ...rest }: ReviewRow) => rest)(r.review as ReviewRow)
        : null,
      followUps: r.followUps,
      startedBox: r.startedBox,
      worktrees: r.worktrees as Task["worktrees"],
      createdBy: r.createdBy as Actor,
      createdAt: r.createdAt,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
      deadline: r.deadline,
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
    if (state === "stalled" || state === "failed") {
      void this.s.push.send({
        title: `Task stalled · ${this.projectName(t.project)}`,
        body: `${t.title}: ${detail ?? "it needs you"}`,
        url: t.session ? `/sessions/${t.session}` : `/projects/${t.project}?tab=tasks`,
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

  create(project: string, input: TaskCreate, actor: Actor): Task {
    const p = this.s.projects.get(project);
    const eff = this.s.agents.effective(p);
    const agent =
      input.agent ?? (["claude", ...AGENT_IDS] as AgentId[]).find((a) => eff[a]?.enabled) ?? null;
    if (!agent) throw badRequest("Turn on an agent for this project first");
    if (!eff[agent]?.enabled) throw badRequest(`${agent} is off in this project`);
    const repos = p.repos.filter((r) => r.inTasks).map((r) => r.name);
    const id = this.nextId();
    const title = (input.title || input.prompt.split("\n")[0] || "Task").slice(0, 120);
    this.s.db
      .insert(tasks)
      .values({
        id,
        projectId: project,
        agent,
        title,
        prompt: input.prompt,
        repos,
        createdBy: actor,
        runtimeMinutes: input.runtimeMinutes ?? null,
      })
      .run();
    record(this.s.db, actor, "task.create", project, { task: id, agent, title });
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
    // Feedback that waited for the box to come up.
    if (r.pendingMessage && r.sessionId && this.s.links.connected(project)) {
      this.update(r.id, { pendingMessage: null });
      this.s.links.prompt(r.sessionId, r.pendingMessage, SYSTEM);
      return;
    }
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
      "while read -r lref lsha rref rsha; do",
      `  [ "$rref" = "refs/heads/${branch}" ] || { echo "agentbox: this task pushes only to ${branch}" >&2; exit 1; }`,
      `  [ "$lsha" = "$z" ] && { echo "agentbox: tasks don't delete branches" >&2; exit 1; }`,
      `  if [ "$rsha" != "$z" ] && ! git merge-base --is-ancestor "$rsha" "$lsha" 2>/dev/null; then`,
      `    echo "agentbox: tasks don't force-push" >&2; exit 1`,
      "  fi",
      "done",
    ].join("\n");
    const lines = [
      "set -euo pipefail",
      `mkdir -p ${sh(`${folder}/.hooks`)}`,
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
      { agent: r.agent as AgentId, cwd: folder, name: `task-${r.id}` },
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
      this.firstPrompt(this.get(id), p, Boolean(spaces.env.DATABASE_URL)),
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

  private firstPrompt(t: Task, p: ReturnType<Projects["get"]>, database: boolean): string {
    const repos = p.repos.filter((r) => t.repos.includes(r.name));
    const where = repos.length
      ? `Work only in ${t.folder}: it has worktrees of ${repos.map((r) => `${r.name} (from origin/${r.baseBranch})`).join(", ")} on the branch ${t.branch}. The repositories in /src are the user's own checkouts: don't touch them.`
      : `Work in ${t.folder}. This project has no repositories in tasks.`;
    const rules = [
      where,
      repos.length
        ? `Commit your changes, push ${t.branch} and open a pull request against the base branch (gh pr create).`
        : null,
      `Ports $AGENTBOX_PORT_BASE to $AGENTBOX_PORT_BASE+9 (${t.portBase}–${(t.portBase ?? 0) + 9}) are yours for servers and tests.`,
      database ? "$DATABASE_URL is this task's own database; it is dropped after the task." : null,
      "When you are done, call `task_complete` (MCP server `agentbox`) with a short summary and the pull request URLs. If nothing had to change, call it with `no_changes: true`. If you are stuck, ask with `ask_user`.",
      repos.length && this.settings().verify === "pull_request"
        ? `The task ends when the pull request is merged. Review comments and failed checks come back to you here; if you reply on the pull request, put ${AGENT_MARK} in the comment.`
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
    if (r.pendingMessage) return;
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
    const set = this.settings();
    const folder = `/src/.tasks/${r.id}`;
    const branch = `task/${r.id}`;
    const p = this.s.projects.get(project);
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
      if (dirty > 0 && set.verify !== "none") {
        reasons.push(`${repo}: ${dirty} files are not committed`);
      }
      if (set.verify === "none") {
        checks.push(`${repo}: ${ahead} commits`);
        continue;
      }
      const pushed = Boolean(f.remote) && f.remote === f.head;
      if (!pushed) {
        reasons.push(`${repo}: ${branch} is not pushed with its latest commit`);
        continue;
      }
      checks.push(`${repo}: ${ahead} commits, pushed`);
      if (set.verify === "pull_request") {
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
    if (!input.noChanges && changed === 0 && set.verify !== "none" && r.repos.length) {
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
    // With pull requests, the task is in review until they are merged; feedback goes back to it.
    if (set.verify === "pull_request" && prs.length) {
      const prev = r.review as ReviewRow | null;
      const review: ReviewRow = {
        since: nowIso(),
        lastCheck: null,
        via: null,
        rounds: prev?.rounds ?? 0,
        error: null,
        seen: prev?.seen ?? [],
      };
      this.to(id, "in_review", null, { result, review, followUps: 0 });
      // look soon, then every few minutes
      this.lastReview = Math.min(this.lastReview, Date.now() - REVIEW_EVERY_MS + 30_000);
    } else {
      this.to(id, "done", null, { result });
    }
    return { ok: true, task: this.get(id) };
  }

  // ---- review

  /** Where to ask GitHub for a project's pull requests: the token, else gh in the running box. */
  private github(project: string): { get: GithubGet; via: "token" | "box" } | null {
    const token = this.s.vault.get(...GITHUB_TOKEN);
    if (token) return { get: tokenGet(token, this.githubFetch), via: "token" };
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
    const prs = ((r.result as TaskResult | null)?.pullRequests ?? [])
      .map((p) => parsePr(p.url))
      .filter((p): p is PrRef => p !== null);
    if (!prs.length) return;
    const gh = this.github(r.projectId);
    if (!gh) {
      this.update(r.id, {
        review: {
          ...review,
          error: "The box is off and there is no GitHub token in Settings › Tasks",
        },
      });
      return;
    }
    const statuses = await Promise.all(
      prs.map(async (pr) => ({ pr, s: await prStatus(gh.get, pr) })),
    );
    const checked = { ...review, lastCheck: nowIso(), via: gh.via, error: null };
    if (statuses.every((x) => x.s.state === "merged")) {
      this.to(r.id, "done", null, { review: checked });
      await this.removeWorktrees(r.id, SYSTEM).catch(() => {});
      return;
    }
    if (statuses.every((x) => x.s.state !== "open")) {
      this.to(r.id, "cancelled", "The pull request was closed without merging", {
        review: checked,
      });
      return;
    }
    const seen = new Set(review.seen);
    const fresh: { pr: PrRef; f: Feedback }[] = [];
    for (const { pr, s } of statuses) {
      for (const f of s.feedback) {
        if (seen.has(f.id)) continue;
        // Comments from before the agent finished were there when it finished.
        if (f.kind !== "check" && f.at && f.at < review.since) {
          seen.add(f.id);
          continue;
        }
        seen.add(f.id);
        fresh.push({ pr, f });
      }
    }
    const next = { ...checked, seen: [...seen].slice(-2000) };
    if (!fresh.length) {
      this.update(r.id, { review: next });
      return;
    }
    const message = feedbackMessage(r.id, fresh);
    const runtime = r.runtimeMinutes ?? this.settings().runtimeMinutes;
    this.to(
      r.id,
      "working",
      `Review feedback: ${fresh.length} ${fresh.length === 1 ? "item" : "items"}`,
      {
        review: { ...next, rounds: next.rounds + 1 },
        followUps: 0,
        deadline: new Date(Date.now() + runtime * 60_000).toISOString(),
        pendingMessage: message,
      },
    );
    // The agent picks it up in its own session, with everything it knew; the box starts if needed.
    if (this.s.links.connected(r.projectId)) {
      this.update(r.id, { pendingMessage: null });
      if (r.sessionId) this.s.links.prompt(r.sessionId, message, SYSTEM);
    } else {
      const running = this.s.boxes.runningProjectIds().includes(r.projectId);
      if (!running) {
        await this.s.boxes.setDesired(r.projectId, "running", SYSTEM).catch(() => {});
        this.update(r.id, { startedBox: true });
      }
    }
  }

  /** After a task: stop the box it started, if nobody else is busy in it. */
  private async afterFinal(t: Task): Promise<void> {
    if (!t.startedBox || !this.settings().stopBox) return;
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
