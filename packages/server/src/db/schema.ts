import type { Actor } from "@agentbox/shared";
import { sql } from "drizzle-orm";
import {
  blob,
  index,
  integer,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

const now = sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;

export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  username: text("username").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  createdAt: text("created_at").notNull().default(now),
});

/** Sign-in sessions of the web UI and the CLI. Only a hash of the token is stored. */
export const authSessions = sqliteTable(
  "auth_sessions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    tokenHash: text("token_hash").notNull(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    client: text("client", { enum: ["web", "cli"] }).notNull(),
    label: text("label"),
    createdAt: text("created_at").notNull().default(now),
    lastSeenAt: text("last_seen_at").notNull().default(now),
    expiresAt: text("expires_at").notNull(),
  },
  (t) => [uniqueIndex("auth_sessions_token_hash").on(t.tokenHash)],
);

export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  boxCpus: real("box_cpus").notNull(),
  boxMemoryGb: real("box_memory_gb").notNull(),
  /** Desired state; runners reconcile against it (from M2 on). */
  desiredState: text("desired_state", { enum: ["stopped", "running"] })
    .notNull()
    .default("stopped"),
  /** JSON: where the project came from (repository, commit, .agentbox.yaml). */
  source: text("source", { mode: "json" }),
  /** Host port for SSH into the box; assigned on first start. */
  sshPort: integer("ssh_port").unique(),
  /** Host port for RustDesk's direct access, while it is on. */
  rustdeskPort: integer("rustdesk_port").unique(),
  /** Host ports for the apps agents build: the same number inside and outside the box. */
  appPorts: text("app_ports", { mode: "json" }).$type<number[]>().notNull().default(sql`'[]'`),
  /** How many app ports the box gets; null: the default from Settings. */
  appPortCount: integer("app_port_count"),
  /** JSON: the `.agentbox.yaml` the project follows, and what was read last. */
  follow: text("follow", { mode: "json" }),
  /** JSON: changes against the agent defaults, per agent. */
  agents: text("agents", { mode: "json" })
    .$type<Record<string, Record<string, unknown>>>()
    .notNull()
    .default(sql`'{}'`),
  /** null: the default from Settings. */
  browser: integer("browser", { mode: "boolean" }),
  instructions: text("instructions").notNull().default(""),
  files: text("files", { mode: "json" }).$type<unknown[]>().notNull().default(sql`'[]'`),
  /** Declared secrets (name, description, env); values are in `secrets`. */
  secretDecls: text("secret_decls", { mode: "json" })
    .$type<unknown[]>()
    .notNull()
    .default(sql`'[]'`),
  desktop: text("desktop", { mode: "json" }),
  /** JSON: VS Code with the box (Remote-SSH). */
  vscode: text("vscode", { mode: "json" }),
  /** JSON: the project's committer and co-authors against the defaults. */
  git: text("git", { mode: "json" }),
  /** JSON: agent plugins this project adds or turns off. */
  agentPlugins: text("agent_plugins", { mode: "json" }),
  /** The runner the project is pinned to; null: agentbox picks one. */
  runner: text("runner"),
  /** The runner its volumes are on; null: none yet. */
  location: text("location"),
  /** Snapshots on (they let the project move); off: "local only". */
  snapshots: integer("snapshots", { mode: "boolean" }).notNull().default(true),
  createdAt: text("created_at").notNull().default(now),
  updatedAt: text("updated_at").notNull().default(now),
});

/** Runners on other machines (the built-in one has no row). */
export const runners = sqliteTable("runners", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** Ed25519, SPKI DER, base64: it signs the challenge on every connect. */
  publicKey: text("public_key").notNull(),
  /** JSON: what it said when it last connected (RunnerHello) and Docker's facts. */
  hello: text("hello", { mode: "json" }),
  draining: integer("draining", { mode: "boolean" }).notNull().default(false),
  /** JSON: projects that moved away while it was offline; their volumes go when it is back. */
  purge: text("purge", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
  createdAt: text("created_at").notNull().default(now),
  lastSeenAt: text("last_seen_at"),
});

