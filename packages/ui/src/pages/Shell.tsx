import { formatMemoryLabel } from "@agentbox/shared";
import { useQuery } from "@tanstack/react-query";
import { Link, useRouter, useRouterState } from "@tanstack/react-router";
import { type ReactNode, useCallback, useState } from "react";
import { api } from "../api.ts";
import { useAppBadge, useStandalone } from "../app.ts";
import { Icon, type IconName, Logo, ProjectDot, Wordmark } from "../components.tsx";
import { ACCENTS, applyAppearance, currentAccent, currentTheme } from "../theme.ts";
import { Palette, usePaletteShortcut } from "./Palette.tsx";
import { useLiveUpdates } from "./Sessions.tsx";
import { UpdateNotice, useUpdates, WhatsNewSheet } from "./Updates.tsx";

const NAV: {
  to: "/projects" | "/sessions" | "/tasks" | "/knowledge" | "/monitor" | "/settings";
  label: string;
  icon: IconName;
  /** In the phone's tab bar too (it has room for five). */
  phone: boolean;
}[] = [
  { to: "/projects", label: "Projects", icon: "projects", phone: true },
  { to: "/sessions", label: "Sessions", icon: "sessions", phone: true },
  { to: "/tasks", label: "Tasks", icon: "tasks", phone: true },
  { to: "/knowledge", label: "Knowledge", icon: "knowledge", phone: false },
  { to: "/monitor", label: "Monitor", icon: "monitor", phone: true },
  { to: "/settings", label: "Settings", icon: "settings", phone: true },
];

function useAppearance() {
  const [state, setState] = useState({ theme: currentTheme(), accent: currentAccent() });
  return {
    ...state,
    toggleTheme() {
      const theme = state.theme === "dark" ? "light" : "dark";
      applyAppearance(theme, state.accent);
      setState({ ...state, theme });
    },
    cycleAccent() {
      const i = ACCENTS.findIndex((a) => a.id === state.accent);
      const accent = ACCENTS[(i + 1) % ACCENTS.length]?.id ?? "signal";
      applyAppearance(state.theme, accent);
      setState({ ...state, accent });
    },
  };
}

