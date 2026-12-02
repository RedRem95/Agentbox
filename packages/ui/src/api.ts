import type {
  AuditEvent,
  AuthState,
  BoxStatus,
  Draft,
  DraftRequest,
  Follow,
  Helper,
  HelperInput,
  HelperPatch,
  Lease,
  Meta,
  Monitor,
  PluginInfo,
  Project,
  ProjectCreate,
  ProjectPatch,
  RepoInput,
  RepoPatch,
  Suggestions,
} from "@agentbox/shared";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  as: "json" | "text" = "json",
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "offline", "The agentbox server can't be reached.");
  }
  if (res.status === 204) return undefined as T;
  if (as === "text" && res.ok) return (await res.text()) as T;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith("/api/v1/auth/")) onUnauthorized();
    throw new ApiError(
      res.status,
      data?.error?.code ?? "error",
      data?.error?.message ?? `Request failed (${res.status})`,
    );
  }
  return data as T;
}

const enc = encodeURIComponent;

export const api = {
  authState: () => request<AuthState>("GET", "/api/v1/auth/state"),
  setup: (setupCode: string, username: string, password: string) =>
    request<{ user: { name: string } }>("POST", "/api/v1/auth/setup", {
      setupCode,
      username,
      password,
    }),
  login: (username: string, password: string) =>
    request<{ user: { name: string } }>("POST", "/api/v1/auth/login", { username, password }),
  logout: () => request<void>("POST", "/api/v1/auth/logout"),
  meta: () => request<Meta>("GET", "/api/v1/meta"),
  projects: () => request<Project[]>("GET", "/api/v1/projects"),
  project: (id: string) => request<Project>("GET", `/api/v1/projects/${enc(id)}`),
  createProject: (p: ProjectCreate) => request<Project>("POST", "/api/v1/projects", p),
  patchProject: (id: string, p: ProjectPatch) =>
    request<Project>("PATCH", `/api/v1/projects/${enc(id)}`, p),
  deleteProject: (id: string) => request<void>("DELETE", `/api/v1/projects/${enc(id)}`),
  cloneProject: (id: string, name: string) =>
    request<Project>("POST", `/api/v1/projects/${enc(id)}/clone`, { name }),
  exportUrl: (id: string) => `/api/v1/projects/${enc(id)}/export`,
  addRepo: (id: string, r: RepoInput & { detect?: boolean }) =>
    request<{ project: Project; notes: string[] }>("POST", `/api/v1/projects/${enc(id)}/repos`, r),
  patchRepo: (id: string, repoId: number, r: RepoPatch) =>
    request<Project>("PATCH", `/api/v1/projects/${enc(id)}/repos/${repoId}`, r),
  deleteRepo: (id: string, repoId: number) =>
    request<Project>("DELETE", `/api/v1/projects/${enc(id)}/repos/${repoId}`),
  draft: (r: DraftRequest) => request<Draft>("POST", "/api/v1/drafts", r),
  audit: (limit = 20) => request<AuditEvent[]>("GET", `/api/v1/audit?limit=${limit}`),

  box: (id: string) => request<BoxStatus>("GET", `/api/v1/projects/${enc(id)}/box`),
  boxAction: (id: string, action: "start" | "stop" | "recreate") =>
    request<BoxStatus>("POST", `/api/v1/projects/${enc(id)}/box/${action}`),
  helpers: (id: string) => request<Helper[]>("GET", `/api/v1/projects/${enc(id)}/helpers`),
  addHelper: (id: string, h: HelperInput) =>
    request<Helper>("POST", `/api/v1/projects/${enc(id)}/helpers`, h),
  patchHelper: (id: string, name: string, h: HelperPatch) =>
    request<Helper>("PATCH", `/api/v1/projects/${enc(id)}/helpers/${enc(name)}`, h),
  deleteHelper: (id: string, name: string) =>
    request<void>("DELETE", `/api/v1/projects/${enc(id)}/helpers/${enc(name)}`),
  plugins: () => request<PluginInfo[]>("GET", "/api/v1/plugins"),
  savePlugin: (name: string, yaml: string) =>
    request<PluginInfo>("PUT", `/api/v1/plugins/${enc(name)}`, { yaml }),
  deletePlugin: (name: string) => request<void>("DELETE", `/api/v1/plugins/${enc(name)}`),
  pluginFromImage: (image: string) =>
    request<{ yaml: string }>("POST", "/api/v1/plugins/from-image", { image }),
  monitor: () => request<Monitor>("GET", "/api/v1/monitor"),
  logs: (name: string, tail = 300) =>
    request<string>("GET", `/api/v1/containers/${enc(name)}/logs?tail=${tail}`, undefined, "text"),
  logStreamUrl: (name: string, tail = 300) =>
    `/api/v1/containers/${enc(name)}/logs?tail=${tail}&follow=1`,
  restartContainer: (name: string) =>
    request<void>("POST", `/api/v1/containers/${enc(name)}/restart`),
  leases: () => request<Lease[]>("GET", "/api/v1/leases"),
  releaseLease: (id: number) => request<void>("DELETE", `/api/v1/leases/${id}`),
  sshKeys: () => request<{ keys: string }>("GET", "/api/v1/settings/ssh-keys"),
  setSshKeys: (keys: string) =>
    request<{ keys: string }>("PUT", "/api/v1/settings/ssh-keys", { keys }),
  follow: (id: string) => request<Follow>("GET", `/api/v1/projects/${enc(id)}/follow`),
  setFollow: (id: string, repoId: number | null, branch?: string) =>
    request<Follow>("PUT", `/api/v1/projects/${enc(id)}/follow`, {
      repoId,
      ...(branch ? { branch } : {}),
    }),
  checkFollow: (id: string) => request<Follow>("POST", `/api/v1/projects/${enc(id)}/follow/check`),
  suggestions: (id: string) =>
    request<Suggestions | null>("GET", `/api/v1/projects/${enc(id)}/suggestions`),
  applySuggestions: (id: string, sections: string[]) =>
    request<{ project: Project; notes: string[] }>(
      "POST",
      `/api/v1/projects/${enc(id)}/suggestions/apply`,
      {
        sections,
      },
    ),
  terminalUrl: (id: string, shell: "bash" | "herdr", cols: number, rows: number) => {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${location.host}/api/v1/projects/${enc(id)}/terminal?shell=${shell}&cols=${cols}&rows=${rows}`;
  },
};
