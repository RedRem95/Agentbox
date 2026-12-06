import { FORGE_KIND_LABELS, type ForgeKind } from "@agentbox/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api.ts";
import { ago, ErrorAlert, Field, Spinner, useToast } from "../components.tsx";

/** Settings › Git: Gitea, Forgejo and GitLab next to GitHub, each with a token. */
export function ForgesCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const list = useQuery({ queryKey: ["forges"], queryFn: api.forges });
  const [kind, setKind] = useState<ForgeKind>("gitea");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const refresh = () => qc.invalidateQueries({ queryKey: ["forges"] });
  const act = async (fn: () => Promise<unknown>, done: string) => {
    try {
      await fn();
      await refresh();
      toast(done);
    } catch (e) {
      toast((e as Error).message, true);
    }
  };
  return (
    <section className="card">
      <h2 className="h2">GitLab, Gitea and Forgejo</h2>
      <span className="small muted">
        With a token, boxes get git access to the project's repositories on that host, and tasks
        there get their pull or merge request opened and watched by agentbox. Repositories on hosts
        without a token are cloned and pushed with your SSH key, as before.
      </span>
      <ErrorAlert error={list.error} />
      {list.isPending && <Spinner />}
      {list.data?.map((f) => (
        <div key={f.id} className="check-row" style={{ alignItems: "center" }}>
          <span className="stack grow" style={{ gap: 2, minWidth: 0 }}>
            <strong className="ellipsis">{f.host}</strong>
            <span className="small muted">
              {FORGE_KIND_LABELS[f.kind]} · {f.url}
              {f.user && <> · as {f.user}</>}
              {f.checkedAt && <> · checked {ago(f.checkedAt)}</>}
            </span>
            {f.error && (
              <span className="small" style={{ color: "var(--bad)" }}>
                {f.error}
              </span>
            )}
          </span>
          <span className="inline" style={{ gap: 12, flex: "none" }}>
            <button
              type="button"
              className="link"
              onClick={() => void act(() => api.checkForge(f.id), `${f.host} checked`)}
            >
              Check
            </button>
            <button
              type="button"
              className="link link-bad"
              onClick={() => {
                if (confirm(`Remove ${f.host} and its token? Boxes lose git access there.`)) {
                  void act(() => api.removeForge(f.id), `${f.host} removed`);
                }
              }}
            >
              Remove
            </button>
          </span>
        </div>
      ))}
      <form
        className="stack"
        style={{ gap: 12 }}
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            const f = await api.addForge({ kind, url: url.trim(), token: token.trim() });
            setUrl("");
            setToken("");
            await refresh();
            toast(`${f.host} added (as ${f.user})`);
          } catch (err) {
            setError(err);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="fields">
          <Field label="Kind">
            {(id) => (
              <select
                id={id}
                className="input"
                value={kind}
                onChange={(e) => setKind(e.target.value as ForgeKind)}
              >
                {(Object.keys(FORGE_KIND_LABELS) as ForgeKind[]).map((k) => (
                  <option key={k} value={k}>
                    {FORGE_KIND_LABELS[k]}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Address">
            {(id) => (
              <input
                id={id}
                className="input mono"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder={kind === "gitlab" ? "https://gitlab.com" : "https://git.example.org"}
                autoComplete="off"
                spellCheck={false}
              />
            )}
          </Field>
        </div>
        <Field
          label="Access token"
          hint={
            kind === "gitlab"
              ? "A personal, group or project access token with the api and write_repository scopes"
              : "An access token with read and write access to repositories and issues (pull requests)"
          }
        >
          {(id) => (
            <input
              id={id}
              className="input mono"
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              autoComplete="off"
            />
          )}
        </Field>
        <ErrorAlert error={error} />
        <div className="actions">
          <button
            type="submit"
            className="btn btn-p"
            disabled={busy || !url.trim() || token.trim().length < 8}
          >
            {busy && <Spinner />} Add
          </button>
        </div>
      </form>
    </section>
  );
}
