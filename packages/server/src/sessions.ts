import { randomBytes } from "node:crypto";
import type {
  Actor,
  AgentId,
  Answer,
  Question,
  QuestionOption,
  Session,
  SessionEvent,
  SessionEventKind,
  SessionState,
} from "@agentbox/shared";
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import type { PlannedSession } from "./agents.ts";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { agentSessions, questions, sessionEvents } from "./db/schema.ts";
import { badRequest, conflict, notFound } from "./errors.ts";

type Listener = (msg: HubMessage) => void;
export type HubMessage =
  | { type: "event"; event: SessionEvent }
  | { type: "session"; session: Session }
  | { type: "question"; question: Question }
  | { type: "changed"; what: "sessions" | "questions" | "projects" | "box" };

/** In-process pub/sub: `session:<id>` for one session, `all` for list changes. */
export class Hub {
  private subs = new Map<string, Set<Listener>>();
  on(key: string, fn: Listener): () => void {
    let set = this.subs.get(key);
    if (!set) {
      set = new Set();
      this.subs.set(key, set);
    }
    set.add(fn);
    return () => {
      set.delete(fn);
      if (!set.size) this.subs.delete(key);
    };
  }
  emit(key: string, msg: HubMessage): void {
    for (const fn of this.subs.get(key) ?? []) {
      try {
        fn(msg);
      } catch {
        // a broken subscriber must not stop the others
      }
    }
  }
}

type Row = typeof agentSessions.$inferSelect;
type QRow = typeof questions.$inferSelect;
const nowIso = () => new Date().toISOString();
const newId = () =>
  randomBytes(6)
    .toString("base64url")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "x");
const short = (t: string, n = 200) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

export class Sessions {
  /** Prompts waiting for the agent to finish its turn; set by the box links. */
  queuedOf: (id: string) => number = () => 0;
  /** An agent process ended with an error. */
  onError: (s: Session) => void = () => {};
  /** Any change of a session's state (tasks follow their session). */
  onState: (s: Session, previous: SessionState) => void = () => {};

  constructor(
    private db: Db,
    private hub: Hub,
  ) {}

  private view(r: Row, open: Map<string, number>): Session {
    return {
      id: r.id,
      project: r.projectId,
      agent: r.agent as AgentId,
      name: r.name,
      cwd: r.cwd,
      state: r.state as SessionState,
      named: r.named,
      title: r.title,
      model: r.model,
      currentModel: r.currentModel ?? null,
      lastText: r.lastText,
      error: r.error,
      openQuestions: open.get(r.id) ?? 0,
      queued: this.queuedOf(r.id),
      createdAt: r.createdAt,
      lastActivityAt: r.lastActivityAt,
    };
  }

  private openCounts(): Map<string, number> {
    const rows = this.db
      .select({ s: questions.sessionId, n: sql<number>`count(*)` })
      .from(questions)
      .where(eq(questions.state, "open"))
      .groupBy(questions.sessionId)
      .all();
    return new Map(rows.filter((r) => r.s).map((r) => [r.s as string, r.n]));
  }

  list(project?: string): Session[] {
    const rows = this.db
      .select()
      .from(agentSessions)
      .where(project ? eq(agentSessions.projectId, project) : undefined)
      .orderBy(desc(agentSessions.lastActivityAt))
      .all();
    const open = this.openCounts();
    return rows.map((r) => this.view(r, open));
  }

  row(id: string): Row {
    const r = this.db.select().from(agentSessions).where(eq(agentSessions.id, id)).get();
    if (!r) throw notFound("Session");
    return r;
  }

  get(id: string): Session {
    return this.view(this.row(id), this.openCounts());
  }

  private changed(id: string): void {
    const s = this.get(id);
    this.hub.emit(`session:${id}`, { type: "session", session: s });
    this.hub.emit("all", { type: "changed", what: "sessions" });
  }

  create(
    project: string,
    input: { agent: AgentId; cwd: string; name?: string; named?: boolean; model?: string | null },
    actor: Actor | null,
  ): Session {
    const taken = new Set(
      this.db
        .select({ n: agentSessions.name })
        .from(agentSessions)
        .where(and(eq(agentSessions.projectId, project), eq(agentSessions.agent, input.agent)))
        .all()
        .map((r) => r.n),
    );
    let name = input.name;
    if (name && taken.has(name))
      throw conflict(`A ${input.agent} session "${name}" exists already`);
    if (!name) {
      const base = `${input.agent}-${input.cwd === "/src" ? project : input.cwd.slice(5)}`
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-");
      name = base;
      for (let i = 2; taken.has(name); i++) name = `${base}-${i}`;
    }
    const id = newId();
    this.db
      .insert(agentSessions)
      .values({
        id,
        projectId: project,
        agent: input.agent,
        name,
        cwd: input.cwd,
        named: input.named ?? false,
        model: input.model ?? null,
      })
      .run();
    if (actor) {
      record(this.db, actor, "session.create", project, {
        session: id,
        name,
        ...(input.model ? { model: input.model } : {}),
      });
    }
    this.hub.emit("all", { type: "changed", what: "sessions" });
    return this.get(id);
  }

