import {
  AGENT_IDS,
  AGENT_PLUGIN_KINDS,
  AGENTS,
  type AgentId,
  type AgentPlugin,
  type AgentPluginSource,
  type AgentPluginSourceKind,
  type PluginSettings,
  type PluginStatus,
  pluginKey,
  type SourcePlugin,
} from "@agentbox/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api.ts";
import { ErrorAlert, Field, Sheet, Spinner, Switch, useToast } from "../components.tsx";

const KIND_LABEL: Record<AgentPluginSourceKind, string> = {
  marketplace: "Claude Code marketplace",
  "codex-marketplace": "Codex marketplace",
  git: "Git (extensions)",
  npm: "npm",
};

const KIND_HINT: Record<AgentPluginSourceKind, string> = {
  marketplace:
    "owner/repo on GitHub, a git URL, or the URL of a marketplace.json. Claude Code and Qwen install from it.",
  "codex-marketplace": "owner/repo on GitHub or a git URL. Codex installs from it.",
  git: "A URL prefix, e.g. https://github.com/acme/: extensions under it are allowed (Gemini, Qwen, Cline).",
  npm: "A package or a pattern: @acme/*, opencode-*, or * for any package (opencode, Cline).",
};

function StatusPill({ s }: { s: PluginStatus | null }) {
  if (!s) return <span className="pill pill-stopped">when the box runs</span>;
  const cls =
    s.state === "installed"
      ? "pill-running"
      : s.state === "failed"
        ? "pill-bad"
        : s.state === "waiting"
          ? "pill-warn"
          : "pill-accent";
  return (
    <span className={`pill ${cls}`} title={s.error ?? undefined}>
      {s.state}
    </span>
  );
}

