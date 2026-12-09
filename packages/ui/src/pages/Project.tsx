import {
  type BoxStatus,
  isRepoUrl,
  type PendingSection,
  type Project,
  parseAgentboxFile,
  pendingSections,
  QUICKSTART_FILE,
  type Repo,
  repoKey,
  toolchainLabel,
} from "@agentbox/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { type FormEvent, useEffect, useState } from "react";
import { api } from "../api.ts";
import {
  ago,
  ErrorAlert,
  Field,
  Icon,
  Sheet,
  Spinner,
  StatusPill,
  shortCommit,
  useToast,
} from "../components.tsx";
import { ProjectTokensCard } from "./Access.tsx";
import { ProjectAgentsTab, ProjectInstructionsTab } from "./Agents.tsx";
import {
  BoxActions,
  BoxBanner,
  ConnectCard,
  HelpersTab,
  StatusCard,
  TerminalTab,
  useBox,
} from "./Box.tsx";
import { ChangesTab } from "./Changes.tsx";
import { DesktopCard, DesktopTab } from "./Desktop.tsx";
import { FollowCard, SuggestionsCard } from "./Follow.tsx";
import { ProjectGitCard } from "./Git.tsx";
import { KnowledgeTab } from "./Knowledge.tsx";
import { PortsCard, ProjectPortsCard } from "./Ports.tsx";
import { toolchainsOf } from "./Projects.tsx";
import { ProjectRunnerCard } from "./Runners.tsx";
import { ProjectSessionsCard } from "./Sessions.tsx";
import { TasksTab } from "./Tasks.tsx";
import { SaveTemplateCard } from "./Templates.tsx";
import { VsCodeCard } from "./VsCode.tsx";

export type ProjectTab =
  | "overview"
  | "repos"
  | "helpers"
  | "agents"
  | "instructions"
  | "tasks"
  | "changes"
  | "knowledge"
  | "terminal"
  | "desktop"
  | "general";
export const PROJECT_TABS: { id: ProjectTab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "repos", label: "Repositories" },
  { id: "helpers", label: "Helpers" },
  { id: "agents", label: "Agents" },
  { id: "instructions", label: "Instructions & files" },
  { id: "tasks", label: "Tasks" },
  { id: "changes", label: "Changes" },
  { id: "knowledge", label: "Knowledge" },
  { id: "terminal", label: "Terminal" },
  { id: "desktop", label: "Desktop" },
  { id: "general", label: "General" },
];

function useProjectMutation(id: string) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (fn: () => Promise<Project>) => fn(),
    onSuccess: (p) => {
      qc.setQueryData(["project", id], p);
      void qc.invalidateQueries({ queryKey: ["projects"] });
    },
    onError: (e) => toast(e.message, true),
  });
}

export function ProjectPage() {
  const { projectId } = useParams({ from: "/projects/$projectId" });
  const { tab = "overview", task, vault, note } = useSearch({ from: "/projects/$projectId" });
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api.project(projectId),
  });
  const box = useBox(projectId);

  if (project.isPending) return <Spinner />;
  if (project.isError) {
    return (
      <div className="page">
        <div>
          <Link to="/projects" className="link">
            Projects
          </Link>
        </div>
        <ErrorAlert error={project.error} />
      </div>
    );
  }
  const p = project.data;
  return (
    <div className="page" style={{ gap: 14 }}>
      <div>
        <Link to="/projects" className="link">
          Projects
        </Link>
        <span className="muted" style={{ fontSize: 13 }}>
          {" "}
          / {p.name}
        </span>
      </div>
      <div className="head">
        <div
          style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", minWidth: 0 }}
        >
          <h1 className="h1">{p.name}</h1>
          <StatusPill status={box.data?.state ?? p.status} />
        </div>
        <div className="actions">
          <BoxActions id={p.id} box={box.data} />
          <a className="btn" href={api.exportUrl(p.id)} download={`${p.id}.agentbox.yaml`}>
            <Icon name="download" size={16} /> Export YAML
          </a>
        </div>
      </div>
      <div role="tablist" aria-label="Project sections" className="ptabs">
        {PROJECT_TABS.filter((t) => t.id !== "desktop" || p.desktop.enabled).map((t) => (
          <Link
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            to="/projects/$projectId"
            params={{ projectId: p.id }}
            search={t.id === "overview" ? {} : { tab: t.id }}
            className="ptab"
          >
            {t.label}
          </Link>
        ))}
      </div>
      <BoxBanner id={p.id} box={box.data} />
      {tab === "overview" && <SuggestionsCard p={p} />}
      {tab === "overview" && <Overview p={p} box={box.data} />}
      {tab === "repos" && <Repositories p={p} />}
      {tab === "helpers" && <HelpersTab p={p} box={box.data} />}
      {tab === "agents" && <ProjectAgentsTab p={p} />}
      {tab === "instructions" && <ProjectInstructionsTab p={p} />}
      {tab === "tasks" && <TasksTab p={p} box={box.data} />}
      {tab === "changes" && <ChangesTab p={p} box={box.data} task={task ?? null} />}
      {tab === "knowledge" && <KnowledgeTab p={p} vault={vault ?? null} note={note ?? null} />}
      {tab === "terminal" && <TerminalTab p={p} box={box.data} />}
      {tab === "desktop" && <DesktopTab p={p} running={box.data?.state === "running"} />}
      {tab === "general" && <General p={p} />}
    </div>
  );
}

