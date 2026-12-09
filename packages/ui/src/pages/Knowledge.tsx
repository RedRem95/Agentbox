import {
  MATCH_END,
  MATCH_START,
  type Note,
  type NoteSummary,
  type Project,
  type ProjectVault,
} from "@agentbox/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Fragment, type ReactNode, useState } from "react";
import { api } from "../api.ts";
import { ago, ErrorAlert, Field, Spinner, useToast } from "../components.tsx";

/**
 * Project › Knowledge (docs/CONCEPTS.md › Knowledge): the vaults this project's agents reach,
 * their notes rendered with [[links]] and backlinks, search, history, and editing for people.
 */

const LEVEL_SHORT: Record<string, string> = {
  read: "agents read",
  notebook: "agents read, write the notebook",
  propose: "agents read, write the notebook, propose",
};

export function KnowledgeTab({
  p,
  vault: wantVault,
  note: wantNote,
}: {
  p: Project;
  vault: string | null;
  note: string | null;
}) {
  const navigate = useNavigate();
  const vaults = useQuery({
    queryKey: ["project-knowledge", p.id],
    queryFn: () => api.projectKnowledge(p.id),
  });
  const vault = vaults.data?.find((v) => v.id === wantVault) ?? vaults.data?.[0] ?? null;
  const open = (v: string, n: string | null) =>
    void navigate({
      to: "/projects/$projectId",
      params: { projectId: p.id },
      search: { tab: "knowledge", vault: v, ...(n ? { note: n } : {}) },
      replace: true,
    });
  if (vaults.isPending) return <Spinner />;
  if (vaults.isError) return <ErrorAlert error={vaults.error} />;
  if (!vault) return <p className="muted">No vault is open to this project's agents.</p>;
  return (
    <div className={`knowledge${wantNote ? " knowledge-open" : ""}`}>
      <NoteList
        p={p}
        vaults={vaults.data ?? []}
        vault={vault}
        selected={wantNote}
        onVault={(v) => open(v, null)}
        onOpen={(n) => open(vault.id, n)}
      />
      <section className="card knowledge-note">
        {wantNote === "+new" ? (
          <NoteEditor vault={vault.id} note={null} onDone={(path) => open(vault.id, path)} />
        ) : wantNote ? (
          <NoteView
            key={wantNote}
            vault={vault.id}
            path={wantNote}
            onOpen={(n) => open(vault.id, n)}
            onGone={() => open(vault.id, null)}
          />
        ) : (
          <div className="stack" style={{ gap: 8 }}>
            <h2 className="h2">{vault.name}</h2>
            {vault.description && <span className="small muted">{vault.description}</span>}
            <span className="small muted">
              {vault.kind === "project" ? "This project's own vault" : "A global vault"} ·{" "}
              {LEVEL_SHORT[vault.level] ?? vault.level} · {vault.notes} notes
            </span>
            <p className="small">
              <strong>knowledge/</strong> holds what is settled: decisions, how to build and run
              things, pitfalls, conventions. Agents change it through proposals you approve.{" "}
              <strong>notebook/</strong> is the agents' scratch pad; they write and delete there
              freely. Pick a note, search, or start one.
            </p>
          </div>
        )}
      </section>
    </div>
  );
}

