import { type Project, QUICKSTART_FILE, type Suggestions } from "@agentbox/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api.ts";
import { ago, ErrorAlert, Field, Spinner, shortCommit, useToast } from "../components.tsx";

export function useFollow(id: string) {
  return useQuery({ queryKey: ["follow", id], queryFn: () => api.follow(id) });
}

/** Overview: what a newer .agentbox.yaml suggests, or a repository that has one now. */
export function SuggestionsCard({ p }: { p: Project }) {
  const follow = useFollow(p.id);
  const qc = useQueryClient();
  const toast = useToast();
  const sug = useQuery({
    queryKey: ["suggestions", p.id, follow.data?.incoming?.commit],
    queryFn: () => api.suggestions(p.id),
    enabled: Boolean(follow.data?.incoming),
  });
  const [skip, setSkip] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const f = follow.data;
  if (!f) return null;

  if (f.offer) {
    return (
      <section className="card card-accent">
        <h2 className="h2">Suggested by repository</h2>
        <p style={{ margin: 0 }}>
          {f.offer.repoName} has a <span className="mono">{QUICKSTART_FILE}</span> now.
        </p>
        <div className="actions">
          <button
            type="button"
            className="btn"
            onClick={async () => {
              qc.setQueryData(["follow", p.id], await api.setFollow(p.id, f.offer?.repoId ?? null));
              await qc.invalidateQueries({ queryKey: ["suggestions", p.id] });
            }}
          >
            Follow it
          </button>
        </div>
      </section>
    );
  }
  if (!f.incoming || !sug.data) return null;
  const s: Suggestions = sug.data;
  const chosen = s.sections.filter((x) => !skip.has(x.key)).map((x) => x.key);

  async function apply() {
    setBusy(true);
    try {
      const r = await api.applySuggestions(p.id, chosen);
      qc.setQueryData(["project", p.id], r.project);
      await Promise.all(
        ["follow", "suggestions", "helpers", "box", "projects"].map((k) =>
          qc.invalidateQueries({ queryKey: [k] }),
        ),
      );
      toast(
        r.notes.length ? `Applied, with problems: ${r.notes.join("; ")}` : "Applied",
        r.notes.length > 0,
      );
    } catch (e) {
      toast((e as Error).message, true);
    }
    setBusy(false);
  }

  return (
    <section className="card card-accent">
      <div className="stack">
        <h2 className="h2">Suggested by repository</h2>
        <span className="small muted">
          {f.repoName} @ <span className="mono">{shortCommit(s.commit)}</span> changed its{" "}
          {QUICKSTART_FILE}
        </span>
      </div>
      <div className="suggestion-grid">
        {s.sections.map((sec) => (
          <label key={sec.key} className="check suggestion">
            <input
              type="checkbox"
              checked={!skip.has(sec.key)}
              onChange={(e) => {
                const next = new Set(skip);
                if (e.target.checked) next.delete(sec.key);
                else next.add(sec.key);
                setSkip(next);
              }}
            />
            <span className="stack" style={{ gap: 4, minWidth: 0 }}>
              <span style={{ fontWeight: 600, color: "var(--ink)" }}>
                {sec.title}
                {sec.conflict && (
                  <span className="pill pill-warn" style={{ marginLeft: 8 }}>
                    You changed this too
                  </span>
                )}
              </span>
              {sec.items.map((i) => (
                <span key={i.label} className="small">
                  {i.label}
                  {i.current !== null && i.next !== null && (
                    <>
                      : <span className="muted">{i.current}</span> →{" "}
                      <span className="mono">{i.next}</span>
                    </>
                  )}
                  {i.current === null && i.next !== null && (
                    <>
                      {" "}
                      <span className="mono muted">({i.next})</span>
                    </>
                  )}
                </span>
              ))}
            </span>
          </label>
        ))}
      </div>
      {s.sections.length === 0 && <p className="muted small">Nothing to apply.</p>}
      {s.kept.length > 0 && (
        <span className="small muted">
          Also changed, saved with the project: {s.kept.join(", ")}.
        </span>
      )}
      <div className="actions">
        <button type="button" className="btn btn-p" disabled={busy} onClick={apply}>
          {chosen.length === s.sections.length
            ? "Apply"
            : chosen.length
              ? "Apply selected"
              : "Keep mine"}
        </button>
      </div>
      <span className="small muted">Unticked sections keep the project's values.</span>
    </section>
  );
}

/** General tab: which file the project follows. */
export function FollowCard({ p }: { p: Project }) {
  const follow = useFollow(p.id);
  const qc = useQueryClient();
  const [repoId, setRepoId] = useState<string | null>(null);
  const [branch, setBranch] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const f = follow.data;
  const selRepo = repoId ?? (f?.repoId != null ? String(f.repoId) : "");
  const repo = p.repos.find((r) => String(r.id) === selRepo);
  const selBranch = branch ?? f?.branch ?? repo?.baseBranch ?? "";
  const dirty =
    f &&
    (selRepo !== (f.repoId != null ? String(f.repoId) : "") ||
      (repo && selBranch !== (f.branch ?? repo.baseBranch)));

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      setRepoId(null);
      setBranch(null);
      await Promise.all(
        ["follow", "suggestions"].map((k) => qc.invalidateQueries({ queryKey: [k, p.id] })),
      );
    } catch (e) {
      setError(e);
    }
    setBusy(false);
  }

  return (
    <section className="card" style={{ gap: 14 }}>
      <h2 className="h2">Follow {QUICKSTART_FILE}</h2>
      <span className="small muted">
        Changes to the file on this branch show up as suggestions on the overview.
      </span>
      <ErrorAlert error={error} />
      {!f && <Spinner />}
      {f && (
        <>
          <div className="fields">
            <Field label="Repository">
              {(id) => (
                <select
                  id={id}
                  className="input"
                  value={selRepo}
                  onChange={(e) => {
                    setRepoId(e.target.value);
                    setBranch(null);
                  }}
                >
                  <option value="">Don't follow</option>
                  {p.repos.map((r) => (
                    <option key={r.id} value={String(r.id)}>
                      {r.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field label="Branch">
              {(id) => (
                <input
                  id={id}
                  className="input mono"
                  disabled={!repo}
                  value={repo ? selBranch : ""}
                  onChange={(e) => setBranch(e.target.value)}
                />
              )}
            </Field>
          </div>
          {f.repoId != null && (
            <span className="small muted">
              {f.checkedAt ? `Checked ${ago(f.checkedAt)}` : "Not checked yet"}
              {f.commit ? ` · up to date with ${shortCommit(f.commit)}` : ""}
              {f.incoming ? ` · ${shortCommit(f.incoming.commit)} waits on the overview` : ""}
            </span>
          )}
          {f.error && <div className="alert alert-warn">{f.error}</div>}
          <div className="actions">
            <button
              type="button"
              className="btn btn-p"
              disabled={busy || !dirty}
              onClick={() =>
                run(() =>
                  api.setFollow(
                    p.id,
                    repo ? repo.id : null,
                    repo && selBranch !== repo.baseBranch ? selBranch : undefined,
                  ),
                )
              }
            >
              Save
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy || f.repoId == null}
              onClick={() => run(() => api.checkFollow(p.id))}
            >
              {busy ? <Spinner /> : null}
              Check now
            </button>
          </div>
        </>
      )}
    </section>
  );
}
