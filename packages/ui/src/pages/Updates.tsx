import type { ReleaseNote, UpdateStatus } from "@agentbox/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, type ReactNode, useState } from "react";
import { api } from "../api.ts";
import { ago, Sheet, Spinner, Switch, useToast } from "../components.tsx";

/** `code`, **bold** and [links](https://…) in release notes; everything else is text. */
export function Inline({ text }: { text: string }) {
  const out: ReactNode[] = [];
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    const t = m[0];
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    if (t.startsWith("`")) out.push(<code key={at}>{t.slice(1, -1)}</code>);
    else if (t.startsWith("**")) out.push(<strong key={at}>{t.slice(2, -2)}</strong>);
    else {
      const [, label, href] = t.match(/^\[([^\]]+)\]\(([^)]+)\)$/) ?? [];
      out.push(
        <a key={at} href={href} target="_blank" rel="noreferrer">
          {label}
        </a>,
      );
    }
    last = at + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return <>{out}</>;
}

/** One release's highlights. */
export function ReleaseHighlights({ n, heading = true }: { n: ReleaseNote; heading?: boolean }) {
  return (
    <div className="stack" style={{ gap: 10 }}>
      {heading && (
        <div className="inline" style={{ gap: 8, flexWrap: "wrap", alignItems: "baseline" }}>
          <strong className="about-codename" style={{ fontSize: 17 }}>
            “{n.codename}”
          </strong>
          <span className="mono small muted">
            {n.version}
            {n.date ? ` · ${n.date}` : ""}
          </span>
        </div>
      )}
      <ul className="highlights">
        {n.highlights.map((h) => (
          <li key={h.title + h.text}>
            {h.title && <strong>{h.title}: </strong>}
            <Inline text={h.text} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * After an update, once per version: the highlights of every release since the one this user saw
 * last (skipped versions included).
 */
export function WhatsNewSheet() {
  const qc = useQueryClient();
  const news = useQuery({ queryKey: ["whats-new"], queryFn: api.whatsNew, staleTime: Infinity });
  const [closed, setClosed] = useState(false);
  const notes = news.data?.notes ?? [];
  if (closed || notes.length === 0) return null;
  const close = () => {
    setClosed(true);
    void api.whatsNewSeen().then(() => qc.invalidateQueries({ queryKey: ["whats-new"] }));
  };
  return (
    <Sheet
      title={`What's new in agentbox ${news.data?.version ?? ""}`}
      onClose={close}
      footer={
        <button type="button" className="btn btn-p" onClick={close}>
          Got it
        </button>
      }
    >
      <div className="stack" style={{ gap: 22 }}>
        {notes.length > 1 && (
          <span className="small muted">
            {notes.length} versions since you were here last, newest first.
          </span>
        )}
        {notes.map((n) => (
          <ReleaseHighlights key={n.version} n={n} />
        ))}
        <a
          className="small"
          href="https://github.com/RedRem95/Agentbox/blob/main/CHANGELOG.md"
          target="_blank"
          rel="noreferrer"
        >
          Everything that changed
        </a>
      </div>
    </Sheet>
  );
}

export const useUpdates = () =>
  useQuery({ queryKey: ["updates"], queryFn: api.updates, refetchInterval: 60 * 60_000 });

/** At the top of every page while a newer version is out and not skipped. */
export function UpdateNotice() {
  const qc = useQueryClient();
  const u = useUpdates();
  const l = u.data?.latest;
  if (!u.data?.available || !l) return null;
  return (
    <div className="alert alert-info banner update-notice">
      <span>
        <strong>
          agentbox {l.version} “{l.codename}”
        </strong>{" "}
        is out. You run {u.data.current}.
      </span>
      <span className="inline" style={{ gap: 8 }}>
        <a className="btn" href={l.url} target="_blank" rel="noreferrer">
          Release notes
        </a>
        <button
          type="button"
          className="btn"
          onClick={async () => {
            qc.setQueryData(["updates"], await api.skipUpdate(l.version));
          }}
        >
          Not now
        </button>
      </span>
    </div>
  );
}

/** Settings › About › Updates. */
export function UpdatesCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const u = useUpdates();
  const [busy, setBusy] = useState(false);
  const set = (d: UpdateStatus) => qc.setQueryData(["updates"], d);
  if (!u.data) return <Spinner />;
  const d = u.data;
  const newer =
    d.latest && d.latest.version !== d.current && !d.available && d.skipped === d.latest.version;
  return (
    <section className="card">
      <h2 className="h2">Updates</h2>
      {d.lockedOff ? (
        <span className="small muted">
          Turned off on the server (AGENTBOX_UPDATE_CHECK=off): agentbox doesn't look for new
          versions.
        </span>
      ) : (
        <div className="check-row">
          <span className="stack grow" style={{ gap: 2 }}>
            <strong>Look for new versions once a day</strong>
            <span className="small muted">
              Asks {d.source.replace(/^GitHub releases of /, "GitHub for the releases of ")},
              sending only agentbox's version. Nothing is downloaded or installed.
            </span>
          </span>
          <Switch
            label="Look for new versions once a day"
            checked={d.enabled}
            onChange={async (on) => set(await api.setUpdates(on))}
          />
        </div>
      )}
      <div className="kv">
        <span className="muted">Running</span>
        <span className="mono">{d.current}</span>
        <span className="muted">Latest</span>
        <span>
          {d.latest ? (
            <a href={d.latest.url} target="_blank" rel="noreferrer">
              {d.latest.version} “{d.latest.codename}”
            </a>
          ) : (
            <span className="muted">not known yet</span>
          )}
          {newer && <span className="muted"> · skipped</span>}
        </span>
        <span className="muted">Checked</span>
        <span>
          {d.checkedAt ? ago(d.checkedAt) : "never"}
          {d.error && <span className="muted"> · {d.error}</span>}
        </span>
      </div>
      {d.available && (
        <span className="small">
          To update, pull the new images and start again where agentbox runs:{" "}
          <code>docker compose pull && docker compose up -d</code>. Runners on other machines the
          same way.
        </span>
      )}
      {!d.lockedOff && (
        <div className="actions">
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                const r = await api.checkUpdates();
                set(r);
                toast(
                  r.error
                    ? `Couldn't look: ${r.error}`
                    : r.available
                      ? `agentbox ${r.latest?.version} is out.`
                      : "This is the latest version.",
                  Boolean(r.error),
                );
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy && <Spinner />} Check now
          </button>
        </div>
      )}
    </section>
  );
}

/** Settings › About › Release notes: every release's highlights. */
export function ReleaseNotesCard() {
  const releases = useQuery({ queryKey: ["releases"], queryFn: api.releases, staleTime: Infinity });
  const withNotes = (releases.data ?? []).filter((n) => n.highlights.length > 0);
  return (
    <section className="card">
      <h2 className="h2">Release notes</h2>
      {releases.isPending && <Spinner />}
      {withNotes.map((n, i) => (
        <Fragment key={n.version}>
          {i === 0 ? (
            <ReleaseHighlights n={n} />
          ) : (
            <details className="about-text">
              <summary>
                {n.version} “{n.codename}”
              </summary>
              <ReleaseHighlights n={n} heading={false} />
            </details>
          )}
        </Fragment>
      ))}
      <a
        className="small"
        href="https://github.com/RedRem95/Agentbox/blob/main/CHANGELOG.md"
        target="_blank"
        rel="noreferrer"
      >
        The full changelog
      </a>
    </section>
  );
}