export function Shell({ children }: { children: ReactNode }) {
  const path = useRouterState({ select: (s) => s.location.pathname });
  const projects = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const meta = useQuery({ queryKey: ["meta"], queryFn: api.meta, staleTime: 5 * 60_000 });
  const look = useAppearance();
  const updates = useUpdates();
  useLiveUpdates();
  const open = useQuery({
    queryKey: ["questions", "open"],
    queryFn: () => api.questions({ state: "open" }),
    refetchInterval: 60_000,
  });
  useAppBadge(open.data);
  const waiting = open.data?.length ?? 0;
  const proposals = useQuery({
    queryKey: ["proposals", "open-count"],
    queryFn: () => api.proposals({ state: "open" }),
    refetchInterval: 60_000,
  });
  const proposed = proposals.data?.length ?? 0;
  const badge = (to: string) =>
    to === "/sessions" && waiting > 0 ? (
      <span className="nav-badge" title={`${waiting} open questions`}>
        {waiting}
      </span>
    ) : to === "/knowledge" && proposed > 0 ? (
      <span className="nav-badge" title={`${proposed} knowledge proposals waiting`}>
        {proposed}
      </span>
    ) : null;
  const section = NAV.find((n) => path.startsWith(n.to)) ?? NAV[0];
  const accentLabel = ACCENTS.find((a) => a.id === look.accent)?.label ?? "";
  const host = meta.data?.host;
  const [palette, setPalette] = useState(false);
  const openPalette = useCallback(() => setPalette(true), []);
  usePaletteShortcut(openPalette);

  return (
    <div className="app">
      <header className="topbar">
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <BackButton path={path} />
          <Logo size={26} />
          <Wordmark size={17} cursor={false} />
          <span className="kicker ellipsis">{`// ${section?.label ?? ""}`}</span>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" className="icon-btn" onClick={openPalette} aria-label="Search">
            <Icon name="search" />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={look.toggleTheme}
            aria-label={look.theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
          >
            <Icon name={look.theme === "dark" ? "sun" : "moon"} />
          </button>
        </div>
      </header>

      <nav aria-label="Main" className="side">
        <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "0 8px" }}>
          <Logo />
          <div className="stack" style={{ gap: 5 }}>
            <Wordmark />
            <span className="kicker">{`control // ${host?.name ?? "server"}`}</span>
          </div>
        </div>
        <button type="button" className="side-search" onClick={openPalette}>
          <Icon name="search" size={16} />
          <span className="grow">Search</span>
          <kbd>Ctrl K</kbd>
        </button>
        <div className="nav-list">
          {NAV.map((n) => (
            <Link
              key={n.to}
              to={n.to}
              className="nav-item"
              aria-current={path.startsWith(n.to) ? "page" : undefined}
            >
              <Icon name={n.icon} />
              <span>{n.label}</span>
              {badge(n.to)}
            </Link>
          ))}
        </div>
        <div className="nav-list">
          <span className="kicker" style={{ padding: "0 10px 6px" }}>
            {"// projects"}
          </span>
          {projects.data?.map((p) => (
            <Link
              key={p.id}
              to="/projects/$projectId"
              params={{ projectId: p.id }}
              className="side-project"
              aria-current={path === `/projects/${p.id}` ? "page" : undefined}
            >
              <ProjectDot status={p.status} waiting={open.data?.some((q) => q.project === p.id)} />
              <span className="ellipsis">{p.name}</span>
            </Link>
          ))}
          {projects.data?.length === 0 && (
            <span className="muted small" style={{ padding: "0 10px" }}>
              None yet
            </span>
          )}
        </div>
        <div className="side-foot">
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className="btn"
              style={{ flex: 1, justifyContent: "flex-start", gap: 8, padding: "0 12px" }}
              onClick={look.toggleTheme}
            >
              <Icon name={look.theme === "dark" ? "sun" : "moon"} size={16} />
              {look.theme === "dark" ? "Light" : "Dark"}
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={look.cycleAccent}
              aria-label={`Accent: ${accentLabel}. Switch accent`}
              title={`Accent: ${accentLabel}`}
            >
              <span
                style={{
                  width: 14,
                  height: 14,
                  background: "var(--accent)",
                  boxShadow: "4px 4px 0 var(--hot)",
                }}
              />
            </button>
          </div>
          <div className="server-box">
            <span className="kicker" style={{ color: "var(--accent-text)" }}>
              {`// server ${host?.name ?? ""}`}
            </span>
            {host && (
              <span>
                {host.cpus} cores · {formatMemoryLabel(host.memoryGb)} ·{" "}
                {host.kvm ? "KVM" : "no KVM"}
              </span>
            )}
            <span className="mono" style={{ fontSize: 11 }}>
              agentbox {meta.data?.version ?? ""}
            </span>
            {meta.data?.codename && (
              <span className="mono" style={{ fontSize: 11 }}>
                “{meta.data.codename}”
              </span>
            )}
            {updates.data?.available && updates.data.latest && (
              <Link
                to="/settings"
                search={{ tab: "about" }}
                className="mono"
                style={{ fontSize: 11 }}
              >
                {updates.data.latest.version} is out
              </Link>
            )}
          </div>
        </div>
      </nav>

      <nav aria-label="Main" className="tabbar">
        {NAV.filter((n) => n.phone).map((n) => (
          <Link
            key={n.to}
            to={n.to}
            className="nav-item"
            aria-current={path.startsWith(n.to) ? "page" : undefined}
          >
            <Icon name={n.icon} size={22} />
            <span>{n.label}</span>
            {badge(n.to)}
          </Link>
        ))}
      </nav>

      <main className="main">
        <UpdateNotice />
        {children}
      </main>
      <WhatsNewSheet />
      {palette && <Palette onClose={() => setPalette(false)} />}
    </div>
  );
}

/**
 * The installed app has no browser bar: on pages below a section (a session, a project) the top
 * bar gets a back button. It goes back in history, or up to the section on a fresh start.
 */
function BackButton({ path }: { path: string }) {
  const router = useRouter();
  const standalone = useStandalone();
  const parts = path.split("/").filter(Boolean);
  if (!standalone || parts.length < 2) return null;
  return (
    <button
      type="button"
      className="icon-btn back-btn"
      aria-label="Back"
      onClick={() => {
        if (router.history.canGoBack()) router.history.back();
        else void router.navigate({ to: `/${parts[0]}` });
      }}
    >
      <Icon name="back" />
    </button>
  );
}
