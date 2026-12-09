import type {
  AgentId,
  BoxStatus,
  Project,
  Task,
  TaskGroup,
  TaskSettings,
  TaskState,
} from "@agentbox/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { api } from "../api.ts";
import { ago, ErrorAlert, Field, Sheet, Spinner, Switch, useToast } from "../components.tsx";
import { CompareSheet, GroupRow } from "./Compare.tsx";
import { ModelSelect, useTaskLabel } from "./Models.tsx";

const STATE: Record<TaskState, { label: string; cls: string; dot: string }> = {
  queued: { label: "Queued", cls: "pill-stopped", dot: "" },
  starting: { label: "Starting", cls: "pill-accent", dot: "dot-accent" },
  working: { label: "Working", cls: "pill-accent", dot: "dot-accent dot-pulse" },
  needs_you: { label: "Needs you", cls: "pill-hot", dot: "dot-hot" },
  stalled: { label: "Stalled", cls: "pill-warn", dot: "dot-warn" },
  in_review: { label: "In review", cls: "pill-accent", dot: "dot-accent" },
  done: { label: "Done", cls: "pill-running", dot: "dot-ok" },
  cancelled: { label: "Cancelled", cls: "pill-stopped", dot: "" },
  failed: { label: "Failed", cls: "pill-bad", dot: "dot-bad" },
};

export function TaskPill({ state }: { state: TaskState }) {
  const s = STATE[state];
  return (
    <span className={`pill ${s.cls}`}>
      <span className={`dot ${s.dot}`} />
      {s.label}
    </span>
  );
}

const OVER = new Set<TaskState>(["done", "cancelled", "failed"]);

/** Project › Tasks: start one, follow them, open one. */
export function TasksTab({ p, box }: { p: Project; box?: BoxStatus }) {
  const list = useQuery({
    queryKey: ["tasks", p.id],
    queryFn: () => api.tasks(p.id),
    refetchInterval: 5000,
  });
  const groups = useQuery({
    queryKey: ["task-groups", p.id],
    queryFn: () => api.taskGroups(p.id),
    refetchInterval: 5000,
  });
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const group = groups.data?.find((g) => g.id === openGroup) ?? null;
  // a comparison shows as one row, where its first variant would be
  const rows: ({ kind: "task"; t: Task } | { kind: "group"; g: TaskGroup })[] = [];
  const shown = new Set<string>();
  for (const t of list.data ?? []) {
    if (!t.group) {
      rows.push({ kind: "task", t });
      continue;
    }
    if (shown.has(t.group)) continue;
    const g = groups.data?.find((x) => x.id === t.group);
    if (!g) continue;
    shown.add(t.group);
    rows.push({ kind: "group", g });
  }
  const agents = useQuery({
    queryKey: ["project-agents", p.id],
    queryFn: () => api.projectAgents(p.id),
  });
  const enabled = (agents.data?.agents ?? []).filter((a) => a.effective.enabled);
  const [open, setOpen] = useState<string | null>(null);
  const selected = list.data?.find((t) => t.id === open) ?? null;
  return (
    <div className="grid2">
      <section className="card">
        <h2 className="h2">Tasks</h2>
        <ErrorAlert error={list.error} />
        {list.isPending && <Spinner />}
        {list.data?.length === 0 && (
          <p className="muted">
            No tasks yet. A task runs in worktrees of its own and ends with a pull request.
          </p>
        )}
        {rows.map((r) =>
          r.kind === "task" ? (
            <TaskRow
              key={r.t.id}
              t={r.t}
              selected={r.t.id === open}
              onOpen={() => setOpen(r.t.id)}
            />
          ) : (
            <GroupRow
              key={r.g.id}
              g={r.g}
              selected={r.g.id === openGroup}
              onOpen={() => setOpenGroup(r.g.id)}
            />
          ),
        )}
      </section>
      <NewTaskCard
        p={p}
        agents={enabled.map((a) => ({ id: a.id, name: a.name }))}
        onCreated={setOpen}
        onCompared={setOpenGroup}
      />
      {selected && <TaskSheet t={selected} onClose={() => setOpen(null)} />}
      {group && <CompareSheet p={p} g={group} box={box} onClose={() => setOpenGroup(null)} />}
    </div>
  );
}

