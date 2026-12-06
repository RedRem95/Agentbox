import type { CoAuthor, Committer, GithubStatus, GitIdentity, ProjectGit } from "@agentbox/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { ErrorAlert, Spinner, useToast } from "../components.tsx";
import { ForgesCard } from "./Forges.tsx";

/** Sends the browser to GitHub with the app's manifest (GitHub's manifest flow). */
function postToGithub(url: string, manifest: Record<string, unknown>): void {
  const form = document.createElement("form");
  form.method = "post";
  form.action = url;
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "manifest";
  input.value = JSON.stringify(manifest);
  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
}

function GithubCard({ status }: { status: GithubStatus }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [org, setOrg] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const refresh = () => qc.invalidateQueries({ queryKey: ["github"] });
  const app = status.app;
  return (
    <section className="card">
      <h2 className="h2">GitHub</h2>
      <span className="small muted">
        agentbox reads private repositories for new projects with it, and every box gets a token
        that only reaches its own project's repositories and expires after an hour. Nobody has to
        sign in inside a box.
      </span>
      {app ? (
        <>
          <div className="kv">
            <span className="muted">App</span>
            <a href={app.url} target="_blank" rel="noreferrer" className="link mono small">
              {app.slug}
            </a>
            <span className="muted">Owner</span>
            <span className="small">{app.owner}</span>
            <span className="muted">Commits as</span>
            <span className="small mono wrap-any">{app.bot?.name ?? "—"}</span>
          </div>
          <span className="label">Installed on</span>
          {app.error && <ErrorAlert error={app.error} />}
          {app.installations.length === 0 && (
            <span className="small muted">Nowhere yet: install it on your repositories.</span>
          )}
          {app.installations.map((i) => (
            <div key={i.id} className="check-row" style={{ alignItems: "center" }}>
              <span className="stack grow">
                <strong>{i.account}</strong>
                <span className="small muted">
                  {i.repositories === "all" ? "all repositories" : "selected repositories"}
                </span>
              </span>
              <a href={i.url} target="_blank" rel="noreferrer" className="btn">
                Change
              </a>
            </div>
          ))}
          <div className="actions">
            <button
              type="button"
              className="btn"
              onClick={async () => {
                if (!confirm("Forget the app? Delete it on GitHub too (its settings page)."))
                  return;
                await api.removeGithubApp();
                await refresh();
              }}
            >
              Remove
            </button>
            <a href={app.installUrl} target="_blank" rel="noreferrer" className="btn btn-p">
              Install on repositories
            </a>
          </div>
        </>
      ) : (
        <>
          <span className="small">
            Create a GitHub App for agentbox: GitHub opens, you confirm, and you come back here. For
            an organisation, name it; otherwise it belongs to your account.
          </span>
          <div className="inline">
            <input
              className="input mono grow"
              aria-label="Organisation (optional)"
              placeholder="organisation (optional)"
              value={org}
              onChange={(e) => setOrg(e.target.value.trim())}
            />
            <button
              type="button"
              className="btn btn-p"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  const m = await api.githubManifest(org || null);
                  postToGithub(m.url, m.manifest);
                } catch (e) {
                  toast((e as Error).message, true);
                  setBusy(false);
                }
              }}
            >
              Create GitHub App
            </button>
          </div>
        </>
      )}
      <span className="label">Personal access token</span>
      <span className="small muted">
        Instead of the app, where an app isn't possible. It acts as you, in every box, for every
        repository it reaches; prefer a fine-grained token limited to the repositories.
      </span>
      {status.token ? (
        <div className="inline">
          <span className="small grow">
            Stored{status.token.login ? `, for ${status.token.login}` : ""}.
          </span>
          <button
            type="button"
            className="btn"
            onClick={async () => {
              qc.setQueryData(["github"], await api.setGithubToken(null));
            }}
          >
            Remove
          </button>
        </div>
      ) : (
        <div className="inline">
          <input
            className="input mono grow"
            type="password"
            aria-label="Personal access token"
            placeholder="github_pat_…"
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
          <button
            type="button"
            className="btn"
            disabled={token.trim().length < 10}
            onClick={async () => {
              try {
                qc.setQueryData(["github"], await api.setGithubToken(token));
                setToken("");
                toast("Token saved");
              } catch (e) {
                toast((e as Error).message, true);
              }
            }}
          >
            Save
          </button>
        </div>
      )}
    </section>
  );
}

