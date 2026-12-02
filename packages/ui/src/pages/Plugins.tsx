import {
  formatMemoryLabel,
  type HelperPlugin,
  type PluginInfo,
  parseHelperPlugin,
  stringifyHelperPlugin,
} from "@agentbox/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { api } from "../api.ts";
import { ErrorAlert, Field, Sheet, Spinner, useToast } from "../components.tsx";

const SOURCE_LABEL: Record<PluginInfo["source"], string> = {
  builtin: "builtin",
  yours: "yours",
  override: "your copy",
};

function parsed(p: PluginInfo): HelperPlugin | null {
  try {
    return parseHelperPlugin(p.yaml);
  } catch {
    return null;
  }
}

export function PluginsSettings({ selected }: { selected: string | undefined }) {
  const navigate = useNavigate();
  const plugins = useQuery({ queryKey: ["plugins"], queryFn: api.plugins });
  const [editing, setEditing] = useState<PluginInfo | "new" | null>(null);
  const select = (name: string) =>
    navigate({ to: "/settings", search: { tab: "plugins", plugin: name }, replace: true });
  if (plugins.isPending) return <Spinner />;
  if (plugins.isError) return <ErrorAlert error={plugins.error} />;
  const sel = plugins.data.find((p) => p.name === selected) ?? plugins.data[0];
  return (
    <div className="split">
      <div className="aside plugin-list" style={{ flexBasis: 300 }}>
        <button type="button" className="btn btn-p" onClick={() => setEditing("new")}>
          New plugin
        </button>
        {plugins.data.map((p) => (
          <button
            key={p.name}
            type="button"
            className="opt"
            aria-pressed={p.name === sel?.name}
            onClick={() => select(p.name)}
          >
            <span className="opt-title">
              {p.name} <span className="chip">{SOURCE_LABEL[p.source]}</span>
            </span>
            <span className="small muted">{p.description}</span>
            {!p.available && (
              <span className="small" style={{ color: "var(--warn-ink)" }}>
                {p.unavailableReason}
              </span>
            )}
          </button>
        ))}
      </div>
      {sel && <PluginDetails p={sel} onEdit={() => setEditing(sel)} />}
      {editing && (
        <PluginSheet
          plugin={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(name) => {
            setEditing(null);
            select(name);
          }}
        />
      )}
    </div>
  );
}