function TaskRow({
  t,
  selected,
  onOpen,
  project,
}: {
  t: Task;
  selected: boolean;
  onOpen: () => void;
  /** Shown on the page of all tasks. */
  project?: string;
}) {
  const label = useTaskLabel();
  return (
    <button type="button" className="opt task-row" aria-pressed={selected} onClick={onOpen}>
      <span className="stack grow" style={{ gap: 2 }}>
        <span className="opt-title">{t.title}</span>
        <span className="small muted">
          {project && <>{project} · </>}
          <span className="mono">{t.id}</span> · {label(t)} · {t.createdBy.name} ·{" "}
          {ago(t.createdAt)}
        </span>
        {t.detail && !OVER.has(t.state) && <span className="small">{t.detail}</span>}
        {t.state === "done" && t.result && (
          <span className="small muted">
            {t.result.pullRequests.length
              ? t.result.pullRequests
                  .map((pr) => pr.url.replace(/^https?:\/\/[^/]+\//, ""))
                  .join(", ")
              : t.result.noChanges
                ? "No changes needed"
                : t.result.summary}
          </span>
        )}
      </span>
      <TaskPill state={t.state} />
    </button>
  );
}

/** Tasks of every project: what needs you first. */
export function TasksPage() {
  const list = useQuery({
    queryKey: ["tasks", "all"],
    queryFn: () => api.tasks(),
    refetchInterval: 5000,
  });
  const projects = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const names = new Map((projects.data ?? []).map((p) => [p.id, p.name]));
  const [open, setOpen] = useState<string | null>(null);
  const selected = list.data?.find((t) => t.id === open) ?? null;
  const active = (list.data ?? []).filter((t) => !OVER.has(t.state));
  const over = (list.data ?? []).filter((t) => OVER.has(t.state)).slice(0, 30);
  const rows = (ts: Task[]) =>
    ts.map((t) => (
      <TaskRow
        key={t.id}
        t={t}
        selected={t.id === open}
        onOpen={() => setOpen(t.id)}
        project={names.get(t.project) ?? t.project}
      />
    ));
  return (
    <div className="page">
      <h1 className="h1">Tasks</h1>
      <ErrorAlert error={list.error} />
      {list.isPending && <Spinner />}
      <div className="grid2">
        <section className="card">
          <h2 className="h2">Open</h2>
          {list.data && active.length === 0 && (
            <p className="muted">Nothing running. Start a task in a project's Tasks tab.</p>
          )}
          {rows(active)}
        </section>
        <section className="card">
          <h2 className="h2">Finished</h2>
          {list.data && over.length === 0 && <p className="muted">None yet.</p>}
          {rows(over)}
        </section>
      </div>
      {selected && <TaskSheet t={selected} onClose={() => setOpen(null)} />}
    </div>
  );
}

function NewTaskCard({
  p,
  agents,
  onCreated,
  onCompared,
}: {
  p: Project;
  agents: { id: AgentId; name: string }[];
  onCreated: (id: string) => void;
  onCompared: (group: string) => void;
}) {
  const qc = useQueryClient();
  const [prompt, setPrompt] = useState("");
  const [agent, setAgent] = useState<AgentId | "">("");
  const [compare, setCompare] = useState(false);
  const [model, setModel] = useState<string | null>(null);
  const [variants, setVariants] = useState<{ key: number; agent: AgentId; model: string | null }[]>(
    [],
  );
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const settings = useQuery({ queryKey: ["task-settings"], queryFn: api.taskSettings });
  const max = settings.data?.maxVariants ?? 3;
  const inTasks = p.repos.filter((r) => r.inTasks);
  const chosen = variants.filter((v) => agents.some((x) => x.id === v.agent));
  const single = agent || agents[0]?.id || "";
  const doubled = new Set(chosen.map((v) => `${v.agent}/${v.model ?? ""}`)).size < chosen.length;
  const cpus: number | null = p.box.cpus ?? null;
  const addVariant = (id: AgentId) =>
    setVariants([...chosen, { key: Date.now() + Math.random(), agent: id, model: null }]);
  return (
    <section className="card">
      <h2 className="h2">New task</h2>
      <span className="small muted">
        {inTasks.length
          ? `The agent gets worktrees of ${inTasks.map((r) => r.name).join(", ")} on a branch of its own, fresh from the base branch, and ends with a pull request. Your checkouts stay as they are.`
          : "This project has no repositories in tasks: the agent works in a folder of its own."}
      </span>
      <Field label="What should the agent do?">
        {(id) => (
          <textarea
            id={id}
            className="input"
            rows={6}
            value={prompt}
            placeholder="Add a dark mode toggle to the settings page, with tests."
            onChange={(e) => setPrompt(e.target.value)}
          />
        )}
      </Field>
      {agents.length > 1 && !compare && (
        <fieldset className="tabs">
          <legend className="sr-only">Agent</legend>
          {agents.map((a) => (
            <button
              key={a.id}
              type="button"
              className="tab"
              aria-pressed={single === a.id}
              onClick={() => {
                setAgent(a.id);
                setModel(null);
              }}
            >
              {a.name}
            </button>
          ))}
        </fieldset>
      )}
      {!compare && single && (
        <Field label="Model">
          {(id) => (
            <ModelSelect
              id={id}
              agent={single}
              value={model}
              defaultLabel="The agent's default"
              onChange={setModel}
            />
          )}
        </Field>
      )}
      {agents.length > 1 && (
        <div className="check-row">
          <span className="stack">
            <strong>Compare agents</strong>
            <span className="small muted">
              The same task for several agents or models at once, each in worktrees of its own. You
              compare the results and keep one; only that one gets a pull request.
            </span>
          </span>
          <Switch label="Compare agents" checked={compare} onChange={setCompare} />
        </div>
      )}
      {compare && (
        <div className="stack" style={{ gap: 6 }}>
          <span className="label">Variants (2 to {max}): add an agent, pick its model</span>
          <div className="agent-picks">
            {agents.map((a) => (
              <button
                key={a.id}
                type="button"
                className="chip"
                disabled={chosen.length >= max}
                onClick={() => addVariant(a.id)}
              >
                + {a.name}
              </button>
            ))}
          </div>
          {chosen.map((v, i) => (
            <div key={v.key} className="variant-row">
              <span className="variant-agent">{agents.find((a) => a.id === v.agent)?.name}</span>
              <ModelSelect
                id={`variant-${v.key}`}
                agent={v.agent}
                value={v.model}
                defaultLabel="Default model"
                onChange={(m) =>
                  setVariants(chosen.map((x, j) => (j === i ? { ...x, model: m } : x)))
                }
              />
              <button
                type="button"
                className="link link-bad small"
                onClick={() => setVariants(chosen.filter((_, j) => j !== i))}
              >
                Remove
              </button>
            </div>
          ))}
          {doubled && (
            <span className="small" style={{ color: "var(--warn)" }}>
              Two variants have the same agent and model; give one another model.
            </span>
          )}
          {chosen.length > 1 && cpus !== null && cpus < chosen.length * 2 && (
            <span className="small muted">
              {chosen.length} agents work at once in a box with {cpus} CPU
              {cpus === 1 ? "" : "s"}: builds and tests may be slow.
            </span>
          )}
        </div>
      )}
      <ErrorAlert error={error} />
      <div className="actions">
        <button
          type="button"
          className="btn btn-p"
          disabled={
            busy ||
            !prompt.trim() ||
            agents.length === 0 ||
            (compare && (chosen.length < 2 || doubled))
          }
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              if (compare) {
                const g = await api.createTaskGroup(p.id, {
                  prompt,
                  agents: chosen.map((v) =>
                    v.model ? { agent: v.agent, model: v.model } : v.agent,
                  ),
                });
                setPrompt("");
                await qc.invalidateQueries({ queryKey: ["tasks", p.id] });
                await qc.invalidateQueries({ queryKey: ["task-groups", p.id] });
                onCompared(g.id);
              } else {
                const t = await api.createTask(p.id, {
                  prompt,
                  ...(agent ? { agent } : {}),
                  ...(model ? { model } : {}),
                });
                setPrompt("");
                await qc.invalidateQueries({ queryKey: ["tasks", p.id] });
                onCreated(t.id);
              }
            } catch (e) {
              setError(e);
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy && <Spinner />} {compare ? `Start ${chosen.length || ""} variants` : "Start task"}
        </button>
      </div>
      {agents.length === 0 && (
        <span className="small muted">Turn on an agent in the Agents tab first.</span>
      )}
    </section>
  );
}

function TaskSheet({ t, onClose }: { t: Task; onClose: () => void }) {
  const label = useTaskLabel();
  const qc = useQueryClient();
  const toast = useToast();
  const [text, setText] = useState("");
  const refresh = () => qc.invalidateQueries({ queryKey: ["tasks"] });
  const act = async (fn: () => Promise<unknown>, done?: string) => {
    try {
      await fn();
      await refresh();
      if (done) toast(done);
    } catch (e) {
      toast((e as Error).message, true);
    }
  };
  const over = OVER.has(t.state);
  return (
    <Sheet
      title={t.title}
      onClose={onClose}
      footer={
        <>
          {!over && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                if (confirm("Cancel this task? Its worktrees stay until you remove them."))
                  void act(() => api.cancelTask(t.id), "Task cancelled");
              }}
            >
              Cancel task
            </button>
          )}
          {(over || t.state === "stalled") && t.worktrees === "kept" && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                if (
                  confirm(
                    `Remove the worktrees, the branch ${t.branch} in the box and the task's database?`,
                  )
                )
                  void act(() => api.removeTaskWorktrees(t.id), "Worktrees removed");
              }}
            >
              Remove worktrees
            </button>
          )}
          {t.worktrees === "kept" && (
            <Link
              to="/projects/$projectId"
              params={{ projectId: t.project }}
              search={{ tab: "changes", task: t.id }}
              className="btn"
            >
              Review changes
            </Link>
          )}
          {t.session && (
            <Link to="/sessions/$sessionId" params={{ sessionId: t.session }} className="btn btn-p">
              Open session
            </Link>
          )}
        </>
      }
    >
      <div className="stack" style={{ gap: 14 }}>
        <div className="inline" style={{ gap: 10, flexWrap: "wrap" }}>
          <TaskPill state={t.state} />
          <span className="small muted">
            {label(t)} · started by {t.createdBy.name} {ago(t.createdAt)}
          </span>
        </div>
        {t.detail && (
          <div
            className={`alert ${t.state === "stalled" || t.state === "failed" ? "alert-warn" : "alert-info"}`}
          >
            {t.detail}
          </div>
        )}
        {t.result && (
          <div className="stack" style={{ gap: 6 }}>
            <span className="label">Result</span>
            <p style={{ margin: 0, whiteSpace: "pre-wrap" }}>{t.result.summary}</p>
            {t.result.pullRequests.map((pr) => (
              <a
                key={pr.url}
                href={pr.url}
                target="_blank"
                rel="noreferrer"
                className="mono small link"
              >
                {pr.url}
              </a>
            ))}
            <span className="small muted">
              Checked:{" "}
              {t.result.checks.every((c) => c.endsWith(": no changes"))
                ? `no changes in ${t.result.checks.length === 1 ? "the repository" : `the ${t.result.checks.length} repositories`}`
                : t.result.checks.join("; ")}
            </span>
          </div>
        )}
        {t.state === "in_review" && t.review && (
          <div className="stack" style={{ gap: 4 }}>
            <span className="label">Review</span>
            <span className="small">
              Done when the pull request is merged; closed without merging, it is cancelled. When
              there are review comments, ask the agent to take them on: it still has everything it
              knew in its session.
            </span>
            <span className="small muted">
              {t.review.lastCheck
                ? `Looked ${ago(t.review.lastCheck)} ${t.review.via === "token" ? "with agentbox's GitHub access" : "with gh in the box"}`
                : "Not looked yet"}
            </span>
            {t.review.error && (
              <span className="small" style={{ color: "var(--warn-ink)" }}>
                {t.review.error}
              </span>
            )}
            {t.session && t.result && (
              <div className="actions">
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    const urls = t.result?.pullRequests.map((pr) => pr.url) ?? [];
                    void act(
                      () =>
                        api.followUpTask(
                          t.id,
                          `Please read the review comments and checks on ${urls.join(", ")} (gh pr view <url> --comments, gh pr checks <url>), take them on in ${t.branch}, push, and call task_complete again.`,
                        ),
                      "Sent to the agent",
                    );
                  }}
                >
                  Take on the review
                </button>
              </div>
            )}
          </div>
        )}
        <div className="kv">
          <span className="muted">Branch</span>
          <span className="mono small">{t.branch}</span>
          <span className="muted">Folder</span>
          <span className="mono small wrap-any">{t.folder}</span>
          <span className="muted">Worktrees</span>
          <span className="small">
            {t.worktrees === "kept"
              ? `${t.repos.join(", ")} (kept until the pull request is merged)`
              : t.worktrees === "removed"
                ? "removed"
                : "none yet"}
          </span>
          {t.portBase !== null && (
            <>
              <span className="muted">Ports</span>
              <span className="mono small">
                {t.portBase}–{t.portBase + 9}
              </span>
            </>
          )}
          {t.deadline && !over && (
            <>
              <span className="muted">Runtime limit</span>
              <span className="small">{new Date(t.deadline).toLocaleTimeString()}</span>
            </>
          )}
        </div>
        <div className="stack" style={{ gap: 6 }}>
          <span className="label">Prompt</span>
          <pre className="pre" style={{ whiteSpace: "pre-wrap" }}>
            {t.prompt}
          </pre>
        </div>
        {!over && t.session && (
          <div className="stack" style={{ gap: 8 }}>
            <Field label="Message to the agent">
              {(id) => (
                <textarea
                  id={id}
                  className="input"
                  rows={3}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                />
              )}
            </Field>
            <div className="actions">
              <button
                type="button"
                className="btn"
                disabled={!text.trim()}
                onClick={() =>
                  void act(async () => {
                    await api.followUpTask(t.id, text);
                    setText("");
                  }, "Sent")
                }
              >
                Send
              </button>
            </div>
          </div>
        )}
      </div>
    </Sheet>
  );
}

