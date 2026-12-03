import type { AuditEvent } from "@agentbox/shared";
import { type ContainerInfo, formatMemoryLabel, type Monitor } from "@agentbox/shared";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useState } from "react";
import { api } from "../api.ts";
import { ago, ErrorAlert, Spinner, useToast } from "../components.tsx";
import { ContainerPill, LogView } from "./Box.tsx";
import { agentName, SessionPill } from "./Sessions.tsx";

export type MonitorTab = "system" | "containers" | "agents" | "audit";

const r1 = (n: number) => Math.round(n * 10) / 10;
const pct = (a: number, b: number) => `${Math.min(100, b > 0 ? (a / b) * 100 : 0)}%`;

const KIND: Record<ContainerInfo["kind"], string> = {
  box: "Box",
  helper: "Helper",
  "shared-helper": "Shared",
};

function uptime(iso: string | null): string {
  if (!iso) return "–";
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min`;
  if (s < 86_400) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86_400)} days`;
}

function limits(c: ContainerInfo) {
  return `${r1(c.limits.cpus)} CPU · ${formatMemoryLabel(c.limits.memoryGb)}`;
}

export function MonitorPage() {
  const { tab = "containers", c: selected, runner } = useSearch({ from: "/monitor" });
  const navigate = useNavigate();
  const m = useQuery({
    queryKey: ["monitor", runner ?? ""],
    queryFn: () => api.monitor(runner),
    refetchInterval: 5000,
  });
  const go = (search: { tab?: MonitorTab; c?: string }) =>
    navigate({
      to: "/monitor",
      search: { ...search, ...(runner ? { runner } : {}) },
      replace: true,
    });

  return (
    <div className="page">
      <div className="head">
        <div>
          <h1 className="h1">Monitor</h1>
          <p className="muted">
            Health of the host, the containers, the agents and the leases, and who did what.
          </p>
        </div>
      </div>
      <ErrorAlert error={m.error} />
      {m.isPending && <Spinner />}
      {m.data && m.data.runners.length > 1 && (
        <fieldset className="tabs" style={{ alignSelf: "flex-start", flexWrap: "wrap" }}>
          <legend className="sr-only">Runner</legend>
          {m.data.runners.map((r) => (
            <button
              key={r.id}
              type="button"
              className="tab"
              aria-pressed={m.data.runner.id === r.id}
              onClick={() =>
                navigate({
                  to: "/monitor",
                  search: { ...(tab === "containers" ? {} : { tab }), runner: r.id },
                  replace: true,
                })
              }
            >
              <span
                className={`dot ${r.online ? "dot-ok" : "dot-bad"}`}
                style={{ display: "inline-block", marginRight: 8 }}
              />
              {r.name}
            </button>
          ))}
        </fieldset>
      )}
      {m.data && (
        <>
          <Tiles m={m.data} onPick={(t) => go({ tab: t })} />
          <div role="tablist" aria-label="Monitor sections" className="ptabs">
            {(
              [
                ["containers", "Containers"],
                ["agents", "Agents"],
                ["system", "System"],
                ["audit", "Audit log"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                className="ptab"
                onClick={() => go({ tab: id })}
              >
                {label}
              </button>
            ))}
          </div>
          {tab === "system" && <System m={m.data} />}
          {tab === "agents" && <Agents />}
          {tab === "audit" && <AuditLog />}
          {tab === "containers" && (
            <Containers
              m={m.data}
              selected={selected}
              onSelect={(c) => go({ tab: "containers", c })}
            />
          )}
        </>
      )}
    </div>
  );
}

/** The containers of the runner the monitor shows. */
const here = (m: Monitor) => m.containers.filter((c) => c.runner === m.runner.id);

function Tiles({ m, onPick }: { m: Monitor; onPick: (t: MonitorTab) => void }) {
  const mine = here(m);
  const names = new Set(mine.map((c) => c.name));
  const leases = m.leases.filter((l) => names.has(l.container));
  const running = mine.filter((c) => c.status === "running" || c.status === "starting");
  const troubled = mine.filter(
    (c) => c.status === "restarting" || c.status === "dead" || c.oomKilled,
  );
  return (
    <div className="tiles">
      <button type="button" className="card tile" onClick={() => onPick("system")}>
        <span className="small muted">Host</span>
        <span className="tile-value">{r1(m.host.cpuUsed)} cores busy</span>
        <span className="small muted">
          {r1(m.host.memoryUsedGb)} of {r1(m.host.memoryGb)} GB memory
        </span>
      </button>
      <button
        type="button"
        className={`card tile ${troubled.length ? "tile-warn" : ""}`}
        onClick={() => onPick("containers")}
      >
        <span className="small muted">Containers</span>
        <span className="tile-value">
          {running.length} / {mine.length}
        </span>
        <span className="small muted">
          {troubled.length ? `${troubled.length} with a problem` : "all healthy"}
        </span>
      </button>
      <button type="button" className="card tile" onClick={() => onPick("containers")}>
        <span className="small muted">Leases</span>
        <span className="tile-value">{leases.length}</span>
        <span className="small muted">
          {leases.length ? leases.map((l) => l.helper).join(", ") : "no helper is reserved"}
        </span>
      </button>
      <button
        type="button"
        className={`card tile ${m.docker.ok ? "" : "tile-warn"}`}
        onClick={() => onPick("system")}
      >
        <span className="small muted">Docker</span>
        <span className="tile-value">{m.docker.ok ? (m.docker.version ?? "ok") : "offline"}</span>
        <span className="small muted">{checksText(m)}</span>
      </button>
    </div>
  );
}

function checksText(m: Monitor): string {
  const n = m.checks.filter((c) => c.level === "warn" || c.level === "error").length;
  return n === 0 ? "all checks pass" : n === 1 ? "1 check needs a look" : `${n} checks need a look`;
}

function System({ m }: { m: Monitor }) {
  const h = m.host;
  const disk = h.disk;
  const diskTotal = disk ? disk.imagesGb + disk.volumesGb + disk.buildCacheGb : 0;
  return (
    <div className="grid2">
      <section className="card">
        <h2 className="h2">Host {h.name}</h2>
        <Meter
          label="CPU"
          text={`${r1(h.cpuUsed)} of ${h.cpus} cores busy`}
          w={pct(h.cpuUsed, h.cpus)}
          sub={`${r1(h.cpuAllocated)} cores allocated as limits`}
        />
        <Meter
          label="Memory"
          text={`${r1(h.memoryUsedGb)} of ${r1(h.memoryGb)} GB used`}
          w={pct(h.memoryUsedGb, h.memoryGb)}
          sub={`${r1(h.memoryAllocatedGb)} GB allocated as limits`}
        />
        {disk && (
          <div className="meter">
            <div className="meter-head">
              <span>Docker disk use</span>
              <span className="muted">{r1(diskTotal)} GB</span>
            </div>
            <span className="small muted">
              Images {disk.imagesGb} GB · volumes {disk.volumesGb} GB · build cache{" "}
              {disk.buildCacheGb} GB
            </span>
          </div>
        )}
      </section>
      <section className="card">
        <h2 className="h2">Checks</h2>
        {m.checks.map((c) => (
          <div key={c.label} className="check-row">
            <span
              className={`dot ${c.level === "ok" ? "dot-ok" : c.level === "warn" ? "dot-warn" : c.level === "error" ? "dot-bad" : ""}`}
            />
            <span className="stack" style={{ gap: 2 }}>
              <span>{c.label}</span>
              <span className="small muted">{c.detail}</span>
            </span>
          </div>
        ))}
      </section>
    </div>
  );
}

function Meter({ label, text, w, sub }: { label: string; text: string; w: string; sub: string }) {
  return (
    <div className="meter">
      <div className="meter-head">
        <span>{label}</span>
        <span className="muted">{text}</span>
      </div>
      <div className="bar">
        <div style={{ width: w }} />
      </div>
      <span className="small muted">{sub}</span>
    </div>
  );
}

function Containers({
  m,
  selected,
  onSelect,
}: {
  m: Monitor;
  selected: string | undefined;
  onSelect: (name: string) => void;
}) {
  const list = here(m);
  if (!list.length) {
    return (
      <div className="empty">
        <span className="muted">
          No boxes or helpers yet. Start a project to see its containers here.
        </span>
        <Link to="/projects" className="btn">
          Projects
        </Link>
      </div>
    );
  }
  const sel = list.find((c) => c.name === selected) ?? list[0];
  const users = (c: ContainerInfo) => c.projects.join(", ");
  const cpu = (c: ContainerInfo) => (c.cpu === null ? "–" : `${r1(c.cpu)} / ${r1(c.limits.cpus)}`);
  const mem = (c: ContainerInfo) =>
    c.memoryGb === null ? "–" : `${r1(c.memoryGb)} / ${formatMemoryLabel(c.limits.memoryGb)}`;
  return (
    <div className="split">
      <section aria-label="Containers" className="grow">
        <div className="desk card" style={{ padding: 0 }}>
          <div className="table">
            <div>
              <span>Container</span>
              <span>Kind</span>
              <span>Project</span>
              <span>Status</span>
              <span>CPU</span>
              <span>Memory</span>
              <span>Restarts</span>
              <span>Lease</span>
            </div>
            {list.map((c) => (
              <div key={c.name} data-selected={c.name === sel?.name}>
                <button type="button" className="mono" onClick={() => onSelect(c.name)}>
                  {c.name}
                </button>
                <span>{KIND[c.kind]}</span>
                <span className="muted">{users(c)}</span>
                <span>
                  <ContainerPill c={c} />
                </span>
                <span>{cpu(c)}</span>
                <span>{mem(c)}</span>
                <span style={c.restarts ? { color: "var(--warn-ink)" } : undefined}>
                  {c.restarts}
                </span>
                <span className="small accent-text" title={c.lease?.holder}>
                  {c.lease ? c.lease.holder : ""}
                </span>
              </div>
            ))}
          </div>
        </div>
        <div className="mob">
          <div className="stack" style={{ gap: 8 }}>
            {list.map((c) => (
              <button
                key={c.name}
                type="button"
                className="card"
                style={{ textAlign: "left", gap: 6, padding: "12px 14px", color: "var(--ink)" }}
                aria-pressed={c.name === sel?.name}
                onClick={() => onSelect(c.name)}
              >
                <span className="meter-head">
                  <span className="mono wrap-any" style={{ fontSize: 13 }}>
                    {c.name}
                  </span>
                  <ContainerPill c={c} />
                </span>
                <span className="small muted">
                  {KIND[c.kind]} · {users(c)} · CPU {cpu(c)} · {mem(c)}
                </span>
                {c.lease && <span className="small accent-text">Leased by {c.lease.holder}</span>}
              </button>
            ))}
          </div>
        </div>
      </section>
      {sel && <Details c={sel} picked={Boolean(selected)} />}
    </div>
  );
}

/** On phones only once a container was picked; on wider screens the first one by default. */
function Details({ c, picked }: { c: ContainerInfo; picked: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const restart = useMutation({
    mutationFn: () => api.restartContainer(c.name, c.runner),
    onSuccess: () => {
      toast(`${c.name} restarted`);
      void qc.invalidateQueries({ queryKey: ["monitor"] });
    },
    onError: (e) => toast(e.message, true),
  });
  const release = useMutation({
    mutationFn: (id: number) => api.releaseLease(id),
    onSuccess: () => {
      toast("Lease released");
      void qc.invalidateQueries({ queryKey: ["monitor"] });
    },
    onError: (e) => toast(e.message, true),
  });
  const project = c.projects[0];
  return (
    <aside
      aria-label="Container details"
      className={`aside first-m card ${picked ? "" : "desk-only"}`}
    >
      <div className="meter-head" style={{ alignItems: "flex-start" }}>
        <div className="stack" style={{ gap: 2 }}>
          <h2 className="h2 mono wrap-any" style={{ fontSize: 15 }}>
            {c.name}
          </h2>
          <span className="small muted">
            {KIND[c.kind]}
            {c.plugin ? ` · ${c.plugin}` : ""}
          </span>
        </div>
        <ContainerPill c={c} />
      </div>
      <div className="kv">
        <span className="muted">Image</span>
        <span className="mono small wrap-any">{c.image}</span>
        <span className="muted">Used by</span>
        <span>{c.projects.join(", ")}</span>
        <span className="muted">Limits</span>
        <span>{limits(c)}</span>
        <span className="muted">Uptime</span>
        <span>{c.status === "running" ? uptime(c.startedAt) : "–"}</span>
        {c.error && (
          <>
            <span className="muted">Problem</span>
            <span style={{ color: "var(--bad)" }}>{c.error}</span>
          </>
        )}
      </div>
      {c.pending && <div className="alert alert-info">Saved changes wait for a recreate.</div>}
      {c.lease && (
        <div className="alert alert-info stack">
          <span>Leased by {c.lease.holder}</span>
          <span className="small">
            {c.lease.purpose ? `${c.lease.purpose} · ` : ""}until{" "}
            {new Date(c.lease.expiresAt).toLocaleTimeString()}
          </span>
          <button
            type="button"
            className="btn"
            style={{ alignSelf: "flex-start" }}
            onClick={() => c.lease && release.mutate(c.lease.id)}
          >
            Release lease
          </button>
        </div>
      )}
      <div className="actions">
        <button
          type="button"
          className="btn"
          disabled={c.status !== "running" || restart.isPending}
          onClick={() => restart.mutate()}
        >
          Restart
        </button>
        {project && (
          <Link
            to="/projects/$projectId"
            params={{ projectId: project }}
            search={{ tab: c.kind === "box" ? "overview" : "helpers" }}
            className="btn"
          >
            Configure
          </Link>
        )}
      </div>
      <span className="small muted">Recent logs</span>
      {c.status === "missing" ? (
        <p className="muted small">Not created yet.</p>
      ) : (
        <LogView key={`${c.runner}/${c.name}`} container={c.name} runner={c.runner} height={320} />
      )}
    </aside>
  );
}

/** Agent processes: what runs, waits for someone, or failed. */
function Agents() {
  const sessions = useQuery({ queryKey: ["sessions"], queryFn: () => api.sessions() });
  const projects = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const list = (sessions.data ?? []).filter((s) => s.state !== "stopped" || s.openQuestions > 0);
  const name = (id: string) => projects.data?.find((p) => p.id === id)?.name ?? id;
  return (
    <section className="card">
      <h2 className="h2">Agent processes</h2>
      {sessions.data && list.length === 0 && (
        <p className="muted">
          No agent is running. Agents start with the first message to a session.
        </p>
      )}
      {list.length > 0 && (
        <div className="data-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Session</th>
                <th>Project</th>
                <th>Agent</th>
                <th>State</th>
                <th>Last activity</th>
              </tr>
            </thead>
            <tbody>
              {list.map((s) => (
                <tr key={s.id}>
                  <td>
                    <Link
                      to="/sessions/$sessionId"
                      params={{ sessionId: s.id }}
                      className="link mono"
                    >
                      {s.name}
                    </Link>
                  </td>
                  <td>{name(s.project)}</td>
                  <td>{agentName(s.agent)}</td>
                  <td>
                    <SessionPill s={s} />
                    {s.state === "error" && s.error && (
                      <div className="small muted ellipsis" style={{ maxWidth: 320 }}>
                        {s.error}
                      </div>
                    )}
                  </td>
                  <td className="small muted">{ago(s.lastActivityAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const VIA: Record<AuditEvent["actor"]["via"], string> = {
  web: "web UI",
  cli: "CLI",
  api: "API",
  mcp: "MCP",
  system: "agentbox",
};

function detailText(d: Record<string, unknown> | null): string {
  if (!d) return "";
  return Object.entries(d)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(
      ([k, v]) =>
        `${k}: ${typeof v === "string" ? v : Array.isArray(v) ? v.join(", ") : JSON.stringify(v)}`,
    )
    .join(" · ");
}

/** Who did what: every action of users, tokens, boxes and agentbox itself. */
function AuditLog() {
  const projects = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const actors = useQuery({ queryKey: ["audit-actors"], queryFn: api.auditActors });
  const [target, setTarget] = useState("");
  const [actor, setActor] = useState("");
  const [action, setAction] = useState("");
  const PAGE = 50;
  const q = useInfiniteQuery({
    queryKey: ["audit", target, actor, action],
    queryFn: ({ pageParam }) =>
      api.audit({ limit: PAGE, before: pageParam, target, actor, action: action.trim() }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => (last.length < PAGE ? undefined : last[last.length - 1]?.id),
  });
  const events = q.data?.pages.flat() ?? [];
  return (
    <section className="card">
      <div className="inline" style={{ gap: 10, flexWrap: "wrap" }}>
        <select
          className="input"
          aria-label="Project"
          style={{ flex: "1 1 160px" }}
          value={target}
          onChange={(e) => setTarget(e.target.value)}
        >
          <option value="">All projects and settings</option>
          {projects.data?.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <select
          className="input"
          aria-label="Who"
          style={{ flex: "1 1 140px" }}
          value={actor}
          onChange={(e) => setActor(e.target.value)}
        >
          <option value="">Everyone</option>
          {actors.data?.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
        <input
          className="input mono"
          aria-label="Action"
          placeholder="action, e.g. box or question"
          style={{ flex: "1 1 180px" }}
          value={action}
          onChange={(e) => setAction(e.target.value)}
        />
      </div>
      <ErrorAlert error={q.error} />
      {q.isPending && <Spinner />}
      {q.data && events.length === 0 && <p className="muted">Nothing found.</p>}
      <div className="audit-list">
        {events.map((e) => (
          <div key={e.id} className="audit-row">
            <span className="mono small audit-action">
              {e.action} {e.target && <span className="muted">{e.target}</span>}
            </span>
            <span className="small audit-who">
              <strong>{e.actor.name}</strong>{" "}
              <span className="muted">
                {e.actor.kind === "token" ? "token" : ""} via {VIA[e.actor.via]}
              </span>
            </span>
            <span className="small muted audit-at" title={new Date(e.at).toLocaleString()}>
              {ago(e.at)}
            </span>
            {e.detail && <span className="small muted audit-detail">{detailText(e.detail)}</span>}
          </div>
        ))}
      </div>
      {q.hasNextPage && (
        <div className="actions">
          <button
            type="button"
            className="btn"
            disabled={q.isFetchingNextPage}
            onClick={() => void q.fetchNextPage()}
          >
            {q.isFetchingNextPage && <Spinner />} Older
          </button>
        </div>
      )}
    </section>
  );
}