/** Snapshots of a project's volumes in the server's restic repository for it. */
export const snapshots = sqliteTable("snapshots", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  projectId: text("project_id").notNull(),
  at: text("at").notNull().default(now),
  runner: text("runner").notNull(),
  reason: text("reason", { enum: ["stop", "manual", "move"] }).notNull(),
  resticId: text("restic_id").notNull(),
  bytes: integer("bytes").notNull().default(0),
  addedBytes: integer("added_bytes").notNull().default(0),
  parts: text("parts", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
});

export const repos = sqliteTable(
  "repos",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade", onUpdate: "cascade" }),
    position: integer("position").notNull(),
    name: text("name").notNull(),
    url: text("url").notNull(),
    baseBranch: text("base_branch").notNull(),
    setup: text("setup"),
    toolchains: text("toolchains", { mode: "json" }).$type<string[]>().notNull(),
    inTasks: integer("in_tasks", { mode: "boolean" }).notNull().default(true),
  },
  (t) => [
    uniqueIndex("repos_project_name").on(t.projectId, t.name),
    index("repos_project_position").on(t.projectId, t.position),
  ],
);

/** Who did what. Never updated or deleted by the application. */
export const auditEvents = sqliteTable(
  "audit_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    at: text("at").notNull().default(now),
    actorKind: text("actor_kind", { enum: ["user", "token", "system"] }).notNull(),
    actorName: text("actor_name").notNull(),
    via: text("via", { enum: ["web", "cli", "api", "mcp", "system"] }).notNull(),
    action: text("action").notNull(),
    target: text("target"),
    detail: text("detail", { mode: "json" }),
  },
  (t) => [index("audit_events_at").on(t.at)],
);

/** Server-wide values: server ID, SSH keys for the boxes. */
export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value", { mode: "json" }).notNull(),
});

/** Your helper plugins, and your copies of builtin ones (same name wins). */
export const helperPlugins = sqliteTable("helper_plugins", {
  name: text("name").primaryKey(),
  yaml: text("yaml").notNull(),
  revision: integer("revision").notNull().default(1),
  updatedAt: text("updated_at").notNull().default(now),
});

/** Helpers of a project. Shared ones take plugin, limits and environment from shared_helpers. */
export const helpers = sqliteTable(
  "helpers",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade", onUpdate: "cascade" }),
    name: text("name").notNull(),
    plugin: text("plugin").notNull(),
    shared: integer("shared", { mode: "boolean" }).notNull().default(false),
    cpus: real("cpus").notNull(),
    memoryGb: real("memory_gb").notNull(),
    env: text("env", { mode: "json" }).$type<Record<string, string>>().notNull(),
    createdAt: text("created_at").notNull().default(now),
  },
  (t) => [uniqueIndex("helpers_project_name").on(t.projectId, t.name)],
);

/** Shared helpers: one container for every project that has a shared helper of this name. */
export const sharedHelpers = sqliteTable("shared_helpers", {
  name: text("name").primaryKey(),
  plugin: text("plugin").notNull(),
  cpus: real("cpus").notNull(),
  memoryGb: real("memory_gb").notNull(),
  env: text("env", { mode: "json" }).$type<Record<string, string>>().notNull(),
});

/** Generated secrets (helper passwords, box tokens), encrypted with the server key. */
export const secrets = sqliteTable(
  "secrets",
  {
    scope: text("scope").notNull(),
    name: text("name").notNull(),
    value: text("value").notNull(),
  },
  (t) => [uniqueIndex("secrets_scope_name").on(t.scope, t.name)],
);

/** Who holds a shared helper right now. */
export const leases = sqliteTable(
  "leases",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    container: text("container").notNull(),
    helper: text("helper").notNull(),
    holder: text("holder").notNull(),
    purpose: text("purpose").notNull().default(""),
    project: text("project"),
    acquiredAt: text("acquired_at").notNull().default(now),
    expiresAt: text("expires_at").notNull(),
  },
  (t) => [uniqueIndex("leases_container").on(t.container)],
);

