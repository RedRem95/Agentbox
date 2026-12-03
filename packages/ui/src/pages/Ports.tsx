import type { BoxStatus, ListeningPort, Project } from "@agentbox/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { ago, ErrorAlert, Sheet, Spinner, Switch, useToast } from "../components.tsx";
import { boxHost } from "./Box.tsx";

const ORIGIN: Record<ListeningPort["origin"], string> = {
  agent: "agent",
  terminal: "terminal",
  other: "box",
};

/** Where a published port is reached from outside: the box's machine (or this page's host). */
const outsideOf = (host: string) => (port: number) =>
  `${location.protocol === "https:" ? "http:" : location.protocol}//${host}:${port}/`;

function Thumb({ project, port, onOpen }: { project: string; port: number; onOpen: () => void }) {
  const [state, setState] = useState<"loading" | "ok" | "failed">("loading");
  return (
    <button
      type="button"
      className="port-thumb"
      onClick={onOpen}
      aria-label={`Preview of port ${port}`}
    >
      {state === "loading" && (
        <span className="port-thumb-wait">
          <Spinner />
        </span>
      )}
      {state === "failed" && <span className="port-thumb-wait small muted">No preview</span>}
      <img
        src={api.screenshotUrl(project, port, "desktop")}
        alt=""
        loading="lazy"
        style={{ opacity: state === "ok" ? 1 : 0 }}
        onLoad={() => setState("ok")}
        onError={() => setState("failed")}
      />
    </button>
  );
}

/** "node node_modules/.bin/vite --host 0.0.0.0" → "vite --host 0.0.0.0" */
function describe(p: ListeningPort): string {
  if (p.label) return p.label;
  if (!p.command) return `Port ${p.port}`;
  const words = p.command.split(" ");
  if (/(^|\/)(node|python3?|bun|deno|ruby|java)$/.test(words[0] ?? "") && words.length > 1) {
    words.shift();
  }
  words[0] = words[0]?.split("/").pop() ?? "";
  const s = words.join(" ");
  return s.length > 60 ? `${s.slice(0, 59)}…` : s;
}

