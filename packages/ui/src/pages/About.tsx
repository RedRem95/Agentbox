import { ABOUT_PARTS, type AboutPackage, type AboutPart } from "@agentbox/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api.ts";
import { ErrorAlert, Logo, Spinner, Wordmark } from "../components.tsx";
import { ReleaseNotesCard, UpdatesCard } from "./Updates.tsx";

/** Settings › About: version and code name, agentbox's license, what it ships and fetches. */
export function AboutSettings() {
  const about = useQuery({ queryKey: ["about"], queryFn: api.about, staleTime: Infinity });
  const meta = useQuery({ queryKey: ["meta"], queryFn: api.meta, staleTime: 5 * 60_000 });
  if (about.isPending) return <Spinner />;
  if (!about.data) return <ErrorAlert error={about.error} />;
  const a = about.data;
  const copyright = a.license.text.split("\n").find((l) => l.startsWith("Copyright"));
  return (
    <div className="grid2">
      <div className="col">
        <section className="card about-head">
          <div className="inline" style={{ gap: 12 }}>
            <Logo size={44} />
            <div className="stack" style={{ gap: 4 }}>
              <Wordmark size={22} cursor={false} />
              <span className="kicker">{`// ${meta.data?.role ?? "server"}`}</span>
            </div>
          </div>
          <div className="stack" style={{ gap: 2 }}>
            <span className="about-codename">“{a.codename}”</span>
            <span className="mono muted">version {a.version}</span>
          </div>
          <div className="kv">
            <span className="muted">License</span>
            <span>{a.license.id}</span>
            {copyright && (
              <>
                <span className="muted">Copyright</span>
                <span>{copyright.replace(/^Copyright\s*(\(c\))?\s*/i, "© ")}</span>
              </>
            )}
            <span className="muted">Source</span>
            <a className="wrap-any" href={a.repository} target="_blank" rel="noreferrer">
              {a.repository.replace(/^https:\/\//, "")}
            </a>
            <span className="muted">Changes</span>
            <span>
              <a
                href={`${a.repository}/blob/v${a.version}/CHANGELOG.md`}
                target="_blank"
                rel="noreferrer"
              >
                Changelog
              </a>
              {" · "}
              <a href={`${a.repository}/releases`} target="_blank" rel="noreferrer">
                Releases
              </a>
            </span>
          </div>
        </section>
        <UpdatesCard />
        <ReleaseNotesCard />
        <section className="card">
          <h2 className="h2">License</h2>
          <details className="about-text">
            <summary>{a.license.id} License: the full text</summary>
            <pre className="pre about-pre">{a.license.text}</pre>
          </details>
        </section>
        <section className="card">
          <h2 className="h2">In the images, and fetched when needed</h2>
          <span className="small muted">
            Besides the packages, the images contain or boxes fetch:
          </span>
          {a.components.map((c) => (
            <div key={c.name} className="check-row">
              <span className="stack grow" style={{ gap: 2 }}>
                <a href={c.homepage} target="_blank" rel="noreferrer">
                  <strong>{c.name}</strong>
                </a>
                <span className="small muted">
                  {c.where} · {c.license}
                </span>
              </span>
              <span className={`pill ${c.shipped ? "pill-accent" : "pill-stopped"}`}>
                {c.shipped ? "shipped" : "fetched"}
              </span>
            </div>
          ))}
        </section>
      </div>
      <OpenSource packages={a.packages} />
    </div>
  );
}

function OpenSource({ packages }: { packages: AboutPackage[] }) {
  const [part, setPart] = useState<AboutPart | "all">("all");
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const needle = q.trim().toLowerCase();
  const shown = packages.filter(
    (p) =>
      (part === "all" || p.parts.includes(part)) &&
      (!needle ||
        p.name.toLowerCase().includes(needle) ||
        p.license.toLowerCase().includes(needle)),
  );
  const counts = new Map<string, number>();
  for (const p of shown) counts.set(p.license, (counts.get(p.license) ?? 0) + 1);
  return (
    <section className="card">
      <h2 className="h2">Open source</h2>
      <span className="small muted">
        agentbox is built on these packages. Thank you to everyone who makes them.
      </span>
      <fieldset className="tabs">
        <legend className="sr-only">Part of agentbox</legend>
        {(["all", ...ABOUT_PARTS] as const).map((x) => (
          <button
            key={x}
            type="button"
            className="tab"
            aria-pressed={part === x}
            onClick={() => setPart(x)}
          >
            {x === "all" ? "All" : x}
          </button>
        ))}
      </fieldset>
      <input
        className="input"
        type="search"
        aria-label="Search packages"
        placeholder="Search by name or license"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      <div className="inline" style={{ gap: 6, flexWrap: "wrap" }}>
        {[...counts.entries()]
          .sort((x, y) => y[1] - x[1])
          .map(([l, n]) => (
            <span key={l} className="chip mono">
              {l} · {n}
            </span>
          ))}
      </div>
      <div className="stack" style={{ gap: 0 }}>
        {shown.map((p) => {
          const key = `${p.name}@${p.version}`;
          return (
            <PackageRow
              key={key}
              p={p}
              open={open === key}
              onToggle={() => setOpen(open === key ? null : key)}
            />
          );
        })}
        {shown.length === 0 && <p className="muted small">No package matches.</p>}
      </div>
    </section>
  );
}

function PackageRow({
  p,
  open,
  onToggle,
}: {
  p: AboutPackage;
  open: boolean;
  onToggle: () => void;
}) {
  const text = useQuery({
    queryKey: ["about-text", p.text],
    queryFn: () => api.aboutText(p.text ?? ""),
    enabled: open && p.text !== null,
    staleTime: Infinity,
  });
  return (
    <div className="check-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
      <button type="button" className="about-row" aria-expanded={open} onClick={onToggle}>
        <span className="stack grow" style={{ gap: 2, minWidth: 0 }}>
          <span className="ellipsis">
            <strong>{p.name}</strong> <span className="mono small muted">{p.version}</span>
          </span>
          <span className="small muted">{p.parts.join(" · ")}</span>
        </span>
        <span className="pill pill-stopped">{p.license}</span>
      </button>
      {open && (
        <div className="stack" style={{ gap: 8 }}>
          {p.homepage && (
            <a className="small wrap-any" href={p.homepage} target="_blank" rel="noreferrer">
              {p.homepage.replace(/^https?:\/\//, "")}
            </a>
          )}
          {p.text === null ? (
            <span className="small muted">
              The package has no license file of its own; it is under the standard{" "}
              <a
                href={`https://spdx.org/licenses/${encodeURIComponent(p.license)}.html`}
                target="_blank"
                rel="noreferrer"
              >
                {p.license}
              </a>{" "}
              text.
            </span>
          ) : text.data ? (
            <pre className="pre about-pre">{text.data.text}</pre>
          ) : (
            <Spinner />
          )}
        </div>
      )}
    </div>
  );
}