function pluginLabel(p: AgentPlugin) {
  const name = p.plugin.replace(/^https?:\/\/[^/]+\//, "");
  return `${name}${p.version ? ` @ ${p.version}` : ""}`;
}

// ---------------------------------------------------------------- sources

function SourceSheet({
  source,
  taken,
  onSave,
  onClose,
}: {
  source: AgentPluginSource | null;
  taken: string[];
  onSave: (s: AgentPluginSource) => Promise<void>;
  onClose: () => void;
}) {
  const [s, setS] = useState<AgentPluginSource>(
    source ?? {
      id: "",
      kind: "marketplace",
      url: "",
      marketplace: null,
      ref: null,
      description: "",
    },
  );
  const [found, setFound] = useState<SourcePlugin[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const isMarket = s.kind === "marketplace" || s.kind === "codex-marketplace";
  const idOk = /^[a-z0-9][a-z0-9-]{0,39}$/.test(s.id) && (source || !taken.includes(s.id));
  return (
    <Sheet
      title={source ? source.id : "New plugin source"}
      onClose={onClose}
      footer={
        <button
          type="button"
          className="btn btn-p"
          disabled={!idOk || !s.url.trim() || busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await onSave(s);
              onClose();
            } catch (e) {
              setError(e);
            } finally {
              setBusy(false);
            }
          }}
        >
          Save
        </button>
      }
    >
      <div className="stack" style={{ gap: 16 }}>
        <fieldset className="tabs" style={{ flexWrap: "wrap" }}>
          <legend className="sr-only">Kind</legend>
          {(Object.keys(KIND_LABEL) as AgentPluginSourceKind[]).map((k) => (
            <button
              key={k}
              type="button"
              className="tab"
              aria-pressed={s.kind === k}
              onClick={() => setS({ ...s, kind: k })}
            >
              {KIND_LABEL[k]}
            </button>
          ))}
        </fieldset>
        <Field label="Name" hint="Short, lower case; plugins refer to their source by it.">
          {(id) => (
            <input
              id={id}
              className="input mono"
              value={s.id}
              disabled={Boolean(source)}
              placeholder="acme"
              onChange={(e) => setS({ ...s, id: e.target.value.toLowerCase() })}
            />
          )}
        </Field>
        <Field
          label={isMarket ? "Marketplace" : s.kind === "git" ? "URL prefix" : "Packages"}
          hint={KIND_HINT[s.kind]}
        >
          {(id) => (
            <input
              id={id}
              className="input mono"
              value={s.url}
              onChange={(e) => setS({ ...s, url: e.target.value })}
            />
          )}
        </Field>
        {s.kind !== "npm" && (
          <Field label="Pinned ref" hint="Branch, tag or commit to stay on; empty for the latest.">
            {(id) => (
              <input
                id={id}
                className="input mono"
                value={s.ref ?? ""}
                onChange={(e) => setS({ ...s, ref: e.target.value.trim() || null })}
              />
            )}
          </Field>
        )}
        {isMarket && (
          <div className="stack" style={{ gap: 8 }}>
            <div className="inline">
              <input
                className="input mono grow"
                aria-label="Marketplace name"
                placeholder="name in marketplace.json"
                value={s.marketplace ?? ""}
                onChange={(e) => setS({ ...s, marketplace: e.target.value.trim() || null })}
              />
              <button
                type="button"
                className="btn"
                disabled={!s.url.trim() || busy}
                onClick={async () => {
                  setBusy(true);
                  setError(null);
                  try {
                    const r = await api.inspectPluginSource(s);
                    setFound(r.plugins);
                    if (r.marketplace) setS({ ...s, marketplace: r.marketplace });
                  } catch (e) {
                    setError(e);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {busy && <Spinner />} Read
              </button>
            </div>
            {found && (
              <span className="small muted">
                {found.length} plugins: {found.map((p) => p.name).join(", ")}
              </span>
            )}
          </div>
        )}
        <Field label="Note">
          {(id) => (
            <input
              id={id}
              className="input"
              value={s.description}
              onChange={(e) => setS({ ...s, description: e.target.value })}
            />
          )}
        </Field>
        <ErrorAlert error={error} />
      </div>
    </Sheet>
  );
}

// ---------------------------------------------------------------- adding plugins

/** Pick plugins from a source, for one or several agents that can install from it. */
export function AddPluginSheet({
  sources,
  enabled,
  onAdd,
  onClose,
}: {
  sources: AgentPluginSource[];
  enabled?: (a: AgentId) => boolean;
  onAdd: (plugins: AgentPlugin[]) => Promise<void>;
  onClose: () => void;
}) {
  const [sourceId, setSourceId] = useState(sources[0]?.id ?? "");
  const source = sources.find((s) => s.id === sourceId);
  const agents = AGENT_IDS.filter((a) => source && AGENT_PLUGIN_KINDS[a].includes(source.kind));
  const [picked, setPicked] = useState<AgentId[]>([]);
  const [names, setNames] = useState<string[]>([]);
  const [typed, setTyped] = useState("");
  const [version, setVersion] = useState("");
  const [error, setError] = useState<unknown>(null);
  const isMarket = source?.kind === "marketplace" || source?.kind === "codex-marketplace";
  const offered = useQuery({
    queryKey: ["source-plugins", source?.id, source?.url, source?.ref],
    queryFn: () => (source ? api.inspectPluginSource(source) : null),
    enabled: Boolean(isMarket),
    retry: false,
  });
  const chosenAgents = picked.length ? picked : agents.slice(0, 1);
  const plugins = isMarket ? names : typed.trim() ? [typed.trim()] : [];
  return (
    <Sheet
      title="Add plugins"
      onClose={onClose}
      footer={
        <button
          type="button"
          className="btn btn-p"
          disabled={!source || !plugins.length || !chosenAgents.length}
          onClick={async () => {
            if (!source) return;
            setError(null);
            try {
              await onAdd(
                chosenAgents.flatMap((agent) =>
                  plugins.map((plugin) => ({
                    agent,
                    source: source.id,
                    plugin,
                    version: version.trim() || null,
                  })),
                ),
              );
              onClose();
            } catch (e) {
              setError(e);
            }
          }}
        >
          Add {plugins.length > 1 ? `${plugins.length} plugins` : "plugin"}
        </button>
      }
    >
      <div className="stack" style={{ gap: 16 }}>
        {sources.length === 0 && (
          <span className="muted">Allow a plugin source in Settings › Agents first.</span>
        )}
        {sources.length > 0 && (
          <Field label="Source">
            {(id) => (
              <select
                id={id}
                className="input"
                value={sourceId}
                onChange={(e) => {
                  setSourceId(e.target.value);
                  setNames([]);
                  setPicked([]);
                }}
              >
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.id} – {KIND_LABEL[s.kind]}
                  </option>
                ))}
              </select>
            )}
          </Field>
        )}
        {agents.length > 0 && (
          <div className="stack" style={{ gap: 0 }}>
            <span className="label">For</span>
            {agents.map((a) => (
              <div key={a} className="check-row">
                <span className="stack">
                  <strong>{AGENTS[a].name}</strong>
                  {enabled && !enabled(a) && (
                    <span className="small muted">off in this project</span>
                  )}
                </span>
                <Switch
                  label={AGENTS[a].name}
                  checked={chosenAgents.includes(a)}
                  onChange={(on) =>
                    setPicked(on ? [...chosenAgents, a] : chosenAgents.filter((x) => x !== a))
                  }
                />
              </div>
            ))}
          </div>
        )}
        {isMarket && (
          <div className="stack" style={{ gap: 0 }}>
            <span className="label">Plugins</span>
            {offered.isPending && <Spinner />}
            <ErrorAlert error={offered.error} />
            {offered.data?.plugins.map((p) => (
              <label key={p.name} className="repo-pick">
                <input
                  type="checkbox"
                  checked={names.includes(p.name)}
                  onChange={(e) =>
                    setNames(
                      e.target.checked ? [...names, p.name] : names.filter((n) => n !== p.name),
                    )
                  }
                />
                <span className="stack" style={{ gap: 2 }}>
                  <span className="mono small" style={{ color: "var(--ink)" }}>
                    {p.name}
                  </span>
                  {p.description && <span className="small muted">{p.description}</span>}
                </span>
                {p.version && <span className="chip">{p.version}</span>}
              </label>
            ))}
            {offered.isError && (
              <input
                className="input mono"
                aria-label="Plugin name"
                placeholder="plugin name"
                value={names[0] ?? ""}
                onChange={(e) => setNames(e.target.value.trim() ? [e.target.value.trim()] : [])}
              />
            )}
          </div>
        )}
        {source && !isMarket && (
          <Field
            label={source.kind === "npm" ? "Package" : "Repository URL"}
            hint={source.kind === "npm" ? `Allowed: ${source.url}` : `Under ${source.url}`}
          >
            {(id) => (
              <input
                id={id}
                className="input mono"
                value={typed}
                placeholder={
                  source.kind === "npm"
                    ? source.url.replace("*", "plugin")
                    : `${source.url}extension`
                }
                onChange={(e) => setTyped(e.target.value)}
              />
            )}
          </Field>
        )}
        {source && source.kind !== "marketplace" && (
          <Field label="Pinned version" hint="npm version or git ref; empty for the latest.">
            {(id) => (
              <input
                id={id}
                className="input mono"
                value={version}
                onChange={(e) => setVersion(e.target.value)}
              />
            )}
          </Field>
        )}
        <ErrorAlert error={error} />
      </div>
    </Sheet>
  );
}