function NoteList({
  p,
  vaults,
  vault,
  selected,
  onVault,
  onOpen,
}: {
  p: Project;
  vaults: ProjectVault[];
  vault: ProjectVault;
  selected: string | null;
  onVault: (id: string) => void;
  onOpen: (path: string) => void;
}) {
  const [q, setQ] = useState("");
  const notes = useQuery({ queryKey: ["notes", vault.id], queryFn: () => api.notes(vault.id) });
  const hits = useQuery({
    queryKey: ["note-search", vault.id, q],
    queryFn: () => api.searchNotes(q, vault.id),
    enabled: q.trim().length >= 3,
  });
  const areas: [string, NoteSummary[]][] = [
    ["knowledge", (notes.data ?? []).filter((n) => n.path.startsWith("knowledge/"))],
    ["notebook", (notes.data ?? []).filter((n) => n.path.startsWith("notebook/"))],
  ];
  return (
    <section className="card knowledge-list">
      <div className="head">
        <h2 className="h2">Knowledge</h2>
        <button type="button" className="link" onClick={() => onOpen("+new")}>
          New note
        </button>
      </div>
      {vaults.length > 1 && (
        <Field label="Vault">
          {(id) => (
            <select
              id={id}
              className="input"
              value={vault.id}
              onChange={(e) => onVault(e.target.value)}
            >
              {vaults.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.project === p.id ? `${v.name} (this project)` : v.name}
                </option>
              ))}
            </select>
          )}
        </Field>
      )}
      <label className="sr-only" htmlFor="note-search">
        Search notes
      </label>
      <input
        id="note-search"
        className="input"
        placeholder="Search notes (3 characters or more)"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      {q.trim().length >= 3 ? (
        <div className="note-items">
          {hits.isPending && <Spinner />}
          {hits.data?.length === 0 && <span className="small muted">Nothing found.</span>}
          {hits.data?.map((h) => (
            <button
              key={h.path}
              type="button"
              className="note-item"
              aria-pressed={selected === h.path}
              onClick={() => onOpen(h.path)}
            >
              <span className="note-title">{h.title}</span>
              <span className="small muted mono ellipsis">{h.path}</span>
              <span className="small">{marked(h.snippet)}</span>
            </button>
          ))}
        </div>
      ) : (
        areas.map(([area, list]) => (
          <div key={area} className="stack" style={{ gap: 4 }}>
            <span className="kicker">{`// ${area}/`}</span>
            {notes.isPending && <Spinner />}
            {notes.data && list.length === 0 && (
              <span className="small muted">
                {area === "knowledge"
                  ? "Nothing settled yet."
                  : "The agents haven't written anything yet."}
              </span>
            )}
            <div className="note-items">
              {list.map((n) => (
                <button
                  key={n.path}
                  type="button"
                  className="note-item"
                  aria-pressed={selected === n.path}
                  onClick={() => onOpen(n.path)}
                >
                  <span className="note-title">
                    {n.title}
                    {n.always && <span className="chip chip-sm">always</span>}
                  </span>
                  <span className="small muted ellipsis">
                    <span className="mono">{n.path.split("/").slice(1).join("/")}</span> ·{" "}
                    {n.updatedBy} · {ago(n.updatedAt)}
                  </span>
                </button>
              ))}
            </div>
          </div>
        ))
      )}
    </section>
  );
}

/** The search snippet with the match marked. */
function marked(s: string): ReactNode {
  return s.split(MATCH_START).map((part, i) => {
    // biome-ignore lint/suspicious/noArrayIndexKey: static text
    if (i === 0) return <Fragment key={i}>{part}</Fragment>;
    const [hit = "", rest = ""] = part.split(MATCH_END);
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: static text
      <Fragment key={i}>
        <mark>{hit}</mark>
        {rest}
      </Fragment>
    );
  });
}

