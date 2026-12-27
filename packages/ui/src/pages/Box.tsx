import {
  type BoxStatus,
  type ContainerInfo,
  formatMemoryLabel,
  type Helper,
  type PluginInfo,
  type Project,
  type SetupStep,
} from "@agentbox/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState } from "react";
import { api } from "../api.ts";
import { ErrorAlert, Field, Icon, Sheet, Spinner, useToast } from "../components.tsx";
import { EditorPicker, OpenInBrowser, OpenInEditor, sshConfig, useEditor } from "./VsCode.tsx";

export function useBox(id: string) {
  return useQuery({
    queryKey: ["box", id],
    queryFn: () => api.box(id),
    refetchInterval: (q) => {
      const s = q.state.data?.state;
      if (s === "starting" || s === "stopping") return 2000;
      // agentboxd still installing (the box itself already runs)
      if (q.state.data?.setup.some((x) => x.state === "running" || x.state === "pending")) {
        return 2000;
      }
      return s === "running" ? 10_000 : 30_000;
    },
  });
}

/** How people reach the machine the box runs on: its runner's host, or this page's. */
export function boxHost(box: BoxStatus | undefined): string {
  return box?.host ?? (typeof location === "undefined" ? "localhost" : location.hostname);
}

function useBoxAction(id: string) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (action: "start" | "stop" | "recreate") => api.boxAction(id, action),
    onSuccess: (status, action) => {
      qc.setQueryData(["box", id], status);
      void qc.invalidateQueries({ queryKey: ["projects"] });
      void qc.invalidateQueries({ queryKey: ["project", id] });
      if (action === "recreate") toast("Box recreated. Sessions resume by name.");
    },
    onError: (e) => toast(e.message, true),
  });
}

/** Start/Stop and Recreate in the project header. */
export function BoxActions({ id, box }: { id: string; box: BoxStatus | undefined }) {
  const act = useBoxAction(id);
  const running = box?.desired === "running";
  return (
    <>
      <button
        type="button"
        className="btn btn-p"
        disabled={act.isPending || !box}
        onClick={() => act.mutate(running ? "stop" : "start")}
      >
        {act.isPending && act.variables !== "recreate" ? <Spinner /> : null}
        {running ? "Stop" : "Start"}
      </button>
      <button
        type="button"
        className="btn"
        disabled={act.isPending || !running}
        onClick={() => act.mutate("recreate")}
      >
        Recreate
      </button>
    </>
  );
}

const STEP_MARK: Record<SetupStep["state"], string> = {
  pending: "Waiting",
  running: "Running",
  done: "Done",
  failed: "Failed",
};

/** Setting the box up, step by step: the current one, and the whole list to open. */
export function SetupBanner({ box }: { box: BoxStatus }) {
  const [logs, setLogs] = useState(false);
  const steps = box.setup;
  const failed = steps.filter((s) => s.state === "failed");
  const current = steps.findIndex((s) => s.state === "running" || s.state === "pending");
  const busy = current >= 0;
  const boxContainer = box.containers.find((c) => c.kind === "box");
  return (
    <div
      role={busy ? "status" : "alert"}
      className={`alert setup ${busy ? "alert-info" : "alert-bad"}`}
    >
      <details>
        <summary>
          {busy && <Spinner />}
          <span className="setup-now">
            {busy ? (
              <>
                Setting up the box: <b>{steps[current]?.label}</b>{" "}
                <span className="setup-count">
                  ({current + 1} of {steps.length})
                </span>
              </>
            ) : (
              <>
                Setting up the box failed: <b>{failed.map((s) => s.label).join(", ")}</b>
              </>
            )}
          </span>
          <span className="setup-toggle">Steps</span>
        </summary>
        <ol className="setup-steps">
          {steps.map((s, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the steps are a fixed list
            <li key={i} className={`setup-step setup-${s.state}`}>
              <span className="setup-mark" role="img" aria-label={STEP_MARK[s.state]}>
                {s.state === "running" ? <Spinner /> : null}
              </span>
              <span>
                {s.label}
                {s.detail && <span className="setup-detail mono">{s.detail}</span>}
              </span>
            </li>
          ))}
        </ol>
        {boxContainer && (
          <button type="button" className="link" onClick={() => setLogs(true)}>
            Box log
          </button>
        )}
      </details>
      {logs && boxContainer && (
        <LogSheet container={boxContainer.name} title="Box log" onClose={() => setLogs(false)} />
      )}
    </div>
  );
}