/** The project overview's card: published ports and what listens in the box, with previews. */
export function PortsCard({ p, box }: { p: Project; box: BoxStatus | undefined }) {
  const outside = outsideOf(boxHost(box));
  const running = box?.state === "running";
  const ports = useQuery({
    queryKey: ["ports", p.id],
    queryFn: () => api.ports(p.id),
    refetchInterval: running ? 15_000 : false,
  });
  const [preview, setPreview] = useState<number | null>(null);
  const [other, setOther] = useState("");
  const data = ports.data;
  const listening = data?.listening ?? [];
  const http = listening.filter((x) => x.http);
  const rest = listening.filter((x) => !x.http);
  const used = new Set(listening.map((x) => x.port));
  const freePublished = (data?.published ?? []).filter((x) => !used.has(x));
  const published = new Set(data?.published ?? []);
  return (
    <section className="card">
      <div className="head">
        <h2 className="h2">Ports</h2>
        {data && data.published.length > 0 && (
          <span className="small muted mono">published {data.published.join(", ")}</span>
        )}
      </div>
      <ErrorAlert error={ports.error} />
      {data?.pending && (
        <span className="small" style={{ color: "var(--warn-ink)" }}>
          The number of ports changed: recreate the box to publish them.
        </span>
      )}
      {data && !data.running && (
        <span className="small muted">
          {data.published.length
            ? `When the box runs, apps on ${data.published.join(", ")} can be opened from outside. Everything that listens in it shows here with a screenshot.`
            : "When the box runs, everything that listens in it shows here with a screenshot."}
        </span>
      )}
      {data?.running && listening.length === 0 && (
        <span className="small muted">Nothing listens in the box yet.</span>
      )}
      {http.map((x) => (
        <div key={x.port} className="port-row">
          <Thumb project={p.id} port={x.port} onOpen={() => setPreview(x.port)} />
          <div className="stack" style={{ gap: 2, minWidth: 0 }}>
            <strong className="wrap-any">{describe(x)}</strong>
            <span className="small muted">
              <span className="mono">:{x.port}</span> · {x.session ?? ORIGIN[x.origin]}
              {x.cwd ? <span className="mono"> · {x.cwd}</span> : null}
            </span>
            {published.has(x.port) ? (
              <a
                className="small mono link"
                href={outside(x.port)}
                target="_blank"
                rel="noreferrer"
              >
                {outside(x.port)}
              </a>
            ) : (
              <span className="small muted">Only inside the box</span>
            )}
          </div>
        </div>
      ))}
      {freePublished.length > 0 && data?.running && (
        <span className="small muted">Free: {freePublished.join(", ")}</span>
      )}
      {rest.length > 0 && (
        <details className="small">
          <summary className="muted">Not HTTP ({rest.length})</summary>
          {rest.map((x) => (
            <div key={x.port} className="muted" style={{ padding: "4px 0" }}>
              <span className="mono">:{x.port}</span> {describe(x)} ·{" "}
              {x.session ?? ORIGIN[x.origin]}
            </div>
          ))}
        </details>
      )}
      {data?.running && (
        <form
          className="inline"
          style={{ gap: 8, flexWrap: "nowrap" }}
          onSubmit={(e) => {
            e.preventDefault();
            const n = Number(other);
            if (Number.isInteger(n) && n > 0 && n < 65536) setPreview(n);
          }}
        >
          <input
            className="input mono"
            style={{ width: 150 }}
            inputMode="numeric"
            aria-label="Another port"
            placeholder="another port"
            value={other}
            onChange={(e) => setOther(e.target.value.replace(/\D/g, ""))}
          />
          <button type="submit" className="btn" disabled={!other}>
            Preview
          </button>
        </form>
      )}
      {preview !== null && (
        <PreviewSheet
          host={boxHost(box)}
          project={p.id}
          port={preview}
          published={published.has(preview)}
          onClose={() => setPreview(null)}
        />
      )}
    </section>
  );
}

function PreviewSheet({
  host,
  project,
  port,
  published,
  onClose,
}: {
  host: string;
  project: string;
  port: number;
  published: boolean;
  onClose: () => void;
}) {
  const outside = outsideOf(host);
  const [device, setDevice] = useState<"desktop" | "phone">("desktop");
  const [nonce, setNonce] = useState(0);
  const [shot, setShot] = useState<{ url: string; via: string | null; at: string | null } | null>(
    null,
  );
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    let url: string | null = null;
    let gone = false;
    setBusy(true);
    setError(null);
    api
      .screenshot(project, port, device, nonce > 0)
      .then((r) => {
        if (gone) return;
        url = URL.createObjectURL(r.blob);
        setShot({ url, via: r.via, at: r.at });
      })
      .catch((e) => !gone && setError(e))
      .finally(() => !gone && setBusy(false));
    return () => {
      gone = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [project, port, device, nonce]);
  return (
    <Sheet
      title={`Port ${port}`}
      onClose={onClose}
      footer={
        <>
          {published && (
            <a className="btn" href={outside(port)} target="_blank" rel="noreferrer">
              Open
            </a>
          )}
          <button
            type="button"
            className="btn btn-p"
            disabled={busy}
            onClick={() => setNonce(nonce + 1)}
          >
            {busy && <Spinner />} Refresh
          </button>
        </>
      }
    >
      <div className="stack" style={{ gap: 12 }}>
        <fieldset className="tabs">
          <legend className="sr-only">Device</legend>
          {(["desktop", "phone"] as const).map((d) => (
            <button
              key={d}
              type="button"
              className="tab"
              aria-pressed={device === d}
              onClick={() => setDevice(d)}
            >
              {d === "phone" ? "Phone" : "Desktop"}
            </button>
          ))}
        </fieldset>
        <span className="small muted">
          http://localhost:{port}/ in the box. No clicks, no sign-in: it shows what a browser would
          see first.
        </span>
        <ErrorAlert error={error} />
        {shot && (
          <img
            src={shot.url}
            alt={`Port ${port}`}
            className={`port-shot ${device === "phone" ? "port-shot-phone" : ""}`}
            style={{ opacity: busy ? 0.5 : 1 }}
          />
        )}
        {shot?.via && (
          <span className="small muted">
            Taken {shot.via === "box" ? "with the box's browser" : "with a browser next to the box"}
            {shot.at ? `, ${ago(shot.at)}` : ""}.
          </span>
        )}
      </div>
    </Sheet>
  );
}