function NoteView({
  vault,
  path,
  onOpen,
  onGone,
}: {
  vault: string;
  path: string;
  onOpen: (path: string) => void;
  onGone: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const note = useQuery({ queryKey: ["note", vault, path], queryFn: () => api.note(vault, path) });
  const [mode, setMode] = useState<"view" | "edit" | "history">("view");
  if (note.isPending) return <Spinner />;
  if (note.isError) return <ErrorAlert error={note.error} />;
  const n = note.data;
  const links = new Map(n.links.map((l) => [l.target.toLowerCase(), l.path]));
  if (mode === "edit") {
    return (
      <NoteEditor
        vault={vault}
        note={n}
        onDone={() => {
          setMode("view");
          void qc.invalidateQueries({ queryKey: ["note", vault, path] });
        }}
        onCancel={() => setMode("view")}
      />
    );
  }
  return (
    <div className="stack" style={{ gap: 12 }}>
      <div className="head">
        <div className="stack" style={{ gap: 4, minWidth: 0 }}>
          <h2 className="h2">{n.title}</h2>
          <span className="small muted">
            <span className="mono">{n.path}</span> · {n.updatedBy} · {ago(n.updatedAt)}
          </span>
        </div>
        <fieldset className="tabs">
          <legend className="sr-only">Note</legend>
          <button
            type="button"
            className="tab"
            aria-pressed={mode === "view"}
            onClick={() => setMode("view")}
          >
            Note
          </button>
          <button
            type="button"
            className="tab"
            aria-pressed={false}
            onClick={() => setMode("edit")}
          >
            Edit
          </button>
          <button
            type="button"
            className="tab"
            aria-pressed={mode === "history"}
            onClick={() => setMode("history")}
          >
            History
          </button>
        </fieldset>
      </div>
      {n.tags.length > 0 && (
        <div className="inline" style={{ gap: 6, flexWrap: "wrap" }}>
          {n.tags.map((t) => (
            <span key={t} className="chip">
              #{t}
            </span>
          ))}
        </div>
      )}
      {mode === "history" ? (
        <NoteHistory vault={vault} path={path} />
      ) : (
        <div className="note-body">
          <NoteMarkdown
            text={n.content}
            onLink={(t) => links.get(t.toLowerCase()) ?? null}
            onOpen={onOpen}
          />
        </div>
      )}
      <div className="stack" style={{ gap: 4 }}>
        <span className="kicker">{"// linked from"}</span>
        {n.backlinks.length === 0 ? (
          <span className="small muted">No note links here yet.</span>
        ) : (
          <div className="inline" style={{ gap: 10, flexWrap: "wrap" }}>
            {n.backlinks.map((b) => (
              <button key={b.path} type="button" className="link" onClick={() => onOpen(b.path)}>
                {b.title}
              </button>
            ))}
          </div>
        )}
      </div>
      <div>
        <button
          type="button"
          className="link link-bad small"
          onClick={async () => {
            if (!confirm(`Delete ${n.path}? It stays in the vault's history.`)) return;
            try {
              await api.deleteNote(vault, path);
              await qc.invalidateQueries({ queryKey: ["notes", vault] });
              toast(`${n.title} deleted`);
              onGone();
            } catch (e) {
              toast((e as Error).message, true);
            }
          }}
        >
          Delete note
        </button>
      </div>
    </div>
  );
}

function NoteHistory({ vault, path }: { vault: string; path: string }) {
  const history = useQuery({
    queryKey: ["note-history", vault, path],
    queryFn: () => api.noteHistory(vault, path),
  });
  const [shown, setShown] = useState<string | null>(null);
  const version = useQuery({
    queryKey: ["note-version", vault, path, shown],
    queryFn: () => api.noteVersion(vault, path, shown as string),
    enabled: !!shown,
  });
  if (history.isPending) return <Spinner />;
  return (
    <div className="stack" style={{ gap: 6 }}>
      {history.data?.map((h) => (
        <button
          key={h.commit}
          type="button"
          className="note-item"
          aria-pressed={shown === h.commit}
          onClick={() => setShown(shown === h.commit ? null : h.commit)}
        >
          <span className="note-title">{h.message}</span>
          <span className="small muted">
            {h.author} · {ago(h.at)} · <span className="mono">{h.commit.slice(0, 8)}</span>
          </span>
        </button>
      ))}
      {shown && version.data && <pre className="pre note-version">{version.data.content}</pre>}
    </div>
  );
}

function NoteEditor({
  vault,
  note,
  onDone,
  onCancel,
}: {
  vault: string;
  note: Note | null;
  onDone: (path: string) => void;
  onCancel?: () => void;
}) {
  const qc = useQueryClient();
  const [path, setPath] = useState(note?.path ?? "knowledge/");
  const [content, setContent] = useState(note?.content ?? "# \n");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const fullPath = path.endsWith(".md") ? path : `${path}.md`;
  return (
    <form
      className="stack"
      style={{ gap: 12 }}
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          await api.writeNote(vault, fullPath, content, note ? note.hash : null);
          await qc.invalidateQueries({ queryKey: ["notes", vault] });
          await qc.invalidateQueries({ queryKey: ["project-knowledge"] });
          onDone(fullPath);
        } catch (err) {
          setError(err);
        } finally {
          setBusy(false);
        }
      }}
    >
      <h2 className="h2">{note ? `Edit ${note.title}` : "New note"}</h2>
      {!note && (
        <Field
          label="Path"
          hint="knowledge/… for what holds, notebook/… for drafts. Folders with /."
        >
          {(id) => (
            <input
              id={id}
              className="input mono"
              value={path}
              onChange={(e) => setPath(e.target.value)}
              placeholder="knowledge/Build and run.md"
            />
          )}
        </Field>
      )}
      <Field
        label="Markdown"
        hint="[[Note name]] links a note, #tag tags it. Frontmatter always: true puts a knowledge/ note into every agent's instructions."
      >
        {(id) => (
          <textarea
            id={id}
            className="input mono note-editor"
            rows={18}
            value={content}
            onChange={(e) => setContent(e.target.value)}
          />
        )}
      </Field>
      <ErrorAlert error={error} />
      <div className="actions">
        {onCancel && (
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
        )}
        <button type="submit" className="btn btn-p" disabled={busy || !content.trim()}>
          {busy && <Spinner />} Save
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- Markdown

