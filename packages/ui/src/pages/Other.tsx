import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { ago, ErrorAlert, useToast } from "../components.tsx";
import {
  ACCENTS,
  type Accent,
  applyAppearance,
  currentAccent,
  currentTheme,
  type Theme,
} from "../theme.ts";
import { PluginsSettings } from "./Plugins.tsx";

export function SessionsPage() {
  return (
    <div className="page">
      <h1 className="h1">Sessions</h1>
      <div className="empty">
        <h2 className="h2">No sessions yet</h2>
        <Link to="/projects" className="btn">
          Projects
        </Link>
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

export type SettingsTab = "general" | "plugins";

function SshKeys() {
  const qc = useQueryClient();
  const toast = useToast();
  const keys = useQuery({ queryKey: ["ssh-keys"], queryFn: api.sshKeys });
  const [text, setText] = useState("");
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    if (keys.data) setText(keys.data.keys);
  }, [keys.data]);
  return (
    <section className="card">
      <h2 className="h2">SSH keys</h2>
      <span className="small muted">
        Public keys that may log in to every box as dev. One per line.
      </span>
      <ErrorAlert error={error} />
      <textarea
        className="area"
        rows={4}
        aria-label="SSH keys"
        spellCheck={false}
        placeholder="ssh-ed25519 AAAA… you@laptop"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <div className="actions">
        <button
          type="button"
          className="btn"
          disabled={!keys.data || text === keys.data.keys}
          onClick={async () => {
            setError(null);
            try {
              qc.setQueryData(["ssh-keys"], await api.setSshKeys(text));
              toast("SSH keys saved. Running boxes use them after a recreate.");
            } catch (e) {
              setError(e);
            }
          }}
        >
          Save
        </button>
      </div>
    </section>
  );
}

export function SettingsPage() {
  const { tab = "general", plugin } = useSearch({ from: "/settings" });
  const navigate = useNavigate();
  return (
    <div className="page">
      <h1 className="h1">Settings</h1>
      <div role="tablist" aria-label="Settings sections" className="ptabs">
        {(
          [
            ["general", "General"],
            ["plugins", "Plugins"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className="ptab"
            onClick={() =>
              navigate({ to: "/settings", search: id === "general" ? {} : { tab: id } })
            }
          >
            {label}
          </button>
        ))}
      </div>
      {tab === "general" && <GeneralSettings />}
      {tab === "plugins" && <PluginsSettings selected={plugin} />}
    </div>
  );
}

function GeneralSettings() {
  const qc = useQueryClient();
  const auth = useQuery({ queryKey: ["auth"], queryFn: api.authState });
  const meta = useQuery({ queryKey: ["meta"], queryFn: api.meta });
  const audit = useQuery({ queryKey: ["audit"], queryFn: () => api.audit(15) });
  return (
    <div className="grid2">
      <Appearance />
      <SshKeys />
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
  );
}
