import type {
  About,
  AgentDefaults,
  AgentInfo,
  Answer,
  AnswerRight,
  AppPortSettingsInfo,
  AuditEvent,
  AuthState,
  BoxStatus,
  ChangesAgainst,
  ChangesComments,
  ChangesResult,
  DesktopInfo,
  Draft,
  DraftRequest,
  EmbeddingSettings,
  FileDiff,
  Follow,
  Forge,
  ForgeInput,
  GithubRepo,
  GithubStatus,
  GithubUser,
  GitIdentity,
  Helper,
  HelperInput,
  HelperPatch,
  InstructionsSettings,
  KnowledgeGraph,
  KnowledgeProposal,
  KnowledgeRule,
  KnowledgeVault,
  Lease,
  Meta,
  Monitor,
  MoveState,
  Note,
  NoteSearchHit,
  NoteSummary,
  Passkey,
  Placement,
  PluginInfo,
  PluginSettings,
  Project,
  ProjectAgents,
  ProjectAgentsSet,
  ProjectChanges,
  ProjectCreate,
  ProjectGit,
  ProjectGitInfo,
  ProjectPatch,
  ProjectPlugins,
  ProjectPluginsInfo,
  ProjectPorts,
  ProjectToken,
  ProjectVault,
  PushDevice,
  PushDevicePatch,
  Question,
  ReleaseNote,
  RepoInput,
  RepoPatch,
  Runner,
  RunnerJoinToken,
  RustDeskAddressBook,
  RustDeskAddressBookInfo,
  RustDeskSettings,
  RustDeskSettingsInfo,
  SearchKind,
  SearchResults,
  SecretDecl,
  Session,
  SessionEvent,
  Snapshot,
  SnapshotSettings,
  SourcePlugin,
  Suggestions,
  Task,
  TaskCreate,
  TaskGroup,
  TaskGroupCreate,
  TaskSettings,
  Template,
  TemplatePatch,
  Token,
  TokenCreate,
  TokenCreated,
  UpdateStatus,
  Webhook,
  WebhookDelivery,
  WebhookInput,
  WhatsNew,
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
  about: () => request<About>("GET", "/api/v1/about"),
  releases: () => request<ReleaseNote[]>("GET", "/api/v1/releases"),
  whatsNew: () => request<WhatsNew>("GET", "/api/v1/whats-new"),
  whatsNewSeen: () => request<{ ok: boolean }>("POST", "/api/v1/whats-new/seen"),
  updates: () => request<UpdateStatus>("GET", "/api/v1/updates"),
  checkUpdates: () => request<UpdateStatus>("POST", "/api/v1/updates/check"),
  skipUpdate: (version: string) =>
    request<UpdateStatus>("POST", "/api/v1/updates/skip", { version }),
  setUpdates: (enabled: boolean) =>
    request<UpdateStatus>("PUT", "/api/v1/settings/updates", { enabled }),
  aboutText: (id: string) => request<{ text: string }>("GET", `/api/v1/about/texts/${enc(id)}`),
  projects: () => request<Project[]>("GET", "/api/v1/projects"),
  project: (id: string) => request<Project>("GET", `/api/v1/projects/${enc(id)}`),
  createProject: (p: ProjectCreate) => request<Project>("POST", "/api/v1/projects", p),
  patchProject: (id: string, p: ProjectPatch) =>
    request<Project>("PATCH", `/api/v1/projects/${enc(id)}`, p),
  deleteProject: (id: string) => request<void>("DELETE", `/api/v1/projects/${enc(id)}`),
  cloneProject: (id: string, name: string) =>
    request<Project>("POST", `/api/v1/projects/${enc(id)}/clone`, { name }),
  exportUrl: (id: string) => `/api/v1/projects/${enc(id)}/export`,
  /** Opens the project's browser VS Code on the code port (a one-time ticket, then a redirect). */
  codeUrl: (id: string) => `/api/v1/projects/${enc(id)}/code/open`,
  addRepo: (id: string, r: RepoInput & { detect?: boolean }) =>
    request<{ project: Project; notes: string[] }>("POST", `/api/v1/projects/${enc(id)}/repos`, r),
  patchRepo: (id: string, repoId: number, r: RepoPatch) =>
    request<Project>("PATCH", `/api/v1/projects/${enc(id)}/repos/${repoId}`, r),
  deleteRepo: (id: string, repoId: number) =>
    request<Project>("DELETE", `/api/v1/projects/${enc(id)}/repos/${repoId}`),
  draft: (r: DraftRequest) => request<Draft>("POST", "/api/v1/drafts", r),
  forges: () => request<Forge[]>("GET", "/api/v1/forges"),
  addForge: (f: ForgeInput) => request<Forge>("POST", "/api/v1/forges", f),
  checkForge: (id: string) => request<Forge>("POST", `/api/v1/forges/${enc(id)}/check`),
  removeForge: (id: string) => request<{ ok: boolean }>("DELETE", `/api/v1/forges/${enc(id)}`),
  search: (q: string, kinds?: SearchKind[]) =>
    request<SearchResults>(
      "GET",
      `/api/v1/search?q=${enc(q)}${kinds?.length ? `&kinds=${kinds.join(",")}` : ""}`,
    ),
  templates: () => request<Template[]>("GET", "/api/v1/templates"),
  createTemplate: (
    t: { name: string; description?: string } & ({ project: string } | { yaml: string }),
  ) => request<Template>("POST", "/api/v1/templates", t),
  updateTemplate: (id: string, patch: TemplatePatch) =>
    request<Template>("PATCH", `/api/v1/templates/${enc(id)}`, patch),
  deleteTemplate: (id: string) =>
    request<{ ok: boolean }>("DELETE", `/api/v1/templates/${enc(id)}`),
  templateExportUrl: (id: string) => `/api/v1/templates/${enc(id)}/export`,
  audit: (
    f: { limit?: number; before?: number; target?: string; actor?: string; action?: string } = {},
  ) => {
    const qs = new URLSearchParams(
      Object.entries({ limit: 50, ...f })
        .filter(([, v]) => v !== undefined && v !== "")
        .map(([k, v]) => [k, String(v)]),
    );
    return request<AuditEvent[]>("GET", `/api/v1/audit?${qs}`);
  },
  auditActors: () => request<string[]>("GET", "/api/v1/audit/actors"),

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
  monitor: (runner?: string) =>
    request<Monitor>("GET", `/api/v1/monitor${runner ? `?runner=${enc(runner)}` : ""}`),
  logs: (name: string, tail = 300, runner?: string) =>
    request<string>(
      "GET",
      `/api/v1/containers/${enc(name)}/logs?tail=${tail}${runner ? `&runner=${enc(runner)}` : ""}`,
      undefined,
      "text",
    ),
  logStreamUrl: (name: string, tail = 300, runner?: string) =>
    `/api/v1/containers/${enc(name)}/logs?tail=${tail}&follow=1${runner ? `&runner=${enc(runner)}` : ""}`,
  restartContainer: (name: string, runner?: string) =>
    request<void>(
      "POST",
      `/api/v1/containers/${enc(name)}/restart${runner ? `?runner=${enc(runner)}` : ""}`,
    ),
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
  sessionTerminalUrl: (id: string, session: string, cols: number, rows: number) => {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${location.host}/api/v1/projects/${enc(id)}/terminal?session=${enc(session)}&cols=${cols}&rows=${rows}`;
  },
  desktopUrl: (id: string) => {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${location.host}/api/v1/projects/${enc(id)}/desktop/vnc`;
  },

  // ---- agents
  agentDefaults: () => request<AgentDefaults>("GET", "/api/v1/settings/agents"),
  setAgentDefaults: (d: AgentDefaults) =>
    request<AgentDefaults>("PUT", "/api/v1/settings/agents", d),
  agents: () => request<AgentInfo[]>("GET", "/api/v1/agents"),
  // knowledge
  knowledgeVaults: () => request<KnowledgeVault[]>("GET", "/api/v1/knowledge/vaults"),
  projectKnowledge: (id: string) =>
    request<ProjectVault[]>("GET", `/api/v1/projects/${enc(id)}/knowledge`),
  notes: (vault: string) =>
    request<NoteSummary[]>("GET", `/api/v1/knowledge/vaults/${enc(vault)}/notes`),
  note: (vault: string, path: string) =>
    request<Note>("GET", `/api/v1/knowledge/vaults/${enc(vault)}/note?path=${enc(path)}`),
  writeNote: (vault: string, path: string, content: string, base: string | null) =>
    request<NoteSummary>("PUT", `/api/v1/knowledge/vaults/${enc(vault)}/note?path=${enc(path)}`, {
      content,
      base,
    }),
  deleteNote: (vault: string, path: string) =>
    request<{ ok: boolean }>(
      "DELETE",
      `/api/v1/knowledge/vaults/${enc(vault)}/note?path=${enc(path)}`,
    ),
  noteHistory: (vault: string, path: string) =>
    request<{ commit: string; at: string; author: string; message: string }[]>(
      "GET",
      `/api/v1/knowledge/vaults/${enc(vault)}/history?path=${enc(path)}`,
    ),
  noteVersion: (vault: string, path: string, commit: string) =>
    request<{ content: string }>(
      "GET",
      `/api/v1/knowledge/vaults/${enc(vault)}/version?path=${enc(path)}&commit=${enc(commit)}`,
    ),
  vaultGraph: (id: string) =>
    request<KnowledgeGraph>("GET", `/api/v1/knowledge/vaults/${enc(id)}/graph`),
  createVault: (v: { id: string; name: string; description: string }) =>
    request<KnowledgeVault>("POST", "/api/v1/knowledge/vaults", v),
  updateVault: (
    id: string,
    patch: { name?: string; description?: string; autoApprove?: boolean },
  ) => request<KnowledgeVault>("PATCH", `/api/v1/knowledge/vaults/${enc(id)}`, patch),
  deleteVault: (id: string) =>
    request<{ ok: boolean }>("DELETE", `/api/v1/knowledge/vaults/${enc(id)}`),
  vaultRules: (id: string) =>
    request<{ rules: KnowledgeRule[] }>("GET", `/api/v1/knowledge/vaults/${enc(id)}/rules`),
  setVaultRules: (id: string, rules: KnowledgeRule[]) =>
    request<{ rules: KnowledgeRule[] }>("PUT", `/api/v1/knowledge/vaults/${enc(id)}/rules`, {
      rules,
    }),
  proposals: (q: { vault?: string; state?: string } = {}) => {
    const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][]);
    return request<KnowledgeProposal[]>(
      "GET",
      `/api/v1/knowledge/proposals${qs.size ? `?${qs}` : ""}`,
    );
  },
  decideProposal: (id: number, approve: boolean) =>
    request<KnowledgeProposal>("POST", `/api/v1/knowledge/proposals/${id}/decide`, { approve }),
  embeddings: () => request<EmbeddingSettings>("GET", "/api/v1/settings/embeddings"),
  setEmbeddings: (e: {
    baseUrl: string | null;
    model: string | null;
    dimensions?: number | null;
    apiKey?: string | null;
  }) => request<EmbeddingSettings>("PUT", "/api/v1/settings/embeddings", e),
  testEmbeddings: () =>
    request<{ ok: boolean; dimensions: number | null; error: string | null }>(
      "POST",
      "/api/v1/settings/embeddings/test",
    ),
  searchNotes: (q: string, vault?: string) =>
    request<NoteSearchHit[]>(
      "GET",
      `/api/v1/knowledge/search?q=${enc(q)}${vault ? `&vault=${enc(vault)}` : ""}`,
    ),
  setAgentKey: (env: string, value: string | null) =>
    value === null
      ? request<{ ok: boolean }>("DELETE", `/api/v1/agents/keys/${enc(env)}`)
      : request<{ ok: boolean }>("PUT", `/api/v1/agents/keys/${enc(env)}`, { value }),
  instructions: () => request<InstructionsSettings>("GET", "/api/v1/settings/instructions"),
  setInstructions: (s: InstructionsSettings) =>
    request<InstructionsSettings>("PUT", "/api/v1/settings/instructions", s),
  projectAgents: (id: string) =>
    request<ProjectAgents>("GET", `/api/v1/projects/${enc(id)}/agents`),
  setProjectAgents: (id: string, s: ProjectAgentsSet) =>
    request<ProjectAgents>("PUT", `/api/v1/projects/${enc(id)}/agents`, s),
  setSecrets: (id: string, decls: SecretDecl[]) =>
    request<Project>("PUT", `/api/v1/projects/${enc(id)}/secrets`, decls),
  setSecretValue: (id: string, name: string, value: string | null) =>
    value === null
      ? request<Project>("DELETE", `/api/v1/projects/${enc(id)}/secrets/${enc(name)}`)
      : request<Project>("PUT", `/api/v1/projects/${enc(id)}/secrets/${enc(name)}`, { value }),
  desktop: (id: string) => request<DesktopInfo>("GET", `/api/v1/projects/${enc(id)}/desktop`),
  rustdeskSettings: () => request<RustDeskSettingsInfo>("GET", "/api/v1/settings/rustdesk"),
  setRustdeskSettings: (r: RustDeskSettings) =>
    request<RustDeskSettingsInfo>("PUT", "/api/v1/settings/rustdesk", r),
  setRustdeskPassword: (value: string) =>
    request<RustDeskSettingsInfo>("PUT", "/api/v1/settings/rustdesk/password", { value }),
  desktopClipboard: (id: string) =>
    request<{ text: string }>("GET", `/api/v1/projects/${enc(id)}/desktop/clipboard`),
  setDesktopClipboard: (id: string, text: string) =>
    request<{ text: string }>("PUT", `/api/v1/projects/${enc(id)}/desktop/clipboard`, { text }),
  desktopPassword: (id: string) =>
    request<{ password: string }>("POST", `/api/v1/projects/${enc(id)}/desktop/password`),

  // ---- sessions and questions
  sessions: (project?: string) =>
    request<Session[]>("GET", `/api/v1/sessions${project ? `?project=${enc(project)}` : ""}`),
  session: (sid: string) => request<Session>("GET", `/api/v1/sessions/${enc(sid)}`),
  createSession: (id: string, s: { agent: string; cwd: string; name?: string; model?: string }) =>
    request<Session>("POST", `/api/v1/projects/${enc(id)}/sessions`, s),
  deleteSession: (sid: string) =>
    request<{ ok: boolean }>("DELETE", `/api/v1/sessions/${enc(sid)}`),
  sessionEvents: (sid: string, after = 0) =>
    request<SessionEvent[]>("GET", `/api/v1/sessions/${enc(sid)}/events?after=${after}`),
  sessionStreamUrl: (sid: string) => `/api/v1/sessions/${enc(sid)}/stream`,
  prompt: (sid: string, text: string) =>
    request<Session>("POST", `/api/v1/sessions/${enc(sid)}/prompt`, { text }),
  cancelSession: (sid: string) => request<Session>("POST", `/api/v1/sessions/${enc(sid)}/cancel`),
  stopSession: (sid: string) => request<Session>("POST", `/api/v1/sessions/${enc(sid)}/stop`),
  sessionMode: (sid: string, mode: "chat" | "terminal") =>
    request<Session>("POST", `/api/v1/sessions/${enc(sid)}/mode`, { mode }),
  setSessionModel: (sid: string, model: string | null) =>
    request<Session>("PUT", `/api/v1/sessions/${enc(sid)}/model`, { model }),
  questions: (q: { state?: string; project?: string; session?: string } = {}) => {
    const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][]);
    return request<Question[]>("GET", `/api/v1/questions${qs.size ? `?${qs}` : ""}`);
  },
  answer: (qid: number, a: Answer) =>
    request<Question>("POST", `/api/v1/questions/${qid}/answer`, a),

  // ---- notifications
  push: () => request<{ publicKey: string; subscriptions: number }>("GET", "/api/v1/push"),
  subscribe: (sub: PushSubscriptionJSON) =>
    request<PushDevice>("POST", "/api/v1/push/subscriptions", sub),
  pushDevices: () => request<PushDevice[]>("GET", "/api/v1/push/devices"),
  updatePushDevice: (id: string, p: PushDevicePatch) =>
    request<PushDevice>("PATCH", `/api/v1/push/devices/${enc(id)}`, p),
  removePushDevice: (id: string) =>
    request<{ ok: boolean }>("DELETE", `/api/v1/push/devices/${enc(id)}`),
  unsubscribe: (endpoint: string) =>
    request<{ ok: boolean }>("POST", "/api/v1/push/unsubscribe", { endpoint }),
  testPush: () => request<{ sent: number }>("POST", "/api/v1/push/test"),

  // ---- runners, placement, snapshots
  runners: () => request<Runner[]>("GET", "/api/v1/runners"),
  addRunner: (name: string) =>
    request<RunnerJoinToken>("POST", "/api/v1/runners/join-tokens", { name }),
  patchRunner: (id: string, patch: { name?: string; draining?: boolean }) =>
    request<Runner>("PATCH", `/api/v1/runners/${enc(id)}`, patch),
  removeRunner: (id: string, force = false) =>
    request<void>("DELETE", `/api/v1/runners/${enc(id)}${force ? "?force=true" : ""}`),
  placement: (id: string) => request<Placement>("GET", `/api/v1/projects/${enc(id)}/placement`),
  setPlacement: (id: string, p: { runner?: string | null; snapshots?: boolean }) =>
    request<Placement>("PUT", `/api/v1/projects/${enc(id)}/placement`, p),
  moveProject: (id: string, to: string, fromSnapshot = false) =>
    request<MoveState>("POST", `/api/v1/projects/${enc(id)}/move`, { to, fromSnapshot }),
  snapshots: (id: string) => request<Snapshot[]>("GET", `/api/v1/projects/${enc(id)}/snapshots`),
  takeSnapshot: (id: string) => request<Snapshot>("POST", `/api/v1/projects/${enc(id)}/snapshots`),
  restoreSnapshot: (id: string, snapshot: number) =>
    request<void>("POST", `/api/v1/projects/${enc(id)}/snapshots/${snapshot}/restore`),
  snapshotSettings: () => request<SnapshotSettings>("GET", "/api/v1/settings/snapshots"),
  setSnapshotSettings: (v: SnapshotSettings) =>
    request<SnapshotSettings>("PUT", "/api/v1/settings/snapshots", v),

  // ---- RustDesk address book
  rustdeskAddressBook: () =>
    request<RustDeskAddressBookInfo>("GET", "/api/v1/settings/rustdesk/address-book"),
  setRustdeskAddressBook: (v: RustDeskAddressBook) =>
    request<RustDeskAddressBookInfo>("PUT", "/api/v1/settings/rustdesk/address-book", v),
  syncRustdeskAddressBook: () =>
    request<RustDeskAddressBookInfo>("POST", "/api/v1/settings/rustdesk/address-book/sync"),
  setProjectAddressBook: (id: string, off: boolean) =>
    request<{ off: boolean }>("PUT", `/api/v1/projects/${enc(id)}/rustdesk/address-book`, { off }),

  // ---- agent plugins
  agentPluginSettings: () => request<PluginSettings>("GET", "/api/v1/settings/agent-plugins"),
  setAgentPluginSettings: (v: PluginSettings) =>
    request<PluginSettings>("PUT", "/api/v1/settings/agent-plugins", v),
  inspectPluginSource: (s: {
    kind: string;
    url: string;
    ref: string | null;
    marketplace: string | null;
  }) =>
    request<{ marketplace: string | null; plugins: SourcePlugin[] }>(
      "POST",
      "/api/v1/agent-plugins/inspect",
      s,
    ),
  projectAgentPlugins: (id: string) =>
    request<ProjectPluginsInfo>("GET", `/api/v1/projects/${enc(id)}/agent-plugins`),
  setProjectAgentPlugins: (id: string, v: ProjectPlugins) =>
    request<ProjectPluginsInfo>("PUT", `/api/v1/projects/${enc(id)}/agent-plugins`, v),

  // ---- git and GitHub
  github: () => request<GithubStatus>("GET", "/api/v1/github"),
  githubManifest: (org: string | null) =>
    request<{ url: string; manifest: Record<string, unknown> }>(
      "POST",
      "/api/v1/github/app/manifest",
      { org, host: "github.com" },
    ),
  removeGithubApp: () => request<void>("DELETE", "/api/v1/github/app"),
  setGithubToken: (value: string | null) =>
    request<GithubStatus>("PUT", "/api/v1/github/token", { value, host: "github.com" }),
  githubRepos: (q: string) => request<GithubRepo[]>("GET", `/api/v1/github/repos?q=${enc(q)}`),
  githubUsers: (q: string) => request<GithubUser[]>("GET", `/api/v1/github/users?q=${enc(q)}`),
  gitIdentity: () => request<GitIdentity>("GET", "/api/v1/settings/git"),
  setGitIdentity: (v: GitIdentity) => request<GitIdentity>("PUT", "/api/v1/settings/git", v),
  projectGit: (id: string) => request<ProjectGitInfo>("GET", `/api/v1/projects/${enc(id)}/git`),
  setProjectGit: (id: string, v: ProjectGit) =>
    request<ProjectGitInfo>("PUT", `/api/v1/projects/${enc(id)}/git`, v),

  // ---- tasks
  tasks: (project?: string) =>
    request<Task[]>("GET", `/api/v1/tasks${project ? `?project=${enc(project)}` : ""}`),
  createTask: (project: string, t: TaskCreate) =>
    request<Task>("POST", `/api/v1/projects/${enc(project)}/tasks`, t),
  cancelTask: (id: string) => request<Task>("POST", `/api/v1/tasks/${enc(id)}/cancel`),
  createTaskGroup: (project: string, g: TaskGroupCreate) =>
    request<TaskGroup>("POST", `/api/v1/projects/${enc(project)}/task-groups`, g),
  taskGroups: (project?: string) =>
    request<TaskGroup[]>("GET", `/api/v1/task-groups${project ? `?project=${enc(project)}` : ""}`),
  pickVariant: (group: string, task: string, deleteBranches: boolean) =>
    request<TaskGroup>("POST", `/api/v1/task-groups/${enc(group)}/pick`, {
      task,
      deleteBranches,
    }),
  followUpTask: (id: string, text: string) =>
    request<Task>("POST", `/api/v1/tasks/${enc(id)}/follow-up`, { text }),
  removeTaskWorktrees: (id: string) =>
    request<Task>("DELETE", `/api/v1/tasks/${enc(id)}/worktrees`),
  taskSettings: () => request<TaskSettings>("GET", "/api/v1/settings/tasks"),
  setTaskSettings: (s: TaskSettings) => request<TaskSettings>("PUT", "/api/v1/settings/tasks", s),

  // ---- changes
  changes: (id: string, q: { task?: string | null; against?: ChangesAgainst }) => {
    const s = new URLSearchParams();
    if (q.task) s.set("task", q.task);
    if (q.against) s.set("against", q.against);
    return request<ProjectChanges>("GET", `/api/v1/projects/${enc(id)}/changes?${s}`);
  },
  changesDiff: (
    id: string,
    q: {
      task?: string | null;
      against: ChangesAgainst;
      repo: string;
      path: string;
      oldPath?: string | null;
    },
  ) => {
    const s = new URLSearchParams({ against: q.against, repo: q.repo, path: q.path });
    if (q.task) s.set("task", q.task);
    if (q.oldPath) s.set("oldPath", q.oldPath);
    return request<FileDiff>("GET", `/api/v1/projects/${enc(id)}/changes/diff?${s}`);
  },
  sendReview: (id: string, body: ChangesComments) =>
    request<{ session: string }>("POST", `/api/v1/projects/${enc(id)}/changes/comments`, body),
  commitChanges: (id: string, body: { repo: string; message: string; push?: boolean }) =>
    request<ChangesResult>("POST", `/api/v1/projects/${enc(id)}/changes/commit`, body),
  discardChanges: (id: string, body: { repo: string; paths: string[] }) =>
    request<ChangesResult>("POST", `/api/v1/projects/${enc(id)}/changes/discard`, body),
  pushChanges: (id: string, repo: string) =>
    request<ChangesResult>("POST", `/api/v1/projects/${enc(id)}/changes/push`, { repo }),

  // ---- app ports and previews
  ports: (id: string) => request<ProjectPorts>("GET", `/api/v1/projects/${enc(id)}/ports`),
  setProjectPorts: (id: string, count: number | null) =>
    request<ProjectPorts>("PUT", `/api/v1/projects/${enc(id)}/ports`, { count }),
  appPortSettings: () => request<AppPortSettingsInfo>("GET", "/api/v1/settings/app-ports"),
  setAppPortSettings: (count: number) =>
    request<AppPortSettingsInfo>("PUT", "/api/v1/settings/app-ports", { count }),
  screenshotUrl: (id: string, port: number, device: "desktop" | "phone") =>
    `/api/v1/projects/${enc(id)}/ports/${port}/screenshot?device=${device}`,
  screenshot: async (id: string, port: number, device: "desktop" | "phone", fresh: boolean) => {
    const res = await fetch(
      `/api/v1/projects/${enc(id)}/ports/${port}/screenshot?device=${device}${fresh ? "&fresh=1" : ""}`,
      { credentials: "same-origin" },
    );
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      throw new ApiError(
        res.status,
        data?.error?.code ?? "error",
        data?.error?.message ?? `Request failed (${res.status})`,
      );
    }
    return {
      blob: await res.blob(),
      via: res.headers.get("x-agentbox-via"),
      at: res.headers.get("x-agentbox-taken-at"),
    };
  },

  // ---- tokens, passkeys, webhooks
  tokens: () => request<Token[]>("GET", "/api/v1/tokens"),
  createToken: (t: TokenCreate) => request<TokenCreated>("POST", "/api/v1/tokens", t),
  revokeToken: (id: number) => request<void>("DELETE", `/api/v1/tokens/${id}`),
  projectTokens: (id: string) =>
    request<ProjectToken[]>("GET", `/api/v1/projects/${enc(id)}/tokens`),
  setProjectTokenLimit: (id: string, token: number, answers: AnswerRight | null) =>
    request<ProjectToken[]>("PUT", `/api/v1/projects/${enc(id)}/tokens/${token}`, { answers }),
  passkeys: () => request<Passkey[]>("GET", "/api/v1/auth/passkeys"),
  passkeyOptions: () => request<Record<string, unknown>>("POST", "/api/v1/auth/passkeys/options"),
  addPasskey: (name: string, response: unknown) =>
    request<Passkey>("POST", "/api/v1/auth/passkeys", { name, response }),
  removePasskey: (id: string) => request<void>("DELETE", `/api/v1/auth/passkeys/${enc(id)}`),
  passkeySignInOptions: () =>
    request<{ id: string; options: Record<string, unknown> }>(
      "POST",
      "/api/v1/auth/passkey/options",
    ),
  passkeySignIn: (id: string, response: unknown) =>
    request<{ user: { name: string } }>("POST", "/api/v1/auth/passkey", { id, response }),
  webhooks: () => request<Webhook[]>("GET", "/api/v1/webhooks"),
  createWebhook: (w: WebhookInput) =>
    request<{ webhook: Webhook; secret: string }>("POST", "/api/v1/webhooks", w),
  updateWebhook: (id: number, w: WebhookInput) =>
    request<Webhook>("PUT", `/api/v1/webhooks/${id}`, w),
  deleteWebhook: (id: number) => request<void>("DELETE", `/api/v1/webhooks/${id}`),
  renewWebhookSecret: (id: number) =>
    request<{ secret: string }>("POST", `/api/v1/webhooks/${id}/secret`),
  testWebhook: (id: number) => request<WebhookDelivery>("POST", `/api/v1/webhooks/${id}/test`),
};
