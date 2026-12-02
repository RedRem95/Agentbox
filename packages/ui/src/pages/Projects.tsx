import {
  formatMemoryLabel,
  type Project,
  type ProjectSource,
  QUICKSTART_FILE,
  toolchainLabel,
} from "@agentbox/shared";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { api } from "../api.ts";
import { ErrorAlert, Icon, Spinner, StatusPill, shortCommit } from "../components.tsx";
import { NewProjectSheet } from "./NewProject.tsx";

function SourceLabel({ source }: { source: ProjectSource }) {
  if (source.kind === "repo") {
    return (
      <span className="mono small ellipsis" title={source.repo}>
        {source.file ? QUICKSTART_FILE : "detection"} @ {shortCommit(source.commit)}
      </span>
    );
  }
  return <span>{source.kind === "yaml" ? "Imported YAML" : "By hand"}</span>;
}

function repoSummary(p: Project): string {
  const names = p.repos.map((r) => r.name);
  if (!names.length) return "none";
  return names.length > 3
    ? `${names.slice(0, 2).join(", ")} +${names.length - 2} more`
    : names.join(", ");
}

export function toolchainsOf(p: Project): string[] {
  return [...new Set(p.repos.flatMap((r) => r.toolchains))];
}

function ProjectCard({ p }: { p: Project }) {
  const tools = toolchainsOf(p);
  return (
    <article className="card" style={{ gap: 14 }}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: 8,
        }}
      >
        <Link
          to="/projects/$projectId"
          params={{ projectId: p.id }}
          style={{ textDecoration: "none", color: "var(--ink)", minWidth: 0 }}
        >
          <span style={{ display: "block", fontSize: 17, fontWeight: 600 }}>{p.name}</span>
          <span className="muted small ellipsis" style={{ display: "block" }}>
            {p.description ||
              `${p.repos.length} ${p.repos.length === 1 ? "repository" : "repositories"}`}
          </span>
        </Link>
        <StatusPill status={p.status} />
      </div>
      <div className="kv">
        <span className="muted">Repos</span>
        <span className="wrap-any">{repoSummary(p)}</span>
        <span className="muted">Toolchains</span>
        <span className="chips">
          {tools.length ? (
            tools.map((t) => (
              <span key={t} className="chip">
                {toolchainLabel(t)}
              </span>
            ))
          ) : (
            <span className="muted">none detected</span>
          )}
        </span>
        <span className="muted">Box</span>
        <span>
          {p.box.cpus} CPUs · {formatMemoryLabel(p.box.memoryGb)}
        </span>
        <span className="muted">From</span>
        <SourceLabel source={p.source} />
      </div>
      <div className="actions" style={{ marginTop: "auto" }}>
        <Link
          to="/projects/$projectId"
          params={{ projectId: p.id }}
          className="btn btn-p"
          style={{ flex: "1 1 auto" }}
        >
          Open
        </Link>
      </div>
    </article>
  );
}

export function ProjectsPage({ creating = false }: { creating?: boolean }) {
  const navigate = useNavigate();
  const projects = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  return (
    <div className="page">
      <div className="head">
        <div>
          <h1 className="h1">Projects</h1>
          <p className="muted" style={{ marginTop: 4 }}>
            {projects.data
              ? `${projects.data.length} ${projects.data.length === 1 ? "project" : "projects"}`
              : " "}
          </p>
        </div>
        <Link to="/projects/new" className="icon-btn icon-btn-p" aria-label="New project">
          <Icon name="plus" size={22} stroke={2.2} />
        </Link>
      </div>
      {projects.isPending && <Spinner />}
      <ErrorAlert error={projects.error} />
      {projects.data?.length === 0 && (
        <div className="empty">
          <h2 className="h2">No projects yet</h2>
          <p className="muted">Start from a repository URL.</p>
          <Link to="/projects/new" className="btn btn-p">
            New project
          </Link>
        </div>
      )}
      {!!projects.data?.length && (
        <div className="cards">
          {projects.data.map((p) => (
            <ProjectCard key={p.id} p={p} />
          ))}
        </div>
      )}
      {creating && <NewProjectSheet onClose={() => navigate({ to: "/projects" })} />}
    </div>
  );
}