/** What the box is doing, and saved changes it doesn't use yet. */
export function BoxBanner({ id, box }: { id: string; box: BoxStatus | undefined }) {
  const act = useBoxAction(id);
  if (!box) return null;
  return (
    <>
      {box.state === "error" && box.detail && (
        <div role="alert" className="alert alert-bad">
          {box.detail}
        </div>
      )}
      {box.setup.length > 0 && <SetupBanner box={box} />}
      {box.state === "starting" && box.detail && box.setup.length === 0 && (
        <div className="alert alert-info banner">
          <Spinner /> <span>{box.detail}</span>
        </div>
      )}
      {box.pending.length > 0 && box.state !== "stopped" && (
        <div className="alert alert-info banner">
          <span>
            Saved changes to {box.pending.join(", ")}. The running box uses them after a recreate.
          </span>
          <button
            type="button"
            className="btn"
            disabled={act.isPending}
            onClick={() => act.mutate("recreate")}
          >
            Recreate now
          </button>
        </div>
      )}
    </>
  );
}

const CONTAINER_PILL: Record<ContainerInfo["status"], [string, string]> = {
  missing: ["Not created", "pill-stopped"],
  created: ["Created", "pill-stopped"],
  starting: ["Starting", "pill-accent"],
  running: ["Running", "pill-running"],
  restarting: ["Restarting", "pill-warn"],
  paused: ["Paused", "pill-stopped"],
  exited: ["Stopped", "pill-stopped"],
  dead: ["Dead", "pill-warn"],
};

export function ContainerPill({
  c,
}: {
  c: Pick<ContainerInfo, "status" | "exitCode" | "oomKilled">;
}) {
  let [label, cls] = CONTAINER_PILL[c.status];
  if (c.status === "exited" && c.oomKilled) [label, cls] = ["Out of memory", "pill-warn"];
  else if (c.status === "exited" && c.exitCode) [label, cls] = [`Exit ${c.exitCode}`, "pill-warn"];
  return (
    <span className={`pill ${cls}`}>
      <span className={`dot ${c.status === "running" ? "dot-ok" : ""}`} />
      {label}
    </span>
  );
}

const fmt = (n: number) => (Math.round(n * 10) / 10).toString();
const pct = (a: number, b: number) => `${Math.min(100, b > 0 ? (a / b) * 100 : 0)}%`;

function Meter({
  label,
  text,
  used,
  of,
}: {
  label: string;
  text: string;
  used: number;
  of: number;
}) {
  return (
    <div className="meter">
      <div className="meter-head">
        <span>{label}</span>
        <span className="muted">{text}</span>
      </div>
      <div className="bar" aria-hidden="true">
        <div style={{ width: pct(used, of) }} />
      </div>
    </div>
  );
}

