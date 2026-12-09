import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  redirect,
} from "@tanstack/react-router";
import { AuthGate } from "./pages/Auth.tsx";
import { KnowledgePage } from "./pages/Knowledge.tsx";
import { MonitorPage, type MonitorTab } from "./pages/Monitor.tsx";
import { SETTINGS_TABS, SettingsPage, type SettingsTab } from "./pages/Other.tsx";
import { PROJECT_TABS, ProjectPage, type ProjectTab } from "./pages/Project.tsx";
import { ProjectsPage } from "./pages/Projects.tsx";
import { SessionPage, SessionsPage } from "./pages/Sessions.tsx";
import { Shell } from "./pages/Shell.tsx";
import { TasksPage } from "./pages/Tasks.tsx";

const rootRoute = createRootRoute({
  component: () => (
    <AuthGate>
      <Shell>
        <Outlet />
      </Shell>
    </AuthGate>
  ),
  notFoundComponent: () => (
    <div className="page">
      <h1 className="h1">Not found</h1>
      <p className="muted">This page does not exist.</p>
    </div>
  ),
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  beforeLoad: () => {
    throw redirect({ to: "/projects" });
  },
});

const projectsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/projects",
  component: () => <ProjectsPage />,
});

export const newProjectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/projects/new",
  validateSearch: (s: Record<string, unknown>): { repo?: string } =>
    typeof s.repo === "string" ? { repo: s.repo } : {},
  component: () => <ProjectsPage creating />,
});

const TABS: ProjectTab[] = PROJECT_TABS.map((t) => t.id);
export const projectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/projects/$projectId",
  validateSearch: (
    s: Record<string, unknown>,
  ): { tab?: ProjectTab; task?: string; vault?: string; note?: string } => ({
    ...(TABS.includes(s.tab as ProjectTab) ? { tab: s.tab as ProjectTab } : {}),
    ...(s.tab === "changes" && typeof s.task === "string" && /^t[0-9a-f]+$/.test(s.task)
      ? { task: s.task }
      : {}),
    ...(s.tab === "knowledge" && typeof s.vault === "string" && /^[a-z0-9-]{1,80}$/.test(s.vault)
      ? { vault: s.vault }
      : {}),
    ...(s.tab === "knowledge" && typeof s.note === "string" && s.note.length <= 300
      ? { note: s.note }
      : {}),
  }),
  component: () => <ProjectPage />,
});

const sessionsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sessions",
  component: SessionsPage,
});
export const sessionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sessions/$sessionId",
  component: SessionPage,
});
const tasksRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/tasks",
  component: TasksPage,
});
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const knowledgeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/knowledge",
  validateSearch: (s: Record<string, unknown>): { vault?: string; note?: string } => ({
    ...(str(s.vault) && /^[a-z0-9-]{1,80}$/.test(s.vault as string) ? { vault: str(s.vault) } : {}),
    ...(str(s.note) && (s.note as string).length <= 300 ? { note: str(s.note) } : {}),
  }),
  component: KnowledgePage,
});
export const monitorRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/monitor",
  validateSearch: (
    s: Record<string, unknown>,
  ): { tab?: MonitorTab; c?: string; runner?: string } => ({
    ...(s.tab === "system" || s.tab === "containers" || s.tab === "agents" || s.tab === "audit"
      ? { tab: s.tab }
      : {}),
    ...(str(s.c) ? { c: str(s.c) } : {}),
    ...(str(s.runner) ? { runner: str(s.runner) } : {}),
  }),
  component: MonitorPage,
});
export const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  validateSearch: (
    s: Record<string, unknown>,
  ): { tab?: SettingsTab; plugin?: string; github?: string } => ({
    ...(SETTINGS_TABS.includes(s.tab as SettingsTab) && s.tab !== "general"
      ? { tab: s.tab as SettingsTab }
      : {}),
    ...(str(s.plugin) ? { plugin: str(s.plugin) } : {}),
    ...(str(s.github) ? { github: str(s.github) } : {}),
  }),
  component: SettingsPage,
});

const routeTree = rootRoute.addChildren([
  indexRoute,
  projectsRoute,
  newProjectRoute,
  projectRoute,
  sessionsRoute,
  sessionRoute,
  tasksRoute,
  knowledgeRoute,
  monitorRoute,
  settingsRoute,
]);

export const router = createRouter({ routeTree, defaultPreload: "intent" });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