/** Agent sessions: named ones from the agent settings, and ones added by hand. */
export const agentSessions = sqliteTable(
  "agent_sessions",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade", onUpdate: "cascade" }),
    agent: text("agent").notNull(),
    name: text("name").notNull(),
    cwd: text("cwd").notNull(),
    named: integer("named", { mode: "boolean" }).notNull().default(false),
    /** The agent's own session ID (ACP), to resume it. */
    acpSessionId: text("acp_session_id"),
    state: text("state").notNull().default("stopped"),
    title: text("title"),
    /** The model asked for (null: the agent settings' model or the agent's default). */
    model: text("model"),
    /** The model the agent reported it runs with: AgentModel as JSON. */
    currentModel: text("current_model", { mode: "json" }).$type<{
      id: string;
      name: string;
      description: string | null;
    }>(),
    lastText: text("last_text"),
    error: text("error"),
    createdAt: text("created_at").notNull().default(now),
    lastActivityAt: text("last_activity_at").notNull().default(now),
  },
  (t) => [uniqueIndex("agent_sessions_project_agent_name").on(t.projectId, t.agent, t.name)],
);

/** What happened in a session: messages, tool calls, plans, questions. */
export const sessionEvents = sqliteTable(
  "session_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    at: text("at").notNull().default(now),
    kind: text("kind").notNull(),
    data: text("data", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
  },
  (t) => [index("session_events_session").on(t.sessionId, t.id)],
);

/** Questions from agents and who answered them. */
export const questions = sqliteTable(
  "questions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade", onUpdate: "cascade" }),
    sessionId: text("session_id").references(() => agentSessions.id, { onDelete: "set null" }),
    kind: text("kind").notNull(),
    blocking: integer("blocking", { mode: "boolean" }).notNull(),
    text: text("text").notNull(),
    detail: text("detail"),
    options: text("options", { mode: "json" }).$type<unknown[]>().notNull(),
    allowText: integer("allow_text", { mode: "boolean" }).notNull(),
    needsHuman: integer("needs_human", { mode: "boolean" }).notNull().default(false),
    state: text("state").notNull().default("open"),
    answer: text("answer", { mode: "json" }),
    answeredBy: text("answered_by", { mode: "json" }),
    /** The box's request ID for permission requests. */
    request: text("request"),
    createdAt: text("created_at").notNull().default(now),
    answeredAt: text("answered_at"),
  },
  (t) => [index("questions_state").on(t.state, t.id)],
);

/** Browsers that get web push notifications, and which events each one wants. */
export const pushSubscriptions = sqliteTable("push_subscriptions", {
  endpoint: text("endpoint").primaryKey(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  userAgent: text("user_agent"),
  /** Null: every event, including ones added later. */
  events: text("events", { mode: "json" }).$type<string[]>(),
  /** Notifications without text: only the project and that it needs you. */
  private: integer("private", { mode: "boolean" }).notNull().default(false),
  createdAt: text("created_at").notNull().default(now),
});

/** API tokens for external agents and scripts. Only a hash of the token is stored. */
export const apiTokens = sqliteTable(
  "api_tokens",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull(),
    prefix: text("prefix").notNull(),
    rights: text("rights", { mode: "json" }).$type<string[]>().notNull(),
    answers: text("answers").notNull(),
    /** JSON: project IDs, or null for all projects. */
    projects: text("projects", { mode: "json" }).$type<string[] | null>(),
    createdBy: text("created_by").notNull(),
    createdAt: text("created_at").notNull().default(now),
    lastUsedAt: text("last_used_at"),
    expiresAt: text("expires_at"),
  },
  (t) => [uniqueIndex("api_tokens_token_hash").on(t.tokenHash)],
);

/** What a project lets a token answer, when narrower than the token itself. */
export const projectTokenLimits = sqliteTable(
  "project_token_limits",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade", onUpdate: "cascade" }),
    tokenId: integer("token_id")
      .notNull()
      .references(() => apiTokens.id, { onDelete: "cascade" }),
    answers: text("answers").notNull(),
  },
  (t) => [uniqueIndex("project_token_limits_pk").on(t.projectId, t.tokenId)],
);

/** WebAuthn credentials for signing in without a password. */
export const passkeys = sqliteTable("passkeys", {
  id: text("id").primaryKey(),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  publicKey: text("public_key").notNull(),
  counter: integer("counter").notNull().default(0),
  transports: text("transports", { mode: "json" }).$type<string[]>().notNull(),
  createdAt: text("created_at").notNull().default(now),
  lastUsedAt: text("last_used_at"),
});