  /** Creates the named sessions the agent settings call for; others stay as they are. */
  ensurePlanned(project: string, plan: PlannedSession[]): void {
    const rows = this.db
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.projectId, project))
      .all();
    const key = (a: string, n: string) => `${a}/${n}`;
    const have = new Map(rows.map((r) => [key(r.agent, r.name), r]));
    const want = new Set(plan.map((p) => key(p.agent, p.name)));
    for (const p of plan) {
      const r = have.get(key(p.agent, p.name));
      if (!r) this.create(project, { agent: p.agent, cwd: p.cwd, name: p.name, named: true }, null);
      else if (!r.named || r.cwd !== p.cwd) {
        this.db
          .update(agentSessions)
          .set({ named: true, cwd: p.cwd })
          .where(eq(agentSessions.id, r.id))
          .run();
      }
    }
    // Named sessions no longer in the settings stay, as ordinary sessions.
    for (const r of rows) {
      if (r.named && !want.has(key(r.agent, r.name))) {
        this.db.update(agentSessions).set({ named: false }).where(eq(agentSessions.id, r.id)).run();
      }
    }
  }

  remove(id: string, actor: Actor): void {
    const r = this.row(id);
    this.db.delete(agentSessions).where(eq(agentSessions.id, id)).run();
    record(this.db, actor, "session.delete", r.projectId, { session: id, name: r.name });
    this.hub.emit("all", { type: "changed", what: "sessions" });
  }

  setState(
    id: string,
    state: SessionState,
    extra: { acpSessionId?: string | null; error?: string | null } = {},
  ): void {
    const r = this.db.select().from(agentSessions).where(eq(agentSessions.id, id)).get();
    if (!r) return;
    const error = state === "error" ? (extra.error ?? r.error ?? "The agent stopped") : null;
    if (
      r.state === state &&
      r.error === error &&
      (extra.acpSessionId === undefined || extra.acpSessionId === r.acpSessionId)
    ) {
      return;
    }
    this.db
      .update(agentSessions)
      .set({
        state,
        error,
        ...(extra.acpSessionId !== undefined ? { acpSessionId: extra.acpSessionId } : {}),
        ...(state === "working" ? { lastActivityAt: nowIso() } : {}),
      })
      .where(eq(agentSessions.id, id))
      .run();
    this.changed(id);
    if (state === "error" && r.state !== "error") this.onError(this.get(id));
    if (state !== r.state) this.onState(this.get(id), r.state as SessionState);
  }

  /** Every session of a project that has an agent process: the box went away. */
  stopAll(project: string): void {
    const rows = this.db
      .select({ id: agentSessions.id, state: agentSessions.state })
      .from(agentSessions)
      .where(eq(agentSessions.projectId, project))
      .all();
    for (const r of rows)
      if (r.state !== "stopped" && r.state !== "error") this.setState(r.id, "stopped");
  }

  /** The model a session asks for (null: the agent settings' model or the agent's default). */
  setModel(id: string, model: string | null, actor: Actor): Session {
    const r = this.row(id);
    this.db.update(agentSessions).set({ model }).where(eq(agentSessions.id, id)).run();
    record(this.db, actor, "session.model", r.projectId, { session: id, model });
    this.changed(id);
    return this.get(id);
  }

  /** The model the agent reported it runs with. */
  setCurrentModel(id: string, current: Session["currentModel"]): void {
    const r = this.db.select().from(agentSessions).where(eq(agentSessions.id, id)).get();
    if (!r || JSON.stringify(r.currentModel ?? null) === JSON.stringify(current)) return;
    this.db
      .update(agentSessions)
      .set({ currentModel: current })
      .where(eq(agentSessions.id, id))
      .run();
    this.changed(id);
  }

  setTitle(id: string, title: string): void {
    this.db
      .update(agentSessions)
      .set({ title: short(title, 120) })
      .where(eq(agentSessions.id, id))
      .run();
    this.changed(id);
  }

  // ---- events

  events(id: string, after = 0, limit = 500): SessionEvent[] {
    this.row(id);
    return this.db
      .select()
      .from(sessionEvents)
      .where(and(eq(sessionEvents.sessionId, id), gt(sessionEvents.id, after)))
      .orderBy(sessionEvents.id)
      .limit(limit)
      .all()
      .map((e) => ({ id: e.id, at: e.at, kind: e.kind as SessionEventKind, data: e.data }));
  }

  private last(id: string) {
    return this.db
      .select()
      .from(sessionEvents)
      .where(eq(sessionEvents.sessionId, id))
      .orderBy(desc(sessionEvents.id))
      .limit(1)
      .get();
  }

  private publish(id: string, e: typeof sessionEvents.$inferSelect): SessionEvent {
    const event = { id: e.id, at: e.at, kind: e.kind as SessionEventKind, data: e.data };
    this.hub.emit(`session:${id}`, { type: "event", event });
    return event;
  }

  add(id: string, kind: SessionEventKind, data: Record<string, unknown>): SessionEvent {
    const e = this.db.insert(sessionEvents).values({ sessionId: id, kind, data }).returning().get();
    this.db
      .update(agentSessions)
      .set({
        lastActivityAt: nowIso(),
        ...(kind === "user" || kind === "agent"
          ? { lastText: short(String(data.text ?? "")) }
          : {}),
      })
      .where(eq(agentSessions.id, id))
      .run();
    this.hub.emit("all", { type: "changed", what: "sessions" });
    return this.publish(id, e);
  }

  private update(id: string, eventId: number, data: Record<string, unknown>): SessionEvent {
    const e = this.db
      .update(sessionEvents)
      .set({ data })
      .where(eq(sessionEvents.id, eventId))
      .returning()
      .get();
    if (!e) throw notFound("Event");
    return this.publish(id, e);
  }

  /** Streaming text: appended to the last event when it is of the same kind. */
  chunk(id: string, kind: "agent" | "thought", text: string): void {
    if (!text) return;
    const last = this.last(id);
    if (last && last.kind === kind) {
      const merged = String(last.data.text ?? "") + text;
      this.update(id, last.id, { ...last.data, text: merged });
      if (kind === "agent") {
        this.db
          .update(agentSessions)
          .set({ lastText: short(merged), lastActivityAt: nowIso() })
          .where(eq(agentSessions.id, id))
          .run();
      }
      return;
    }
    this.add(id, kind, { text });
  }

  /** A tool call or an update to one: merged into its event. */
  tool(
    id: string,
    u: {
      id: string;
      title?: string | null;
      kind?: string | null;
      status?: string | null;
      text?: string | null;
    },
  ): void {
    const recent = this.db
      .select()
      .from(sessionEvents)
      .where(and(eq(sessionEvents.sessionId, id), eq(sessionEvents.kind, "tool")))
      .orderBy(desc(sessionEvents.id))
      .limit(200)
      .all();
    const found = recent.find((e) => e.data.toolCallId === u.id);
    const patch = Object.fromEntries(
      Object.entries({ title: u.title, kind: u.kind, status: u.status, text: u.text }).filter(
        ([, v]) => v !== undefined && v !== null,
      ),
    );
    if (found) this.update(id, found.id, { ...found.data, ...patch });
    else this.add(id, "tool", { toolCallId: u.id, title: "Tool", status: "pending", ...patch });
  }

  /** The agent's plan: replaced while the turn lasts. */
  plan(id: string, entries: { content: string; status: string }[]): void {
    const rows = this.db
      .select()
      .from(sessionEvents)
      .where(and(eq(sessionEvents.sessionId, id), inArray(sessionEvents.kind, ["user", "plan"])))
      .orderBy(desc(sessionEvents.id))
      .limit(1)
      .all();
    const last = rows[0];
    if (last?.kind === "plan") this.update(id, last.id, { entries });
    else this.add(id, "plan", { entries });
  }
}

