import {
  applyDecisions,
  DEFAULT_BOX,
  type Draft,
  type GithubRepo,
  isRepoUrl,
  MANUAL_SOURCE,
  type ProjectCreate,
  QUICKSTART_FILE,
  type RepoInput,
  repoKey,
  repoNameFromUrl,
  slugify,
  toolchainLabel,
} from "@agentbox/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { api } from "../api.ts";
import { ErrorAlert, Field, Icon, Sheet, Spinner, shortCommit, useToast } from "../components.tsx";
import { TemplatePicker } from "./Templates.tsx";

const START_LABEL = { root: "/src", both: "/src + each repo", "each-repo": "each repo" } as const;

type Mode = "github" | "repo" | "template" | "yaml" | "empty";

const EMPTY_DRAFT: Draft = {
  project: { name: "", description: "", box: DEFAULT_BOX, repos: [] },
  source: MANUAL_SOURCE,
  origin: "yaml",
  decisions: [],
  kept: [],
  notes: [],
};

export function NewProjectSheet({ onClose }: { onClose: () => void }) {
  const search = useSearch({ from: "/projects/new" });
  const github = useQuery({ queryKey: ["github"], queryFn: api.github });
  const hasGithub = Boolean(github.data?.app?.installations.length || github.data?.token);
  const [mode, setMode] = useState<Mode | null>(null);
  const shown: Mode = mode ?? (hasGithub && !search.repo ? "github" : "repo");
  const [url, setUrl] = useState(search.repo ?? "");
  const [yaml, setYaml] = useState("");
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState<unknown>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const autoRead = useRef(false);

  async function read(
    req:
      | { repoUrl: string }
      | { yaml: string }
      | { template: string }
      | { repoUrls: string[]; name?: string; file?: string | null },
  ) {
    setReading(true);
    setReadError(null);
    try {
      setDraft(await api.draft(req));
    } catch (e) {
      setReadError(e);
    } finally {
      setReading(false);
    }
  }

  // Quickstart link: /projects/new?repo=<url> fills the form. Reading creates nothing.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per link, read() is stable enough
  useEffect(() => {
    if (search.repo && !autoRead.current && isRepoUrl(search.repo)) {
      autoRead.current = true;
      void read({ repoUrl: search.repo });
    }
  }, [search.repo]);

  function pickMode(m: Mode) {
    setMode(m);
    setReadError(null);
    setDraft(m === "empty" ? EMPTY_DRAFT : null);
  }

  const urlValid = isRepoUrl(url.trim());

  if (draft) {
    return <DraftForm draft={draft} onBack={() => setDraft(null)} onClose={onClose} />;
  }

  return (
    <Sheet title="New project" onClose={onClose}>
      <fieldset className="tabs">
        <legend className="sr-only">How to start</legend>
        {(
          [
            ...(hasGithub ? [["github", "From GitHub"] as const] : []),
            ["repo", "From repository"],
            ["template", "From template"],
            ["yaml", "Import YAML"],
            ["empty", "Empty"],
          ] as const
        ).map(([m, label]) => (
          <button
            key={m}
            type="button"
            className="tab"
            aria-pressed={shown === m}
            onClick={() => pickMode(m)}
          >
            {label}
          </button>
        ))}
      </fieldset>

      {shown === "github" && <GithubPicker reading={reading} error={readError} onRead={read} />}

      {shown === "repo" && (
        <form
          className="stack"
          style={{ gap: 14 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (urlValid) void read({ repoUrl: url.trim() });
          }}
        >
          <Field
            label="Repository URL"
            hint={
              <>
                Reads <code className="inline">{QUICKSTART_FILE}</code> or detects the toolchains
              </>
            }
          >
            {(id) => (
              <input
                id={id}
                className="input mono"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://github.com/you/repo.git"
                autoComplete="off"
                spellCheck={false}
                style={{ fontSize: 13 }}
              />
            )}
          </Field>
          <ErrorAlert error={readError} />
          <div className="actions">
            <button type="submit" className="btn btn-p" disabled={!urlValid || reading}>
              {reading && <Spinner />} {reading ? "Reading repository" : "Read repository"}
            </button>
          </div>
        </form>
      )}

      {shown === "template" && (
        <TemplatePicker
          reading={reading}
          error={readError}
          onPick={(template) => void read({ template })}
        />
      )}

      {shown === "yaml" && (
        <form
          className="stack"
          style={{ gap: 14 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (yaml.trim()) void read({ yaml });
          }}
        >
          <Field label="Project YAML" hint="A project export or an .agentbox.yaml">
            {(id) => (
              <textarea
                id={id}
                className="area"
                value={yaml}
                onChange={(e) => setYaml(e.target.value)}
                placeholder={
                  "version: 1\nproject:\n  name: my-project\nrepos:\n  - url: https://github.com/you/repo.git"
                }
                style={{ minHeight: 220 }}
                spellCheck={false}
              />
            )}
          </Field>
          <label className="small muted" style={{ display: "flex", gap: 8, alignItems: "center" }}>
            or choose a file
            <input
              type="file"
              accept=".yaml,.yml,text/yaml"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                if (f) setYaml(await f.text());
              }}
            />
          </label>
          <ErrorAlert error={readError} />
          <div className="actions">
            <button type="submit" className="btn btn-p" disabled={!yaml.trim() || reading}>
              {reading && <Spinner />} Read YAML
            </button>
          </div>
        </form>
      )}
    </Sheet>
  );
}

