import type { Desktop, Project, RustDeskMode, RustDeskSettings } from "@agentbox/shared";
import RFB from "@novnc/novnc";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api } from "../api.ts";
import { ErrorAlert, Field, Icon, Switch, useToast } from "../components.tsx";
import { boxHost, Copyable, useBox } from "./Box.tsx";
import { ProjectAddressBookSwitch } from "./RustDeskAb.tsx";

/** The box's desktop in the browser (noVNC over the box's link), and how to reach it with RustDesk. */
export function DesktopTab({ p, running }: { p: Project; running: boolean }) {
  const info = useQuery({
    queryKey: ["desktop", p.id],
    queryFn: () => api.desktop(p.id),
    refetchInterval: (q) => (q.state.data?.running ? false : 5000),
  });
  const host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"connecting" | "connected" | "closed">("connecting");
  const [viewOnly, setViewOnly] = useState(false);
  const [clipOpen, setClipOpen] = useState(false);
  const rfb = useRef<RFB | null>(null);
  const live = running && info.data?.running;
  useEffect(() => {
    if (!live || !host.current) return;
    setState("connecting");
    const r = new RFB(host.current, api.desktopUrl(p.id), { wsProtocols: [] });
    r.scaleViewport = true;
    r.background = "transparent";
    r.addEventListener("connect", () => setState("connected"));
    r.addEventListener("disconnect", () => setState("closed"));
    rfb.current = r;
    return () => {
      r.disconnect();
      rfb.current = null;
    };
  }, [live, p.id]);
  useEffect(() => {
    if (rfb.current) rfb.current.viewOnly = viewOnly;
  }, [viewOnly]);

  return (
    <div className="col">
      <section className="card term-card">
        <div className="head">
          <h2 className="h2">Desktop</h2>
          {live && (
            <span className="actions" style={{ alignItems: "center" }}>
              <button
                type="button"
                className="link"
                aria-expanded={clipOpen}
                onClick={() => setClipOpen((o) => !o)}
              >
                Clipboard
              </button>
              <span className="small muted">View only</span>
              <Switch label="View only" checked={viewOnly} onChange={setViewOnly} />
            </span>
          )}
        </div>
        {live ? (
          <>
            {clipOpen && <ClipboardPanel projectId={p.id} />}
            <div ref={host} className="vnc" />
            {state === "closed" && (
              <span className="small muted">
                The connection ended. Switch tabs to connect again.
              </span>
            )}
          </>
        ) : (
          <div className="empty">
            <span className="muted">
              {running
                ? "The desktop is starting (the first start installs it)."
                : "The box is not running."}
            </span>
          </div>
        )}
        <span className="small muted">
          GUI apps started in the box (DISPLAY=:0) show up here; so does the agents' browser.
        </span>
      </section>
      {p.desktop.rustdesk && info.data?.rustdesk && <RustDeskCard p={p} rd={info.data.rustdesk} />}
    </div>
  );
}

/** Copies text, also where the async clipboard API is missing (plain HTTP). */
function copyText(text: string, field: HTMLTextAreaElement | null): boolean {
  if (window.isSecureContext && navigator.clipboard) {
    void navigator.clipboard.writeText(text);
    return true;
  }
  if (!field) return false;
  field.select();
  return document.execCommand("copy");
}

/**
 * The box's clipboard by hand, through agentbox (not VNC): what was copied in the box shows up here
 * to copy, and text typed or pasted here goes to the box, to paste there with Ctrl+V.
 */
function ClipboardPanel({ projectId }: { projectId: string }) {
  const toast = useToast();
  const field = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState("");
  const load = useMutation({
    mutationFn: () => api.desktopClipboard(projectId),
    onSuccess: (r) => setText(r.text),
  });
  const send = useMutation({
    mutationFn: () => api.setDesktopClipboard(projectId, text),
    onSuccess: () => toast("On the box's clipboard: paste it there with Ctrl+V"),
  });
  // what the box has when the panel opens
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per opening
  useEffect(() => load.mutate(), []);
  return (
    <>
      <div className="clip-bar">
        <span className="kicker">Clipboard</span>
        <textarea
          ref={field}
          className="input mono"
          rows={1}
          value={text}
          aria-label="Clipboard of the box"
          placeholder="Copied in the box, or text to send to it"
          onChange={(e) => setText(e.target.value)}
        />
        <button
          type="button"
          className="link small"
          disabled={load.isPending}
          onClick={() => load.mutate()}
        >
          Get from box
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label="Copy"
          title="Copy"
          disabled={!text}
          onClick={() =>
            toast(copyText(text, field.current) ? "Copied" : "Select the text and copy it")
          }
        >
          <Icon name="copy" size={15} />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label="Send to box"
          title="Send to box"
          disabled={!text || send.isPending}
          onClick={() => send.mutate()}
        >
          <Icon name="send" size={15} />
        </button>
      </div>
      <ErrorAlert error={load.error ?? send.error} />
    </>
  );
}

type RustDeskInfo = NonNullable<Awaited<ReturnType<typeof api.desktop>>["rustdesk"]>;