/** Settings › General: how many ports every box gets. */
export function AppPortsSettingsCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const s = useQuery({ queryKey: ["app-ports"], queryFn: api.appPortSettings });
  const [count, setCount] = useState<string | null>(null);
  const value = count ?? String(s.data?.count ?? "");
  return (
    <section className="card">
      <h2 className="h2">App ports</h2>
      <span className="small muted">
        Host ports for what agents build, the same number inside and outside the box. They come from{" "}
        {s.data ? <span className="mono">{s.data.range}</span> : "the range"} (
        <span className="mono">AGENTBOX_APP_PORTS</span>) and apply with a recreate.
      </span>
      <div className="inline" style={{ gap: 8 }}>
        <input
          className="input mono"
          inputMode="numeric"
          aria-label="Ports per box"
          style={{ width: 90 }}
          value={value}
          onChange={(e) => setCount(e.target.value.replace(/\D/g, ""))}
        />
        <span className="small muted grow">ports per box</span>
        <button
          type="button"
          className="btn"
          disabled={count === null || count === String(s.data?.count)}
          onClick={async () => {
            try {
              qc.setQueryData(["app-ports"], await api.setAppPortSettings(Number(value)));
              setCount(null);
              toast("Saved. Boxes get their ports with the next recreate.");
            } catch (e) {
              toast((e as Error).message, true);
            }
          }}
        >
          Save
        </button>
      </div>
    </section>
  );
}

/** Project › General: the project's own number of ports. */
export function ProjectPortsCard({ project }: { project: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const ports = useQuery({ queryKey: ["ports", project], queryFn: () => api.ports(project) });
  const [count, setCount] = useState<string | null>(null);
  const d = ports.data;
  const save = async (n: number | null) => {
    try {
      qc.setQueryData(["ports", project], await api.setProjectPorts(project, n));
      setCount(null);
    } catch (e) {
      toast((e as Error).message, true);
    }
  };
  return (
    <section className="card">
      <h2 className="h2">App ports</h2>
      <div className="check-row">
        <span className="stack">
          <strong>Default number of ports</strong>
          <span className="small muted">From Settings › General{d ? ` (${d.count})` : ""}.</span>
        </span>
        <Switch
          label="Default number of ports"
          checked={Boolean(d?.countIsDefault)}
          onChange={(on) => void save(on ? null : (d?.count ?? 3))}
        />
      </div>
      {d && !d.countIsDefault && (
        <div className="inline" style={{ gap: 8 }}>
          <input
            className="input mono"
            inputMode="numeric"
            aria-label="Ports for this box"
            style={{ width: 90 }}
            value={count ?? String(d.count)}
            onChange={(e) => setCount(e.target.value.replace(/\D/g, ""))}
          />
          <span className="small muted grow">ports for this box</span>
          <button
            type="button"
            className="btn"
            disabled={count === null || count === String(d.count)}
            onClick={() => void save(Number(count))}
          >
            Save
          </button>
        </div>
      )}
      {d && (
        <span className="small muted">
          {d.published.length ? `Published: ${d.published.join(", ")}.` : "None published yet."}
          {d.pending ? " Recreate the box to apply the change." : ""}
        </span>
      )}
    </section>
  );
}
