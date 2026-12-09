import {
  AGENT_IDS,
  type AgentId,
  KNOWLEDGE_LEVEL_LABELS,
  KNOWLEDGE_LEVELS,
  type KnowledgeLevel,
  type KnowledgeRule,
  type KnowledgeVault,
  MATCH_END,
  MATCH_START,
  type Note,
  type NoteSummary,
  type Project,
} from "@agentbox/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Fragment, type ReactNode, useState } from "react";
import { api } from "../api.ts";
import { ago, ErrorAlert, Field, Spinner, Switch, useToast } from "../components.tsx";
import { Copyable } from "./Box.tsx";
import { agentName } from "./Sessions.tsx";

/**
 * Knowledge (docs/CONCEPTS.md › Knowledge): Project › Knowledge shows the vaults a project's
 * agents reach, Settings › Knowledge all vaults with who may do what. Both browse notes (rendered
 * with [[links]] and backlinks), search, history, editing, and agents' proposals to approve.
 */

const LEVEL_SHORT: Record<string, string> = {
  read: "agents read",
  notebook: "agents read, write the notebook",
  propose: "agents read, write the notebook, propose",
};

type AnyVault = KnowledgeVault & { level?: KnowledgeLevel };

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
    <VaultBrowser
      vaults={vaults.data ?? []}
      vault={vault}
      note={wantNote}
      ownProject={p.id}
      open={open}
    />
  );
}

/** A vault's notes on the left, the open note (or proposal, editor) on the right. */
export function VaultBrowser({
  vaults,
  vault,
  note,
  ownProject,
  open,
  title = "Knowledge",
}: {
  vaults: AnyVault[];
  vault: AnyVault;
  note: string | null;
  ownProject?: string;
  open: (vault: string, note: string | null) => void;
  title?: string;
}) {
  const proposalId = note?.startsWith("+proposal:") ? Number(note.slice(10)) : null;
  return (
    <div className={`knowledge${note ? " knowledge-open" : ""}`}>
      <NoteList
        vaults={vaults}
        vault={vault}
        selected={note}
        ownProject={ownProject}
        title={title}
        onVault={(v) => open(v, null)}
        onOpen={(n) => open(vault.id, n)}
      />
      <section className="card knowledge-note">
        {note === "+new" ? (
          <NoteEditor vault={vault.id} note={null} onDone={(path) => open(vault.id, path)} />
        ) : note === "+graph" ? (
          <GraphView vault={vault.id} onOpen={(n) => open(vault.id, n)} />
        ) : proposalId ? (
          <ProposalView key={proposalId} id={proposalId} onOpen={(n) => open(vault.id, n)} />
        ) : note ? (
          <NoteView
            key={note}
            vault={vault.id}
            path={note}
            onOpen={(n) => open(vault.id, n)}
            onGone={() => open(vault.id, null)}
          />
        ) : (
          <div className="stack" style={{ gap: 8 }}>
            <h2 className="h2">{vault.name}</h2>
            {vault.description && <span className="small muted">{vault.description}</span>}
            <span className="small muted">
              {vault.kind === "project" ? "A project's own vault" : "A global vault"}
              {vault.level ? ` · ${LEVEL_SHORT[vault.level] ?? vault.level}` : ""} · {vault.notes}{" "}
              notes
            </span>
            <p className="small">
              <strong>knowledge/</strong> holds what is settled: decisions, how to build and run
              things, pitfalls, conventions. Agents change it through proposals you approve.{" "}
              <strong>notebook/</strong> is the agents' scratch pad; they write and delete there
              freely. Pick a note, search, or start one.
            </p>
            {ownProject && <ObsidianHint vault={vault} />}
          </div>
        )}
      </section>
    </div>
  );
}

