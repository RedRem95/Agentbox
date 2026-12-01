import { formatMemoryLabel } from "@agentbox/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { api } from "../api.ts";
import { ago, ErrorAlert } from "../components.tsx";
import {
  ACCENTS,
  type Accent,
  applyAppearance,
  currentAccent,
  currentTheme,
  type Theme,
} from "../theme.ts";

export function SessionsPage() {
  return (
    <div className="page">
      <h1 className="h1">Sessions</h1>
      <div className="empty">
        <h2 className="h2">No agent sessions yet</h2>
        <p className="muted">
          Every agent session of every project shows up here once boxes run agents – as a chat or as
          its terminal.
        </p>
        <Link to="/projects" className="btn">
          Projects
        </Link>
      </div>
    </div>
  );
}

export function MonitorPage() {
  const meta = useQuery({ queryKey: ["meta"], queryFn: api.meta });
  const host = meta.data?.host;
  return (
    <div className="page">
      <h1 className="h1">Monitor</h1>
      <ErrorAlert error={meta.error} />
      <div className="grid2">
        <section className="card">
          <h2 className="h2">Host</h2>
          {host && (
            <div className="kv">
              <span className="muted">Name</span>
              <span className="mono">{host.name}</span>
              <span className="muted">CPU</span>
              <span>{host.cpus} cores</span>
              <span className="muted">Memory</span>
              <span>{formatMemoryLabel(host.memoryGb)}</span>
              <span className="muted">System</span>
              <span className="mono small">
                {host.platform} / {host.arch}
              </span>
              <span className="muted">KVM</span>
              <span>{host.kvm ? "available – Android emulators can run" : "not available"}</span>
            </div>
          )}
        </section>
        <section className="card">
          <h2 className="h2">Containers</h2>
          <p className="muted">No boxes or helpers are running.</p>
        </section>
      </div>
    </div>
  );
}

function Appearance() {
  const [theme, setTheme] = useState<Theme>(currentTheme());
  const [accent, setAccent] = useState<Accent>(currentAccent());
  const pick = (t: Theme, a: Accent) => {
    setTheme(t);
    setAccent(a);
    applyAppearance(t, a);
  };
  return (
    <section className="card">
      <h2 className="h2">Appearance</h2>
      <span className="label">Theme</span>
      <fieldset className="tabs">
        <legend className="sr-only">Theme</legend>
        {(["dark", "light"] as const).map((t) => (
          <button
            key={t}
            type="button"
            className="tab"
            aria-pressed={theme === t}
            onClick={() => pick(t, accent)}
          >
            {t === "dark" ? "Dark" : "Light"}
          </button>
        ))}
      </fieldset>
      <span className="label">Accent</span>
      <fieldset className="tabs">
        <legend className="sr-only">Accent</legend>
        {ACCENTS.map((a) => (
          <button
            key={a.id}
            type="button"
            className="tab"
            aria-pressed={accent === a.id}
            onClick={() => pick(theme, a.id)}
          >
            {a.label}
          </button>
        ))}
      </fieldset>
      <span className="small muted">Stored in this browser.</span>
    </section>
  );
}

export function SettingsPage() {
  const qc = useQueryClient();
  const auth = useQuery({ queryKey: ["auth"], queryFn: api.authState });
  const meta = useQuery({ queryKey: ["meta"], queryFn: api.meta });
  const audit = useQuery({ queryKey: ["audit"], queryFn: () => api.audit(15) });
  return (
    <div className="page">
      <h1 className="h1">Settings</h1>
      <div className="grid2">
        <Appearance />
        <section className="card">
          <h2 className="h2">Sign-in</h2>
          <div className="kv">
            <span className="muted">Signed in</span>
            <span>{auth.data?.user?.name}</span>
          </div>
          <div className="actions">
            <button
              type="button"
              className="btn"
              onClick={async () => {
                await api.logout();
                qc.clear();
                await qc.invalidateQueries();
              }}
            >
              Sign out
            </button>
          </div>
        </section>
        <section className="card">
          <h2 className="h2">API</h2>
          <p className="small muted">
            Everything the web UI does goes through the REST API, so scripts and other agents can do
            it too.
          </p>
          <div className="kv">
            <span className="muted">Version</span>
            <span className="mono">{meta.data?.version}</span>
            <span className="muted">OpenAPI</span>
            <a href="/openapi.json" className="mono small">
              /openapi.json
            </a>
          </div>
        </section>
        <section className="card">
          <h2 className="h2">Recent activity</h2>
          {audit.data?.length === 0 && <p className="muted">Nothing yet.</p>}
          {audit.data?.map((e) => (
            <div key={e.id} className="row" style={{ padding: "8px 0" }}>
              <span className="mono small" style={{ flex: "1 1 160px" }}>
                {e.action} <span className="muted">{e.target ?? ""}</span>
              </span>
              <span className="small muted">
                {e.actor.name} via {e.actor.via} · {ago(e.at)}
              </span>
            </div>
          ))}
        </section>
      </div>
    </div>
  );
}