/**
 * Markdown as Obsidian writes it, rendered without HTML from the note: headings, lists, quotes,
 * code, rules, emphasis, links (http(s) only), [[wiki links]] and #tags. Frontmatter is hidden.
 */
export function NoteMarkdown({
  text,
  onLink,
  onOpen,
}: {
  text: string;
  onLink: (target: string) => string | null;
  onOpen: (path: string) => void;
}) {
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const lines = body.split(/\r?\n/);
  const out: ReactNode[] = [];
  let i = 0;
  const inline = (t: string) => renderInline(t, onLink, onOpen);
  while (i < lines.length) {
    const line = lines[i] as string;
    const fence = /^```/.exec(line);
    if (fence) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i] as string)) code.push(lines[i++] as string);
      i++;
      out.push(
        <pre key={out.length} className="pre">
          {code.join("\n")}
        </pre>,
      );
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const level = Math.min((h[1] as string).length + 1, 6);
      const Tag = `h${level}` as "h2";
      out.push(
        <Tag key={out.length} className="note-h">
          {inline(h[2] as string)}
        </Tag>,
      );
      i++;
      continue;
    }
    if (/^(\s*[-*_]){3,}\s*$/.test(line)) {
      out.push(<hr key={out.length} />);
      i++;
      continue;
    }
    if (/^>\s?/.test(line)) {
      const q: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i] as string))
        q.push((lines[i++] as string).replace(/^>\s?/, ""));
      out.push(<blockquote key={out.length}>{inline(q.join(" "))}</blockquote>);
      continue;
    }
    const list = /^\s*([-*+]|\d+[.)])\s+/.exec(line);
    if (list) {
      const ordered = /\d/.test(list[1] as string);
      const items: string[] = [];
      while (i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i] as string)) {
        items.push((lines[i++] as string).replace(/^\s*([-*+]|\d+[.)])\s+/, ""));
      }
      const L = ordered ? "ol" : "ul";
      out.push(
        <L key={out.length}>
          {items.map((it, k) => {
            const task = /^\[( |x)\]\s+(.*)$/i.exec(it);
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: static text
              <li key={k}>
                {task ? (
                  <>
                    <span aria-hidden="true">{task[1] === " " ? "☐ " : "☑ "}</span>
                    {inline(task[2] as string)}
                  </>
                ) : (
                  inline(it)
                )}
              </li>
            );
          })}
        </L>,
      );
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const para: string[] = [];
    while (
      i < lines.length &&
      (lines[i] as string).trim() &&
      !/^(#{1,6}\s|```|>|\s*([-*+]|\d+[.)])\s)/.test(lines[i] as string)
    ) {
      para.push(lines[i++] as string);
    }
    out.push(<p key={out.length}>{inline(para.join(" "))}</p>);
  }
  return <>{out}</>;
}

function renderInline(
  text: string,
  onLink: (target: string) => string | null,
  onOpen: (path: string) => void,
): ReactNode[] {
  const re =
    /(`[^`]+`)|(\[\[[^\]\n]+\]\])|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*|_[^_\n]+_)|(\[[^\]\n]+\]\(https?:\/\/[^)\s]+\))|((?:^|(?<=\s))#[\p{L}\p{N}_/-]+)/gu;
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    const t = m[0];
    const key = `${at}`;
    if (m[1]) out.push(<code key={key}>{t.slice(1, -1)}</code>);
    else if (m[2]) {
      const inner = t.slice(2, -2);
      const [target = "", alias] = inner.split("|");
      const name = target.split("#")[0]?.trim() ?? "";
      const path = onLink(name);
      out.push(
        path ? (
          <button key={key} type="button" className="link wikilink" onClick={() => onOpen(path)}>
            {alias ?? target}
          </button>
        ) : (
          <span key={key} className="wikilink wikilink-missing" title="No such note yet">
            {alias ?? target}
          </span>
        ),
      );
    } else if (m[3]) out.push(<strong key={key}>{t.slice(2, -2)}</strong>);
    else if (m[4]) out.push(<em key={key}>{t.slice(1, -1)}</em>);
    else if (m[5]) {
      const mm = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(t);
      out.push(
        <a key={key} href={mm?.[2]} target="_blank" rel="noreferrer noopener" className="link">
          {mm?.[1]}
        </a>,
      );
    } else if (m[6])
      out.push(
        <span key={key} className="chip chip-sm">
          {t}
        </span>,
      );
    last = at + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