/** Projects › + › From GitHub: pick repositories; one .agentbox.yaml (or none) describes them. */
function GithubPicker({
  reading,
  error,
  onRead,
}: {
  reading: boolean;
  error: unknown;
  onRead: (req: { repoUrls: string[]; name?: string; file?: string | null }) => void;
}) {
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<GithubRepo[]>([]);
  const [file, setFile] = useState<string | null | undefined>(undefined);
  const [name, setName] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setQuery(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);
  const repos = useQuery({
    queryKey: ["github-repos", query],
    queryFn: () => api.githubRepos(query),
  });
  const isPicked = (r: GithubRepo) => picked.some((x) => x.url === r.url);
  const toggle = (r: GithubRepo) =>
    setPicked(isPicked(r) ? picked.filter((x) => x.url !== r.url) : [...picked, r]);
  const withFile = picked.filter((r) => r.agentboxFile);
  // Default: the first picked repository that has a file; "none" stays when chosen.
  const lead = file === undefined ? (withFile[0]?.url ?? null) : file;
  return (
    <div className="stack" style={{ gap: 12 }}>
      <input
        className="input"
        aria-label="Search repositories"
        placeholder="Search your repositories"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      <ErrorAlert error={repos.error} />
      {repos.isPending && <Spinner />}
      <div className="stack" style={{ gap: 0, maxHeight: 360, overflowY: "auto" }}>
        {[
          ...picked.filter((p) => !repos.data?.some((r) => r.url === p.url)),
          ...(repos.data ?? []),
        ].map((r) => (
          <label key={r.url} className="repo-pick">
            <input type="checkbox" checked={isPicked(r)} onChange={() => toggle(r)} />
            <span className="stack" style={{ gap: 2, minWidth: 0 }}>
              <span className="mono small wrap-any" style={{ color: "var(--ink)" }}>
                {r.fullName}
              </span>
              {r.description && <span className="small muted">{r.description}</span>}
            </span>
            <span className="chips" style={{ justifyContent: "flex-end" }}>
              {r.agentboxFile && <span className="chip chip-hot">.agentbox.yaml</span>}
              {r.private && <span className="chip">private</span>}
            </span>
          </label>
        ))}
        {repos.data?.length === 0 && <p className="muted">Nothing found.</p>}
      </div>
      {picked.length > 0 && (
        <>
          {withFile.length > 0 && (
            <div className="stack" style={{ gap: 6 }}>
              <span className="label">Project settings from</span>
              <fieldset className="tabs" style={{ flexWrap: "wrap" }}>
                <legend className="sr-only">Which .agentbox.yaml</legend>
                {withFile.map((r) => (
                  <button
                    key={r.url}
                    type="button"
                    className="tab"
                    aria-pressed={lead === r.url}
                    onClick={() => setFile(r.url)}
                  >
                    {r.fullName.split("/")[1]}
                  </button>
                ))}
                <button
                  type="button"
                  className="tab"
                  aria-pressed={lead === null}
                  onClick={() => setFile(null)}
                >
                  None
                </button>
              </fieldset>
              <span className="small muted">
                {lead === null
                  ? "No .agentbox.yaml: agentbox looks at each repository for its toolchains."
                  : "This .agentbox.yaml describes the project; the other repositories are added with what agentbox finds in them."}
              </span>
            </div>
          )}
          <Field label="Name" hint="Optional; otherwise from the repository or its .agentbox.yaml">
            {(id) => (
              <input
                id={id}
                className="input"
                value={name}
                placeholder={picked[0]?.fullName.split("/")[1]}
                onChange={(e) => setName(e.target.value)}
              />
            )}
          </Field>
        </>
      )}
      <ErrorAlert error={error} />
      <div className="actions">
        <button
          type="button"
          className="btn btn-p"
          disabled={!picked.length || reading}
          onClick={() => {
            const urls = picked.map((r) => r.url);
            onRead({
              repoUrls: lead ? [lead, ...urls.filter((u) => u !== lead)] : urls,
              ...(name.trim() ? { name: name.trim() } : {}),
              file: lead,
            });
          }}
        >
          {reading && <Spinner />}{" "}
          {reading
            ? "Reading repositories"
            : `Read ${picked.length || ""} ${picked.length === 1 ? "repository" : "repositories"}`}
        </button>
      </div>
    </div>
  );
}