function RustDeskCard({ p, rd }: { p: Project; rd: RustDeskInfo }) {
  const [password, setPassword] = useState<string | null>(null);
  const toast = useToast();
  const host = boxHost(useBox(p.id).data);
  return (
    <section className="card">
      <h2 className="h2">RustDesk</h2>
      {rd.mode !== "lan" &&
        (rd.id ? (
          <Copyable label="ID" value={rd.id} />
        ) : (
          <span className="small muted">The ID shows up once RustDesk runs in the box.</span>
        ))}
      {rd.port && (
        <Copyable
          label={rd.mode === "lan" ? "Address" : "Direct in the LAN"}
          value={`${host}:${rd.port}`}
        />
      )}
      {password ? (
        <Copyable label="Password" value={password} />
      ) : (
        <div className="stack" style={{ gap: 4 }}>
          <span className="muted small">Password</span>
          <span>
            <button
              type="button"
              className="link"
              onClick={async () => {
                try {
                  setPassword((await api.desktopPassword(p.id)).password);
                } catch (e) {
                  toast((e as Error).message, true);
                }
              }}
            >
              Show
            </button>
          </span>
        </div>
      )}
      <div className="kv">
        <span className="muted">Server</span>
        <span className={rd.server ? "mono" : undefined}>
          {rd.mode === "own"
            ? rd.server
            : rd.mode === "lan"
              ? "None (LAN only)"
              : "RustDesk's public servers"}
        </span>
      </div>
      <span className="small muted">
        {rd.sharedPassword ? "The password is the one for all boxes. " : ""}No confirmation in the
        box is needed: the password is enough. Server and password are set in Settings › General;
        showing the password is recorded in the audit log.
      </span>
    </section>
  );
}

/** Project › General: turn the desktop on. Applied with a recreate. */
export function DesktopCard({ p }: { p: Project }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [d, setD] = useState<Desktop>(p.desktop);
  useEffect(() => setD(p.desktop), [p.desktop]);
  const save = useMutation({
    mutationFn: (desktop: Desktop) => api.patchProject(p.id, { desktop }),
    onSuccess: (x) => {
      qc.setQueryData(["project", p.id], x);
      void qc.invalidateQueries({ queryKey: ["box", p.id] });
      toast("Saved. Recreate the box to apply it.");
    },
    onError: (e) => toast(e.message, true),
  });
  const dirty = JSON.stringify(d) !== JSON.stringify(p.desktop);
  return (
    <section className="card">
      <h2 className="h2">Desktop</h2>
      <div className="check-row">
        <span className="stack">
          <strong>Desktop in the box</strong>
          <span className="small muted">
            A light X desktop, viewed in the Desktop tab. Installed on first start.
          </span>
        </span>
        <Switch
          label="Desktop"
          checked={d.enabled}
          onChange={(enabled) => setD({ ...d, enabled })}
        />
      </div>
      {d.enabled && (
        <>
          <div className="check-row">
            <span className="stack">
              <strong>RustDesk</strong>
              <span className="small muted">Also reachable with the RustDesk app.</span>
            </span>
            <Switch
              label="RustDesk"
              checked={d.rustdesk}
              onChange={(rustdesk) => setD({ ...d, rustdesk })}
            />
          </div>
          {d.rustdesk && <ProjectAddressBookSwitch project={p.id} />}
          <Field label="Resolution">
            {(id) => (
              <input
                id={id}
                className="input mono"
                value={d.resolution}
                onChange={(e) => setD({ ...d, resolution: e.target.value })}
              />
            )}
          </Field>
        </>
      )}
      <ErrorAlert error={save.error} />
      <div className="actions">
        <button
          type="button"
          className="btn btn-p"
          disabled={!dirty || save.isPending}
          onClick={() => save.mutate(d)}
        >
          Save
        </button>
      </div>
    </section>
  );
}

const RUSTDESK_FIELDS: {
  key: "idServer" | "relayServer" | "key" | "apiServer";
  label: string;
  hint: string;
  ph: string;
}[] = [
  {
    key: "idServer",
    label: "ID server",
    hint: "hbbs, host or host:port",
    ph: "rustdesk.example.com",
  },
  { key: "relayServer", label: "Relay server", hint: "hbbr; empty: the ID server", ph: "" },
  { key: "key", label: "Key", hint: "The content of id_ed25519.pub", ph: "" },
  {
    key: "apiServer",
    label: "API server",
    hint: "For logins and the address book; optional",
    ph: "https://rustdesk.example.com",
  },
];

const RUSTDESK_MODES: [RustDeskMode, string, string][] = [
  ["public", "Public", "RustDesk's public servers find the boxes and relay when needed."],
  ["own", "Own server", "Your ID and relay server (hbbs, hbbr)."],
  ["lan", "LAN only", "No server at all: the app connects straight to host:port. Works offline."],
];