// ---------------------------------------------------------------- settings › agents

export function AgentPluginSettings() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ["agent-plugins"], queryFn: api.agentPluginSettings });
  const [sheet, setSheet] = useState<AgentPluginSource | "new-source" | "add" | null>(null);
  const v = q.data;
  const save = async (next: PluginSettings) => {
    qc.setQueryData(["agent-plugins"], await api.setAgentPluginSettings(next));
    void qc.invalidateQueries({ queryKey: ["project-agent-plugins"] });
  };
  if (!v) return q.error ? <ErrorAlert error={q.error} /> : <Spinner />;
  return (
    <>
      <section className="card">
        <div className="head">
          <h2 className="h2">Plugin sources</h2>
          <button type="button" className="btn" onClick={() => setSheet("new-source")}>
            Allow a source
          </button>
        </div>
        <span className="small muted">
          Agents get plugins only from these. Plugins run code in the boxes: allow sources you
          trust.
        </span>
        {v.sources.length === 0 && <span className="muted">None allowed yet.</span>}
        {v.sources.map((s) => (
          <div key={s.id} className="check-row" style={{ alignItems: "center" }}>
            <span className="stack grow" style={{ gap: 2 }}>
              <strong>
                {s.id} <span className="chip">{KIND_LABEL[s.kind]}</span>
              </strong>
              <span className="mono small muted wrap-any">
                {s.url}
                {s.ref ? ` @ ${s.ref}` : ""}
              </span>
            </span>
            <button type="button" className="btn" onClick={() => setSheet(s)}>
              Edit
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                if (v.plugins.some((p) => p.source === s.id)) {
                  toast(`Remove the plugins from ${s.id} first`, true);
                  return;
                }
                void save({ ...v, sources: v.sources.filter((x) => x.id !== s.id) }).catch((e) =>
                  toast((e as Error).message, true),
                );
              }}
            >
              Remove
            </button>
          </div>
        ))}
      </section>
      <section className="card">
        <div className="head">
          <h2 className="h2">Plugins</h2>
          <button
            type="button"
            className="btn"
            disabled={!v.sources.length}
            onClick={() => setSheet("add")}
          >
            Add plugins
          </button>
        </div>
        <span className="small muted">
          Every project's agents get these; a project can turn them off or add its own. agentbox
          installs, updates and removes them in the boxes and leaves plugins it didn't install
          alone.
        </span>
        {v.plugins.length === 0 && <span className="muted">No plugins yet.</span>}
        {v.plugins.map((p) => (
          <div key={pluginKey(p)} className="check-row" style={{ alignItems: "center" }}>
            <span className="stack grow" style={{ gap: 2 }}>
              <strong className="mono small wrap-any" style={{ color: "var(--ink)" }}>
                {pluginLabel(p)}
              </strong>
              <span className="small muted">
                {AGENTS[p.agent].name} · from {p.source}
              </span>
            </span>
            <button
              type="button"
              className="btn"
              onClick={() =>
                void save({
                  ...v,
                  plugins: v.plugins.filter((x) => pluginKey(x) !== pluginKey(p)),
                }).catch((e) => toast((e as Error).message, true))
              }
            >
              Remove
            </button>
          </div>
        ))}
      </section>
      {(sheet === "new-source" || (sheet && typeof sheet === "object")) && (
        <SourceSheet
          source={sheet === "new-source" ? null : (sheet as AgentPluginSource)}
          taken={v.sources.map((s) => s.id)}
          onSave={(s) =>
            save({
              ...v,
              sources:
                sheet === "new-source"
                  ? [...v.sources, s]
                  : v.sources.map((x) => (x.id === s.id ? s : x)),
            })
          }
          onClose={() => setSheet(null)}
        />
      )}
      {sheet === "add" && (
        <AddPluginSheet
          sources={v.sources}
          onAdd={(add) => {
            const have = new Set(v.plugins.map(pluginKey));
            return save({
              ...v,
              plugins: [...v.plugins, ...add.filter((p) => !have.has(pluginKey(p)))],
            });
          }}
          onClose={() => setSheet(null)}
        />
      )}
    </>
  );
}

