import type {
  BoxStatus,
  ChangesAgainst,
  FileChange,
  Project,
  RepoChanges,
  ReviewComment,
} from "@agentbox/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Fragment, useEffect, useMemo, useState } from "react";
import { api } from "../api.ts";
import { ErrorAlert, Icon, Spinner, useToast } from "../components.tsx";

/**
 * Project › Changes: the checkouts' or a task's changes as diffs, line comments that go to the
 * agent as one message, and commit / discard / push for the checkouts.
 */

type Draft = ReviewComment & { key: string };

const STATUS_LETTER: Record<FileChange["status"], string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  untracked: "N",
};
const STATUS_LABEL: Record<FileChange["status"], string> = {
  added: "Added",
  modified: "Modified",
  deleted: "Deleted",
  renamed: "Renamed",
  untracked: "New, not tracked by git yet",
};

function storageKey(project: string, task: string | null) {
  return `agentbox.review.${project}.${task ?? "src"}`;
}

/** Review comments not sent yet, kept in this browser until they are. */
function useDrafts(project: string, task: string | null) {
  const key = storageKey(project, task);
  const [drafts, setDrafts] = useState<Draft[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(key) ?? "[]") as Draft[];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    try {
      setDrafts(JSON.parse(localStorage.getItem(key) ?? "[]") as Draft[]);
    } catch {
      setDrafts([]);
    }
  }, [key]);
  const save = (next: Draft[]) => {
    setDrafts(next);
    try {
      if (next.length) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
    } catch {
      // private window: kept until the page is left
    }
  };
  return [drafts, save] as const;
}

export function ChangesTab({
  p,
  box,
  task,
}: {
  p: Project;
  box: BoxStatus | undefined;
  task: string | null;
}) {
  const navigate = useNavigate();
  const [against, setAgainst] = useState<ChangesAgainst>(task ? "base" : "working");
  useEffect(() => setAgainst(task ? "base" : "working"), [task]);
  const running = box?.state === "running";
  const tasks = useQuery({
    queryKey: ["tasks", p.id],
    queryFn: () => api.tasks(p.id),
  });
  const withWorktrees = (tasks.data ?? []).filter((t) => t.worktrees === "kept");
  const current = withWorktrees.find((t) => t.id === task) ?? null;
  const changes = useQuery({
    queryKey: ["changes", p.id, task, against],
    queryFn: () => api.changes(p.id, { task, against }),
    enabled: running,
    refetchInterval: 15_000,
  });
  const [drafts, setDrafts] = useDrafts(p.id, task);
  const total = (changes.data?.repos ?? []).reduce((n, r) => n + r.files.length, 0);

  return (
    <div className="stack" style={{ gap: 14 }}>
      <section className="card changes-head">
        <div className="changes-bar">
          <label className="stack" style={{ gap: 4, minWidth: 0 }}>
            <span className="small muted">Show</span>
            <select
              className="input"
              value={task ?? ""}
              onChange={(e) =>
                void navigate({
                  to: "/projects/$projectId",
                  params: { projectId: p.id },
                  search: e.target.value
                    ? { tab: "changes", task: e.target.value }
                    : { tab: "changes" },
                })
              }
            >
              <option value="">Your checkouts in /src</option>
              {withWorktrees.map((t) => (
                <option key={t.id} value={t.id}>
                  Task {t.id}: {t.title}
                </option>
              ))}
              {task && !current && <option value={task}>Task {task}</option>}
            </select>
          </label>
          <fieldset className="tabs">
            <legend className="sr-only">Compare with</legend>
            <button
              type="button"
              className="tab"
              aria-pressed={against === "working"}
              onClick={() => setAgainst("working")}
            >
              Uncommitted
            </button>
            <button
              type="button"
              className="tab"
              aria-pressed={against === "base"}
              onClick={() => setAgainst("base")}
            >
              Since base branch
            </button>
          </fieldset>
          <button
            type="button"
            className="btn"
            disabled={!running || changes.isFetching}
            onClick={() => void changes.refetch()}
          >
            Refresh
          </button>
        </div>
        {current && (
          <p className="small muted" style={{ margin: 0 }}>
            Worktrees in <span className="mono">{current.folder}</span> on{" "}
            <span className="mono">{current.branch}</span>. Comments go to the task's agent.
          </p>
        )}
      </section>

      {!running && (
        <div className="alert alert-info">
          The changes are read from the box: start it to see them.
        </div>
      )}
      <ErrorAlert error={changes.error} />
      {running && changes.isPending && <Spinner />}
      {changes.data && total === 0 && !changes.data.repos.some((r) => r.error) && (
        <section className="card">
          <p className="muted" style={{ margin: 0 }}>
            {against === "working"
              ? "Nothing uncommitted. Everything is committed."
              : "No changes since the base branch."}
          </p>
        </section>
      )}
      {changes.data?.repos.map((r) => (
        <RepoCard
          key={r.repo}
          p={p}
          r={r}
          task={task}
          against={against}
          drafts={drafts}
          setDrafts={setDrafts}
          onChanged={() => void changes.refetch()}
        />
      ))}
      {(drafts.length > 0 || total > 0) && (
        <ReviewBar p={p} task={task} drafts={drafts} setDrafts={setDrafts} />
      )}
    </div>
  );
}