/** The settings without the read-only fields. */
const settingsOf = (x: RustDeskSettings): RustDeskSettings => ({
  mode: x.mode,
  idServer: x.idServer,
  relayServer: x.relayServer,
  key: x.key,
  apiServer: x.apiServer,
  direct: x.direct,
  password: x.password,
});

/** Settings › General: how boxes with RustDesk are reached. Applied with a recreate. */
export function RustDeskSettingsCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const cur = useQuery({ queryKey: ["rustdesk"], queryFn: api.rustdeskSettings });
  const [r, setR] = useState<RustDeskSettings | null>(null);
  const [pw, setPw] = useState("");

  useEffect(() => {
    if (cur.data) setR(settingsOf(cur.data));
  }, [cur.data]);
  const done = (x: Awaited<ReturnType<typeof api.rustdeskSettings>>) => {
    qc.setQueryData(["rustdesk"], x);
    void qc.invalidateQueries({ queryKey: ["box"] });
    void qc.invalidateQueries({ queryKey: ["desktop"] });
  };
  const save = useMutation({
    mutationFn: api.setRustdeskSettings,
    onSuccess: (x) => {
      done(x);
      toast("Saved. Boxes with RustDesk get it when they are recreated.");
    },
    onError: (e) => toast(e.message, true),
  });
  const savePw = useMutation({
    mutationFn: api.setRustdeskPassword,
    onSuccess: (x) => {
      done(x);
      setPw("");
      toast("Password set. Boxes get it when they are recreated.");
    },
    onError: (e) => toast(e.message, true),
  });
  const dirty = r && cur.data && JSON.stringify(r) !== JSON.stringify(settingsOf(cur.data));
  return (
    <section className="card">
      <h2 className="h2">RustDesk</h2>
      <span className="small muted">For every box with RustDesk turned on.</span>
      <ErrorAlert error={cur.error} />
      {r && cur.data && (
        <form
          className="stack"
          style={{ gap: 14 }}
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate(r);
          }}
        >
          <span className="label">Servers</span>
          <fieldset className="tabs">
            <legend className="sr-only">Servers</legend>
            {RUSTDESK_MODES.map(([m, label]) => (
              <button
                key={m}
                type="button"
                className="tab"
                aria-pressed={r.mode === m}
                onClick={() => setR({ ...r, mode: m })}
              >
                {label}
              </button>
            ))}
          </fieldset>
          <span className="small muted">{RUSTDESK_MODES.find(([m]) => m === r.mode)?.[2]}</span>
          {r.mode === "own" &&
            RUSTDESK_FIELDS.map((f) => (
              <Field key={f.key} label={f.label} hint={f.hint}>
                {(fid) => (
                  <input
                    id={fid}
                    className={f.key === "key" ? "input mono" : "input"}
                    value={r[f.key]}
                    placeholder={f.ph}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => setR({ ...r, [f.key]: e.target.value })}
                  />
                )}
              </Field>
            ))}
          {r.mode !== "lan" && (
            <div className="check-row">
              <span className="stack">
                <strong>Also direct in the LAN</strong>
                <span className="small muted">
                  Each box gets a port ({cur.data.directPorts}); the app connects to host:port
                  without the server.
                </span>
              </span>
              <Switch
                label="Also direct in the LAN"
                checked={r.direct}
                onChange={(direct) => setR({ ...r, direct })}
              />
            </div>
          )}
          {r.mode === "lan" && (
            <span className="small muted">Each box gets a port: {cur.data.directPorts}.</span>
          )}
          <span className="label">Password</span>
          <fieldset className="tabs">
            <legend className="sr-only">Password</legend>
            {(
              [
                ["box", "One per box"],
                ["shared", "One for all boxes"],
              ] as const
            ).map(([m, label]) => (
              <button
                key={m}
                type="button"
                className="tab"
                aria-pressed={r.password === m}
                onClick={() => setR({ ...r, password: m })}
              >
                {label}
              </button>
            ))}
          </fieldset>
          <span className="small muted">
            {r.password === "box"
              ? "Each box gets its own generated password, shown in its Desktop tab."
              : "One password for every box: the app only needs the ID or address."}
          </span>
          <div className="actions">
            <button type="submit" className="btn btn-p" disabled={!dirty || save.isPending}>
              Save
            </button>
          </div>
        </form>
      )}
      {r?.password === "shared" && cur.data?.password === "shared" && (
        <form
          className="stack"
          style={{ gap: 14 }}
          onSubmit={(e) => {
            e.preventDefault();
            savePw.mutate(pw);
          }}
        >
          <Field
            label="Password for all boxes"
            hint={
              cur.data.sharedPasswordSet
                ? "Set. Enter a new one to change it."
                : "Not set: a generated one is used, shown in each box's Desktop tab."
            }
          >
            {(fid) => (
              <input
                id={fid}
                className="input"
                type="password"
                autoComplete="new-password"
                minLength={8}
                value={pw}
                onChange={(e) => setPw(e.target.value)}
              />
            )}
          </Field>
          <div className="actions">
            <button type="submit" className="btn" disabled={pw.length < 8 || savePw.isPending}>
              Set password
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
