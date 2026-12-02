import type {
  AuditEvent,
  AuthState,
  Draft,
  DraftRequest,
  Meta,
  Project,
  ProjectCreate,
  ProjectPatch,
  RepoInput,
  RepoPatch,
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

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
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
};
