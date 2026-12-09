import {
  AGENTS,
  type AgentId,
  type Project,
  type Question,
  type Session,
  type SessionEvent,
  type SessionState,
} from "@agentbox/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import {
  type FormEvent,
  Fragment,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api } from "../api.ts";
import { ago, ErrorAlert, Field, Icon, Sheet, Spinner, useToast } from "../components.tsx";
import { Xterm } from "./Box.tsx";
import { ModelSelect, modelHint, modelName, sessionModel, useAgentModels } from "./Models.tsx";

// ---------------------------------------------------------------- shared bits

const STATE: Record<SessionState, { label: string; cls: string; dot: string }> = {
  stopped: { label: "Stopped", cls: "pill-stopped", dot: "" },
  starting: { label: "Starting", cls: "pill-accent", dot: "dot-accent" },
  idle: { label: "Idle", cls: "pill-stopped", dot: "dot-ok" },
  working: { label: "Working", cls: "pill-accent", dot: "dot-accent dot-pulse" },
  terminal: { label: "In terminal", cls: "pill-accent", dot: "dot-accent" },
  error: { label: "Error", cls: "pill-bad", dot: "dot-bad" },
};

export function SessionPill({ s }: { s: Session }) {
  if (s.openQuestions > 0) {
    return (
      <span className="pill pill-hot">
        <span className="dot dot-hot" />
        Needs you
      </span>
    );
  }
  const st = STATE[s.state];
  return (
    <span className={`pill ${st.cls}`}>
      <span className={`dot ${st.dot}`} />
      {st.label}
    </span>
  );
}

export const agentName = (id: AgentId | null) => (id ? AGENTS[id].name : "agent");

const needsYou = (s: Session) => s.openQuestions > 0 || s.state === "error";
const isWorking = (s: Session) => s.state === "working" || s.state === "starting";

/** Keeps lists fresh: the server announces changes to sessions and questions. */
export function useLiveUpdates() {
  const qc = useQueryClient();
  useEffect(() => {
    let es: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let pending = new Set<string>();
    const flush = () => {
      for (const what of pending) void qc.invalidateQueries({ queryKey: [what] });
      pending = new Set();
      timer = null;
    };
    const open = () => {
      es = new EventSource("/api/v1/stream");
      es.addEventListener("changed", (e) => {
        try {
          pending.add((JSON.parse((e as MessageEvent).data) as { what: string }).what);
        } catch {
          return;
        }
        timer ??= setTimeout(flush, 300);
      });
    };
    open();
    return () => {
      es?.close();
      if (timer) clearTimeout(timer);
    };
  }, [qc]);
}

// ---------------------------------------------------------------- list

type Filter = "all" | "needs" | "working";

function SessionRow({ s }: { s: Session }) {
  const model = sessionModel(s, useAgentModels(s.agent));
  return (
    <Link to="/sessions/$sessionId" params={{ sessionId: s.id }} className="session-row">
      <span className="session-main">
        <span className="mono session-name ellipsis">{s.name}</span>
        <span className="chip">{agentName(s.agent)}</span>
        {model && <span className="small muted">{model}</span>}
        {s.cwd !== "/src" && !s.name.includes(s.cwd.slice(5)) && (
          <span className="mono small muted">{s.cwd.slice(5)}</span>
        )}
      </span>
      <span className="session-meta">
        <SessionPill s={s} />
        <span className="small muted">{ago(s.lastActivityAt)}</span>
      </span>
      <span className="session-last small muted ellipsis">
        {s.state === "error" ? s.error : (s.lastText ?? (s.named ? "Not started yet" : "Empty"))}
      </span>
    </Link>
  );
}

function ProjectGroup({
  project,
  sessions,
}: {
  project: Project | undefined;
  sessions: Session[];
}) {
  const [sort, setSort] = useState<"recent" | "az">("recent");
  const list = [...sessions].sort((a, b) =>
    sort === "az" ? a.name.localeCompare(b.name) : b.lastActivityAt.localeCompare(a.lastActivityAt),
  );
  const id = project?.id ?? sessions[0]?.project ?? "";
  return (
    <section className="card">
      <div className="head">
        <h2 className="h2">
          <Link to="/projects/$projectId" params={{ projectId: id }} className="link-plain">
            {project?.name ?? id}
          </Link>
        </h2>
        <fieldset className="tabs">
          <legend className="sr-only">Sort {project?.name}</legend>
          {(
            [
              ["recent", "Recent"],
              ["az", "A–Z"],
            ] as const
          ).map(([v, label]) => (
            <button
              key={v}
              type="button"
              className="tab"
              aria-pressed={sort === v}
              onClick={() => setSort(v)}
            >
              {label}
            </button>
          ))}
        </fieldset>
      </div>
      <div className="session-list">
        {list.map((s) => (
          <SessionRow key={s.id} s={s} />
        ))}
      </div>
    </section>
  );
}