export function StatusCard({ p, box }: { p: Project; box: BoxStatus | undefined }) {
  const c = box?.containers.find((x) => x.kind === "box");
  const helpers = box?.containers.filter((x) => x.kind !== "box") ?? [];
  const live = c && c.status === "running";
  return (
    <section className="card">
      <div className="head">
        <h2 className="h2">Status</h2>
        {box?.runner && box.runner.id !== "local" && (
          <span className="small muted">
            On <strong>{box.runner.name}</strong>
            {box.host ? <span className="mono"> · {box.host}</span> : null}
          </span>
        )}
      </div>
      <div className="status-grid">
        <Meter
          label="CPU"
          text={
            live && c.cpu !== null ? `${fmt(c.cpu)} of ${p.box.cpus} cores` : `${p.box.cpus} cores`
          }
          used={live ? (c.cpu ?? 0) : 0}
          of={p.box.cpus}
        />
        <Meter
          label="Memory"
          text={
            live && c.memoryGb !== null
              ? `${fmt(c.memoryGb)} of ${formatMemoryLabel(p.box.memoryGb)}`
              : formatMemoryLabel(p.box.memoryGb)
          }
          used={live ? (c.memoryGb ?? 0) : 0}
          of={p.box.memoryGb}
        />
        {helpers.length > 0 && (
          <div className="stack status-helpers">
            {helpers.map((h) => (
              <div key={h.name} className="status-helper">
                <span className="stack" style={{ gap: 2, minWidth: 0 }}>
                  <span>
                    {h.helper} <span className="muted small">· {h.plugin}</span>
                  </span>
                  {h.lease && <span className="small accent-text">Leased by {h.lease.holder}</span>}
                </span>
                <ContainerPill c={h} />
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

export function Copyable({ label, value }: { label: string; value: string }) {
  const toast = useToast();
  return (
    <div className="stack" style={{ gap: 4 }}>
      <span className="muted small">{label}</span>
      <div className="copy-row">
        <code className="mono wrap-any">{value}</code>
        <button
          type="button"
          className="icon-btn"
          aria-label={`Copy ${label}`}
          onClick={() => {
            void navigator.clipboard?.writeText(value);
            toast("Copied");
          }}
        >
          <Icon name="copy" size={16} />
        </button>
      </div>
    </div>
  );
}

export function ConnectCard({ p, box }: { p: Project; box: BoxStatus | undefined }) {
  const keys = useQuery({ queryKey: ["ssh-keys"], queryFn: api.sshKeys });
  const meta = useQuery({ queryKey: ["meta"], queryFn: api.meta, staleTime: 5 * 60_000 });
  const [editor, setEditor] = useEditor();
  const host = boxHost(box);
  const port = box?.sshPort;
  const code = p.vscode.remote && box && port;
  return (
    <section className="card">
      <h2 className="h2">Connect</h2>
      <div className="connect-open">
        <Link
          to="/projects/$projectId"
          params={{ projectId: p.id }}
          search={{ tab: "terminal" }}
          className="btn"
        >
          <Icon name="terminal" size={16} /> Terminal
        </Link>
        {p.vscode.browser && meta.data?.vscodeWeb && <OpenInBrowser p={p} box={box} />}
        {code && <OpenInEditor editor={editor} box={box} port={port} />}
      </div>
      {port ? (
        <>
          <Copyable label="SSH" value={`ssh -p ${port} dev@${host}`} />
          <details className="small connect-more">
            <summary className="muted">More ways to connect</summary>
            <div className="stack">
              <Copyable
                label="herdr from your terminal"
                value={`herdr --remote ssh://dev@${host}:${port}`}
              />
              <Copyable label="~/.ssh/config" value={sshConfig(`agentbox-${p.id}`, host, port)} />
              {code && <EditorPicker editor={editor} onChange={setEditor} />}
            </div>
          </details>
        </>
      ) : (
        <p className="small muted">SSH gets a port on the first start.</p>
      )}
      {keys.data && !keys.data.keys.trim() && (
        <p className="small muted">
          No SSH key yet.{" "}
          <Link to="/settings" className="link">
            Add yours in Settings
          </Link>
        </p>
      )}
    </section>
  );
}

// ---- helpers tab

export function HelpersTab({ p, box }: { p: Project; box: BoxStatus | undefined }) {
  const helpers = useQuery({ queryKey: ["helpers", p.id], queryFn: () => api.helpers(p.id) });
  const [editing, setEditing] = useState<Helper | "new" | null>(null);
  const [logs, setLogs] = useState<ContainerInfo | null>(null);
  const byName = new Map(box?.containers.filter((c) => c.helper).map((c) => [c.helper, c]));
  return (
    <section className="card">
      <div className="head">
        <h2 className="h2">Helper containers</h2>
        <button type="button" className="btn btn-p" onClick={() => setEditing("new")}>
          Add helper
        </button>
      </div>
      <span className="small muted">
        Emulators, databases and anything else from a plugin. Shared helpers run once for all
        projects that use them.
      </span>
      <ErrorAlert error={helpers.error} />
      {helpers.data?.length === 0 && <p className="muted">No helpers yet.</p>}
      {helpers.data?.map((h) => {
        const c = byName.get(h.name);
        return (
          <div key={h.name} className="row">
            <span className="stack" style={{ flex: "1 1 260px", gap: 3, minWidth: 0 }}>
              <span style={{ fontWeight: 600 }}>
                {h.name}{" "}
                <span className="muted" style={{ fontWeight: 400 }}>
                  · {h.plugin}
                </span>
              </span>
              <span className="mono muted small wrap-any">
                {h.container} · {fmt(h.cpus)} CPU · {formatMemoryLabel(h.memoryGb)}
              </span>
              {h.shared && (
                <span className="muted small">
                  {h.sharedWith.length
                    ? `Also used by ${h.sharedWith.join(", ")}`
                    : "Only this project so far"}
                  {h.isolation === "own" && " · this project has its own space on it"}
                </span>
              )}
              {h.isolation === "full" && (
                <span className="small" style={{ color: "var(--warn-ink)" }}>
                  Every project using it has full access to all of its data.
                </span>
              )}
              {c?.lease && <span className="small accent-text">Leased by {c.lease.holder}</span>}
            </span>
            <span className={`chip ${h.shared ? "chip-hot" : ""}`}>
              {h.shared ? "Shared" : `Only ${p.name}`}
            </span>
            {c && <ContainerPill c={c} />}
            <span className="row-actions">
              <button type="button" className="link" onClick={() => setEditing(h)}>
                Edit
              </button>
              {c && c.status !== "missing" && (
                <button type="button" className="link" onClick={() => setLogs(c)}>
                  Logs
                </button>
              )}
            </span>
          </div>
        );
      })}
      {editing && (
        <HelperSheet
          p={p}
          helper={editing === "new" ? null : editing}
          taken={(helpers.data ?? []).map((h) => h.name)}
          onClose={() => setEditing(null)}
        />
      )}
      {logs && (
        <LogSheet
          container={logs.name}
          title={`${logs.helper} logs`}
          onClose={() => setLogs(null)}
        />
      )}
    </section>
  );
}

function HelperSheet({
  p,
  helper,
  taken,
  onClose,
}: {
  p: Project;
  helper: Helper | null;
  taken: string[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const plugins = useQuery({ queryKey: ["plugins"], queryFn: api.plugins });
  const [plugin, setPlugin] = useState<string>(helper?.plugin ?? "");
  const [name, setName] = useState(helper?.name ?? "");
  const [shared, setShared] = useState(helper?.shared ?? false);
  const [cpus, setCpus] = useState(helper ? String(helper.cpus) : "");
  const [mem, setMem] = useState(helper ? String(helper.memoryGb) : "");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const chosen = plugins.data?.find((x) => x.name === plugin);

  const pick = (pl: PluginInfo) => {
    setPlugin(pl.name);
    if (
      !name ||
      taken.includes(name) ||
      plugins.data?.some((x) => x.name === name || x.name.startsWith(name))
    ) {
      const base =
        pl.name === "android-emulator"
          ? "phone"
          : pl.name === "postgres"
            ? "db"
            : pl.name.slice(0, 30);
      let n = base;
      for (let i = 2; taken.includes(n); i++) n = `${base}-${i}`;
      setName(n);
    }
    setCpus(String(pl.defaults.cpus));
    setMem(String(pl.defaults.memoryGb));
    if (!pl.shareable) setShared(false);
  };

  const done = async (msg: string) => {
    await qc.invalidateQueries({ queryKey: ["helpers", p.id] });
    await qc.invalidateQueries({ queryKey: ["box", p.id] });
    toast(msg);
    onClose();
  };

  async function save() {
    setBusy(true);
    setError(null);
    try {
      if (helper) {
        await api.patchHelper(p.id, helper.name, { cpus: Number(cpus), memoryGb: Number(mem) });
        await done(`Helper ${helper.name} updated`);
      } else {
        await api.addHelper(p.id, {
          name,
          plugin,
          shared,
          cpus: Number(cpus),
          memoryGb: Number(mem),
        });
        await done(`${plugin} added as ${name}`);
      }
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  }

  async function remove() {
    if (!helper) return;
    setBusy(true);
    try {
      await api.deleteHelper(p.id, helper.name);
      await done(`Helper ${helper.name} removed`);
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  }

  const container = shared ? `agentbox-shared-${name || "…"}` : `agentbox-${p.id}-${name || "…"}`;
  return (
    <Sheet
      title={helper ? `Helper ${helper.name}` : "Add helper"}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-p"
            disabled={busy || !plugin || !name}
            onClick={save}
          >
            {helper ? "Save" : "Add"}
          </button>
        </>
      }
    >
      <ErrorAlert error={error} />
      <div className="stack">
        <span className="label">Plugin</span>
        {helper ? (
          <span>{helper.plugin}</span>
        ) : (
          <div className="opts">
            {plugins.data?.map((pl) => (
              <button
                key={pl.name}
                type="button"
                className="opt"
                aria-pressed={plugin === pl.name}
                disabled={!pl.available}
                onClick={() => pick(pl)}
              >
                <span className="opt-title">{pl.name}</span>
                <span className="small muted">
                  {pl.available ? pl.description : pl.unavailableReason}
                </span>
              </button>
            ))}
            {plugins.isPending && <Spinner />}
          </div>
        )}
      </div>
      <Field label="Name" hint="Also the host name the box uses, e.g. db or phone.">
        {(id) => (
          <input
            id={id}
            className="input mono"
            value={name}
            disabled={Boolean(helper)}
            onChange={(e) => setName(e.target.value.toLowerCase())}
            placeholder="e.g. phone"
          />
        )}
      </Field>
      <div className="stack">
        <span className="label">Who may use it</span>
        <div className="opts opts-2">
          <button
            type="button"
            className="opt"
            aria-pressed={!shared}
            disabled={Boolean(helper)}
            onClick={() => setShared(false)}
          >
            <span className="opt-title">Only {p.name}</span>
            <span className="small muted">Starts and stops with the project</span>
          </button>
          <button
            type="button"
            className="opt"
            aria-pressed={shared}
            disabled={Boolean(helper) || (chosen ? !chosen.shareable : false)}
            onClick={() => setShared(true)}
          >
            <span className="opt-title">Shared</span>
            <span className="small muted">One container for all projects, with leases</span>
          </button>
        </div>
      </div>
      <div className="fields">
        <Field label="CPUs">
          {(id) => (
            <input
              id={id}
              className="input"
              type="number"
              min="0.25"
              step="0.25"
              value={cpus}
              onChange={(e) => setCpus(e.target.value)}
            />
          )}
        </Field>
        <Field label="Memory (GB)">
          {(id) => (
            <input
              id={id}
              className="input"
              type="number"
              min="0.25"
              step="0.25"
              value={mem}
              onChange={(e) => setMem(e.target.value)}
            />
          )}
        </Field>
      </div>
      <div className="stack" style={{ gap: 2 }}>
        <span className="small muted">Container</span>
        <span className="mono">{container}</span>
        {helper?.shared && (
          <span className="small muted">Changes apply to every project that uses it.</span>
        )}
      </div>
      {helper && (
        <button type="button" className="btn btn-d" disabled={busy} onClick={remove}>
          Remove from project
        </button>
      )}
    </Sheet>
  );
}

/** Follows a container's log. */
export function LogView({
  container,
  runner,
  height = 360,
}: {
  container: string;
  /** The runner, when it isn't the project's (shared helpers in the monitor). */
  runner?: string;
  height?: number;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => {
    setText("");
    setError(null);
    const es = new EventSource(api.logStreamUrl(container, 300, runner));
    es.onmessage = (e) => {
      setText((t) => (t + JSON.parse(e.data)).slice(-200_000));
    };
    es.onerror = () => {
      es.close();
      setError("The log stream ended.");
    };
    return () => es.close();
  }, [container, runner]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll down whenever new text arrives
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text]);
  return (
    <>
      <pre ref={ref} className="pre log" style={{ maxHeight: height }}>
        {text || "…"}
      </pre>
      {error && text === "" && <span className="small muted">{error}</span>}
    </>
  );
}

function LogSheet({
  container,
  title,
  onClose,
}: {
  container: string;
  title: string;
  onClose: () => void;
}) {
  return (
    <Sheet title={title} onClose={onClose}>
      <span className="mono small muted">{container}</span>
      <LogView container={container} height={10_000} />
    </Sheet>
  );
}

// ---- terminal tab

export function TerminalTab({ p, box }: { p: Project; box: BoxStatus | undefined }) {
  const [shell, setShell] = useState<"bash" | "herdr">("bash");
  const running = box?.state === "running";
  return (
    <section className="card term-card">
      <div className="head">
        <h2 className="h2">Terminal</h2>
        <fieldset className="tabs">
          <legend className="sr-only">Program</legend>
          {(["bash", "herdr"] as const).map((s) => (
            <button
              key={s}
              type="button"
              className="tab"
              aria-pressed={shell === s}
              onClick={() => setShell(s)}
            >
              {s === "bash" ? "Shell" : "herdr"}
            </button>
          ))}
        </fieldset>
      </div>
      {running ? (
        <Xterm key={shell} url={(c, r) => api.terminalUrl(p.id, shell, c, r)} />
      ) : (
        <div className="empty">
          <span className="muted">
            {box?.state === "starting" ? "The box is starting." : "The box is not running."}
          </span>
        </div>
      )}
      <span className="small muted">
        As user dev in /src. herdr shows the agents' terminals once agents run in the box.
      </span>
    </section>
  );
}

function themeColors() {
  const css = getComputedStyle(document.documentElement);
  const v = (n: string) => css.getPropertyValue(n).trim() || undefined;
  return { background: v("--term-bg"), foreground: v("--term-fg"), cursor: v("--accent") };
}

/**
 * Copy and paste with the usual keys. xterm.js sends Ctrl+V as ^V and Ctrl+C as ^C to the program, so the
 * browser never fires its paste/copy events (which xterm.js itself handles, also on plain HTTP where the
 * async clipboard API is missing). Returning false hands the key back to the browser:
 * Ctrl+V / Ctrl+Shift+V / Shift+Insert paste, Ctrl+Shift+C copies, and Ctrl+C copies while text is
 * selected (without a selection it stays ^C, the interrupt). Cmd on macOS already works this way.
 */
function clipboardKeys(term: Terminal) {
  return (e: KeyboardEvent): boolean => {
    if (e.type !== "keydown" || e.metaKey || e.altKey) return true;
    const key = e.key.toLowerCase();
    if (e.ctrlKey && key === "v") return false;
    if (e.shiftKey && !e.ctrlKey && key === "insert") return false;
    if (e.ctrlKey && e.shiftKey && key === "c") return false;
    if (e.ctrlKey && !e.shiftKey && key === "c" && term.hasSelection()) return false;
    return true;
  };
}

export function Xterm({ url }: { url: (cols: number, rows: number) => string }) {
  const host = useRef<HTMLDivElement>(null);
  const [closed, setClosed] = useState(false);
  // Callers pass a new arrow function on every render, and the box page re-renders whenever its
  // status poll brings new numbers (every 2-10 s). Depending on the function itself tore the
  // terminal down and opened a fresh shell each time ("The terminal session ended" after a few
  // seconds, typed input gone). The URL without the size names the terminal; only that reconnects.
  const urlRef = useRef(url);
  urlRef.current = url;
  const target = url(0, 0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reconnect only when the terminal changes, not on every render
  useEffect(() => {
    if (!host.current) return;
    setClosed(false);
    const term = new Terminal({
      fontFamily: "'JetBrains Mono', monospace",
      fontSize: 13,
      cursorBlink: true,
      theme: themeColors(),
      scrollback: 5000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    // URLs (e.g. the one `claude /login` prints) open in a new tab instead of having to be copied.
    term.loadAddon(new WebLinksAddon((_e, uri) => window.open(uri, "_blank", "noopener")));
    term.attachCustomKeyEventHandler(clipboardKeys(term));
    term.open(host.current);
    fit.fit();
    const ws = new WebSocket(urlRef.current(term.cols, term.rows));
    ws.binaryType = "arraybuffer";
    ws.onmessage = (e) => term.write(new Uint8Array(e.data as ArrayBuffer));
    let disposed = false;
    ws.onclose = () => {
      if (!disposed) setClosed(true);
    };
    const send = (m: object) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));
    term.onData((d) => send({ t: "in", d }));
    term.onResize(({ cols, rows }) => send({ t: "resize", cols, rows }));
    const ro = new ResizeObserver(() => fit.fit());
    ro.observe(host.current);
    term.focus();
    return () => {
      disposed = true;
      ro.disconnect();
      ws.close();
      term.dispose();
    };
  }, [target]);
  return (
    <>
      <div ref={host} className="term" />
      {closed && (
        <span className="small muted">
          The terminal session ended. Switch tabs to open a new one.
        </span>
      )}
    </>
  );
}
