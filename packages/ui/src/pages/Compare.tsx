import type { BoxStatus, Project, Task, TaskGroup } from "@agentbox/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { api } from "../api.ts";
import { ago, Sheet, useToast } from "../components.tsx";
import { useTaskLabel } from "./Models.tsx";
import { TaskPill } from "./Tasks.tsx";

/**
 * Comparing agents: one task run by several agents, a column per variant, keep one.
 */

const OVER = new Set(["done", "cancelled", "failed"]);

function duration(t: Task): string {
  if (!t.startedAt) return "not started";
  const end = t.finishedAt ? Date.parse(t.finishedAt) : Date.now();
  const min = Math.max(0, Math.round((end - Date.parse(t.startedAt)) / 60_000));
  const text = min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
  return t.finishedAt ? text : `${text} so far`;
}

export function GroupRow({
  g,
  selected,
  onOpen,
}: {
  g: TaskGroup;
  selected: boolean;
  onOpen: () => void;
}) {
  const label = useTaskLabel();
  const running = g.tasks.filter((t) => !OVER.has(t.state)).length;
  const kept = g.tasks.find((t) => t.id === g.picked);
  return (
    <button type="button" className="opt task-row" aria-pressed={selected} onClick={onOpen}>
      <span className="stack grow" style={{ gap: 2 }}>
        <span className="opt-title">{g.title}</span>
        <span className="small muted">
          Comparing {g.tasks.map((t) => label(t)).join(", ")} · {g.createdBy.name} ·{" "}
          {ago(g.createdAt)}
        </span>
        <span className="small">
          {kept
            ? `Kept ${label(kept)}'s result`
            : running
              ? `${running} of ${g.tasks.length} still working`
              : "All finished: pick one"}
        </span>
      </span>
      <span className={`pill ${kept ? "pill-running" : running ? "pill-accent" : "pill-hot"}`}>
        {kept ? "Picked" : running ? "Comparing" : "Pick one"}
      </span>
    </button>
  );
}

export function CompareSheet({
  p,
  g,
  box,
  onClose,
}: {
  p: Project;
  g: TaskGroup;
  box: BoxStatus | undefined;
  onClose: () => void;
}) {
  const label = useTaskLabel();
  const qc = useQueryClient();
  const toast = useToast();
  const [deleteBranches, setDeleteBranches] = useState(true);
  const [busy, setBusy] = useState(false);
  const running = box?.state === "running";
  const pick = async (t: Task) => {
    const others = g.tasks.length - 1;
    if (
      !confirm(
        `Keep ${label(t)}'s result? The other ${others === 1 ? "variant is" : `${others} variants are`} cancelled and ${others === 1 ? "its" : "their"} worktrees removed${deleteBranches ? ", pushed branches included" : ""}.`,
      )
    ) {
      return;
    }
    setBusy(true);
    try {
      await api.pickVariant(g.id, t.id, deleteBranches);
      await qc.invalidateQueries({ queryKey: ["task-groups"] });
      await qc.invalidateQueries({ queryKey: ["tasks"] });
      toast(`Kept ${label(t)}'s result`);
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet
      wide
      title={g.title}
      onClose={onClose}
      footer={
        !g.picked ? (
          <label className="inline small" style={{ gap: 8, marginRight: "auto" }}>
            <input
              type="checkbox"
              checked={deleteBranches}
              onChange={(e) => setDeleteBranches(e.target.checked)}
            />
            Delete the other variants' pushed branches too
          </label>
        ) : undefined
      }
    >
      <div className="stack" style={{ gap: 14 }}>
        <p className="small muted" style={{ margin: 0 }}>
          {g.picked
            ? "The kept variant goes on as a normal task: it opens its pull request when Settings › Tasks asks for one."
            : "Each agent works on the same task in worktrees of its own and ends with a pushed branch. Look at their changes, then keep one."}
          {!running && !g.picked && " Start the box to see the changes and to pick one."}
        </p>
        <div className="variants">
          {g.tasks.map((t) => (
            <Variant
              key={t.id}
              p={p}
              g={g}
              t={t}
              running={running}
              busy={busy}
              onPick={() => void pick(t)}
            />
          ))}
        </div>
        <details>
          <summary className="small muted">The task</summary>
          <pre className="pre" style={{ whiteSpace: "pre-wrap" }}>
            {g.prompt}
          </pre>
        </details>
      </div>
    </Sheet>
  );
}

function Variant({
  p,
  g,
  t,
  running,
  busy,
  onPick,
}: {
  p: Project;
  g: TaskGroup;
  t: Task;
  running: boolean;
  busy: boolean;
  onPick: () => void;
}) {
  const label = useTaskLabel();
  const changes = useQuery({
    queryKey: ["changes", p.id, t.id, "base"],
    queryFn: () => api.changes(p.id, { task: t.id, against: "base" }),
    enabled: running && t.worktrees === "kept",
    refetchInterval: OVER.has(t.state) ? false : 15_000,
  });
  const files = (changes.data?.repos ?? []).flatMap((r) => r.files);
  const adds = files.reduce((n, f) => n + (f.additions ?? 0), 0);
  const dels = files.reduce((n, f) => n + (f.deletions ?? 0), 0);
  const repos = (changes.data?.repos ?? []).filter((r) => r.files.length).map((r) => r.repo);
  const kept = g.picked === t.id;
  const dropped = !!g.picked && !kept;
  const canPick = !g.picked && running && t.state !== "cancelled" && t.state !== "failed";
  return (
    <section
      className={`variant${kept ? " variant-kept" : ""}${dropped ? " variant-dropped" : ""}`}
      aria-label={label(t)}
    >
      <div className="variant-head">
        <strong>{label(t)}</strong>
        {kept ? <span className="pill pill-running">Kept</span> : <TaskPill state={t.state} />}
      </div>
      <dl className="variant-facts">
        <dt>Time</dt>
        <dd>{duration(t)}</dd>
        <dt>Branch</dt>
        <dd className="mono">{t.branch}</dd>
        <dt>Changes</dt>
        <dd>
          {t.worktrees !== "kept" ? (
            <span className="muted">worktrees removed</span>
          ) : !running ? (
            <span className="muted">box not running</span>
          ) : changes.isPending ? (
            <span className="muted">…</span>
          ) : changes.isError ? (
            <span className="muted">can't read them</span>
          ) : files.length ? (
            <>
              {files.length} file{files.length === 1 ? "" : "s"}{" "}
              <span className="diff-add-n">+{adds}</span>{" "}
              <span className="diff-del-n">−{dels}</span>
              {repos.length > 0 && <span className="muted"> in {repos.join(", ")}</span>}
            </>
          ) : (
            <span className="muted">none</span>
          )}
        </dd>
      </dl>
      {t.result?.summary ? (
        <p className="variant-summary">{t.result.summary}</p>
      ) : t.detail ? (
        <p className="variant-summary muted">{t.detail}</p>
      ) : null}
      <div className="variant-actions">
        {t.worktrees === "kept" && (
          <Link
            to="/projects/$projectId"
            params={{ projectId: p.id }}
            search={{ tab: "changes", task: t.id }}
            className="btn"
          >
            Changes
          </Link>
        )}
        {t.session && (
          <Link to="/sessions/$sessionId" params={{ sessionId: t.session }} className="btn">
            Session
          </Link>
        )}
        {canPick && (
          <button type="button" className="btn btn-p" disabled={busy} onClick={onPick}>
            Keep this one
          </button>
        )}
      </div>
    </section>
  );
}