function DraftForm({
  draft,
  onBack,
  onClose,
}: {
  draft: Draft;
  onBack: () => void;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const [name, setName] = useState(draft.project.name);
  const [id, setId] = useState(draft.project.id ?? "");
  const [idTouched, setIdTouched] = useState(false);
  const [description, setDescription] = useState(draft.project.description ?? "");
  const [repos, setRepos] = useState<RepoInput[]>(draft.project.repos ?? []);
  const [cpus, setCpus] = useState(String(draft.project.box?.cpus ?? DEFAULT_BOX.cpus));
  const [mem, setMem] = useState(String(draft.project.box?.memoryGb ?? DEFAULT_BOX.memoryGb));
  const [accepted, setAccepted] = useState<Set<string>>(new Set());
  const [newUrl, setNewUrl] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const effectiveId = idTouched ? id : id || slugify(name);
  const newUrlValid =
    isRepoUrl(newUrl.trim()) && !repos.some((r) => repoKey(r.url) === repoKey(newUrl.trim()));

  function toggleDecision(key: string, on: boolean) {
    const d = draft.decisions.find((x) => x.key === key);
    const next = new Set(accepted);
    if (on) next.add(key);
    else next.delete(key);
    setAccepted(next);
    if (d?.apply.box) {
      const box = on ? d.apply.box : (draft.project.box ?? DEFAULT_BOX);
      setCpus(String(box.cpus));
      setMem(String(box.memoryGb));
    }
  }

  /** Helpers from the file plus what accepted decisions add (shared, plugins from the repo). */
  function helperPart(): Pick<ProjectCreate, "helpers" | "plugins"> {
    const merged = applyDecisions(
      { name: "x", helpers: draft.project.helpers },
      draft.decisions
        .filter((d) => accepted.has(d.key))
        .map((d) => ({ helpers: d.apply.helpers, plugins: d.apply.plugins })),
    );
    return {
      ...(merged.helpers ? { helpers: merged.helpers } : {}),
      ...(merged.plugins ? { plugins: merged.plugins } : {}),
    };
  }
  const helperList = helperPart().helpers ?? [];
  const declared = draft.project.secrets ?? [];
  const [secretValues, setSecretValues] = useState<Record<string, string>>({});
  const agentList = Object.entries(draft.project.agents ?? {});

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const body: ProjectCreate = {
      name: name.trim(),
      ...(idTouched && id ? { id } : {}),
      description,
      box: { cpus: Number(cpus), memoryGb: Number(mem) },
      repos,
      source: draft.source,
      ...helperPart(),
      ...(draft.project.agents ? { agents: draft.project.agents } : {}),
      ...(draft.project.browser !== undefined ? { browser: draft.project.browser } : {}),
      ...(draft.project.instructions ? { instructions: draft.project.instructions } : {}),
      ...(draft.project.files ? { files: draft.project.files } : {}),
      ...(draft.project.desktop ? { desktop: draft.project.desktop } : {}),
      ...(draft.project.vscode ? { vscode: draft.project.vscode } : {}),
      ...(declared.length
        ? {
            secrets: declared.map((x) => ({
              ...x,
              ...(secretValues[x.name] ? { value: secretValues[x.name] } : {}),
            })),
          }
        : {}),
    };
    try {
      const p = await api.createProject(body);
      await qc.invalidateQueries({ queryKey: ["projects"] });
      toast(`Project ${p.name} created`);
      navigate({ to: "/projects/$projectId", params: { projectId: p.id } });
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  }

  const src = draft.source;
  const from =
    src.kind !== "repo"
      ? null
      : draft.origin === "file"
        ? `${QUICKSTART_FILE} in ${repoNameFromUrl(src.repo)} @ ${shortCommit(src.commit)}`
        : `${repoNameFromUrl(src.repo)} @ ${shortCommit(src.commit)} · detected`;

  return (
    <Sheet
      title="New project"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onBack}>
            Back
          </button>
          <button
            type="submit"
            form="new-project"
            className="btn btn-p"
            disabled={busy || !name.trim()}
          >
            {busy && <Spinner />} Create project
          </button>
        </>
      }
    >
      <form id="new-project" className="stack" style={{ gap: 18 }} onSubmit={submit}>
        {from && (
          <div className="alert alert-info">
            <span className="kicker" style={{ color: "inherit" }}>
              {"// pre-filled from"}
            </span>
            <div className="mono small wrap-any" style={{ marginTop: 4 }}>
              {from}
            </div>
          </div>
        )}

        <Field label="Name">
          {(fid) => (
            <input
              id={fid}
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. travelrepo"
              required
            />
          )}
        </Field>
        <Field label="ID" hint="Can't be changed later">
          {(fid) => (
            <input
              id={fid}
              className="input mono"
              value={effectiveId}
              onChange={(e) => {
                setIdTouched(true);
                setId(e.target.value.toLowerCase());
              }}
              pattern="[a-z0-9][a-z0-9-]{0,39}"
              style={{ fontSize: 13 }}
            />
          )}
        </Field>
        <Field label="Description">
          {(fid) => (
            <input
              id={fid}
              className="input"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Optional"
            />
          )}
        </Field>

        <div className="stack" style={{ gap: 8 }}>
          <span className="label">Repositories</span>
          {repos.map((r, i) => (
            <div key={r.url} className="repo-item">
              <span className="stack" style={{ flex: 1, gap: 4 }}>
                <span style={{ fontWeight: 600 }}>
                  {r.name ?? repoNameFromUrl(r.url)}{" "}
                  <span className="muted small" style={{ fontWeight: 400 }}>
                    {r.baseBranch ? `· ${r.baseBranch}` : ""}
                  </span>
                </span>
                <span className="mono muted small wrap-any">{r.url}</span>
                {(!!r.toolchains?.length || r.setup) && (
                  <span className="chips">
                    {r.toolchains?.map((t) => (
                      <span key={t} className="chip">
                        {toolchainLabel(t)}
                      </span>
                    ))}
                    {r.setup && (
                      <span className="chip mono" title="Runs once after the first clone">
                        $ {r.setup}
                      </span>
                    )}
                  </span>
                )}
              </span>
              <button
                type="button"
                className="icon-btn"
                style={{ color: "var(--bad)", border: 0 }}
                aria-label={`Remove ${r.url}`}
                onClick={() => setRepos(repos.filter((_, j) => j !== i))}
              >
                <Icon name="close" size={16} stroke={2} />
              </button>
            </div>
          ))}
          <div style={{ display: "flex", gap: 8 }}>
            <label htmlFor="np-url" className="sr-only">
              Repository URL
            </label>
            <input
              id="np-url"
              className="input mono"
              value={newUrl}
              onChange={(e) => setNewUrl(e.target.value)}
              placeholder="git@github.com:you/repo.git"
              style={{ flex: 1, minWidth: 0, fontSize: 13 }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (newUrlValid) {
                    setRepos([...repos, { ...draft.repoDefaults, url: newUrl.trim() }]);
                    setNewUrl("");
                  }
                }
              }}
            />
            <button
              type="button"
              className="btn"
              disabled={!newUrlValid}
              onClick={() => {
                setRepos([...repos, { ...draft.repoDefaults, url: newUrl.trim() }]);
                setNewUrl("");
              }}
            >
              Add
            </button>
          </div>
        </div>

        <div className="fields">
          <Field label="Box CPUs">
            {(fid) => (
              <input
                id={fid}
                className="input"
                type="number"
                min={0.5}
                step={0.5}
                value={cpus}
                onChange={(e) => setCpus(e.target.value)}
              />
            )}
          </Field>
          <Field label="Box memory (GB)">
            {(fid) => (
              <input
                id={fid}
                className="input"
                type="number"
                min={0.5}
                step={0.5}
                value={mem}
                onChange={(e) => setMem(e.target.value)}
              />
            )}
          </Field>
        </div>

        {helperList.length > 0 && (
          <div className="stack" style={{ gap: 8 }}>
            <span className="label">Helpers</span>
            <div className="chips">
              {helperList.map((h) => (
                <span key={h.name} className={`chip ${h.shared ? "chip-hot" : ""}`}>
                  {h.name} · {h.plugin}
                  {h.shared ? " · shared" : ""}
                </span>
              ))}
            </div>
          </div>
        )}

        {(agentList.length > 0 || draft.project.files?.length || draft.project.instructions) && (
          <div className="stack" style={{ gap: 8 }}>
            <span className="label">Agents</span>
            <div className="chips">
              {agentList.map(([a, o]) => (
                <span key={a} className="chip">
                  {a}
                  {o?.enabled === false ? " · off" : ""}
                  {o?.start ? ` · ${START_LABEL[o.start]}` : ""}
                </span>
              ))}
              {draft.project.browser !== undefined && draft.project.browser !== null && (
                <span className="chip">browser {draft.project.browser ? "on" : "off"}</span>
              )}
              {draft.project.instructions && <span className="chip">project instructions</span>}
              {(draft.project.files ?? []).map((f) => (
                <span key={f.path} className="chip mono">
                  {f.path}
                </span>
              ))}
            </div>
          </div>
        )}

        {declared.length > 0 && (
          <div className="stack" style={{ gap: 8 }}>
            <span className="label">Secrets</span>
            <span className="small muted">
              The repository asks for these; values are stored encrypted. You can also set them
              later.
            </span>
            {declared.map((x) => (
              <Field
                key={x.name}
                label={x.name}
                hint={
                  [x.description, x.env && `as ENV`.replace("ENV", x.env)]
                    .filter(Boolean)
                    .join(" · ") || undefined
                }
              >
                {(fid) => (
                  <input
                    id={fid}
                    className="input"
                    type="password"
                    autoComplete="off"
                    value={secretValues[x.name] ?? ""}
                    onChange={(e) => setSecretValues({ ...secretValues, [x.name]: e.target.value })}
                  />
                )}
              </Field>
            ))}
          </div>
        )}

        {draft.decisions.length > 0 && (
          <div className="stack" style={{ gap: 8 }}>
            <span className="label">Needs your decision</span>
            <span className="small muted">Requested by the repository</span>
            {draft.decisions.map((d) => (
              <label key={d.key} className="check">
                <input
                  type="checkbox"
                  checked={accepted.has(d.key)}
                  onChange={(e) => toggleDecision(d.key, e.target.checked)}
                />
                <span className="stack" style={{ gap: 2 }}>
                  <span style={{ fontWeight: 600, color: "var(--ink)" }}>{d.title}</span>
                  <span className="small" style={{ color: "var(--warn-ink)" }}>
                    {d.detail}
                  </span>
                </span>
              </label>
            ))}
          </div>
        )}

        {draft.kept.length > 0 && (
          <div className="stack" style={{ gap: 8 }}>
            <span className="label">Also in the file</span>
            <span className="small muted">Not applied yet, saved with the project</span>
            <div className="kv" style={{ gridTemplateColumns: "120px minmax(0,1fr)" }}>
              {draft.kept.map((k) => (
                <KeptRow key={k.section} section={k.section} items={k.items} />
              ))}
            </div>
          </div>
        )}

        {draft.notes.length > 0 && (
          <div className="alert alert-warn">
            <ul>
              {draft.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          </div>
        )}
        <ErrorAlert error={error} />
      </form>
    </Sheet>
  );
}

function KeptRow({ section, items }: { section: string; items: string[] }) {
  return (
    <>
      <span className="muted">{section}</span>
      <span className="chips">
        {items.map((i) => (
          <span key={i} className="chip mono">
            {i}
          </span>
        ))}
      </span>
    </>
  );
}
