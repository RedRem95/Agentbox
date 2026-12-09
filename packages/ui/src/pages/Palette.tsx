import { MATCH_END, MATCH_START, type Project, type SearchResult } from "@agentbox/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api.ts";
import { Icon, type IconName, useToast } from "../components.tsx";
import { agentName } from "./Sessions.tsx";

/**
 * The command palette (Ctrl+K, Cmd+K or "/"): projects, sessions, tasks, settings, actions on
 * projects, and the chat history from the server.
 */

interface Item {
  key: string;
  group: string;
  label: string;
  detail?: string;
  icon: IconName;
  /** Where it goes (kept as a recent item), or what it does. */
  href?: string;
  external?: boolean;
  run?: () => void | Promise<void>;
  /** Extra words it is found by. */
  words?: string;
  snippet?: string | null;
}

const RECENT_KEY = "agentbox.palette.recent";
const PER_GROUP = 6;

const SETTINGS: [string, string][] = [
  ["general", "General"],
  ["agents", "Agents"],
  ["instructions", "Instructions & files"],
  ["plugins", "Plugins"],
  ["git", "Git"],
  ["tasks", "Tasks"],
  ["templates", "Templates"],
  ["runners", "Runners"],
  ["tokens", "Tokens"],
  ["webhooks", "Webhooks"],
  ["api", "API & MCP"],
  ["about", "About"],
];

const PROJECT_TABS: [string, string][] = [
  ["overview", "Overview"],
  ["tasks", "Tasks"],
  ["changes", "Changes"],
  ["knowledge", "Knowledge"],
  ["terminal", "Terminal"],
  ["agents", "Agents"],
  ["general", "General"],
];

function readRecent(): Item[] {
  try {
    return (JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]") as Item[]).slice(0, PER_GROUP);
  } catch {
    return [];
  }
}

function remember(item: Item) {
  if (!item.href || item.external) return;
  try {
    const keep = { ...item, group: "Recent", run: undefined };
    const next = [keep, ...readRecent().filter((r) => r.href !== item.href)].slice(0, PER_GROUP);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // private window
  }
}

const matches = (item: Item, words: string[]) => {
  const hay = `${item.label} ${item.detail ?? ""} ${item.words ?? ""}`.toLowerCase();
  return words.every((w) => hay.includes(w));
};

/** Opens on Ctrl+K / Cmd+K anywhere, and on "/" outside text fields. */
export function usePaletteShortcut(open: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        open();
        return;
      }
      const t = e.target as HTMLElement | null;
      const typing =
        t?.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t?.tagName ?? "");
      if (e.key === "/" && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        open();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);
}

function projectItems(p: Project, current: boolean): Item[] {
  const running = p.status === "running";
  const base = `/projects/${p.id}`;
  const items: Item[] = [
    {
      key: `box:${p.id}`,
      group: "Actions",
      label: `${running ? "Stop" : "Start"} the box: ${p.name}`,
      icon: running ? "stop" : "projects",
      words: `box ${running ? "stop" : "start run"} ${p.id}`,
      run: () => api.boxAction(p.id, running ? "stop" : "start").then(() => undefined),
    },
    {
      key: `task:${p.id}`,
      group: "Actions",
      label: `New task in ${p.name}`,
      icon: "tasks",
      href: `${base}?tab=tasks`,
      words: `task new ${p.id}`,
    },
    {
      key: `term:${p.id}`,
      group: "Actions",
      label: `Terminal: ${p.name}`,
      icon: "terminal",
      href: `${base}?tab=terminal`,
      words: `shell terminal ${p.id}`,
    },
    {
      key: `changes:${p.id}`,
      group: "Actions",
      label: `Changes: ${p.name}`,
      icon: "code",
      href: `${base}?tab=changes`,
      words: `diff review changes ${p.id}`,
    },
  ];
  if (p.desktop.enabled) {
    items.push({
      key: `desk:${p.id}`,
      group: "Actions",
      label: `Desktop: ${p.name}`,
      icon: "desktop",
      href: `${base}?tab=desktop`,
      words: `desktop vnc ${p.id}`,
    });
  }
  if (p.vscode.browser) {
    items.push({
      key: `code:${p.id}`,
      group: "Actions",
      label: `VS Code: ${p.name}`,
      icon: "code",
      href: api.codeUrl(p.id),
      external: true,
      words: `vscode editor code ${p.id}`,
    });
  }
  if (current) {
    for (const [tab, label] of PROJECT_TABS) {
      items.push({
        key: `tab:${p.id}:${tab}`,
        group: p.name,
        label,
        icon: "projects",
        href: tab === "overview" ? base : `${base}?tab=${tab}`,
        words: p.id,
      });
    }
  }
  return items;
}