// ---------------------------------------------------------------- project › agents

export function ProjectAgentPlugins({
  project,
  enabled,
}: {
  project: string;
  enabled: (a: AgentId) => boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const info = useQuery({
    queryKey: ["project-agent-plugins", project],
    queryFn: () => api.projectAgentPlugins(project),
    refetchInterval: 10_000,
  });
  const settings = useQuery({ queryKey: ["agent-plugins"], queryFn: api.agentPluginSettings });
  const [adding, setAdding] = useState(false);
  const d = info.data;
  if (!d) return null;
  const save = async (own: typeof d.own) => {
    qc.setQueryData(
      ["project-agent-plugins", project],
      await api.setProjectAgentPlugins(project, own),
    );
  };
  const status = new Map(d.effective.map((p) => [p.key, p.status]));
  return (
    <section className="card">
      <div className="head">
        <h2 className="h2">Agent plugins</h2>
        <button
          type="button"
          className="btn"
          disabled={!settings.data?.sources.length}
          onClick={() => setAdding(true)}
        >
          Add plugins
        </button>
      </div>
      {d.defaults.length === 0 && d.own.add.length === 0 && (
        <span className="muted">No plugins. Defaults are set in Settings › Agents.</span>
      )}
      {d.defaults.map((p) => (
        <div key={p.key} className="check-row" style={{ alignItems: "center" }}>
          <span className="stack grow" style={{ gap: 2 }}>
            <strong className="mono small wrap-any" style={{ color: "var(--ink)" }}>
              {pluginLabel(p)}
            </strong>
            <span className="small muted">
              {AGENTS[p.agent].name} · default{!enabled(p.agent) ? " · agent off" : ""}
            </span>
          </span>
          {!p.off && enabled(p.agent) && <StatusPill s={status.get(p.key) ?? null} />}
          <Switch
            label={`${p.plugin} on`}
            checked={!p.off}
            onChange={(on) =>
              void save({
                ...d.own,
                off: on ? d.own.off.filter((k) => k !== p.key) : [...d.own.off, p.key],
              }).catch((e) => toast((e as Error).message, true))
            }
          />
        </div>
      ))}
      {d.own.add.map((p) => (
        <div key={pluginKey(p)} className="check-row" style={{ alignItems: "center" }}>
          <span className="stack grow" style={{ gap: 2 }}>
            <strong className="mono small wrap-any" style={{ color: "var(--ink)" }}>
              {pluginLabel(p)}
            </strong>
            <span className="small muted">
              {AGENTS[p.agent].name} · this project{!enabled(p.agent) ? " · agent off" : ""}
            </span>
          </span>
          {enabled(p.agent) && <StatusPill s={status.get(pluginKey(p)) ?? null} />}
          <button
            type="button"
            className="btn"
            onClick={() =>
              void save({
                ...d.own,
                add: d.own.add.filter((x) => pluginKey(x) !== pluginKey(p)),
              }).catch((e) => toast((e as Error).message, true))
            }
          >
            Remove
          </button>
        </div>
      ))}
      {[...status.values()].some((s) => s?.state === "failed") && (
        <span className="small" style={{ color: "var(--bad)" }}>
          {[...status.entries()]
            .filter(([, s]) => s?.state === "failed")
            .map(([k, s]) => `${k.split(":").slice(2).join(":")}: ${s?.error}`)
            .join(" · ")}
        </span>
      )}
      {adding && settings.data && (
        <AddPluginSheet
          sources={settings.data.sources}
          enabled={enabled}
          onAdd={(add) => {
            const have = new Set(d.own.add.map(pluginKey));
            return save({
              ...d.own,
              add: [...d.own.add, ...add.filter((p) => !have.has(pluginKey(p)))],
            });
          }}
          onClose={() => setAdding(false)}
        />
      )}
    </section>
  );
}