function PluginDetails({ p, onEdit }: { p: PluginInfo; onEdit: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const def = parsed(p);
  const caps = def?.capabilities;
  const flags = [
    p.shareable ? "Can be shared" : "One project only",
    p.agentControl ? "Agents may read logs and restart" : "Agents can't control it",
    ...p.requires.map((r) => `Needs ${r.toUpperCase()}`),
  ];
  const cmd = def?.service.command;
  return (
    <section className="grow card first-m">
      <div className="head" style={{ alignItems: "flex-start" }}>
        <div className="stack">
          <h2 className="h2" style={{ fontSize: 18 }}>
            {p.name}
          </h2>
          <p className="muted" style={{ margin: 0 }}>
            {p.description}
          </p>
          <span className="mono muted small">
            {p.source === "builtin" ? "ships with agentbox" : `revision ${p.revision}`}
          </span>
        </div>
        <div className="actions">
          {p.source !== "builtin" && (
            <button
              type="button"
              className="btn"
              onClick={async () => {
                try {
                  await api.deletePlugin(p.name);
                  await qc.invalidateQueries({ queryKey: ["plugins"] });
                  toast(
                    p.source === "override"
                      ? "Back to the builtin plugin"
                      : `Plugin ${p.name} removed`,
                  );
                } catch (e) {
                  toast((e as Error).message, true);
                }
              }}
            >
              {p.source === "override" ? "Use builtin" : "Remove"}
            </button>
          )}
          <button type="button" className="btn" onClick={onEdit}>
            {p.source === "builtin" ? "Customise" : "Edit"}
          </button>
        </div>
      </div>
      <div className="chips">
        {flags.map((f) => (
          <span key={f} className="pill pill-stopped">
            {f}
          </span>
        ))}
        {!p.available && <span className="pill pill-warn">{p.unavailableReason}</span>}
      </div>
      <div className="grid2" style={{ gap: 20 }}>
        <div className="stack" style={{ gap: 8 }}>
          <h3 className="label">Container</h3>
          <div className="kv">
            <span className="muted">Image</span>
            <span className="mono small wrap-any">{p.image}</span>
            {cmd && (
              <>
                <span className="muted">Command</span>
                <span className="mono small wrap-any">
                  {Array.isArray(cmd) ? cmd.join(" ") : cmd}
                </span>
              </>
            )}
            <span className="muted">Devices</span>
            <span className="mono small">{def?.service.devices.join(", ") || "none"}</span>
            <span className="muted">Volumes</span>
            <span className="mono small wrap-any">
              {Object.entries(def?.volumes ?? {})
                .map(([k, v]) => `${k}: ${v}`)
                .join(", ") || "none"}
            </span>
            <span className="muted">Defaults</span>
            <span className="mono small">
              cpus {p.defaults.cpus} · memory {formatMemoryLabel(p.defaults.memoryGb)}
            </span>
          </div>
        </div>
        <div className="stack" style={{ gap: 8 }}>
          <h3 className="label">Agents get</h3>
          <div className="kv">
            {caps && Object.keys(caps.env).length > 0 && (
              <>
                <span className="muted">Variables</span>
                <span className="mono small wrap-any">{Object.keys(caps.env).join(", ")}</span>
              </>
            )}
            {caps?.mcp && (
              <>
                <span className="muted">MCP server</span>
                <span className="mono small">{caps.mcp.name}</span>
              </>
            )}
            {caps?.adb && (
              <>
                <span className="muted">adb</span>
                <span className="mono small">port {caps.adb}</span>
              </>
            )}
            {caps && caps.box_packages.length > 0 && (
              <>
                <span className="muted">Packages</span>
                <span className="mono small">{caps.box_packages.join(", ")}</span>
              </>
            )}
            <span className="muted">Secrets</span>
            <span className="mono small">
              {Object.keys(def?.secrets ?? {}).join(", ") || "none"}
            </span>
          </div>
        </div>
      </div>
      <div className="stack" style={{ gap: 8 }}>
        <h3 className="label">What agents are told</h3>
        <p style={{ margin: 0, fontSize: 13 }}>
          {def?.agent_info || <span className="muted">Nothing.</span>}
        </p>
      </div>
      <div className="stack" style={{ gap: 4 }}>
        <h3 className="label">Used by</h3>
        <span className="small">
          {p.usedBy.length ? p.usedBy.join(", ") : <span className="muted">No project yet.</span>}
        </span>
      </div>
    </section>
  );
}

const NEW_PLUGIN = `name: my-helper
description: What it is for
shareable: false
defaults: { cpus: 1, memory: 1g }
service:
  image: nginx:alpine
volumes: {}
capabilities:
  env: {}
  agent_control: true
agent_info: My helper at {host}:80.
`;

function PluginSheet({
  plugin,
  onClose,
  onSaved,
}: {
  plugin: PluginInfo | null;
  onClose: () => void;
  onSaved: (name: string) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [mode, setMode] = useState<"form" | "yaml">(plugin ? "form" : "yaml");
  const [yaml, setYaml] = useState(plugin?.yaml ?? NEW_PLUGIN);
  const [image, setImage] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  let def: HelperPlugin | null = null;
  let parseError: string | null = null;
  try {
    def = parseHelperPlugin(yaml);
  } catch (e) {
    parseError = (e as Error).message;
  }
  const update = (fn: (d: HelperPlugin) => void) => {
    if (!def) return;
    const copy = structuredClone(def);
    fn(copy);
    setYaml(stringifyHelperPlugin(copy));
  };

  async function fromImage() {
    setBusy(true);
    setError(null);
    try {
      setYaml((await api.pluginFromImage(image.trim())).yaml);
      setMode("form");
    } catch (e) {
      setError(e);
    }
    setBusy(false);
  }

  async function save() {
    if (!def) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await api.savePlugin(plugin?.name ?? def.name, yaml);
      await qc.invalidateQueries({ queryKey: ["plugins"] });
      toast(
        plugin
          ? "Plugin saved. Running helpers pick it up when they are recreated."
          : `Plugin ${saved.name} saved`,
      );
      onSaved(saved.name);
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  }

  return (
    <Sheet
      title={plugin ? `Plugin ${plugin.name}` : "New plugin"}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-p" disabled={busy || !def} onClick={save}>
            Save
          </button>
        </>
      }
    >
      {plugin?.source === "builtin" && (
        <div className="alert alert-info">
          Saving creates your own copy, which then wins over the builtin one.
        </div>
      )}
      {!plugin && (
        <div className="stack">
          <span className="label">From image</span>
          <div className="copy-row" style={{ background: "none", padding: 0 }}>
            <input
              className="input mono"
              aria-label="Image"
              placeholder="e.g. mongo:8"
              value={image}
              onChange={(e) => setImage(e.target.value)}
            />
            <button
              type="button"
              className="btn"
              disabled={busy || !image.trim()}
              onClick={fromImage}
            >
              {busy ? <Spinner /> : null}
              Read image
            </button>
          </div>
          <span className="small muted">Pulls the image and fills in its ports and volumes.</span>
        </div>
      )}
      <ErrorAlert error={error} />
      <fieldset className="tabs">
        <legend className="sr-only">Editor</legend>
        <button
          type="button"
          className="tab"
          aria-pressed={mode === "form"}
          disabled={!def}
          onClick={() => setMode("form")}
        >
          Form
        </button>
        <button
          type="button"
          className="tab"
          aria-pressed={mode === "yaml"}
          onClick={() => setMode("yaml")}
        >
          YAML
        </button>
      </fieldset>
      {mode === "form" && def && (
        <>
          <Field label="Name">
            {(id) => (
              <input
                id={id}
                className="input mono"
                value={def.name}
                disabled={Boolean(plugin)}
                onChange={(e) => update((d) => (d.name = e.target.value.toLowerCase()))}
              />
            )}
          </Field>
          <Field label="Description">
            {(id) => (
              <input
                id={id}
                className="input"
                value={def.description}
                onChange={(e) => update((d) => (d.description = e.target.value))}
              />
            )}
          </Field>
          <Field label="Image">
            {(id) => (
              <input
                id={id}
                className="input mono"
                value={def.service.image}
                onChange={(e) => update((d) => (d.service.image = e.target.value))}
              />
            )}
          </Field>
          <Field label="Command" hint="Optional. Runs with /bin/sh -c.">
            {(id) => (
              <input
                id={id}
                className="input mono"
                value={
                  typeof def.service.command === "string"
                    ? def.service.command
                    : (def.service.command ?? []).join(" ")
                }
                onChange={(e) => update((d) => (d.service.command = e.target.value || undefined))}
              />
            )}
          </Field>
          <label className="check">
            <input
              type="checkbox"
              checked={def.shareable}
              onChange={(e) => update((d) => (d.shareable = e.target.checked))}
            />
            <span>Can be shared between projects</span>
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={def.capabilities.agent_control}
              onChange={(e) => update((d) => (d.capabilities.agent_control = e.target.checked))}
            />
            <span>Agents may read its logs and restart it</span>
          </label>
          <Field
            label="What agents are told"
            hint="{host} is the helper's host name, {secret.name} a generated secret."
          >
            {(id) => (
              <textarea
                id={id}
                className="area"
                rows={4}
                value={def.agent_info}
                onChange={(e) => update((d) => (d.agent_info = e.target.value))}
              />
            )}
          </Field>
          <span className="small muted">Volumes, variables, secrets and devices: YAML tab.</span>
        </>
      )}
      {mode === "yaml" && (
        <Field label={`${def?.name ?? "plugin"}.yaml`} error={parseError}>
          {(id) => (
            <textarea
              id={id}
              className="area"
              rows={22}
              spellCheck={false}
              value={yaml}
              onChange={(e) => setYaml(e.target.value)}
            />
          )}
        </Field>
      )}
    </Sheet>
  );
}