function Snippet({ text }: { text: string }): ReactNode {
  const parts = text.split(new RegExp(`(${MATCH_START}[^${MATCH_END}]*${MATCH_END})`));
  return parts.map((part, i) =>
    part.startsWith(MATCH_START) ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: fixed parts of one string
      <mark key={i}>{part.slice(1, -1)}</mark>
    ) : (
      part
    ),
  );
}

export function Palette({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const qc = useQueryClient();
  const toast = useToast();
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 200);
    return () => clearTimeout(t);
  }, [q]);
  useEffect(() => {
    input.current?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = overflow;
    };
  }, []);

  const projects = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const sessions = useQuery({ queryKey: ["sessions", "all"], queryFn: () => api.sessions() });
  const tasks = useQuery({ queryKey: ["tasks", "all"], queryFn: () => api.tasks() });
  const messages = useQuery({
    queryKey: ["search", debounced],
    queryFn: () => api.search(debounced, ["message"]),
    enabled: [...debounced].length >= 3,
    staleTime: 10_000,
  });

  const notes = useQuery({
    queryKey: ["note-search", "all", debounced],
    queryFn: () => api.searchNotes(debounced),
    enabled: [...debounced].length >= 3,
    staleTime: 10_000,
  });
  const vaults = useQuery({
    queryKey: ["knowledge-vaults"],
    queryFn: api.knowledgeVaults,
    enabled: [...debounced].length >= 3,
  });

  const path = router.state.location.pathname;
  const currentProject = path.match(/^\/projects\/([^/]+)$/)?.[1];

  const items = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const ps = projects.data ?? [];
    const all: Item[] = [
      {
        key: "new-project",
        group: "Actions",
        label: "New project",
        icon: "plus",
        href: "/projects/new",
        words: "create add",
      },
      ...ps.flatMap((p) => projectItems(p, p.id === currentProject)),
      ...ps.map(
        (p): Item => ({
          key: `p:${p.id}`,
          group: "Projects",
          label: p.name,
          detail: p.description,
          icon: "projects",
          href: `/projects/${p.id}`,
          words: p.id,
        }),
      ),
      ...(sessions.data ?? []).map(
        (s): Item => ({
          key: `s:${s.id}`,
          group: "Sessions",
          label: s.title ?? s.name,
          detail: `${ps.find((p) => p.id === s.project)?.name ?? s.project} · ${agentName(s.agent)} · ${s.state}`,
          icon: "sessions",
          href: `/sessions/${s.id}`,
          words: `${s.name} ${s.cwd}`,
        }),
      ),
      ...(tasks.data ?? []).map(
        (t): Item => ({
          key: `t:${t.id}`,
          group: "Tasks",
          label: t.title,
          detail: `${ps.find((p) => p.id === t.project)?.name ?? t.project} · ${t.id} · ${t.state.replace("_", " ")}`,
          icon: "tasks",
          href: `/projects/${t.project}?tab=tasks`,
          words: `${t.id} ${t.prompt.slice(0, 300)}`,
        }),
      ),
      ...SETTINGS.map(
        ([tab, label]): Item => ({
          key: `settings:${tab}`,
          group: "Settings",
          label: `Settings › ${label}`,
          icon: "settings",
          href: tab === "general" ? "/settings" : `/settings?tab=${tab}`,
        }),
      ),
      ...(
        [
          ["/sessions", "Sessions"],
          ["/tasks", "Tasks"],
          ["/knowledge", "Knowledge"],
          ["/monitor", "Monitor"],
        ] as const
      ).map(
        ([href, label]): Item => ({
          key: `nav:${href}`,
          group: "Go to",
          label,
          icon:
            href === "/monitor"
              ? "monitor"
              : href === "/tasks"
                ? "tasks"
                : href === "/knowledge"
                  ? "knowledge"
                  : "sessions",
          href,
        }),
      ),
    ];
    let shown: Item[];
    if (!words.length) {
      const current = currentProject
        ? all.filter(
            (i) =>
              (i.group === "Actions" && i.key.endsWith(`:${currentProject}`)) ||
              i.key.startsWith(`tab:${currentProject}:`),
          )
        : [];
      shown = [...readRecent(), ...current, ...all.filter((i) => i.key === "new-project")];
    } else {
      shown = all.filter((i) => matches(i, words));
    }
    const groups = new Map<string, Item[]>();
    for (const i of shown) {
      const g = groups.get(i.group) ?? [];
      if (g.length < PER_GROUP) g.push(i);
      groups.set(i.group, g);
    }
    const out = [...groups.values()].flat();
    if (words.length && debounced === q.trim()) {
      const vaultOf = new Map((vaults.data ?? []).map((v) => [v.id, v]));
      for (const h of (notes.data ?? []).slice(0, 6)) {
        const v = vaultOf.get(h.vault);
        const search = `vault=${encodeURIComponent(h.vault)}&note=${encodeURIComponent(h.path)}`;
        out.push({
          key: `n:${h.vault}:${h.path}`,
          group: "Notes",
          label: `${h.title} · ${v?.name ?? h.vault}`,
          icon: "repo",
          href: v?.project
            ? `/projects/${v.project}?tab=knowledge&${search}`
            : `/knowledge?${search}`,
          snippet: h.snippet,
        });
      }
      for (const r of (messages.data?.results ?? []).slice(0, 8)) {
        out.push(messageItem(r));
      }
    }
    return out;
  }, [
    q,
    debounced,
    projects.data,
    sessions.data,
    tasks.data,
    messages.data,
    notes.data,
    vaults.data,
    currentProject,
  ]);

  // a new query starts at the top
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the query changes
  useEffect(() => setActive(0), [q]);
  useEffect(() => {
    list.current
      ?.querySelector<HTMLElement>(`[data-index="${active}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = async (item: Item | undefined) => {
    if (!item) return;
    remember(item);
    onClose();
    if (item.run) {
      try {
        await item.run();
        await qc.invalidateQueries({ queryKey: ["projects"] });
        toast(`${item.label}: done`);
      } catch (e) {
        toast((e as Error).message, true);
      }
      return;
    }
    if (item.external && item.href) window.open(item.href, "_blank", "noopener");
    else if (item.href) router.history.push(item.href);
  };

  let lastGroup = "";
  return (
    <div className="palette-bg">
      <button
        type="button"
        className="palette-scrim"
        aria-label="Close"
        tabIndex={-1}
        onClick={onClose}
      />
      <div className="palette" role="dialog" aria-modal="true" aria-label="Search and commands">
        <div className="palette-input">
          <Icon name="search" size={18} />
          <input
            ref={input}
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-activedescendant={items[active] ? `palette-${active}` : undefined}
            aria-autocomplete="list"
            value={q}
            placeholder="Search projects, sessions, tasks, chats …"
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              else if (e.key === "ArrowDown") {
                e.preventDefault();
                setActive((a) => Math.min(a + 1, items.length - 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActive((a) => Math.max(a - 1, 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                void choose(items[active]);
              }
            }}
          />
          <button type="button" className="palette-esc" onClick={onClose}>
            Esc
          </button>
        </div>
        <div className="palette-list" id="palette-list" role="listbox" ref={list}>
          {items.map((item, i) => {
            const head = item.group !== lastGroup ? item.group : null;
            lastGroup = item.group;
            return (
              <div key={item.key} role="presentation">
                {head && (
                  <div className="palette-group" role="presentation">
                    {head}
                  </div>
                )}
                <div
                  id={`palette-${i}`}
                  data-index={i}
                  role="option"
                  tabIndex={-1}
                  aria-selected={i === active}
                  className="palette-item"
                  onMouseMove={() => setActive(i)}
                  onClick={() => void choose(item)}
                  onKeyDown={() => {}}
                >
                  <Icon name={item.icon} size={16} />
                  <span className="stack grow" style={{ gap: 2, minWidth: 0 }}>
                    <span className="ellipsis">{item.label}</span>
                    {item.snippet ? (
                      <span className="small muted palette-snippet">
                        <Snippet text={item.snippet} />
                      </span>
                    ) : item.detail ? (
                      <span className="small muted ellipsis">{item.detail}</span>
                    ) : null}
                  </span>
                </div>
              </div>
            );
          })}
          {q.trim() && items.length === 0 && !messages.isFetching && (
            <p className="muted palette-empty">Nothing found.</p>
          )}
          {[...q.trim()].length > 0 && [...q.trim()].length < 3 && (
            <p className="small muted palette-empty">Chats are searched from three characters.</p>
          )}
        </div>
        <div className="palette-foot small muted">
          <span>↑↓ to choose · Enter to open</span>
          <span>Ctrl K or / anywhere</span>
        </div>
      </div>
    </div>
  );
}

function messageItem(r: SearchResult): Item {
  return {
    key: `m:${r.id}`,
    group: "In chats",
    label: `${r.title} · ${r.projectName}`,
    icon: "chat",
    href: r.session ? `/sessions/${r.session}` : `/projects/${r.project}`,
    snippet: r.snippet,
  };
}