function NoteList({
  vaults,
  vault,
  selected,
  ownProject,
  title,
  onVault,
  onOpen,
}: {
  vaults: AnyVault[];
  vault: AnyVault;
  selected: string | null;
  ownProject?: string;
  title: string;
  onVault: (id: string) => void;
  onOpen: (path: string) => void;
}) {
  const [q, setQ] = useState("");
  const notes = useQuery({ queryKey: ["notes", vault.id], queryFn: () => api.notes(vault.id) });
  const waiting = useQuery({
    queryKey: ["proposals", vault.id, "open"],
    queryFn: () => api.proposals({ vault: vault.id, state: "open" }),
  });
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
        <h2 className="h2">{title}</h2>
        <span className="inline" style={{ gap: 12 }}>
          <button type="button" className="link" onClick={() => onOpen("+graph")}>
            Graph
          </button>
          <button type="button" className="link" onClick={() => onOpen("+new")}>
            New note
          </button>
        </span>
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
                  {v.project && v.project === ownProject ? `${v.name} (this project)` : v.name}
                </option>
              ))}
            </select>
          )}
        </Field>
      )}
      {(waiting.data?.length ?? 0) > 0 && (
        <div className="stack proposals-waiting" style={{ gap: 4 }}>
          <span className="kicker">{`// waiting for you (${waiting.data?.length})`}</span>
          <div className="note-items">
            {waiting.data?.map((pr) => (
              <button
                key={pr.id}
                type="button"
                className="note-item"
                aria-pressed={selected === `+proposal:${pr.id}`}
                onClick={() => onOpen(`+proposal:${pr.id}`)}
              >
                <span className="note-title">
                  {pr.action === "delete" ? "Delete" : pr.before === null ? "New" : "Change"}{" "}
                  {pr.path.split("/").slice(1).join("/").replace(/\.md$/, "")}
                </span>
                <span className="small muted ellipsis">
                  {pr.agent ? agentName(pr.agent as AgentId) : "An agent"} · {ago(pr.createdAt)}
                  {pr.reason ? ` · ${pr.reason}` : ""}
                </span>
              </button>
            ))}
          </div>
        </div>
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

// ---------------------------------------------------------------- graph

/** A stable number in [0, 1) from a string, so the layout is the same on every load. */
function seed(s: string): number {
  let h = 2166136261;
  for (const ch of s) h = Math.imul(h ^ (ch.codePointAt(0) ?? 0), 16777619);
  return ((h >>> 0) % 100_000) / 100_000;
}

/** Positions for the notes: repulsion between all, springs along links, a pull to the middle. */
function layout(nodes: string[], edges: [string, string][], w: number, h: number) {
  const pos = new Map(
    nodes.map((n) => {
      const a = seed(n) * Math.PI * 2;
      const r = 0.25 + seed(`${n}#r`) * 0.2;
      return [n, { x: w / 2 + Math.cos(a) * r * w, y: h / 2 + Math.sin(a) * r * h }];
    }),
  );
  const k = Math.sqrt((w * h) / Math.max(nodes.length, 1)) * 0.6;
  for (let step = 0; step < 300; step++) {
    const force = new Map(nodes.map((n) => [n, { x: 0, y: 0 }]));
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = pos.get(nodes[i] as string) as { x: number; y: number };
        const b = pos.get(nodes[j] as string) as { x: number; y: number };
        const dx = a.x - b.x || 0.01;
        const dy = a.y - b.y || 0.01;
        const d2 = Math.max(dx * dx + dy * dy, 1);
        const f = (k * k) / d2;
        const fa = force.get(nodes[i] as string) as { x: number; y: number };
        const fb = force.get(nodes[j] as string) as { x: number; y: number };
        fa.x += dx * f * 0.05;
        fa.y += dy * f * 0.05;
        fb.x -= dx * f * 0.05;
        fb.y -= dy * f * 0.05;
      }
    }
    for (const [from, to] of edges) {
      const a = pos.get(from);
      const b = pos.get(to);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const f = ((d - k) / d) * 0.05;
      const fa = force.get(from) as { x: number; y: number };
      const fb = force.get(to) as { x: number; y: number };
      fa.x += dx * f;
      fa.y += dy * f;
      fb.x -= dx * f;
      fb.y -= dy * f;
    }
    const cool = 1 - step / 300;
    for (const n of nodes) {
      const p = pos.get(n) as { x: number; y: number };
      const f = force.get(n) as { x: number; y: number };
      f.x += (w / 2 - p.x) * 0.01;
      f.y += (h / 2 - p.y) * 0.01;
      const len = Math.sqrt(f.x * f.x + f.y * f.y) || 1;
      const max = 12 * cool + 0.5;
      p.x = Math.min(w - 70, Math.max(70, p.x + (f.x / len) * Math.min(len, max)));
      p.y = Math.min(h - 24, Math.max(24, p.y + (f.y / len) * Math.min(len, max)));
    }
  }
  return pos;
}