// ---------------------------------------------------------------- questions

interface Waiter {
  resolve: (q: Question) => void;
}

export interface QuestionInput {
  session: string | null;
  kind: "permission" | "ask";
  blocking: boolean;
  text: string;
  detail?: string | null;
  options: QuestionOption[];
  allowText: boolean;
  needsHuman?: boolean;
  request?: string | null;
}

export class Questions {
  private waiters = new Map<number, Set<Waiter>>();
  /** Called after a question was answered (deliver to the box) or asked (notify). */
  onAnswered: (q: Question, request: string | null) => void = () => {};
  onAsked: (q: Question) => void = () => {};

  constructor(
    private db: Db,
    private hub: Hub,
    private sessions: Sessions,
  ) {}

  private view(r: QRow): Question {
    let sessionName: string | null = null;
    let agent: AgentId | null = null;
    if (r.sessionId) {
      const s = this.db
        .select({ name: agentSessions.name, agent: agentSessions.agent })
        .from(agentSessions)
        .where(eq(agentSessions.id, r.sessionId))
        .get();
      sessionName = s?.name ?? null;
      agent = (s?.agent as AgentId | undefined) ?? null;
    }
    return {
      id: r.id,
      project: r.projectId,
      session: r.sessionId,
      sessionName,
      agent,
      kind: r.kind as Question["kind"],
      blocking: r.blocking,
      text: r.text,
      detail: r.detail,
      options: r.options as QuestionOption[],
      allowText: r.allowText,
      needsHuman: r.needsHuman,
      state: r.state as Question["state"],
      answer: (r.answer as Question["answer"]) ?? null,
      answeredBy: (r.answeredBy as Question["answeredBy"]) ?? null,
      createdAt: r.createdAt,
      answeredAt: r.answeredAt,
    };
  }

