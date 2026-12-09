import type {
  AgentDefaults,
  AgentId,
  AgentInfo,
  AgentOverride,
  AgentSettings,
  AgentStart,
  FileEntry,
  Project,
  ProjectAgents,
  SecretDecl,
} from "@agentbox/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { ErrorAlert, Field, Icon, Sheet, Spinner, Switch, useToast } from "../components.tsx";
import { AgentPluginSettings, ProjectAgentPlugins } from "./AgentPlugins.tsx";
import { ModelSelect, modelHint, modelName, useAgentModels } from "./Models.tsx";

const START: Record<AgentStart, string> = {
  root: "/src",
  "each-repo": "each repository",
  both: "/src and each repository",
};

function startLabel(s: AgentSettings) {
  return `starts in ${START[s.start]}${s.resume ? ", resumes" : ""}`;
}

function SettingsFields({
  agent,
  value,
  onChange,
  defaults,
}: {
  agent: AgentId;
  value: AgentSettings;
  onChange: (v: AgentSettings) => void;
  /** In a project: the defaults, shown as hints. */
  defaults?: AgentSettings;
}) {
  const models = useAgentModels(agent);
  const hint = (k: keyof AgentSettings, show: (v: never) => string) =>
    defaults && defaults[k] !== value[k] ? `Default: ${show(defaults[k] as never)}` : undefined;
  return (
    <>
      <div className="check-row">
        <span>
          <strong>On</strong>
          {hint("enabled", (v: boolean) => (v ? "on" : "off")) && (
            <span className="small muted">
              {" "}
              · {hint("enabled", (v: boolean) => (v ? "on" : "off"))}
            </span>
          )}
        </span>
        <Switch
          label="On"
          checked={value.enabled}
          onChange={(enabled) => onChange({ ...value, enabled })}
        />
      </div>
      <Field label="Starts in" hint={hint("start", (v: AgentStart) => START[v])}>
        {(id) => (
          <select
            id={id}
            className="input"
            value={value.start}
            onChange={(e) => onChange({ ...value, start: e.target.value as AgentStart })}
          >
            {(Object.keys(START) as AgentStart[]).map((k) => (
              <option key={k} value={k}>
                {START[k]}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field
        label="Model"
        hint={
          hint("model", (v: string | null) =>
            v ? (modelName(models, v) ?? v) : "the agent's own",
          ) ?? modelHint(models)
        }
      >
        {(id) => (
          <ModelSelect
            id={id}
            agent={agent}
            value={value.model}
            defaultLabel="The agent's own default"
            onChange={(model) => onChange({ ...value, model })}
          />
        )}
      </Field>
      <div className="check-row">
        <span>
          <strong>Resume</strong>
          <span className="small muted"> · continue the named session after a restart</span>
        </span>
        <Switch
          label="Resume"
          checked={value.resume}
          onChange={(resume) => onChange({ ...value, resume })}
        />
      </div>
      <div className="fields">
        <Field label="Name prefix" hint={hint("prefix", (v: string) => v || "none")}>
          {(id) => (
            <input
              id={id}
              className="input mono"
              value={value.prefix}
              placeholder="none"
              onChange={(e) => onChange({ ...value, prefix: e.target.value.toLowerCase() })}
            />
          )}
        </Field>
        <Field label="Name suffix" hint={hint("suffix", (v: string) => v || "none")}>
          {(id) => (
            <input
              id={id}
              className="input mono"
              value={value.suffix}
              placeholder="none"
              onChange={(e) => onChange({ ...value, suffix: e.target.value.toLowerCase() })}
            />
          )}
        </Field>
      </div>
      <span className="small muted">
        Session names:{" "}
        <span className="mono">{`${value.prefix}<project or repository>${value.suffix}`}</span>
      </span>
    </>
  );
}

function LoginPill({ a }: { a: AgentInfo }) {
  const key = a.keys.find((k) => k.set);
  if (a.loggedIn) return <span className="pill pill-running">Logged in</span>;
  if (key) return <span className="pill pill-running">{key.env}</span>;
  return <span className="pill pill-stopped">No login</span>;
}

function KeyRow({ k }: { k: AgentInfo["keys"][number] }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [value, setValue] = useState("");
  const save = useMutation({
    mutationFn: (v: string | null) => api.setAgentKey(k.env, v),
    onSuccess: () => {
      setValue("");
      void qc.invalidateQueries({ queryKey: ["agents"] });
      toast("Saved. Boxes get it after a recreate.");
    },
    onError: (e) => toast(e.message, true),
  });
  return (
    <Field label={k.label} hint={<span className="mono">{k.env}</span>}>
      {(id) => (
        <div className="answer-row">
          <input
            id={id}
            className="input"
            type="password"
            autoComplete="off"
            placeholder={k.set ? "Stored – enter a new one to replace it" : "Not set"}
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          <button
            type="button"
            className="btn"
            disabled={!value || save.isPending}
            onClick={() => save.mutate(value)}
          >
            Save
          </button>
          {k.set && (
            <button type="button" className="btn btn-d" onClick={() => save.mutate(null)}>
              Remove
            </button>
          )}
        </div>
      )}
    </Field>
  );
}

function AgentSheet({
  a,
  value,
  onSave,
  onClose,
}: {
  a: AgentInfo;
  value: AgentSettings;
  onSave: (v: AgentSettings) => Promise<unknown>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState<unknown>(null);
  return (
    <Sheet
      title={a.name}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-p"
            onClick={async () => {
              try {
                await onSave(draft);
                onClose();
              } catch (e) {
                setError(e);
              }
            }}
          >
            Save
          </button>
        </>
      }
    >
      <ErrorAlert error={error} />
      <span className="kicker">{"// defaults for every project"}</span>
      <SettingsFields agent={a.id} value={draft} onChange={setDraft} />
      <span className="kicker" style={{ marginTop: 8 }}>
        {"// login"}
      </span>
      <p className="small muted">
        Log in once in any box's terminal with <code>{a.login}</code>; every box shares the login.
        Or store a key here:
      </p>
      {a.note && <p className="small">{a.note}</p>}
      {a.keys.length === 0 && <p className="small muted">{a.name} has no API key option.</p>}
      {a.keys.map((k) => (
        <KeyRow key={k.env} k={k} />
      ))}
      <p className="small muted">
        Installed into each box's tools volume:{" "}
        <span className="mono">{a.install ?? a.packages.join(", ")}</span>
      </p>
    </Sheet>
  );
}

export function AgentsSettings() {
  const qc = useQueryClient();
  const toast = useToast();
  const info = useQuery({ queryKey: ["agents"], queryFn: api.agents });
  const defaults = useQuery({ queryKey: ["agent-defaults"], queryFn: api.agentDefaults });
  const [open, setOpen] = useState<AgentId | null>(null);
  const save = async (d: AgentDefaults) => {
    qc.setQueryData(["agent-defaults"], await api.setAgentDefaults(d));
    void qc.invalidateQueries({ queryKey: ["agents"] });
    void qc.invalidateQueries({ queryKey: ["project-agents"] });
  };
  if (!info.data || !defaults.data) return <Spinner />;
  const d = defaults.data;
  const current = info.data.find((a) => a.id === open);
  return (
    <div className="grid2">
      <section className="card">
        <h2 className="h2">Agents</h2>
        <span className="small muted">
          Defaults every project inherits. A project can change any of them in its Agents tab.
        </span>
        <div className="agent-list">
          {info.data.map((a) => (
            <div key={a.id} className="agent-row">
              <button type="button" className="agent-main" onClick={() => setOpen(a.id)}>
                <span className="agent-name">{a.name}</span>
                <span className="small muted">
                  {d.agents[a.id].enabled ? startLabel(d.agents[a.id]) : "off"}
                </span>
              </button>
              {d.agents[a.id].enabled && <LoginPill a={a} />}
              <Switch
                label={`${a.name} on`}
                checked={d.agents[a.id].enabled}
                onChange={(enabled) =>
                  void save({
                    ...d,
                    agents: { ...d.agents, [a.id]: { ...d.agents[a.id], enabled } },
                  }).catch((e) => toast((e as Error).message, true))
                }
              />
            </div>
          ))}
        </div>
      </section>
      <div className="col">
        <section className="card">
          <div className="check-row">
            <span className="stack">
              <strong>Browser for agents</strong>
              <span className="small muted">
                Playwright with Chromium as the MCP server <span className="mono">browser</span>, so
                agents can open and click through what they build. Installed on first use.
              </span>
            </span>
            <Switch
              label="Browser for agents"
              checked={d.browser}
              onChange={(browser) =>
                void save({ ...d, browser }).catch((e) => toast((e as Error).message, true))
              }
            />
          </div>
        </section>
        <section className="card">
          <h2 className="h2">What every agent gets</h2>
          <ul className="plain-list small">
            <li>
              The MCP server <span className="mono">agentbox</span>:{" "}
              <span className="mono">ask_user</span>, helpers, logs, restarts and leases.
            </li>
            <li>The MCP servers of the project's helpers.</li>
            <li>
              An agentbox block in its instructions file (<span className="mono">CLAUDE.md</span>,{" "}
              <span className="mono">AGENTS.md</span>, <span className="mono">GEMINI.md</span>, …):
              the box, then your instructions, then the project's.
            </li>
          </ul>
        </section>
        <AgentPluginSettings />
      </div>
      {current && (
        <AgentSheet
          a={current}
          value={d.agents[current.id]}
          onSave={(v) => save({ ...d, agents: { ...d.agents, [current.id]: v } })}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- project › agents

function diff(v: AgentSettings, d: AgentSettings): AgentOverride {
  const out: AgentOverride = {};
  for (const k of Object.keys(v) as (keyof AgentSettings)[]) {
    if (v[k] !== d[k]) (out as Record<string, unknown>)[k] = v[k];
  }
  return out;
}

export function ProjectAgentsTab({ p }: { p: Project }) {
  const qc = useQueryClient();
  const toast = useToast();
  const view = useQuery({
    queryKey: ["project-agents", p.id],
    queryFn: () => api.projectAgents(p.id),
  });
  const info = useQuery({ queryKey: ["agents"], queryFn: api.agents });
  const [open, setOpen] = useState<AgentId | null>(null);
  const put = async (agents: ProjectAgents["agents"], browser: boolean | null) => {
    const overrides = Object.fromEntries(
      agents.filter((a) => Object.keys(a.override).length).map((a) => [a.id, a.override]),
    );
    qc.setQueryData(
      ["project-agents", p.id],
      await api.setProjectAgents(p.id, { agents: overrides, browser }),
    );
    void qc.invalidateQueries({ queryKey: ["sessions"] });
  };
  if (!view.data) return <Spinner />;
  const v = view.data;
  const setAgent = (id: AgentId, settings: AgentSettings) =>
    put(
      v.agents.map((a) => (a.id === id ? { ...a, override: diff(settings, a.defaults) } : a)),
      v.browser.override,
    );
  const current = v.agents.find((a) => a.id === open);
  return (
    <div className="grid2">
      <section className="card">
        <h2 className="h2">Agents</h2>
        <span className="small muted">
          Changes against Settings › Agents. Running boxes get them at once.
        </span>
        <div className="agent-list">
          {v.agents.map((a) => {
            const changed = Object.keys(a.override).length > 0;
            const login = info.data?.find((x) => x.id === a.id);
            return (
              <div key={a.id} className="agent-row">
                <button type="button" className="agent-main" onClick={() => setOpen(a.id)}>
                  <span className="agent-name">
                    {a.name}
                    {changed && <span className="pill pill-accent">Changed</span>}
                  </span>
                  <span className="small muted">
                    {a.effective.enabled ? startLabel(a.effective) : "off"}
                  </span>
                  {a.sessions.length > 0 && (
                    <span className="chips">
                      {a.sessions.map((s) => (
                        <span key={s.name} className="chip mono">
                          {s.name}
                        </span>
                      ))}
                    </span>
                  )}
                </button>
                {login && a.effective.enabled && <LoginPill a={login} />}
                <Switch
                  label={`${a.name} on`}
                  checked={a.effective.enabled}
                  onChange={(enabled) =>
                    void setAgent(a.id, { ...a.effective, enabled }).catch((e) =>
                      toast((e as Error).message, true),
                    )
                  }
                />
              </div>
            );
          })}
        </div>
      </section>
      <section className="card">
        <h2 className="h2">Browser for agents</h2>
        <fieldset className="tabs">
          <legend className="sr-only">Browser</legend>
          {(
            [
              [null, `Default (${v.browser.default ? "on" : "off"})`],
              [true, "On"],
              [false, "Off"],
            ] as const
          ).map(([val, label]) => (
            <button
              key={String(val)}
              type="button"
              className="tab"
              aria-pressed={v.browser.override === val}
              onClick={() =>
                void put(v.agents, val).catch((e) => toast((e as Error).message, true))
              }
            >
              {label}
            </button>
          ))}
        </fieldset>
        <span className="small muted">
          The MCP server <span className="mono">browser</span>. With the desktop on, it opens
          visibly there.
        </span>
      </section>
      <ProjectAgentPlugins
        project={p.id}
        enabled={(a) => Boolean(v.agents.find((x) => x.id === a)?.effective.enabled)}
      />
      {current && (
        <ProjectAgentSheet
          a={current}
          onSave={(s) => setAgent(current.id, s)}
          onReset={() =>
            put(
              v.agents.map((x) => (x.id === current.id ? { ...x, override: {} } : x)),
              v.browser.override,
            )
          }
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  );
}

function ProjectAgentSheet({
  a,
  onSave,
  onReset,
  onClose,
}: {
  a: ProjectAgents["agents"][number];
  onSave: (s: AgentSettings) => Promise<unknown>;
  onReset: () => Promise<unknown>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(a.effective);
  const [error, setError] = useState<unknown>(null);
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      onClose();
    } catch (e) {
      setError(e);
    }
  };
  return (
    <Sheet
      title={a.name}
      onClose={onClose}
      footer={
        <>
          {Object.keys(a.override).length > 0 && (
            <button type="button" className="btn" onClick={() => void run(onReset)}>
              Reset to defaults
            </button>
          )}
          <button type="button" className="btn btn-p" onClick={() => void run(() => onSave(draft))}>
            Save
          </button>
        </>
      }
    >
      <ErrorAlert error={error} />
      <SettingsFields agent={a.id} value={draft} onChange={setDraft} defaults={a.defaults} />
    </Sheet>
  );
}

// ---------------------------------------------------------------- instructions and files

function FilesEditor({
  files,
  onChange,
  secrets,
}: {
  files: FileEntry[];
  onChange: (f: FileEntry[]) => void;
  /** Project secrets a file can hold; global files can't use any. */
  secrets?: SecretDecl[];
}) {
  const set = (i: number, f: FileEntry) => onChange(files.map((x, j) => (j === i ? f : x)));
  return (
    <div className="col" style={{ gap: 10 }}>
      {files.length === 0 && <p className="small muted">No files.</p>}
      {files.map((f, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: rows are edited in place
        <div key={i} className="file-item">
          <div className="answer-row">
            <input
              className="input mono"
              aria-label="Path"
              value={f.path}
              placeholder="/home/dev/.npmrc"
              onChange={(e) => set(i, { ...f, path: e.target.value })}
            />
            {secrets && (
              <select
                className="input"
                aria-label="Content from"
                style={{ maxWidth: 170 }}
                value={f.secret ? `secret:${f.secret}` : "text"}
                onChange={(e) =>
                  set(
                    i,
                    e.target.value === "text"
                      ? { path: f.path, content: "" }
                      : { path: f.path, secret: e.target.value.slice(7) },
                  )
                }
              >
                <option value="text">Text</option>
                {secrets.map((s) => (
                  <option key={s.name} value={`secret:${s.name}`}>
                    Secret {s.name}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              className="icon-btn"
              aria-label={`Remove ${f.path || "file"}`}
              onClick={() => onChange(files.filter((_, j) => j !== i))}
            >
              <Icon name="trash" size={16} />
            </button>
          </div>
          {f.secret === undefined && (
            <textarea
              className="area mono"
              rows={3}
              aria-label={`Content of ${f.path || "file"}`}
              spellCheck={false}
              value={f.content ?? ""}
              onChange={(e) => set(i, { path: f.path, content: e.target.value })}
            />
          )}
        </div>
      ))}
      <div>
        <button
          type="button"
          className="btn"
          onClick={() => onChange([...files, { path: "/home/dev/", content: "" }])}
        >
          <Icon name="plus" size={16} /> Add file
        </button>
      </div>
    </div>
  );
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function InstructionsSettingsTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ["instructions"], queryFn: api.instructions });
  const [text, setText] = useState("");
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    if (q.data) {
      setText(q.data.instructions);
      setFiles(q.data.files);
    }
  }, [q.data]);
  if (!q.data) return <Spinner />;
  const dirty = text !== q.data.instructions || !sameJson(files, q.data.files);
  return (
    <div className="grid2">
      <section className="card">
        <h2 className="h2">Instructions</h2>
        <span className="small muted">
          For every agent in every box, after agentbox's own block and before the project's.
        </span>
        <textarea
          className="area"
          rows={12}
          aria-label="Instructions"
          placeholder="Write commit messages in English. Run the tests before you push."
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </section>
      <section className="card">
        <h2 className="h2">Files</h2>
        <span className="small muted">Placed into every box on each start and on change.</span>
        <FilesEditor files={files} onChange={setFiles} />
      </section>
      <div className="actions" style={{ gridColumn: "1 / -1" }}>
        <ErrorAlert error={error} />
        <button
          type="button"
          className="btn btn-p"
          disabled={!dirty}
          onClick={async () => {
            setError(null);
            try {
              qc.setQueryData(
                ["instructions"],
                await api.setInstructions({ instructions: text, files }),
              );
              toast("Saved. Running boxes have it now.");
            } catch (e) {
              setError(e);
            }
          }}
        >
          Save
        </button>
      </div>
    </div>
  );
}

function SecretRow({
  p,
  s,
  onRemove,
}: {
  p: Project;
  s: Project["secrets"][number];
  onRemove: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [value, setValue] = useState("");
  const save = useMutation({
    mutationFn: (v: string | null) => api.setSecretValue(p.id, s.name, v),
    onSuccess: (x) => {
      setValue("");
      qc.setQueryData(["project", p.id], x);
      toast(s.env ? "Saved. The box gets it after a recreate." : "Saved.");
    },
    onError: (e) => toast(e.message, true),
  });
  return (
    <div className="file-item">
      <div className="head" style={{ gap: 8 }}>
        <span className="stack">
          <span>
            <span className="mono">{s.name}</span>
            {s.env && <span className="mono small muted"> → ${s.env}</span>}
          </span>
          {s.description && <span className="small muted">{s.description}</span>}
        </span>
        <span className="actions" style={{ gap: 6 }}>
          <span className={`pill ${s.set ? "pill-running" : "pill-warn"}`}>
            {s.set ? "Set" : "No value"}
          </span>
          <button
            type="button"
            className="icon-btn"
            aria-label={`Remove ${s.name}`}
            onClick={onRemove}
          >
            <Icon name="trash" size={16} />
          </button>
        </span>
      </div>
      <div className="answer-row">
        <input
          className="input"
          type="password"
          autoComplete="off"
          aria-label={`Value of ${s.name}`}
          placeholder={s.set ? "Stored – enter a new value to replace it" : "Value"}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        <button type="button" className="btn" disabled={!value} onClick={() => save.mutate(value)}>
          Save
        </button>
        {s.set && (
          <button type="button" className="btn" onClick={() => save.mutate(null)}>
            Clear
          </button>
        )}
      </div>
    </div>
  );
}

function SecretsCard({ p }: { p: Project }) {
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState<SecretDecl>({ name: "", description: "", env: null });
  const [error, setError] = useState<unknown>(null);
  const decls = p.secrets.map(({ set: _s, ...d }) => d);
  const put = async (list: SecretDecl[]) => {
    setError(null);
    try {
      qc.setQueryData(["project", p.id], await api.setSecrets(p.id, list));
      return true;
    } catch (e) {
      setError(e);
      return false;
    }
  };
  return (
    <section className="card">
      <div className="head">
        <h2 className="h2">Secrets</h2>
        <button type="button" className="link" onClick={() => setAdding(true)}>
          Add secret
        </button>
      </div>
      <span className="small muted">
        Stored encrypted, never shown again. As an environment variable in the box, or as a file
        (mode 600).
      </span>
      <ErrorAlert error={error} />
      {p.secrets.length === 0 && <p className="small muted">No secrets.</p>}
      {p.secrets.map((s) => (
        <SecretRow
          key={s.name}
          p={p}
          s={s}
          onRemove={() => void put(decls.filter((d) => d.name !== s.name))}
        />
      ))}
      {adding && (
        <Sheet
          title="Add secret"
          onClose={() => setAdding(false)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setAdding(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-p"
                disabled={!draft.name}
                onClick={async () => {
                  if (await put([...decls, draft])) {
                    setAdding(false);
                    setDraft({ name: "", description: "", env: null });
                  }
                }}
              >
                Add
              </button>
            </>
          }
        >
          <ErrorAlert error={error} />
          <Field label="Name" hint="Lower-case letters, digits and dashes.">
            {(id) => (
              <input
                id={id}
                className="input mono"
                value={draft.name}
                placeholder="tile-api-key"
                onChange={(e) => setDraft({ ...draft, name: e.target.value.toLowerCase() })}
              />
            )}
          </Field>
          <Field label="Description">
            {(id) => (
              <input
                id={id}
                className="input"
                value={draft.description}
                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
              />
            )}
          </Field>
          <Field label="Environment variable" hint="Optional, e.g. TILE_API_KEY.">
            {(id) => (
              <input
                id={id}
                className="input mono"
                value={draft.env ?? ""}
                onChange={(e) => setDraft({ ...draft, env: e.target.value.toUpperCase() || null })}
              />
            )}
          </Field>
        </Sheet>
      )}
    </section>
  );
}

export function ProjectInstructionsTab({ p }: { p: Project }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [text, setText] = useState(p.instructions);
  const [files, setFiles] = useState<FileEntry[]>(p.files);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    setText(p.instructions);
    setFiles(p.files);
  }, [p.instructions, p.files]);
  const dirty = text !== p.instructions || !sameJson(files, p.files);
  return (
    <div className="grid2">
      <div className="col">
        <section className="card">
          <h2 className="h2">Project instructions</h2>
          <span className="small muted">
            Last in every agent's instructions; they win over the global ones.
          </span>
          <textarea
            className="area"
            rows={10}
            aria-label="Project instructions"
            placeholder="Tiles are cached in Redis; never flush it in tests."
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </section>
        <section className="card">
          <h2 className="h2">Files</h2>
          <span className="small muted">Placed into the box on each start and on change.</span>
          <FilesEditor files={files} onChange={setFiles} secrets={p.secrets} />
        </section>
        <div className="actions">
          <ErrorAlert error={error} />
          <button
            type="button"
            className="btn btn-p"
            disabled={!dirty}
            onClick={async () => {
              setError(null);
              try {
                qc.setQueryData(
                  ["project", p.id],
                  await api.patchProject(p.id, { instructions: text, files }),
                );
                toast("Saved. The running box has it now.");
              } catch (e) {
                setError(e);
              }
            }}
          >
            Save
          </button>
        </div>
      </div>
      <SecretsCard p={p} />
    </div>
  );
}