/** Where events are posted. The signing secret is in `secrets` (scope "webhook"). */
export const webhooks = sqliteTable("webhooks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  url: text("url").notNull(),
  events: text("events", { mode: "json" }).$type<string[]>().notNull(),
  projects: text("projects", { mode: "json" }).$type<string[] | null>(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  /** JSON: the last deliveries, newest first. */
  deliveries: text("deliveries", { mode: "json" }).$type<unknown[]>().notNull().default(sql`'[]'`),
  createdAt: text("created_at").notNull().default(now),
});

/** What agents said a port in their box is (announce_port). */
export const portLabels = sqliteTable(
  "port_labels",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade", onUpdate: "cascade" }),
    port: integer("port").notNull(),
    label: text("label").notNull(),
    session: text("session"),
    updatedAt: text("updated_at").notNull().default(now),
  },
  (t) => [uniqueIndex("port_labels_pk").on(t.projectId, t.port)],
);

/**
 * Spaces agentbox set up on helpers: per project on a shared helper, per task on any helper.
 * Rows stay while the space exists; "detach" ones are torn down when their container runs.
 */
export const helperSpaces = sqliteTable(
  "helper_spaces",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** The helper's container. */
    container: text("container").notNull(),
    helper: text("helper").notNull(),
    /** Not a foreign key: the space outlives a deleted project until it is torn down. */
    projectId: text("project_id").notNull(),
    /** "" for a project's space. */
    task: text("task").notNull().default(""),
    /** The filled detach command, so it still works after the plugin or the project changed. */
    detach: text("detach").notNull(),
    state: text("state", { enum: ["attached", "detach"] }).notNull(),
    error: text("error"),
    updatedAt: text("updated_at").notNull().default(now),
  },
  (t) => [uniqueIndex("helper_spaces_key").on(t.container, t.projectId, t.task)],
);

/** Tasks: a prompt for one agent in worktrees of its own (docs/CONCEPTS.md › Tasks). */
export const tasks = sqliteTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade", onUpdate: "cascade" }),
    agent: text("agent").notNull(),
    /** The model the task's session asks for; null: the agent settings' model. */
    model: text("model"),
    title: text("title").notNull(),
    prompt: text("prompt").notNull(),
    state: text("state").notNull().default("queued"),
    detail: text("detail"),
    sessionId: text("session_id"),
    repos: text("repos", { mode: "json" }).$type<string[]>().notNull(),
    portBase: integer("port_base"),
    /** JSON: environment of the task's session (task ID, ports, its database). */
    env: text("env", { mode: "json" }).$type<Record<string, string>>().notNull().default(sql`'{}'`),
    result: text("result", { mode: "json" }),
    followUps: integer("follow_ups").notNull().default(0),
    startedBox: integer("started_box", { mode: "boolean" }).notNull().default(false),
    worktrees: text("worktrees").notNull().default("none"),
    runtimeMinutes: integer("runtime_minutes"),
    createdBy: text("created_by", { mode: "json" }).notNull(),
    createdAt: text("created_at").notNull().default(now),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
    deadline: text("deadline"),
    /** When the task last went waiting for an answer. */
    waitingSince: text("waiting_since"),
    /** JSON: watching the pull requests while in review (last check, how, error). */
    review: text("review", { mode: "json" }),
    /** The comparison (task group) this task is a variant of. */
    groupId: text("group_id"),
    /** What counts as done for this task, if not Settings › Tasks (variants: a pushed branch). */
    verify: text("verify"),
  },
  (t) => [index("tasks_project").on(t.projectId, t.createdAt), index("tasks_group").on(t.groupId)],
);

/** One task for several agents (docs/CONCEPTS.md › Tasks › Comparing agents). */
export const taskGroups = sqliteTable("task_groups", {
  id: text("id").primaryKey(),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade", onUpdate: "cascade" }),
  title: text("title").notNull(),
  prompt: text("prompt").notNull(),
  picked: text("picked"),
  createdBy: text("created_by", { mode: "json" }).notNull(),
  createdAt: text("created_at").notNull().default(now),
});