function GraphView({ vault, onOpen }: { vault: string; onOpen: (path: string) => void }) {
  const graph = useQuery({
    queryKey: ["vault-graph", vault],
    queryFn: () => api.vaultGraph(vault),
  });
  if (graph.isPending) return <Spinner />;
  if (graph.isError) return <ErrorAlert error={graph.error} />;
  const { nodes, edges } = graph.data;
  if (!nodes.length) return <p className="muted">No notes yet.</p>;
  const w = 640;
  const h = 440;
  const pos = layout(
    nodes.map((n) => n.path),
    edges.map((e) => [e.from, e.to]),
    w,
    h,
  );
  const degree = new Map<string, number>();
  for (const e of edges) {
    degree.set(e.from, (degree.get(e.from) ?? 0) + 1);
    degree.set(e.to, (degree.get(e.to) ?? 0) + 1);
  }
  return (
    <div className="stack" style={{ gap: 8 }}>
      <h2 className="h2">Graph</h2>
      <span className="small muted">
        {nodes.length} notes, {edges.length} links. Bright: knowledge/, dim: notebook/. Click a note
        to open it.
      </span>
      <svg viewBox={`0 0 ${w} ${h}`} className="graph" role="img" aria-label="Links between notes">
        {edges.map((e) => {
          const a = pos.get(e.from);
          const b = pos.get(e.to);
          return a && b ? (
            <line
              key={`${e.from}>${e.to}`}
              x1={a.x}
              y1={a.y}
              x2={b.x}
              y2={b.y}
              className="graph-edge"
            />
          ) : null;
        })}
        {nodes.map((n) => {
          const p = pos.get(n.path) as { x: number; y: number };
          const r = 5 + Math.min(degree.get(n.path) ?? 0, 6);
          return (
            // biome-ignore lint/a11y/useSemanticElements: an SVG node can't be a button element
            <g
              key={n.path}
              role="button"
              tabIndex={0}
              className={`graph-node graph-${n.area}`}
              onClick={() => onOpen(n.path)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") onOpen(n.path);
              }}
            >
              <circle cx={p.x} cy={p.y} r={r} />
              <text
                x={p.x}
                y={p.y - r - 4}
                textAnchor={p.x < w * 0.2 ? "start" : p.x > w * 0.8 ? "end" : "middle"}
              >
                {n.title.length > 28 ? `${n.title.slice(0, 27)}…` : n.title}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

// ---------------------------------------------------------------- proposals

function ProposalView({ id, onOpen }: { id: number; onOpen: (path: string) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const list = useQuery({ queryKey: ["proposals", "all"], queryFn: () => api.proposals() });
  const pr = list.data?.find((x) => x.id === id);
  if (list.isPending) return <Spinner />;
  if (!pr) return <p className="muted">This proposal is gone.</p>;
  const decide = async (approve: boolean) => {
    setBusy(true);
    try {
      const r = await api.decideProposal(pr.id, approve);
      await qc.invalidateQueries({ queryKey: ["proposals"] });
      await qc.invalidateQueries({ queryKey: ["notes", pr.vault] });
      await qc.invalidateQueries({ queryKey: ["note", pr.vault, pr.path] });
      toast(
        r.state === "applied"
          ? `${pr.path} changed`
          : r.state === "conflict"
            ? "The note changed in the meantime; not applied"
            : "Rejected",
        r.state === "conflict",
      );
      if (r.state === "applied" && pr.action !== "delete") onOpen(pr.path);
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="stack" style={{ gap: 12 }}>
      <div className="stack" style={{ gap: 4 }}>
        <h2 className="h2">
          {pr.action === "delete" ? "Delete" : pr.before === null ? "New note" : "Change"}:{" "}
          <span className="mono">{pr.path}</span>
        </h2>
        <span className="small muted">
          {pr.agent ? agentName(pr.agent as AgentId) : "An agent"}
          {pr.session && (
            <>
              {" · "}
              <Link to="/sessions/$sessionId" params={{ sessionId: pr.session }} className="link">
                its session
              </Link>
            </>
          )}
          {pr.task ? ` · task ${pr.task}` : ""} · {ago(pr.createdAt)} · {pr.state}
        </span>
      </div>
      {pr.reason && <p className="small">{pr.reason}</p>}
      <Diff before={pr.before ?? ""} after={pr.content ?? ""} />
      {pr.state === "open" ? (
        <div className="actions">
          <button type="button" className="btn" disabled={busy} onClick={() => void decide(false)}>
            Reject
          </button>
          <button
            type="button"
            className="btn btn-p"
            disabled={busy}
            onClick={() => void decide(true)}
          >
            {busy && <Spinner />} Approve
          </button>
        </div>
      ) : (
        <span className="small muted">
          {pr.state} by {pr.decidedBy?.name ?? "—"} {pr.decidedAt ? ago(pr.decidedAt) : ""}
        </span>
      )}
    </div>
  );
}

/** Line diff (longest common subsequence), with a few lines of context around changes. */
export function Diff({ before, after }: { before: string; after: string }) {
  const a = before ? before.split("\n") : [];
  const b = after ? after.split("\n") : [];
  const rows: { kind: " " | "-" | "+"; text: string }[] = [];
  if (a.length * b.length > 400_000) {
    for (const t of a) rows.push({ kind: "-", text: t });
    for (const t of b) rows.push({ kind: "+", text: t });
  } else {
    const dp: number[][] = Array.from({ length: a.length + 1 }, () =>
      new Array(b.length + 1).fill(0),
    );
    for (let i = a.length - 1; i >= 0; i--) {
      for (let j = b.length - 1; j >= 0; j--) {
        (dp[i] as number[])[j] =
          a[i] === b[j]
            ? ((dp[i + 1] as number[])[j + 1] as number) + 1
            : Math.max((dp[i + 1] as number[])[j] as number, (dp[i] as number[])[j + 1] as number);
      }
    }
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) {
        rows.push({ kind: " ", text: a[i] as string });
        i++;
        j++;
      } else if (
        i < a.length &&
        (j >= b.length ||
          ((dp[i + 1] as number[])[j] as number) >= ((dp[i] as number[])[j + 1] as number))
      ) {
        rows.push({ kind: "-", text: a[i++] as string });
      } else {
        rows.push({ kind: "+", text: b[j++] as string });
      }
    }
  }
  const near = rows.map((_, k) =>
    rows.slice(Math.max(0, k - 3), k + 4).some((r) => r.kind !== " "),
  );
  const lines = rows.map((r, k) => ({
    ...r,
    id: k,
    show: near[k] ? "line" : k > 0 && near[k - 1] ? "gap" : null,
  }));
  return (
    <pre className="pre note-diff">
      {lines.map((r) =>
        r.show === "line" ? (
          <span
            key={r.id}
            className={`note-diff-line${r.kind === "+" ? " diff-add" : r.kind === "-" ? " diff-del" : ""}`}
          >
            {`${r.kind} ${r.text}\n`}
          </span>
        ) : r.show === "gap" ? (
          <span key={r.id} className="note-diff-line muted">
            {"⋯\n"}
          </span>
        ) : null,
      )}
    </pre>
  );
}

// ---------------------------------------------------------------- Settings › Knowledge

export function KnowledgeSettings({ vault: wantVault, note }: { vault?: string; note?: string }) {
  const navigate = useNavigate();
  const vaults = useQuery({ queryKey: ["knowledge-vaults"], queryFn: api.knowledgeVaults });
  const vault = vaults.data?.find((v) => v.id === wantVault) ?? null;
  const go = (v: string | null, n: string | null = null) =>
    void navigate({
      to: "/settings",
      search: { tab: "knowledge", ...(v ? { vault: v } : {}), ...(n ? { note: n } : {}) },
      replace: true,
    });
  if (vaults.isPending) return <Spinner />;
  if (vaults.isError) return <ErrorAlert error={vaults.error} />;
  if (vault) {
    return (
      <div className="stack" style={{ gap: 16 }}>
        <button
          type="button"
          className="link"
          style={{ alignSelf: "start" }}
          onClick={() => go(null)}
        >
          All vaults
        </button>
        <VaultBrowser
          vaults={[vault]}
          vault={vault}
          note={note ?? null}
          open={(v, n) => go(v, n)}
          title={vault.name}
        />
        <div className="grid2">
          <VaultSettings vault={vault} onDeleted={() => go(null)} />
          <RulesCard vault={vault} />
          <ObsidianCard vault={vault} />
        </div>
      </div>
    );
  }
  return (
    <div className="grid2">
      <section className="card">
        <h2 className="h2">Knowledge vaults</h2>
        <span className="small muted">
          Every project has a vault of its own. Global vaults (coding standards, a topic) can be
          read by several projects; who reads and writes which vault is set per vault.
        </span>
        <div className="note-items">
          {vaults.data?.map((v) => (
            <button key={v.id} type="button" className="note-item" onClick={() => go(v.id)}>
              <span className="note-title">
                {v.name}
                {v.openProposals > 0 && (
                  <span className="chip chip-sm">{v.openProposals} waiting</span>
                )}
              </span>
              <span className="small muted">
                <span className="mono">{v.id}</span> · {v.kind === "project" ? "project" : "global"}{" "}
                · {v.notes} notes{v.autoApprove ? " · proposals apply at once" : ""}
              </span>
            </button>
          ))}
        </div>
      </section>
      <NewVaultCard onCreated={(id) => go(id)} />
    </div>
  );
}

function NewVaultCard({ onCreated }: { onCreated: (id: string) => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [id, setId] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState<unknown>(null);
  const suggested = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const vid = id || suggested;
  return (
    <form
      className="card stack"
      style={{ gap: 12 }}
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        try {
          await api.createVault({ id: vid, name: name.trim(), description: description.trim() });
          await qc.invalidateQueries({ queryKey: ["knowledge-vaults"] });
          await qc.invalidateQueries({ queryKey: ["project-knowledge"] });
          onCreated(vid);
        } catch (err) {
          setError(err);
        }
      }}
    >
      <h2 className="h2">New global vault</h2>
      <span className="small muted">
        Every project's agents can read it; change that in its access rules. Mark a note in
        knowledge/ with <code>always: true</code> and it goes into every agent's instructions.
      </span>
      <div className="fields">
        <Field label="Name">
          {(fid) => (
            <input
              id={fid}
              className="input"
              value={name}
              placeholder="Coding standards"
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>
        <Field label="ID">
          {(fid) => (
            <input
              id={fid}
              className="input mono"
              value={id}
              placeholder={suggested || "coding-standards"}
              onChange={(e) => setId(e.target.value.toLowerCase())}
            />
          )}
        </Field>
      </div>
      <Field label="Description">
        {(fid) => (
          <input
            id={fid}
            className="input"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        )}
      </Field>
      <ErrorAlert error={error} />
      <div className="actions">
        <button type="submit" className="btn btn-p" disabled={!name.trim() || vid.length < 2}>
          Add vault
        </button>
      </div>
    </form>
  );
}

function ObsidianHint({ vault }: { vault: AnyVault }) {
  return (
    <span className="small muted">
      Read it in Obsidian too:{" "}
      <Link to="/settings" search={{ tab: "knowledge", vault: vault.id }} className="link">
        clone URL and steps
      </Link>
      .
    </span>
  );
}

/** How to open a vault in Obsidian (or any git client) on your own devices. */
export function ObsidianCard({
  vault,
}: {
  vault: { id: string; kind: string; project: string | null };
}) {
  const meta = useQuery({ queryKey: ["meta"], queryFn: api.meta, staleTime: 5 * 60_000 });
  const base = (meta.data?.publicUrl ?? window.location.origin).replace(/\/+$/, "");
  const url = `${base}/git/knowledge/${vault.id}.git`;
  return (
    <section className="card">
      <h2 className="h2">Open in Obsidian</h2>
      <span className="small muted">
        The vault is a git repository: clone it, open the folder as a vault in Obsidian, and keep it
        in sync with the Obsidian Git plugin (or any git client). What you push counts as approved
        and is in the agents' search at once.
      </span>
      <Copyable label="Clone URL" value={url} />
      <ol className="small steps">
        <li>
          Make a token in{" "}
          <Link to="/settings" search={{ tab: "tokens" }} className="link">
            Settings › Tokens
          </Link>
          : "read" to only read, "manage" to push too
          {vault.kind === "project" && vault.project
            ? `; it may be limited to ${vault.project}`
            : ""}
          .
        </li>
        <li>
          <code>git clone {url.replace("://", "://agentbox:<token>@")}</code>
        </li>
        <li>Obsidian › Open folder as vault, then pull and push with the Obsidian Git plugin.</li>
      </ol>
    </section>
  );
}

function VaultSettings({ vault, onDeleted }: { vault: KnowledgeVault; onDeleted: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const refresh = () => qc.invalidateQueries({ queryKey: ["knowledge-vaults"] });
  return (
    <section className="card">
      <h2 className="h2">Vault</h2>
      <span className="small muted">
        <span className="mono">{vault.id}</span> ·{" "}
        {vault.kind === "project" ? `the vault of project ${vault.project}` : "global"}
      </span>
      <div className="check-row">
        <span className="stack">
          <strong>Apply proposals without asking</strong>
          <span className="small muted">
            Agents' changes to knowledge/ go in at once instead of waiting for your approval. They
            stay in the history.
          </span>
        </span>
        <Switch
          label="Apply proposals without asking"
          checked={vault.autoApprove}
          onChange={async (autoApprove) => {
            try {
              await api.updateVault(vault.id, { autoApprove });
              await refresh();
            } catch (e) {
              toast((e as Error).message, true);
            }
          }}
        />
      </div>
      {vault.kind === "global" && (
        <div>
          <button
            type="button"
            className="link link-bad small"
            onClick={async () => {
              if (!confirm(`Delete the vault ${vault.name} with all its notes and history?`))
                return;
              try {
                await api.deleteVault(vault.id);
                await refresh();
                onDeleted();
              } catch (e) {
                toast((e as Error).message, true);
              }
            }}
          >
            Delete vault
          </button>
        </div>
      )}
    </section>
  );
}

function RulesCard({ vault }: { vault: KnowledgeVault }) {
  const qc = useQueryClient();
  const toast = useToast();
  const projects = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const rules = useQuery({
    queryKey: ["vault-rules", vault.id],
    queryFn: () => api.vaultRules(vault.id),
  });
  const [draft, setDraft] = useState<KnowledgeRule[] | null>(null);
  const list = draft ?? rules.data?.rules ?? [];
  const set = (i: number, patch: Partial<KnowledgeRule>) =>
    setDraft(list.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <section className="card">
      <h2 className="h2">Who may do what</h2>
      <span className="small muted">
        Per project and agent; the most specific rule wins. Without a rule, a project's agents may
        propose in their own vault and see no other. People can always read and write.
      </span>
      {rules.isPending && <Spinner />}
      {rules.data && list.length === 0 && (
        <span className="small">
          {vault.kind === "project"
            ? `No rules: ${vault.project}'s agents may propose here, other projects see nothing.`
            : "No rules: no project's agents see this vault."}
        </span>
      )}
      {list.map((r, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: rows of one editable list
        <div key={i} className="rule-row">
          <select
            className="input"
            aria-label="Project"
            value={r.project}
            onChange={(e) => set(i, { project: e.target.value })}
          >
            <option value="*">Every project</option>
            {projects.data?.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <select
            className="input"
            aria-label="Agent"
            value={r.agent}
            onChange={(e) => set(i, { agent: e.target.value })}
          >
            <option value="*">Every agent</option>
            {AGENT_IDS.map((a) => (
              <option key={a} value={a}>
                {agentName(a)}
              </option>
            ))}
          </select>
          <select
            className="input"
            aria-label="May"
            value={r.level}
            onChange={(e) => set(i, { level: e.target.value as KnowledgeLevel })}
          >
            {KNOWLEDGE_LEVELS.map((l) => (
              <option key={l} value={l}>
                {KNOWLEDGE_LEVEL_LABELS[l]}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="link link-bad small"
            onClick={() => setDraft(list.filter((_, j) => j !== i))}
          >
            Remove
          </button>
        </div>
      ))}
      <div className="actions">
        <button
          type="button"
          className="btn"
          onClick={() => setDraft([...list, { project: "*", agent: "*", level: "read" }])}
        >
          Add rule
        </button>
        <button
          type="button"
          className="btn btn-p"
          disabled={!draft}
          onClick={async () => {
            try {
              await api.setVaultRules(vault.id, list);
              setDraft(null);
              await qc.invalidateQueries({ queryKey: ["vault-rules", vault.id] });
              await qc.invalidateQueries({ queryKey: ["project-knowledge"] });
              toast("Rules saved");
            } catch (e) {
              toast((e as Error).message, true);
            }
          }}
        >
          Save rules
        </button>
      </div>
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
