import type { Desktop, Project } from "@agentbox/shared";
import RFB from "@novnc/novnc";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api } from "../api.ts";
import { ErrorAlert, Field, Switch, useToast } from "../components.tsx";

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
              <span className="small muted">View only</span>
              <Switch label="View only" checked={viewOnly} onChange={setViewOnly} />
            </span>
          )}
        </div>
        {live ? (
          <>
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
      {p.desktop.rustdesk && <RustDeskCard p={p} id={info.data?.rustdesk?.id ?? null} />}
    </div>
  );
}

function RustDeskCard({ p, id }: { p: Project; id: string | null }) {
  const [password, setPassword] = useState<string | null>(null);
  const toast = useToast();
  return (
    <section className="card">
      <h2 className="h2">RustDesk</h2>
      <div className="kv">
        <span className="muted">ID</span>
        <span className="mono">{id ? id.replace(/(\d{3})(?=\d)/g, "$1 ") : "Not known yet"}</span>
        <span className="muted">Password</span>
        <span>
          {password ? (
            <span className="mono">{password}</span>
          ) : (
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
          )}
        </span>
      </div>
      <span className="small muted">
        For the RustDesk app. Showing the password is recorded in the audit log.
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