/** Project templates the users saved or imported (built-in starters live in the code). */
export const templates = sqliteTable("templates", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  /** The template as project YAML (the .agentbox.yaml format, without repositories). */
  yaml: text("yaml").notNull(),
  createdBy: text("created_by", { mode: "json" }).notNull(),
  createdAt: text("created_at").notNull().default(now),
  updatedAt: text("updated_at").notNull().default(now),
});

/** Knowledge vaults (docs/CONCEPTS.md › Knowledge): a git repository each, under the data dir. */
export const knowledgeVaults = sqliteTable("knowledge_vaults", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  kind: text("kind").notNull(),
  /** The project of a project vault; it goes with the project. */
  projectId: text("project_id").references(() => projects.id, {
    onDelete: "cascade",
    onUpdate: "cascade",
  }),
  autoApprove: integer("auto_approve", { mode: "boolean" }).notNull().default(false),
  createdAt: text("created_at").notNull().default(now),
});

/** The notes of every vault as of their last commit: for search, links and lists. */
export const knowledgeNotes = sqliteTable(
  "knowledge_notes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    vaultId: text("vault_id")
      .notNull()
      .references(() => knowledgeVaults.id, { onDelete: "cascade", onUpdate: "cascade" }),
    path: text("path").notNull(),
    title: text("title").notNull(),
    tags: text("tags", { mode: "json" }).$type<string[]>().notNull(),
    links: text("links", { mode: "json" }).$type<string[]>().notNull(),
    always: integer("always", { mode: "boolean" }).notNull().default(false),
    body: text("body").notNull(),
    hash: text("hash").notNull(),
    updatedAt: text("updated_at").notNull().default(now),
    updatedBy: text("updated_by").notNull(),
  },
  (t) => [uniqueIndex("knowledge_notes_vault_path").on(t.vaultId, t.path)],
);

/** Who may do what in a vault: per project ("*": all) and agent ("*": all). */
export const knowledgeRules = sqliteTable(
  "knowledge_rules",
  {
    vaultId: text("vault_id")
      .notNull()
      .references(() => knowledgeVaults.id, { onDelete: "cascade", onUpdate: "cascade" }),
    project: text("project").notNull(),
    agent: text("agent").notNull(),
    level: text("level").notNull(),
  },
  (t) => [uniqueIndex("knowledge_rules_key").on(t.vaultId, t.project, t.agent)],
);

/** Agents' changes to knowledge/, waiting for a person (or applied, rejected). */
export const knowledgeProposals = sqliteTable(
  "knowledge_proposals",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    vaultId: text("vault_id")
      .notNull()
      .references(() => knowledgeVaults.id, { onDelete: "cascade", onUpdate: "cascade" }),
    path: text("path").notNull(),
    action: text("action").notNull(),
    content: text("content"),
    before: text("before"),
    baseHash: text("base_hash"),
    reason: text("reason").notNull(),
    state: text("state").notNull().default("open"),
    projectId: text("project_id"),
    sessionId: text("session_id"),
    taskId: text("task_id"),
    agent: text("agent"),
    questionId: integer("question_id"),
    decidedBy: text("decided_by", { mode: "json" }).$type<Actor>(),
    createdAt: text("created_at").notNull().default(now),
    decidedAt: text("decided_at"),
  },
  (t) => [index("knowledge_proposals_vault_state").on(t.vaultId, t.state)],
);

/** Sections of notes and their embedding vectors (docs/CONCEPTS.md › Embeddings). */
export const knowledgeChunks = sqliteTable(
  "knowledge_chunks",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    noteId: integer("note_id")
      .notNull()
      .references(() => knowledgeNotes.id, { onDelete: "cascade" }),
    vaultId: text("vault_id").notNull(),
    seq: integer("seq").notNull(),
    text: text("text").notNull(),
    /** Base URL, model and size the vector came from; another one means embed again. */
    model: text("model"),
    /** Float32 values, little-endian. */
    vector: blob("vector", { mode: "buffer" }),
  },
  (t) => [
    uniqueIndex("knowledge_chunks_note_seq").on(t.noteId, t.seq),
    index("knowledge_chunks_vault").on(t.vaultId),
  ],
);
