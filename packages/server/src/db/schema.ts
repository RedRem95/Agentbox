import { sql } from "drizzle-orm";
import { index, integer, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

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
  /** JSON: the `.agentbox.yaml` the project follows, and what was read last. */
  follow: text("follow", { mode: "json" }),
  createdAt: text("created_at").notNull().default(now),
  updatedAt: text("updated_at").notNull().default(now),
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