  private row(id: number): QRow {
    const r = this.db.select().from(questions).where(eq(questions.id, id)).get();
    if (!r) throw notFound("Question");
    return r;
  }

  get(id: number): Question {
    return this.view(this.row(id));
  }

  list(filter: { state?: Question["state"]; project?: string; session?: string } = {}): Question[] {
    const conds = [
      filter.state ? eq(questions.state, filter.state) : undefined,
      filter.project ? eq(questions.projectId, filter.project) : undefined,
      filter.session ? eq(questions.sessionId, filter.session) : undefined,
    ].filter(Boolean);
    return this.db
      .select()
      .from(questions)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(questions.id))
      .limit(200)
      .all()
      .map((r) => this.view(r));
  }

  private publish(q: Question): void {
    if (q.session) this.hub.emit(`session:${q.session}`, { type: "question", question: q });
    this.hub.emit("all", { type: "changed", what: "questions" });
    if (q.session) this.hub.emit("all", { type: "changed", what: "sessions" });
  }

  ask(project: string, input: QuestionInput): Question {
    const r = this.db
      .insert(questions)
      .values({
        projectId: project,
        sessionId: input.session,
        kind: input.kind,
        blocking: input.blocking,
        text: input.text,
        detail: input.detail ?? null,
        options: input.options,
        allowText: input.allowText,
        needsHuman: input.needsHuman ?? false,
        request: input.request ?? null,
      })
      .returning()
      .get();
    const q = this.view(r);
    if (q.session) this.sessions.add(q.session, "question", { questionId: q.id });
    this.publish(q);
    this.onAsked(q);
    return q;
  }

  answer(id: number, answer: Answer, actor: Actor): Question {
    const r = this.row(id);
    if (r.state !== "open") throw conflict("This question has been answered already");
    const options = r.options as QuestionOption[];
    if (answer.option !== undefined && !options.some((o) => o.id === answer.option)) {
      throw badRequest("No such option");
    }
    if (answer.option === undefined && !r.allowText) throw badRequest("Pick one of the options");
    const value = { option: answer.option ?? null, text: answer.text?.trim() || null };
    this.db
      .update(questions)
      .set({ state: "answered", answer: value, answeredBy: actor, answeredAt: nowIso() })
      .where(eq(questions.id, id))
      .run();
    record(this.db, actor, "question.answer", r.projectId, {
      question: id,
      option: value.option,
      text: value.text ? short(value.text, 80) : null,
    });
    const q = this.get(id);
    this.publish(q);
    for (const w of this.waiters.get(id) ?? []) w.resolve(q);
    this.waiters.delete(id);
    this.onAnswered(q, r.request);
    return q;
  }

  /** The agent no longer waits (turn cancelled, box gone). */
  cancel(id: number): void {
    const r = this.db.select().from(questions).where(eq(questions.id, id)).get();
    if (r?.state !== "open") return;
    this.db.update(questions).set({ state: "cancelled" }).where(eq(questions.id, id)).run();
    const q = this.get(id);
    this.publish(q);
    for (const w of this.waiters.get(id) ?? []) w.resolve(q);
    this.waiters.delete(id);
  }

  cancelRequest(request: string): void {
    const r = this.db.select().from(questions).where(eq(questions.request, request)).get();
    if (r) this.cancel(r.id);
  }

  /** Blocking permission requests of a project's sessions die with its box. */
  cancelBlocking(project: string): void {
    const rows = this.db
      .select({ id: questions.id })
      .from(questions)
      .where(
        and(
          eq(questions.projectId, project),
          eq(questions.state, "open"),
          eq(questions.kind, "permission"),
        ),
      )
      .all();
    for (const r of rows) this.cancel(r.id);
  }

  /** Resolves when the question is answered or cancelled, or after `ms` with its state then. */
  wait(id: number, ms: number): Promise<Question> {
    const q = this.get(id);
    if (q.state !== "open") return Promise.resolve(q);
    return new Promise((resolve) => {
      const w: Waiter = {
        resolve: (x) => {
          clearTimeout(timer);
          resolve(x);
        },
      };
      const timer = setTimeout(() => {
        this.waiters.get(id)?.delete(w);
        resolve(this.get(id));
      }, ms);
      let set = this.waiters.get(id);
      if (!set) {
        set = new Set();
        this.waiters.set(id, set);
      }
      set.add(w);
    });
  }
}