/** The page of a repository on its forge, for http(s) and scp-like git URLs. */
function webUrl(url: string): string | null {
  const scp = /^[\w.-]+@([\w.-]+):(.+)$/.exec(url);
  const http = scp ? `https://${scp[1]}/${scp[2]}` : url;
  if (!/^https?:\/\//.test(http)) return null;
  return http.replace(/\.git$/, "").replace(/\/\/[^/@]*@/, "//");
}

function Overview({ p, box }: { p: Project; box: BoxStatus | undefined }) {
  const [showFile, setShowFile] = useState(false);
  const tools = toolchainsOf(p);
  const pending = pendingOf(p);
  return (
    <div className="overview">
      <StatusCard p={p} box={box} />
      <div className="overview-cols">
        <div className="col">
          <ProjectSessionsCard p={p} />
          <PortsCard p={p} box={box} />
        </div>

        <div className="col">
          <ConnectCard p={p} box={box} />
          <section className="card">
            <div className="head">
              <h2 className="h2">Repositories</h2>
              <Link
                to="/projects/$projectId"
                params={{ projectId: p.id }}
                search={{ tab: "repos" }}
                className="link"
              >
                Edit
              </Link>
            </div>
            {p.repos.length === 0 && <p className="muted">No repositories yet.</p>}
            {p.repos.map((r) => {
              const web = webUrl(r.url);
              return (
                <div key={r.id} className="line" title={r.url}>
                  {web ? (
                    <a className="repo-name" href={web} target="_blank" rel="noreferrer">
                      {r.name}
                    </a>
                  ) : (
                    <span className="repo-name">{r.name}</span>
                  )}
                  <span className="mono muted small">
                    {r.inTasks ? "" : "not in tasks · "}
                    {r.baseBranch}
                  </span>
                </div>
              );
            })}
            {tools.length > 0 && (
              <div
                className="chips"
                style={{ paddingTop: 8, borderTop: "1px solid var(--border-soft)" }}
              >
                {tools.map((t) => (
                  <span key={t} className="chip">
                    {toolchainLabel(t)}
                  </span>
                ))}
              </div>
            )}
          </section>
          {pending.length > 0 && (
            <section className="card">
              <div className="stack">
                <h2 className="h2">
                  {p.source.kind === "repo"
                    ? `Also in ${QUICKSTART_FILE}`
                    : "Also in the imported file"}
                </h2>
                <span className="small muted">Not applied yet</span>
              </div>
              <div className="kv" style={{ gridTemplateColumns: "120px minmax(0,1fr)" }}>
                {pending.map((k) => (
                  <PendingRow key={k.section} section={k} />
                ))}
              </div>
            </section>
          )}

          <section className="card">
            <h2 className="h2">Origin</h2>
            {p.source.kind === "repo" && (
              <>
                <div className="kv">
                  <span className="muted">Repository</span>
                  <span className="mono small wrap-any">{p.source.repo}</span>
                  <span className="muted">Commit</span>
                  <span className="mono small">{shortCommit(p.source.commit)}</span>
                  <span className="muted">Read</span>
                  <span>{ago(p.source.readAt)}</span>
                  <span className="muted">Set up from</span>
                  <span>{p.source.file ? QUICKSTART_FILE : "detection"}</span>
                </div>
                {p.source.file && (
                  <button type="button" className="link" onClick={() => setShowFile(true)}>
                    Show {QUICKSTART_FILE}
                  </button>
                )}
              </>
            )}
            {p.source.kind === "yaml" && (
              <>
                <div className="kv">
                  <span className="muted">Set up from</span>
                  <span>Imported YAML</span>
                  <span className="muted">Imported</span>
                  <span>{ago(p.source.readAt)}</span>
                </div>
                <button type="button" className="link" onClick={() => setShowFile(true)}>
                  Show imported file
                </button>
              </>
            )}
            {p.source.kind === "manual" && <p className="muted">Created by hand.</p>}
            <p className="small muted">
              Created {ago(p.createdAt)} · changed {ago(p.updatedAt)}
            </p>
          </section>
        </div>
      </div>

      {showFile && p.source.kind === "repo" && p.source.file && (
        <Sheet title={QUICKSTART_FILE} onClose={() => setShowFile(false)}>
          <p className="small muted">
            As read from <span className="mono">{p.source.repo}</span> at{" "}
            <span className="mono">{shortCommit(p.source.commit)}</span>.
          </p>
          <pre className="pre">{p.source.file}</pre>
        </Sheet>
      )}
      {showFile && p.source.kind === "yaml" && (
        <Sheet title="Imported file" onClose={() => setShowFile(false)}>
          <p className="small muted">As imported {ago(p.source.readAt)}.</p>
          <pre className="pre">{p.source.file}</pre>
        </Sheet>
      )}
    </div>
  );
}

function pendingOf(p: Project): PendingSection[] {
  const file = p.source.kind === "manual" ? null : p.source.file;
  if (!file) return [];
  try {
    return pendingSections(parseAgentboxFile(file).file);
  } catch {
    return [];
  }
}

function PendingRow({ section }: { section: PendingSection }) {
  return (
    <>
      <span className="muted">{section.section}</span>
      <span className="chips">
        {section.items.map((i) => (
          <span key={i} className="chip mono">
            {i}
          </span>
        ))}
      </span>
    </>
  );
}

function Repositories({ p }: { p: Project }) {
  const qc = useQueryClient();
  const toast = useToast();
  const mutate = useProjectMutation(p.id);
  const [url, setUrl] = useState("");
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Repo | null>(null);
  const [removing, setRemoving] = useState<Repo | null>(null);
  const urlOk =
    isRepoUrl(url.trim()) && !p.repos.some((r) => repoKey(r.url) === repoKey(url.trim()));

  async function add(e: FormEvent) {
    e.preventDefault();
    if (!urlOk) return;
    setAdding(true);
    try {
      const res = await api.addRepo(p.id, { url: url.trim(), detect: true });
      qc.setQueryData(["project", p.id], res.project);
      void qc.invalidateQueries({ queryKey: ["projects"] });
      setUrl("");
      toast(
        res.notes.length ? `Added. ${res.notes.join(" ")}` : "Repository added",
        res.notes.length > 0,
      );
    } catch (err) {
      toast((err as Error).message, true);
    } finally {
      setAdding(false);
    }
  }

  return (
    <section className="card" style={{ gap: 4 }}>
      <h2 className="h2">Repositories</h2>
      {p.repos.map((r) => (
        <div key={r.id} className="row">
          <span className="stack" style={{ flex: "1 1 260px", gap: 4 }}>
            <span style={{ fontWeight: 600 }}>{r.name}</span>
            <span className="mono muted small wrap-any">{r.url}</span>
            <span className="chips">
              {r.toolchains.map((t) => (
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
          </span>
          <BranchInput
            value={r.baseBranch}
            onSave={(baseBranch) => mutate.mutate(() => api.patchRepo(p.id, r.id, { baseBranch }))}
          />
          <span style={{ display: "flex", gap: 14, alignItems: "center" }}>
            <button
              type="button"
              className="chip"
              aria-pressed={r.inTasks}
              onClick={() =>
                mutate.mutate(() => api.patchRepo(p.id, r.id, { inTasks: !r.inTasks }))
              }
            >
              {r.inTasks ? "In tasks" : "Not in tasks"}
            </button>
            <button type="button" className="link" onClick={() => setEditing(r)}>
              Edit
            </button>
            <button type="button" className="link link-bad" onClick={() => setRemoving(r)}>
              Remove
            </button>
          </span>
        </div>
      ))}
      {p.repos.length === 0 && (
        <p className="muted" style={{ padding: "12px 0" }}>
          No repositories yet.
        </p>
      )}
      <form
        onSubmit={add}
        style={{
          display: "flex",
          gap: 8,
          paddingTop: 12,
          borderTop: "1px solid var(--border-soft)",
        }}
      >
        <label htmlFor="repo-url" className="sr-only">
          Repository URL
        </label>
        <input
          id="repo-url"
          className="input mono"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="git@github.com:you/repo.git"
          style={{ flex: 1, minWidth: 0, fontSize: 13 }}
          spellCheck={false}
        />
        <button type="submit" className="btn btn-p" disabled={!urlOk || adding}>
          {adding && <Spinner />} Add
        </button>
      </form>

      {editing && (
        <RepoSheet
          repo={editing}
          onClose={() => setEditing(null)}
          onSave={(patch) => {
            mutate.mutate(() => api.patchRepo(p.id, editing.id, patch), {
              onSuccess: () => setEditing(null),
            });
          }}
        />
      )}
      {removing && (
        <Sheet
          title={`Remove ${removing.name}?`}
          onClose={() => setRemoving(null)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setRemoving(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-d"
                onClick={() =>
                  mutate.mutate(() => api.deleteRepo(p.id, removing.id), {
                    onSuccess: () => setRemoving(null),
                  })
                }
              >
                Remove
              </button>
            </>
          }
        >
          <p>
            Removes <span className="mono">{removing.url}</span> from the project.
          </p>
        </Sheet>
      )}
    </section>
  );
}

function BranchInput({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  const save = () => {
    const t = v.trim();
    if (t && t !== value) onSave(t);
    else setV(value);
  };
  return (
    <label className="small muted" style={{ display: "flex", alignItems: "center", gap: 6 }}>
      Base branch
      <input
        className="input mono"
        value={v}
        onChange={(e) => setV(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") setV(value);
        }}
        style={{ width: 130, fontSize: 13 }}
        spellCheck={false}
      />
    </label>
  );
}

function RepoSheet({
  repo,
  onClose,
  onSave,
}: {
  repo: Repo;
  onClose: () => void;
  onSave: (patch: { name: string; setup: string; toolchains: string[] }) => void;
}) {
  const [name, setName] = useState(repo.name);
  const [setup, setSetup] = useState(repo.setup ?? "");
  const [tools, setTools] = useState(repo.toolchains.join(", "));
  return (
    <Sheet
      title={`Edit ${repo.name}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="repo-edit" className="btn btn-p" disabled={!name.trim()}>
            Save
          </button>
        </>
      }
    >
      <form
        id="repo-edit"
        className="stack"
        style={{ gap: 18 }}
        onSubmit={(e) => {
          e.preventDefault();
          onSave({
            name: name.trim(),
            setup: setup.trim(),
            toolchains: tools
              .split(/[\s,]+/)
              .map((t) => t.trim())
              .filter(Boolean),
          });
        }}
      >
        <Field label="Folder" hint={`/src/${name || "…"}`}>
          {(id) => (
            <input
              id={id}
              className="input mono"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>
        <Field label="Setup command" hint="Runs once after the first clone">
          {(id) => (
            <input
              id={id}
              className="input mono"
              value={setup}
              onChange={(e) => setSetup(e.target.value)}
              placeholder="e.g. uv sync"
            />
          )}
        </Field>
        <Field label="Toolchains" hint="Comma-separated, e.g. python@3.12, uv">
          {(id) => (
            <input
              id={id}
              className="input mono"
              value={tools}
              onChange={(e) => setTools(e.target.value)}
            />
          )}
        </Field>
      </form>
    </Sheet>
  );
}

function General({ p }: { p: Project }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const mutate = useProjectMutation(p.id);
  const [name, setName] = useState(p.name);
  const [description, setDescription] = useState(p.description);
  const [cpus, setCpus] = useState(String(p.box.cpus));
  const [mem, setMem] = useState(String(p.box.memoryGb));
  const [cloning, setCloning] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [cloneName, setCloneName] = useState(`${p.name} copy`);
  const dirty =
    name !== p.name ||
    description !== p.description ||
    Number(cpus) !== p.box.cpus ||
    Number(mem) !== p.box.memoryGb;

  async function doClone() {
    try {
      const copy = await api.cloneProject(p.id, cloneName.trim());
      await qc.invalidateQueries({ queryKey: ["projects"] });
      toast(`Copied to ${copy.name}`);
      navigate({ to: "/projects/$projectId", params: { projectId: copy.id } });
    } catch (e) {
      toast((e as Error).message, true);
    }
  }
  async function doDelete() {
    try {
      await api.deleteProject(p.id);
      qc.removeQueries({ queryKey: ["project", p.id] });
      await qc.invalidateQueries({ queryKey: ["projects"] });
      toast(`${p.name} deleted`);
      navigate({ to: "/projects" });
    } catch (e) {
      toast((e as Error).message, true);
    }
  }

  return (
    <div className="grid2">
      <form
        className="card"
        style={{ gap: 14 }}
        onSubmit={(e) => {
          e.preventDefault();
          mutate.mutate(
            () =>
              api.patchProject(p.id, {
                name: name.trim(),
                description,
                box: { cpus: Number(cpus), memoryGb: Number(mem) },
              }),
            { onSuccess: () => toast("Saved") },
          );
        }}
      >
        <h2 className="h2">General</h2>
        <Field label="Name" hint={`ID: ${p.id}`}>
          {(id) => (
            <input
              id={id}
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>
        <Field label="Description">
          {(id) => (
            <input
              id={id}
              className="input"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          )}
        </Field>
        <div className="fields">
          <Field label="Box CPUs">
            {(id) => (
              <input
                id={id}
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
            {(id) => (
              <input
                id={id}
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
        <div className="actions">
          <button
            type="submit"
            className="btn btn-p"
            disabled={!dirty || mutate.isPending || !name.trim()}
          >
            Save
          </button>
        </div>
      </form>

      <ProjectRunnerCard project={p.id} />
      <FollowCard p={p} />
      <DesktopCard p={p} />
      <VsCodeCard p={p} />
      <ProjectGitCard project={p.id} />
      <ProjectPortsCard project={p.id} />
      <ProjectTokensCard project={p.id} />
      <SaveTemplateCard p={p} />

      <section className="card" style={{ gap: 14 }}>
        <h2 className="h2">Copy or remove</h2>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 12,
          }}
        >
          <span className="stack">
            <span>Clone project</span>
            <span className="small muted">Copies repositories, helpers and settings</span>
          </span>
          <button type="button" className="btn" onClick={() => setCloning(true)}>
            Clone
          </button>
        </div>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 12,
          }}
        >
          <span className="stack">
            <span>Delete project</span>
          </span>
          <button type="button" className="btn btn-d" onClick={() => setDeleting(true)}>
            Delete
          </button>
        </div>
      </section>

      {cloning && (
        <Sheet
          title={`Clone ${p.name}`}
          onClose={() => setCloning(false)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setCloning(false)}>
                Cancel
              </button>
              <button type="submit" form="clone" className="btn btn-p" disabled={!cloneName.trim()}>
                Clone
              </button>
            </>
          }
        >
          <form
            id="clone"
            onSubmit={(e) => {
              e.preventDefault();
              void doClone();
            }}
          >
            <Field label="Name of the copy">
              {(id) => (
                <input
                  id={id}
                  className="input"
                  value={cloneName}
                  onChange={(e) => setCloneName(e.target.value)}
                />
              )}
            </Field>
          </form>
        </Sheet>
      )}
      {deleting && (
        <Sheet
          title={`Delete ${p.name}?`}
          onClose={() => setDeleting(false)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setDeleting(false)}>
                Cancel
              </button>
              <button type="button" className="btn btn-d" onClick={() => void doDelete()}>
                Delete
              </button>
            </>
          }
        >
          <p>
            Deletes the project, its box and helpers with their data: home,{" "}
            <span className="mono">/src</span> with uncommitted work, databases. Shared helpers stay
            for the other projects.
          </p>
        </Sheet>
      )}
    </div>
  );
}