/** Settings › Tasks. */
export function TaskSettingsTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const s = useQuery({ queryKey: ["task-settings"], queryFn: api.taskSettings });
  const [draft, setDraft] = useState<TaskSettings | null>(null);
  const v = draft ?? s.data;
  if (!v) return s.error ? <ErrorAlert error={s.error} /> : <Spinner />;
  const set = (patch: Partial<TaskSettings>) => setDraft({ ...v, ...patch });
  const num = (
    key: "runtimeMinutes" | "questionMinutes" | "maxVariants",
    label: string,
    hint: string,
  ) => (
    <Field label={label} hint={hint}>
      {(id) => (
        <input
          id={id}
          className="input mono"
          inputMode="numeric"
          style={{ width: 120 }}
          value={String(v[key])}
          onChange={(e) => set({ [key]: Number(e.target.value.replace(/\D/g, "")) || 0 })}
        />
      )}
    </Field>
  );
  return (
    <div className="grid2">
      <section className="card">
        <h2 className="h2">Tasks</h2>
        <span className="small muted">
          A task is a prompt for one agent in one project. It runs in worktrees of its own on
          task/&lt;id&gt; with a fixed permission profile, and ends when agentbox has checked the
          result: by default when its pull request is merged.
        </span>
        {num(
          "runtimeMinutes",
          "Runtime limit (minutes)",
          "After this the task stops and counts as stalled.",
        )}
        {num(
          "questionMinutes",
          "Wait for answers (minutes)",
          "A question open longer than this stalls the task.",
        )}
        {num(
          "maxVariants",
          "Agents per comparison",
          "The most agents one task may be given at once when comparing (2 to 8). They all run in the same box.",
        )}
        <div className="stack" style={{ gap: 6 }}>
          <span className="label">Done when</span>
          <fieldset className="tabs">
            <legend className="sr-only">Done when</legend>
            {(
              [
                ["pull_request", "Pull request merged"],
                ["pushed", "Branch pushed"],
                ["none", "Agent says so"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className="tab"
                aria-pressed={v.verify === id}
                onClick={() => set({ verify: id })}
              >
                {label}
              </button>
            ))}
          </fieldset>
          <span className="small muted">
            With pull requests, a task is in review once agentbox has checked the pushed branch and
            the open pull request, and done when it is merged. Review comments reach the agent when
            you send them, in its session. A task that needed no changes is done when nothing
            changed.
          </span>
        </div>
        <div className="check-row">
          <span className="stack">
            <strong>Stop the box afterwards</strong>
            <span className="small muted">
              Only if the task started it and nobody else is busy in it.
            </span>
          </span>
          <Switch
            label="Stop the box afterwards"
            checked={v.stopBox}
            onChange={(stopBox) => set({ stopBox })}
          />
        </div>
        <div className="actions">
          <button
            type="button"
            className="btn btn-p"
            disabled={!draft}
            onClick={async () => {
              try {
                qc.setQueryData(["task-settings"], await api.setTaskSettings(v));
                setDraft(null);
                toast("Saved");
              } catch (e) {
                toast((e as Error).message, true);
              }
            }}
          >
            Save
          </button>
        </div>
      </section>
      <section className="card">
        <h2 className="h2">Permission profile</h2>
        <span className="small muted">
          The same for every task; agentbox decides, the agent doesn't.
        </span>
        <div className="kv">
          <span className="muted">Allowed</span>
          <span className="small">
            tests, builds, commits, pushing task/&lt;id&gt;, opening pull requests
          </span>
          <span className="muted">Asks you</span>
          <span className="small">
            sudo, installing packages, restarting helpers, network beyond localhost
          </span>
          <span className="muted">Never</span>
          <span className="small">
            pushing other branches, force pushes, merging, files outside the task folder
          </span>
        </div>
      </section>
    </div>
  );
}