/** A list of co-authors: picked from GitHub (noreply address, changeable) or written by hand. */
export function CoAuthorsEditor({
  value,
  onChange,
  github,
}: {
  value: CoAuthor[];
  onChange: (v: CoAuthor[]) => void;
  github: boolean;
}) {
  const [q, setQ] = useState("");
  const [found, setFound] = useState<Awaited<ReturnType<typeof api.githubUsers>>>([]);
  const [searching, setSearching] = useState(false);
  const [manual, setManual] = useState({ name: "", email: "" });
  useEffect(() => {
    if (!github || q.trim().length < 2) {
      setFound([]);
      return;
    }
    const t = setTimeout(async () => {
      setSearching(true);
      try {
        setFound(await api.githubUsers(q.trim()));
      } catch {
        setFound([]);
      } finally {
        setSearching(false);
      }
    }, 350);
    return () => clearTimeout(t);
  }, [q, github]);
  const set = (i: number, patch: Partial<CoAuthor>) =>
    onChange(value.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  const has = (email: string) => value.some((c) => c.email.toLowerCase() === email.toLowerCase());
  return (
    <div className="stack" style={{ gap: 8 }}>
      {value.length === 0 && <span className="small muted">No co-authors.</span>}
      {value.map((c, i) => (
        <div key={`${c.login ?? ""}:${c.name}`} className="coauthor">
          <span className="stack" style={{ gap: 2, minWidth: 0 }}>
            <strong>
              {c.name} {c.login && <span className="small muted mono">@{c.login}</span>}
            </strong>
            <input
              className="input mono small"
              aria-label={`Email of ${c.name}`}
              value={c.email}
              onChange={(e) => set(i, { email: e.target.value })}
            />
          </span>
          <button
            type="button"
            className="btn"
            onClick={() => onChange(value.filter((_, j) => j !== i))}
          >
            Remove
          </button>
        </div>
      ))}
      {github && (
        <div className="stack" style={{ gap: 6 }}>
          <input
            className="input"
            aria-label="Find a GitHub user"
            placeholder="Find a GitHub user"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          {searching && <Spinner />}
          {found.map((u) => (
            <button
              key={u.login}
              type="button"
              className="opt"
              disabled={has(u.email)}
              onClick={() => {
                onChange([...value, { name: u.name ?? u.login, email: u.email, login: u.login }]);
                setQ("");
              }}
            >
              <span className="inline">
                <img src={u.avatarUrl} alt="" width={24} height={24} style={{ borderRadius: 2 }} />
                <span className="stack" style={{ gap: 0 }}>
                  <span className="opt-title">{u.name ?? u.login}</span>
                  <span className="small muted mono">@{u.login}</span>
                </span>
              </span>
            </button>
          ))}
        </div>
      )}
      <div className="inline" style={{ flexWrap: "wrap" }}>
        <input
          className="input"
          style={{ flex: "1 1 140px" }}
          aria-label="Name"
          placeholder="Name"
          value={manual.name}
          onChange={(e) => setManual({ ...manual, name: e.target.value })}
        />
        <input
          className="input mono"
          style={{ flex: "1 1 200px" }}
          aria-label="Email"
          placeholder="email"
          value={manual.email}
          onChange={(e) => setManual({ ...manual, email: e.target.value })}
        />
        <button
          type="button"
          className="btn"
          disabled={
            !manual.name.trim() || !/^\S+@\S+\.\S+$/.test(manual.email) || has(manual.email)
          }
          onClick={() => {
            onChange([
              ...value,
              { name: manual.name.trim(), email: manual.email.trim(), login: null },
            ]);
            setManual({ name: "", email: "" });
          }}
        >
          Add
        </button>
      </div>
    </div>
  );
}

const COMMITTERS: [Committer["mode"], string][] = [
  ["unchanged", "As set in the box"],
  ["app", "The app's bot"],
  ["custom", "Name and email"],
];

export function CommitterPicker({
  value,
  onChange,
  appBot,
}: {
  value: Committer;
  onChange: (v: Committer) => void;
  appBot: string | null;
}) {
  return (
    <div className="stack" style={{ gap: 8 }}>
      <fieldset className="tabs">
        <legend className="sr-only">Who commits</legend>
        {COMMITTERS.map(([mode, label]) => (
          <button
            key={mode}
            type="button"
            className="tab"
            aria-pressed={value.mode === mode}
            disabled={mode === "app" && !appBot}
            onClick={() =>
              onChange(
                mode === "custom"
                  ? {
                      mode,
                      name: value.mode === "custom" ? value.name : "",
                      email: value.mode === "custom" ? value.email : "",
                    }
                  : { mode },
              )
            }
          >
            {label}
          </button>
        ))}
      </fieldset>
      {value.mode === "app" && <span className="small muted mono">{appBot}</span>}
      {value.mode === "custom" && (
        <div className="inline" style={{ flexWrap: "wrap" }}>
          <input
            className="input"
            style={{ flex: "1 1 140px" }}
            aria-label="Committer name"
            placeholder="Name"
            value={value.name}
            onChange={(e) => onChange({ ...value, name: e.target.value })}
          />
          <input
            className="input mono"
            style={{ flex: "1 1 200px" }}
            aria-label="Committer email"
            placeholder="email"
            value={value.email}
            onChange={(e) => onChange({ ...value, email: e.target.value })}
          />
        </div>
      )}
    </div>
  );
}

function IdentityCard({ status }: { status: GithubStatus }) {
  const qc = useQueryClient();
  const toast = useToast();
  const id = useQuery({ queryKey: ["git-identity"], queryFn: api.gitIdentity });
  const [draft, setDraft] = useState<GitIdentity | null>(null);
  const v = draft ?? id.data;
  if (!v) return <Spinner />;
  return (
    <section className="card">
      <h2 className="h2">Commits</h2>
      <span className="small muted">
        Who commits in the boxes, and who is named as co-author on every commit. A git hook in the
        boxes adds the co-authors; projects can change both in their General tab.
      </span>
      <span className="label">Committer</span>
      <CommitterPicker
        value={v.committer}
        onChange={(committer) => setDraft({ ...v, committer })}
        appBot={status.app?.bot?.name ?? null}
      />
      <span className="label">Co-authors</span>
      <CoAuthorsEditor
        value={v.coAuthors}
        onChange={(coAuthors) => setDraft({ ...v, coAuthors })}
        github={Boolean(status.app || status.token)}
      />
      <div className="actions">
        <button
          type="button"
          className="btn btn-p"
          disabled={!draft}
          onClick={async () => {
            try {
              qc.setQueryData(["git-identity"], await api.setGitIdentity(v));
              setDraft(null);
              toast("Saved. Running boxes use it at once.");
            } catch (e) {
              toast((e as Error).message, true);
            }
          }}
        >
          Save
        </button>
      </div>
    </section>
  );
}

/** Settings › Git. */
export function GitSettings() {
  const status = useQuery({ queryKey: ["github"], queryFn: api.github });
  const search = useSearch({ from: "/settings" });
  return (
    <div className="stack" style={{ gap: 16 }}>
      {search.github === "created" && (
        <div className="alert alert-info">
          The GitHub App is ready. Install it on the repositories agentbox should reach.
        </div>
      )}
      {search.github && search.github !== "created" && <ErrorAlert error={search.github} />}
      <ErrorAlert error={status.error} />
      {status.isPending && <Spinner />}
      {status.data && (
        <div className="grid2">
          <GithubCard status={status.data} />
          <IdentityCard status={status.data} />
          <ForgesCard />
        </div>
      )}
    </div>
  );
}

/** Project › General: the project's committer and co-authors. */
export function ProjectGitCard({ project }: { project: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const info = useQuery({
    queryKey: ["project-git", project],
    queryFn: () => api.projectGit(project),
  });
  const status = useQuery({ queryKey: ["github"], queryFn: api.github });
  const [draft, setDraft] = useState<ProjectGit | null>(null);
  const v = draft ?? info.data?.own;
  if (!info.data || !v) return null;
  const eff = info.data.effective;
  return (
    <section className="card">
      <h2 className="h2">Commits</h2>
      <span className="label">Committer</span>
      <fieldset className="tabs">
        <legend className="sr-only">Committer</legend>
        <button
          type="button"
          className="tab"
          aria-pressed={v.committer === null}
          onClick={() => setDraft({ ...v, committer: null })}
        >
          Default
        </button>
        <button
          type="button"
          className="tab"
          aria-pressed={v.committer !== null}
          onClick={() => setDraft({ ...v, committer: v.committer ?? info.data.defaults.committer })}
        >
          Own
        </button>
      </fieldset>
      {v.committer && (
        <CommitterPicker
          value={v.committer}
          onChange={(committer) => setDraft({ ...v, committer })}
          appBot={status.data?.app?.bot?.name ?? null}
        />
      )}
      <span className="label">Co-authors</span>
      <fieldset className="tabs">
        <legend className="sr-only">Co-authors</legend>
        {(
          [
            ["inherit", "Default"],
            ["add", "Default and more"],
            ["replace", "Own"],
          ] as const
        ).map(([mode, label]) => (
          <button
            key={mode}
            type="button"
            className="tab"
            aria-pressed={v.coAuthors.mode === mode}
            onClick={() => setDraft({ ...v, coAuthors: { ...v.coAuthors, mode } })}
          >
            {label}
          </button>
        ))}
      </fieldset>
      {v.coAuthors.mode !== "inherit" && (
        <CoAuthorsEditor
          value={v.coAuthors.list}
          onChange={(list) => setDraft({ ...v, coAuthors: { ...v.coAuthors, list } })}
          github={Boolean(status.data?.app || status.data?.token)}
        />
      )}
      <span className="small muted">
        The box commits as{" "}
        {eff.committer ? `${eff.committer.name} <${eff.committer.email}>` : "set in the box"}
        {eff.coAuthors.length
          ? `, with ${eff.coAuthors.map((c) => c.name).join(", ")} as co-authors`
          : ", without co-authors"}
        .
      </span>
      <div className="actions">
        <button
          type="button"
          className="btn btn-p"
          disabled={!draft}
          onClick={async () => {
            try {
              qc.setQueryData(["project-git", project], await api.setProjectGit(project, v));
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
  );
}