export function SessionsPage() {
  const [filter, setFilter] = useState<Filter>("all");
  const sessions = useQuery({ queryKey: ["sessions"], queryFn: () => api.sessions() });
  const projects = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const open = useQuery({
    queryKey: ["questions", "open"],
    queryFn: () => api.questions({ state: "open" }),
  });
  const all = sessions.data ?? [];
  const shown = all.filter((s) =>
    filter === "needs" ? needsYou(s) : filter === "working" ? isWorking(s) : true,
  );
  const groups = new Map<string, Session[]>();
  for (const s of shown) groups.set(s.project, [...(groups.get(s.project) ?? []), s]);
  const loose = (open.data ?? []).filter((q) => !q.session);
  const counts = {
    all: all.length,
    needs: all.filter(needsYou).length,
    working: all.filter(isWorking).length,
  };

  return (
    <div className="page">
      <div className="head">
        <h1 className="h1">Sessions</h1>
        <fieldset className="tabs">
          <legend className="sr-only">Show</legend>
          {(
            [
              ["all", "All"],
              ["needs", "Needs you"],
              ["working", "Working"],
            ] as const
          ).map(([v, label]) => (
            <button
              key={v}
              type="button"
              className="tab"
              aria-pressed={filter === v}
              onClick={() => setFilter(v)}
            >
              {label}
              <span className="tab-count">{counts[v]}</span>
            </button>
          ))}
        </fieldset>
      </div>
      <ErrorAlert error={sessions.error} />
      {sessions.isPending && <Spinner />}
      {loose.map((q) => (
        <QuestionCard
          key={q.id}
          q={q}
          project={projects.data?.find((p) => p.id === q.project)?.name}
        />
      ))}
      {sessions.data && all.length === 0 && (
        <div className="empty">
          <h2 className="h2">No sessions yet</h2>
          <p className="muted">
            Sessions appear when a box with agents starts. Turn agents on in Settings › Agents or in
            a project.
          </p>
          <Link to="/projects" className="btn">
            Projects
          </Link>
        </div>
      )}
      {sessions.data && all.length > 0 && shown.length === 0 && (
        <p className="muted">
          {filter === "needs" ? "Nothing needs you right now." : "No agent is working right now."}
        </p>
      )}
      <div className="col">
        {[...groups.entries()].map(([pid, list]) => (
          <ProjectGroup
            key={pid}
            project={projects.data?.find((p) => p.id === pid)}
            sessions={list}
          />
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- questions

export function QuestionCard({ q, project }: { q: Question; project?: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [text, setText] = useState("");
  const answer = useMutation({
    mutationFn: (a: { option?: string; text?: string }) => api.answer(q.id, a),
    onSuccess: () => {
      setText("");
      void qc.invalidateQueries({ queryKey: ["questions"] });
      void qc.invalidateQueries({ queryKey: ["sessions"] });
    },
    onError: (e) => toast(e.message, true),
  });
  const open = q.state === "open";
  const chosen = q.options.find((o) => o.id === q.answer?.option)?.label;
  return (
    <section
      className={`card qcard ${open ? "qcard-open" : ""}`}
      aria-label={`Question: ${q.text}`}
    >
      <div className="head" style={{ gap: 8 }}>
        <span className="kicker accent-text">
          {q.kind === "permission" ? "// permission" : "// question"}
          {project ? ` · ${project}` : ""}
          {q.sessionName ? ` · ${q.sessionName}` : ""}
        </span>
        <span className="actions" style={{ gap: 6 }}>
          {q.needsHuman && <span className="pill pill-hot">Needs a human</span>}
          {!q.blocking && <span className="pill pill-stopped">Agent keeps working</span>}
        </span>
      </div>
      <p className="qtext">{q.text}</p>
      {q.detail && (
        <details>
          <summary className="small muted">Details</summary>
          <pre className="pre">{q.detail}</pre>
        </details>
      )}
      {open ? (
        <>
          {q.options.length > 0 && (
            <div className="actions">
              {q.options.map((o) => (
                <button
                  key={o.id}
                  type="button"
                  className={`btn ${o.kind?.startsWith("reject") ? "btn-d" : o === q.options[0] ? "btn-p" : ""}`}
                  disabled={answer.isPending}
                  onClick={() => answer.mutate({ option: o.id, ...(text.trim() ? { text } : {}) })}
                >
                  {o.label}
                </button>
              ))}
            </div>
          )}
          {q.allowText && (
            <form
              className="answer-row"
              onSubmit={(e) => {
                e.preventDefault();
                if (text.trim()) answer.mutate({ text });
              }}
            >
              <input
                className="input"
                aria-label="Your answer"
                placeholder={q.options.length ? "Or answer in your own words" : "Your answer"}
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
              <button type="submit" className="btn" disabled={!text.trim() || answer.isPending}>
                Answer
              </button>
            </form>
          )}
        </>
      ) : (
        <p className="small muted">
          {q.state === "cancelled" ? (
            "Withdrawn: the agent stopped waiting."
          ) : (
            <>
              {chosen && <strong className="ink">{chosen}</strong>}
              {chosen && q.answer?.text && " – "}
              {q.answer?.text && <span className="ink">{q.answer.text}</span>}
              {" · "}
              {q.answeredBy?.name} via {q.answeredBy?.via}
              {q.answeredAt ? ` · ${ago(q.answeredAt)}` : ""}
            </>
          )}
        </p>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- one session

/** Paragraphs, ``` code blocks and `inline code`; nothing else. */
function Markdown({ text }: { text: string }) {
  const parts = text.split(/```[a-zA-Z0-9_-]*\n?/);
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: static text
          <pre key={i} className="pre">
            {part.replace(/\n$/, "")}
          </pre>
        ) : (
          part
            .split(/\n{2,}/)
            .filter((p) => p.trim())
            .map((p, j) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: static text
              <p key={`${i}-${j}`}>
                {p.split(/(`[^`]+`)/).map((t, k) =>
                  t.startsWith("`") && t.endsWith("`") && t.length > 2 ? (
                    // biome-ignore lint/suspicious/noArrayIndexKey: static text
                    <code key={k}>{t.slice(1, -1)}</code>
                  ) : (
                    // biome-ignore lint/suspicious/noArrayIndexKey: static text
                    <Fragment key={k}>{t}</Fragment>
                  ),
                )}
              </p>
            ))
        ),
      )}
    </>
  );
}

const TOOL_STATUS: Record<string, string> = {
  pending: "pill-stopped",
  in_progress: "pill-accent",
  completed: "pill-running",
  failed: "pill-bad",
};

function EventView({ e, questions }: { e: SessionEvent; questions: Map<number, Question> }) {
  const d = e.data as Record<string, unknown>;
  switch (e.kind) {
    case "user":
      return (
        <div className="msg msg-user">
          <Markdown text={String(d.text ?? "")} />
          <span className="msg-by">{d.by === "agentbox" ? "agentbox" : String(d.by ?? "")}</span>
        </div>
      );
    case "agent":
      return (
        <div className="msg msg-agent">
          <Markdown text={String(d.text ?? "")} />
        </div>
      );
    case "thought":
      return (
        <details className="msg-thought">
          <summary>Thinking</summary>
          <Markdown text={String(d.text ?? "")} />
        </details>
      );
    case "tool": {
      const status = String(d.status ?? "pending");
      return (
        <details className="tool-row">
          <summary>
            <span className="tool-kind mono">{String(d.kind ?? "tool")}</span>
            <span className="ellipsis">{String(d.title ?? "Tool")}</span>
            <span className={`pill ${TOOL_STATUS[status] ?? "pill-stopped"}`}>
              {status.replace("_", " ")}
            </span>
          </summary>
          {d.text ? (
            <pre className="pre">{String(d.text)}</pre>
          ) : (
            <span className="small muted">No output.</span>
          )}
        </details>
      );
    }
    case "plan": {
      const entries = (d.entries as { content: string; status: string }[]) ?? [];
      return (
        <div className="plan">
          <span className="kicker">{"// plan"}</span>
          {entries.map((p, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: entries have no IDs
            <span key={i} className={`plan-item plan-${p.status}`}>
              <span className="plan-box" aria-hidden="true">
                {p.status === "completed" ? "✓" : p.status === "in_progress" ? "›" : ""}
              </span>
              {p.content}
            </span>
          ))}
        </div>
      );
    }
    case "question": {
      const q = questions.get(Number(d.questionId));
      return q ? <QuestionCard q={q} /> : null;
    }
    case "system":
      return d.error ? (
        <div className="alert alert-bad" role="alert">
          {String(d.text)}
        </div>
      ) : (
        <div className="msg-system">{String(d.text)}</div>
      );
  }
}

function useSessionStream(sid: string) {
  const qc = useQueryClient();
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let stop = false;
    setEvents([]);
    setLoaded(false);
    const upsert = (e: SessionEvent) =>
      setEvents((list) => {
        const i = list.findIndex((x) => x.id === e.id);
        if (i >= 0) {
          const copy = list.slice();
          copy[i] = e;
          return copy;
        }
        return [...list, e].sort((a, b) => a.id - b.id);
      });
    const es = new EventSource(api.sessionStreamUrl(sid));
    es.addEventListener("event", (m) => upsert(JSON.parse((m as MessageEvent).data)));
    es.addEventListener("session", (m) =>
      qc.setQueryData(["session", sid], JSON.parse((m as MessageEvent).data)),
    );
    es.addEventListener(
      "question",
      () => void qc.invalidateQueries({ queryKey: ["questions", "session", sid] }),
    );
    // Subscribe first, then load: nothing falls between.
    es.addEventListener("ready", () => {
      void api.sessionEvents(sid).then((list) => {
        if (stop) return;
        for (const e of list) upsert(e);
        setLoaded(true);
      });
    });
    return () => {
      stop = true;
      es.close();
    };
  }, [sid, qc]);
  return { events, loaded };
}

function Chat({ s }: { s: Session }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { events, loaded } = useSessionStream(s.id);
  const questions = useQuery({
    queryKey: ["questions", "session", s.id],
    queryFn: () => api.questions({ session: s.id }),
  });
  const qmap = useMemo(
    () => new Map((questions.data ?? []).map((q) => [q.id, q])),
    [questions.data],
  );
  const [text, setText] = useState("");
  const atBottom = useRef(true);
  useEffect(() => {
    const onScroll = () => {
      atBottom.current = window.innerHeight + window.scrollY >= document.body.scrollHeight - 120;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when the transcript grows
  useEffect(() => {
    if (atBottom.current) window.scrollTo({ top: document.documentElement.scrollHeight });
  }, [events]);

  const send = useMutation({
    mutationFn: (t: string) => api.prompt(s.id, t),
    onSuccess: (x) => {
      setText("");
      qc.setQueryData(["session", s.id], x);
      atBottom.current = true;
    },
    onError: (e) => toast(e.message, true),
  });
  const cancel = useMutation({
    mutationFn: () => api.cancelSession(s.id),
    onSuccess: (x) => qc.setQueryData(["session", s.id], x),
  });
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (text.trim() && !send.isPending) send.mutate(text);
  };
  const busy = s.state === "working" || s.state === "starting";

  return (
    <>
      <div className="chat" aria-live="polite">
        {!loaded && <Spinner />}
        {loaded && events.length === 0 && (
          <div className="empty">
            <span className="muted">
              Nothing here yet. Write below; the agent starts in{" "}
              <span className="mono">{s.cwd}</span>.
            </span>
          </div>
        )}
        {events.map((e) => (
          <EventView key={e.id} e={e} questions={qmap} />
        ))}
        {busy && (
          <div className="msg-system">
            <span className="dot dot-accent dot-pulse" />{" "}
            {s.state === "starting" ? "Starting the agent" : "Working"}
          </div>
        )}
      </div>
      <form className="chat-input" onSubmit={submit}>
        <textarea
          className="area"
          rows={2}
          aria-label="Message"
          placeholder={`Message ${s.name}`}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <div className="chat-actions">
          {busy && (
            <button type="button" className="btn" onClick={() => cancel.mutate()}>
              <Icon name="stop" size={16} /> Stop
            </button>
          )}
          <button type="submit" className="btn btn-p" disabled={!text.trim() || send.isPending}>
            <Icon name="send" size={16} /> {busy ? "Queue" : "Send"}
          </button>
        </div>
        {s.queued > 0 && (
          <span className="small muted">
            {s.queued} {s.queued === 1 ? "message waits" : "messages wait"} for the current turn.
          </span>
        )}
      </form>
    </>
  );
}

export function SessionPage() {
  const { sessionId } = useParams({ from: "/sessions/$sessionId" });
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const session = useQuery({
    queryKey: ["session", sessionId],
    queryFn: () => api.session(sessionId),
  });
  const projects = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const mode = useMutation({
    mutationFn: (m: "chat" | "terminal") => api.sessionMode(sessionId, m),
    onSuccess: (x) => qc.setQueryData(["session", sessionId], x),
    onError: (e) => toast(e.message, true),
  });
  const stop = useMutation({
    mutationFn: () => api.stopSession(sessionId),
    onSuccess: (x) => qc.setQueryData(["session", sessionId], x),
  });
  const setModel = useMutation({
    mutationFn: (m: string | null) => api.setSessionModel(sessionId, m),
    onSuccess: (x) => qc.setQueryData(["session", sessionId], x),
    onError: (e) => toast(e.message, true),
  });
  const models = useAgentModels(session.data?.agent);
  const remove = useMutation({
    mutationFn: () => api.deleteSession(sessionId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["sessions"] });
      void navigate({ to: "/sessions" });
    },
    onError: (e) => toast(e.message, true),
  });

  if (session.isPending) return <Spinner />;
  if (session.isError) {
    return (
      <div className="page">
        <Link to="/sessions" className="link">
          Sessions
        </Link>
        <ErrorAlert error={session.error} />
      </div>
    );
  }
  const s = session.data;
  const project = projects.data?.find((p) => p.id === s.project);
  const inTerminal = s.state === "terminal";
  const running = s.state !== "stopped" && s.state !== "error" && !inTerminal;
  return (
    <div className="page session-page">
      <div>
        <Link to="/sessions" className="link">
          Sessions
        </Link>
        <span className="muted" style={{ fontSize: 13 }}>
          {" / "}
          <Link to="/projects/$projectId" params={{ projectId: s.project }} className="link">
            {project?.name ?? s.project}
          </Link>
          {` / ${s.name}`}
        </span>
      </div>
      <div className="head">
        <div className="stack" style={{ gap: 6 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <h1 className="h1 mono-title">{s.name}</h1>
            <SessionPill s={s} />
          </div>
          <span className="small muted">
            {agentName(s.agent)}
            {sessionModel(s, models) && (
              <>
                {" · "}
                <span className="session-model">{sessionModel(s, models)}</span>
              </>
            )}{" "}
            in <span className="mono">{s.cwd}</span>
            {s.title ? ` · ${s.title}` : ""}
          </span>
        </div>
        <div className="actions">
          {models.length > 0 && (
            <>
              <label htmlFor="session-model" className="sr-only">
                Model
              </label>
              <ModelSelect
                id="session-model"
                className="input model-pick"
                agent={s.agent}
                value={s.currentModel?.id ?? s.model}
                defaultLabel="Default model"
                disabled={inTerminal || setModel.isPending}
                onChange={(m) => setModel.mutate(m)}
              />
            </>
          )}
          <fieldset className="tabs">
            <legend className="sr-only">View</legend>
            <button
              type="button"
              className="tab"
              aria-pressed={!inTerminal}
              onClick={() => inTerminal && mode.mutate("chat")}
            >
              <Icon name="chat" size={15} /> Chat
            </button>
            <button
              type="button"
              className="tab"
              aria-pressed={inTerminal}
              onClick={() => !inTerminal && mode.mutate("terminal")}
            >
              <Icon name="terminal" size={15} /> Terminal
            </button>
          </fieldset>
          {running && (
            <button type="button" className="btn" onClick={() => stop.mutate()}>
              End agent
            </button>
          )}
        </div>
      </div>
      {inTerminal ? (
        <section className="card term-card">
          <Xterm url={(c, r) => api.sessionTerminalUrl(s.project, s.id, c, r)} />
          <span className="small muted">
            The agent's own terminal UI on the same session, in herdr. It keeps running when you
            leave; "Chat" ends it and continues here.
          </span>
        </section>
      ) : (
        <Chat s={s} />
      )}
      <div className="session-foot">
        {confirmDelete ? (
          <span className="actions">
            <span className="small">Delete this session's history in agentbox?</span>
            <button type="button" className="btn btn-d" onClick={() => remove.mutate()}>
              Delete
            </button>
            <button type="button" className="btn" onClick={() => setConfirmDelete(false)}>
              Keep
            </button>
          </span>
        ) : (
          <button
            type="button"
            className="link link-bad small"
            onClick={() => setConfirmDelete(true)}
          >
            Delete session
          </button>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- in a project

export function NewSessionSheet({ p, onClose }: { p: Project; onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const agents = useQuery({
    queryKey: ["project-agents", p.id],
    queryFn: () => api.projectAgents(p.id),
  });
  const enabled = agents.data?.agents.filter((a) => a.effective.enabled) ?? [];
  const [agent, setAgent] = useState<string>("");
  const [cwd, setCwd] = useState("/src");
  const [name, setName] = useState("");
  const [model, setModel] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const chosen = agent || enabled[0]?.id || "";
  const models = useAgentModels(chosen);
  const fallback = enabled.find((a) => a.id === chosen)?.effective.model ?? null;
  const create = useMutation({
    mutationFn: () =>
      api.createSession(p.id, {
        agent: chosen,
        cwd,
        ...(name ? { name } : {}),
        ...(model ? { model } : {}),
      }),
    onSuccess: (s) => {
      void qc.invalidateQueries({ queryKey: ["sessions"] });
      onClose();
      void navigate({ to: "/sessions/$sessionId", params: { sessionId: s.id } });
    },
    onError: setError,
  });
  return (
    <Sheet
      title="New session"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-p"
            disabled={!chosen || create.isPending}
            onClick={() => create.mutate()}
          >
            Create
          </button>
        </>
      }
    >
      <ErrorAlert error={error} />
      {agents.data && enabled.length === 0 && (
        <p className="muted">No agent is on for this project. Turn one on in the Agents tab.</p>
      )}
      <Field label="Agent">
        {(id) => (
          <select
            id={id}
            className="input"
            value={chosen}
            onChange={(e) => {
              setAgent(e.target.value);
              setModel(null);
            }}
          >
            {enabled.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        )}
      </Field>
      {chosen && (
        <Field label="Model" hint={modelHint(models)}>
          {(id) => (
            <ModelSelect
              id={id}
              agent={chosen}
              value={model}
              defaultLabel={`Default${fallback ? ` (${modelName(models, fallback)})` : ""}`}
              onChange={setModel}
            />
          )}
        </Field>
      )}
      <Field label="Folder">
        {(id) => (
          <select id={id} className="input" value={cwd} onChange={(e) => setCwd(e.target.value)}>
            <option value="/src">/src (all repositories)</option>
            {p.repos.map((r) => (
              <option key={r.id} value={`/src/${r.name}`}>
                /src/{r.name}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field label="Name" hint="Optional. Lower-case letters, digits and dashes.">
        {(id) => (
          <input
            id={id}
            className="input mono"
            value={name}
            placeholder={`${chosen || "agent"}-${cwd === "/src" ? p.id : cwd.slice(5)}`}
            onChange={(e) => setName(e.target.value.toLowerCase())}
          />
        )}
      </Field>
    </Sheet>
  );
}

/** The project overview's list of its sessions. */
export function ProjectSessionsCard({ p, children }: { p: Project; children?: ReactNode }) {
  const sessions = useQuery({ queryKey: ["sessions", p.id], queryFn: () => api.sessions(p.id) });
  const [adding, setAdding] = useState(false);
  const list = sessions.data ?? [];
  return (
    <section className="card">
      <div className="head">
        <h2 className="h2">Sessions</h2>
        <button type="button" className="link" onClick={() => setAdding(true)}>
          New session
        </button>
      </div>
      {children}
      {sessions.data && list.length === 0 && (
        <p className="muted small">
          None yet. Named sessions appear when the box starts with agents turned on.
        </p>
      )}
      <div className="session-list">
        {list.slice(0, 8).map((s) => (
          <SessionRow key={s.id} s={s} />
        ))}
      </div>
      {list.length > 8 && (
        <Link to="/sessions" className="link small">
          All {list.length} sessions
        </Link>
      )}
      {adding && <NewSessionSheet p={p} onClose={() => setAdding(false)} />}
    </section>
  );
}