function RepoCard({
  p,
  r,
  task,
  against,
  drafts,
  setDrafts,
  onChanged,
}: {
  p: Project;
  r: RepoChanges;
  task: string | null;
  against: ChangesAgainst;
  drafts: Draft[];
  setDrafts: (d: Draft[]) => void;
  onChanged: () => void;
}) {
  const toast = useToast();
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [committing, setCommitting] = useState(false);
  const [busy, setBusy] = useState(false);
  if (r.error) {
    return (
      <section className="card">
        <h2 className="h2">{r.repo}</h2>
        <div className="alert alert-warn">{r.error}</div>
      </section>
    );
  }
  if (!r.files.length && !r.unpushed && (r.upstream || !r.ahead)) return null;
  const checkout = !task;
  const canPush =
    checkout && !!r.branch && (r.unpushed ? r.unpushed > 0 : !r.upstream && !!r.ahead);
  const toggle = (path: string) => {
    const next = new Set(open);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    setOpen(next);
  };
  const run = async (fn: () => Promise<{ output: string }>, done: string) => {
    setBusy(true);
    try {
      await fn();
      toast(done);
      onChanged();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  const adds = r.files.reduce((n, f) => n + (f.additions ?? 0), 0);
  const dels = r.files.reduce((n, f) => n + (f.deletions ?? 0), 0);
  return (
    <section className="card repo-changes">
      <div className="repo-changes-head">
        <div className="stack" style={{ gap: 2, minWidth: 0 }}>
          <h2 className="h2">{r.repo}</h2>
          <span className="small muted">
            <span className="mono">{r.branch ?? "detached HEAD"}</span>
            {r.ahead !== null && (
              <>
                {" "}
                · {r.ahead} ahead, {r.behind} behind <span className="mono">{r.base}</span>
              </>
            )}
            {r.unpushed ? <> · {r.unpushed} not pushed</> : null}
            {r.files.length > 0 && (
              <>
                {" "}
                · {r.files.length} file{r.files.length === 1 ? "" : "s"}{" "}
                <span className="diff-add-n">+{adds}</span>{" "}
                <span className="diff-del-n">−{dels}</span>
              </>
            )}
          </span>
        </div>
        {checkout && (
          <div className="inline" style={{ gap: 8, flexWrap: "wrap" }}>
            {r.uncommitted > 0 && (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => setCommitting(!committing)}
              >
                Commit…
              </button>
            )}
            {canPush && (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void run(() => api.pushChanges(p.id, r.repo), `${r.repo} pushed`)}
              >
                Push
              </button>
            )}
          </div>
        )}
      </div>
      {committing && (
        <CommitForm
          count={r.uncommitted}
          busy={busy}
          onCancel={() => setCommitting(false)}
          onCommit={(message, push) =>
            void run(
              async () => {
                const res = await api.commitChanges(p.id, { repo: r.repo, message, push });
                setCommitting(false);
                return res;
              },
              push ? `Committed and pushed ${r.repo}` : `Committed in ${r.repo}`,
            )
          }
        />
      )}
      {r.truncated && (
        <div className="alert alert-warn">
          More files changed than are listed here. Look at the rest in the terminal.
        </div>
      )}
      <ul className="file-list">
        {r.files.map((f) => {
          const isOpen = open.has(f.path);
          const notes = drafts.filter((d) => d.repo === r.repo && d.path === f.path).length;
          return (
            <li key={f.path}>
              <div className="file-row">
                <button
                  type="button"
                  className="file-toggle"
                  aria-expanded={isOpen}
                  onClick={() => toggle(f.path)}
                >
                  <span
                    className={`file-status file-status-${f.status}`}
                    title={STATUS_LABEL[f.status]}
                  >
                    {STATUS_LETTER[f.status]}
                  </span>
                  <span className="file-path mono">
                    {f.oldPath && <span className="muted">{f.oldPath} → </span>}
                    {f.path}
                  </span>
                  {notes > 0 && (
                    <span className="chip chip-hot" title="Review comments on this file">
                      {notes}
                    </span>
                  )}
                  <span className="file-stat small">
                    {f.binary ? (
                      <span className="muted">binary</span>
                    ) : (
                      <>
                        <span className="diff-add-n">+{f.additions ?? 0}</span>{" "}
                        <span className="diff-del-n">−{f.deletions ?? 0}</span>
                      </>
                    )}
                  </span>
                </button>
                {checkout && against === "working" && (
                  <button
                    type="button"
                    className="icon-btn"
                    title={`Discard the changes to ${f.path}`}
                    aria-label={`Discard the changes to ${f.path}`}
                    disabled={busy}
                    onClick={() => {
                      const what =
                        f.status === "untracked"
                          ? `Delete the new file ${f.path}?`
                          : `Discard the uncommitted changes to ${f.path}? This can't be undone.`;
                      if (confirm(what)) {
                        void run(
                          () => api.discardChanges(p.id, { repo: r.repo, paths: [f.path] }),
                          `Discarded ${f.path}`,
                        );
                      }
                    }}
                  >
                    <Icon name="trash" size={16} />
                  </button>
                )}
              </div>
              {isOpen && (
                <FileDiffView
                  p={p}
                  task={task}
                  against={against}
                  repo={r.repo}
                  file={f}
                  drafts={drafts}
                  setDrafts={setDrafts}
                />
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function CommitForm({
  count,
  busy,
  onCommit,
  onCancel,
}: {
  count: number;
  busy: boolean;
  onCommit: (message: string, push: boolean) => void;
  onCancel: () => void;
}) {
  const [message, setMessage] = useState("");
  const [push, setPush] = useState(false);
  return (
    <form
      className="commit-form stack"
      onSubmit={(e) => {
        e.preventDefault();
        if (message.trim()) onCommit(message.trim(), push);
      }}
    >
      <label className="stack" style={{ gap: 4 }}>
        <span className="small muted">
          Commit message ({count} uncommitted file{count === 1 ? "" : "s"}; the box's committer and
          co-authors apply)
        </span>
        <textarea
          className="input"
          rows={3}
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          placeholder="What changed and why"
        />
      </label>
      <label className="commit-push">
        <input type="checkbox" checked={push} onChange={(e) => setPush(e.target.checked)} />
        <span>Push afterwards</span>
      </label>
      <div className="inline" style={{ gap: 8 }}>
        <button type="submit" className="btn btn-p" disabled={busy || !message.trim()}>
          Commit
        </button>
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- diffs

interface DiffLine {
  /** Position in the diff (a stable key). */
  id: number;
  kind: "ctx" | "add" | "del" | "hunk" | "note";
  text: string;
  old: number | null;
  new: number | null;
}

/** A unified diff as lines with their numbers on both sides. */
export function parseDiff(diff: string): DiffLine[] {
  const out: Omit<DiffLine, "id">[] = [];
  let o = 0;
  let n = 0;
  let inHunk = false;
  for (const raw of diff.split("\n")) {
    const m = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/);
    if (m) {
      o = Number(m[1]);
      n = Number(m[2]);
      inHunk = true;
      out.push({ kind: "hunk", text: m[3] ?? "", old: null, new: null });
      continue;
    }
    if (!inHunk) continue;
    if (raw.startsWith("+")) out.push({ kind: "add", text: raw.slice(1), old: null, new: n++ });
    else if (raw.startsWith("-"))
      out.push({ kind: "del", text: raw.slice(1), old: o++, new: null });
    else if (raw.startsWith(" ")) {
      out.push({ kind: "ctx", text: raw.slice(1), old: o++, new: n++ });
    } else if (raw.startsWith("\\"))
      out.push({ kind: "note", text: raw.slice(2), old: null, new: null });
    else if (raw.startsWith("diff --git")) inHunk = false;
  }
  return out.map((l, id) => ({ ...l, id }));
}

const draftKey = (repo: string, path: string, side: string, line: number) =>
  `${repo}\0${path}\0${side}\0${line}`;

function FileDiffView({
  p,
  task,
  against,
  repo,
  file,
  drafts,
  setDrafts,
}: {
  p: Project;
  task: string | null;
  against: ChangesAgainst;
  repo: string;
  file: FileChange;
  drafts: Draft[];
  setDrafts: (d: Draft[]) => void;
}) {
  const diff = useQuery({
    queryKey: ["changes-diff", p.id, task, against, repo, file.path, file.oldPath],
    queryFn: () =>
      api.changesDiff(p.id, { task, against, repo, path: file.path, oldPath: file.oldPath }),
  });
  const lines = useMemo(() => parseDiff(diff.data?.diff ?? ""), [diff.data?.diff]);
  const [editing, setEditing] = useState<string | null>(null);
  const mine = drafts.filter((d) => d.repo === repo && d.path === file.path);

  if (diff.isPending) return <Spinner />;
  if (diff.isError) return <ErrorAlert error={diff.error} />;
  if (diff.data.binary) return <p className="small muted diff-empty">Binary file, not shown.</p>;
  if (!lines.length) return <p className="small muted diff-empty">No changes to show.</p>;

  const add = (d: DiffLine, text: string) => {
    const side = d.kind === "del" ? "old" : "new";
    const line = (side === "old" ? d.old : d.new) as number;
    const key = draftKey(repo, file.path, side, line);
    setDrafts([
      ...drafts.filter((x) => x.key !== key),
      { key, repo, path: file.path, line, side, code: d.text, text },
    ]);
    setEditing(null);
  };
  return (
    <section className="diff" aria-label={`Changes in ${file.path}`}>
      {diff.data.truncated && (
        <div className="alert alert-warn">The diff is too long and is cut off.</div>
      )}
      {lines.map((d) => {
        if (d.kind === "hunk" || d.kind === "note") {
          return (
            <div key={d.id} className={`diff-line diff-${d.kind}`}>
              <span className="diff-gutter" />
              <span className="diff-code">{d.kind === "hunk" ? `⋯ ${d.text}` : d.text}</span>
            </div>
          );
        }
        const side = d.kind === "del" ? "old" : "new";
        const line = (side === "old" ? d.old : d.new) as number;
        const key = draftKey(repo, file.path, side, line);
        const note = mine.find((x) => x.key === key);
        return (
          <Fragment key={d.id}>
            <div className={`diff-line diff-${d.kind}`}>
              <button
                type="button"
                className="diff-gutter"
                title="Comment on this line"
                aria-label={`Comment on line ${line}`}
                onClick={() => setEditing(editing === key ? null : key)}
              >
                <span>{d.old ?? ""}</span>
                <span>{d.new ?? ""}</span>
              </button>
              <span className="diff-code">
                <span className="diff-sign">
                  {d.kind === "add" ? "+" : d.kind === "del" ? "−" : " "}
                </span>
                {d.text}
              </span>
            </div>
            {(editing === key || note) && (
              <CommentBox
                key={`c${key}`}
                initial={note?.text ?? ""}
                editing={editing === key}
                onEdit={() => setEditing(key)}
                onSave={(text) => add(d, text)}
                onCancel={() => setEditing(null)}
                onDelete={() => {
                  setDrafts(drafts.filter((x) => x.key !== key));
                  setEditing(null);
                }}
              />
            )}
          </Fragment>
        );
      })}
    </section>
  );
}

function CommentBox({
  initial,
  editing,
  onEdit,
  onSave,
  onCancel,
  onDelete,
}: {
  initial: string;
  editing: boolean;
  onEdit: () => void;
  onSave: (text: string) => void;
  onCancel: () => void;
  onDelete: () => void;
}) {
  const [text, setText] = useState(initial);
  if (!editing) {
    return (
      <div className="diff-comment">
        <span className="diff-comment-text">{initial}</span>
        <span className="inline" style={{ gap: 12 }}>
          <button type="button" className="link" onClick={onEdit}>
            Edit
          </button>
          <button type="button" className="link link-bad" onClick={onDelete}>
            Remove
          </button>
        </span>
      </div>
    );
  }
  return (
    <form
      className="diff-comment stack"
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim()) onSave(text.trim());
      }}
    >
      <textarea
        className="input"
        rows={2}
        value={text}
        // biome-ignore lint/a11y/noAutofocus: opened by a click on the line
        autoFocus
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && text.trim()) onSave(text.trim());
        }}
        placeholder="Your comment for the agent"
      />
      <div className="inline" style={{ gap: 8 }}>
        <button type="submit" className="btn btn-p" disabled={!text.trim()}>
          {initial ? "Save" : "Add comment"}
        </button>
        <button type="button" className="btn" onClick={initial ? onCancel : onDelete}>
          Cancel
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- sending

function ReviewBar({
  p,
  task,
  drafts,
  setDrafts,
}: {
  p: Project;
  task: string | null;
  drafts: Draft[];
  setDrafts: (d: Draft[]) => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const [note, setNote] = useState("");
  const [noteOpen, setNoteOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const sessions = useQuery({
    queryKey: ["sessions", p.id],
    queryFn: () => api.sessions(p.id),
    enabled: !task,
  });
  // task sessions work in their own worktrees
  const choices = (sessions.data ?? []).filter((s) => !s.cwd.startsWith("/src/.tasks/"));
  const [session, setSession] = useState<string>("");
  const target = session || choices[0]?.id || "";
  const [sent, setSent] = useState<string | null>(null);
  const empty = drafts.length === 0 && !note.trim();
  const send = async () => {
    setBusy(true);
    try {
      const res = await api.sendReview(p.id, {
        ...(task ? { task } : { session: target }),
        comments: drafts.map(({ key: _k, ...c }) => c),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      setDrafts([]);
      setNote("");
      setNoteOpen(false);
      setSent(res.session);
      void qc.invalidateQueries({ queryKey: ["tasks"] });
      toast("Sent to the agent");
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className={`card review-bar${drafts.length ? " review-bar-pending" : ""}`}>
      <div className="review-bar-row">
        <div className="stack grow" style={{ gap: 2, minWidth: 0 }}>
          <h2 className="h2">Review</h2>
          <span className="small muted">
            {drafts.length
              ? `${drafts.length} comment${drafts.length === 1 ? "" : "s"} ready to send`
              : "Click a line number in a diff to comment on it"}
            {task ? ", to the task's agent." : ", as one message to a session."}
          </span>
        </div>
        {!task && (
          <select
            className="input review-session"
            aria-label="Session that gets the comments"
            value={target}
            onChange={(e) => setSession(e.target.value)}
          >
            {choices.length === 0 && <option value="">No session yet</option>}
            {choices.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({s.cwd})
              </option>
            ))}
          </select>
        )}
        <div className="inline" style={{ gap: 8, flexWrap: "wrap" }}>
          {!noteOpen && !note && (
            <button type="button" className="btn" onClick={() => setNoteOpen(true)}>
              Add a note
            </button>
          )}
          {drafts.length > 0 && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                if (confirm("Throw away all comments?")) setDrafts([]);
              }}
            >
              Discard
            </button>
          )}
          <button
            type="button"
            className="btn btn-p"
            disabled={busy || empty || (!task && !target)}
            onClick={() => void send()}
          >
            <Icon name="send" size={16} /> Send to agent
          </button>
        </div>
      </div>
      {(noteOpen || note) && (
        <textarea
          className="input"
          rows={2}
          value={note}
          // biome-ignore lint/a11y/noAutofocus: opened by a click
          autoFocus
          onChange={(e) => setNote(e.target.value)}
          placeholder="A note for the agent, above the comments"
        />
      )}
      {sent && (
        <Link to="/sessions/$sessionId" params={{ sessionId: sent }} className="link">
          Sent. Open the session
        </Link>
      )}
    </section>
  );
}
