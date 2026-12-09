import { z } from "zod";
import { actorSchema } from "./actor.ts";
import type { ChangesAgainst } from "./changes.ts";

/**
 * Agents, sessions and questions (milestone 3).
 *
 * agentbox drives every agent over ACP (Agent Client Protocol) for the chat and hands a session
 * over to herdr when someone opens it in the terminal. What differs between agents – packages,
 * commands, where they keep logins, instructions and MCP servers – lives in AGENTS below; nothing
 * else in agentbox knows about one agent in particular.
 */

export const AGENT_IDS = [
  "claude",
  "codex",
  "gemini",
  "antigravity",
  "qwen",
  "opencode",
  "cline",
] as const;
export const agentIdSchema = z.enum(AGENT_IDS);
export type AgentId = z.infer<typeof agentIdSchema>;

/** How an agent stores MCP servers in its own config (for terminal sessions). */
export type McpConfigKind = "claude" | "codex" | "settings-json" | "opencode" | "antigravity";

export interface AgentDef {
  id: AgentId;
  name: string;
  /** npm packages installed into the box's tools volume. */
  packages: string[];
  /** For agents that don't come from npm: a shell command that installs them into /opt/tools/bin. */
  install: string | null;
  /** Command that speaks ACP on stdin/stdout. */
  acp: string[];
  /** The agent's own terminal UI. */
  tui: string[];
  /** Terminal UI resuming an ACP session; `{id}` is the session ID. null: start fresh. */
  resume: string[] | null;
  /** File in the home folder where the agentbox block of instructions goes. */
  instructions: string;
  /**
   * Files in the home folder that hold the login; shared by all boxes. A `*` in the file name
   * matches any characters (for agents that name their token files themselves).
   */
  credentials: string[];
  /** Environment variables the agent accepts instead of a login. */
  keys: { env: string; label: string }[];
  /** How to log in from a terminal in a box. */
  login: string;
  /** What to know about signing in (which accounts work), shown in Settings › Agents. */
  note: string | null;
  mcp: { kind: McpConfigKind; file: string } | null;
}

export const AGENTS: Record<AgentId, AgentDef> = {
  claude: {
    id: "claude",
    name: "Claude Code",
    packages: ["@anthropic-ai/claude-code", "@agentclientprotocol/claude-agent-acp"],
    install: null,
    acp: ["claude-agent-acp"],
    tui: ["claude"],
    resume: ["claude", "--resume", "{id}"],
    instructions: ".claude/CLAUDE.md",
    credentials: [".claude/.credentials.json"],
    keys: [
      { env: "CLAUDE_CODE_OAUTH_TOKEN", label: "Token from `claude setup-token`" },
      { env: "ANTHROPIC_API_KEY", label: "Anthropic API key" },
    ],
    login: "claude /login",
    note: "Anthropic's terms keep Pro and Max plans to ordinary, individual use: one person's own login. For several people, use an API key each.",
    mcp: { kind: "claude", file: ".claude.json" },
  },
  codex: {
    id: "codex",
    name: "Codex",
    packages: ["@openai/codex", "@agentclientprotocol/codex-acp"],
    install: null,
    acp: ["codex-acp"],
    tui: ["codex"],
    resume: ["codex", "resume", "{id}"],
    instructions: ".codex/AGENTS.md",
    credentials: [".codex/auth.json"],
    keys: [{ env: "OPENAI_API_KEY", label: "OpenAI API key" }],
    login: "codex login --device-auth",
    note: null,
    mcp: { kind: "codex", file: ".codex/config.toml" },
  },
  gemini: {
    id: "gemini",
    name: "Gemini CLI",
    packages: ["@google/gemini-cli"],
    install: null,
    acp: ["gemini", "--acp"],
    tui: ["gemini"],
    resume: ["gemini", "--resume", "{id}"],
    instructions: ".gemini/GEMINI.md",
    credentials: [".gemini/oauth_creds.json", ".gemini/google_accounts.json"],
    keys: [{ env: "GEMINI_API_KEY", label: "Gemini API key" }],
    login: "gemini",
    note: "Google sign-in works with a Gemini Code Assist Standard or Enterprise licence. Google AI Pro, Ultra and free accounts use Antigravity instead; Gemini CLI also takes a Gemini API key.",
    mcp: { kind: "settings-json", file: ".gemini/settings.json" },
  },
  antigravity: {
    id: "antigravity",
    name: "Antigravity",
    packages: [],
    // Google ships agy as one binary with its own installer (no npm package).
    install:
      "curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir /opt/tools/bin",
    // One worker per session: needed for HTTP MCP servers passed by the client.
    acp: ["agy", "acp", "--process-per-session"],
    tui: ["agy"],
    resume: null,
    // agy reads ~/.gemini/GEMINI.md too; sharing it with Gemini CLI keeps one agentbox block.
    instructions: ".gemini/GEMINI.md",
    // The box has no OS keyring, so agy keeps its sign-in in files (AGY_CLI_FORCE_FILE_TOKEN_STORAGE).
    credentials: [
      ".gemini/antigravity-cli/*token*",
      ".gemini/antigravity-cli/*credential*",
      ".gemini/antigravity-cli/*secret*",
    ],
    keys: [{ env: "GEMINI_API_KEY", label: "Gemini API key" }],
    login: "agy acp --login",
    note: "Sign in with your Google account (also Google AI Pro and Ultra), or use a Gemini API key; the key is shared with Gemini CLI and takes precedence over the sign-in.",
    mcp: { kind: "antigravity", file: ".gemini/config/mcp_config.json" },
  },
  qwen: {
    id: "qwen",
    name: "Qwen Code",
    packages: ["@qwen-code/qwen-code"],
    install: null,
    acp: ["qwen", "--acp"],
    tui: ["qwen"],
    resume: ["qwen", "--resume", "{id}"],
    instructions: ".qwen/QWEN.md",
    credentials: [".qwen/oauth_creds.json"],
    keys: [{ env: "DASHSCOPE_API_KEY", label: "DashScope API key" }],
    login: "qwen",
    note: "The Qwen sign-in needs a Qwen Plus or Pro subscription (the free tier ended in April 2026). Or use a DashScope API key.",
    mcp: { kind: "settings-json", file: ".qwen/settings.json" },
  },
  opencode: {
    id: "opencode",
    name: "opencode",
    packages: ["opencode-ai"],
    install: null,
    acp: ["opencode", "acp"],
    tui: ["opencode"],
    resume: ["opencode", "--session", "{id}"],
    instructions: ".config/opencode/AGENTS.md",
    credentials: [".local/share/opencode/auth.json"],
    keys: [],
    login: "opencode auth login",
    note: null,
    mcp: { kind: "opencode", file: ".config/opencode/opencode.json" },
  },
  cline: {
    id: "cline",
    name: "Cline",
    packages: ["cline"],
    install: null,
    acp: ["cline", "--acp"],
    tui: ["cline"],
    resume: null,
    instructions: "Documents/Cline/Rules/agentbox.md",
    credentials: [".cline/data/secrets.json"],
    keys: [],
    login: "cline auth",
    note: null,
    mcp: { kind: "settings-json", file: ".cline/data/settings/cline_mcp_settings.json" },
  },
};

// ---------------------------------------------------------------- settings

export const agentStartSchema = z.enum(["root", "each-repo", "both"]);
export type AgentStart = z.infer<typeof agentStartSchema>;

const affixSchema = z
  .string()
  .max(20)
  .regex(/^[a-z0-9-]*$/, "Use lower-case letters, digits or dashes");

/** A model ID as the agent names it over ACP. */
export const modelIdSchema = z.string().trim().min(1).max(120);

/** A model an agent offers (reported by the boxes over ACP). */
export const agentModelSchema = z
  .object({ id: z.string(), name: z.string(), description: z.string().nullable() })
  .meta({ id: "AgentModel" });
export type AgentModel = z.infer<typeof agentModelSchema>;

export const agentSettingsSchema = z
  .object({
    enabled: z.boolean(),
    /** Where the agent's named sessions start: /src, each repository, or both. */
    start: agentStartSchema,
    /** Resume the named session after a restart instead of starting a new one. */
    resume: z.boolean(),
    prefix: affixSchema,
    suffix: affixSchema,
    /** Model for new sessions (an ID the agent reported); null: the agent's own default. */
    model: modelIdSchema.nullable(),
  })
  .meta({ id: "AgentSettings" });
export type AgentSettings = z.infer<typeof agentSettingsSchema>;

export const agentOverrideSchema = agentSettingsSchema.partial();
export type AgentOverride = z.infer<typeof agentOverrideSchema>;

export const agentOverridesSchema = z.partialRecord(agentIdSchema, agentOverrideSchema);
export type AgentOverrides = z.infer<typeof agentOverridesSchema>;

export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  enabled: false,
  start: "root",
  resume: true,
  prefix: "",
  suffix: "",
  model: null,
};

export const agentDefaultsSchema = z
  .object({
    agents: z.record(agentIdSchema, agentSettingsSchema),
    /** Playwright MCP server `browser` in every box. */
    browser: z.boolean(),
  })
  .meta({ id: "AgentDefaults" });
export type AgentDefaults = z.infer<typeof agentDefaultsSchema>;

export function defaultAgentDefaults(): AgentDefaults {
  const agents = Object.fromEntries(
    AGENT_IDS.map((id) => [id, { ...DEFAULT_AGENT_SETTINGS, enabled: id === "claude" }]),
  ) as Record<AgentId, AgentSettings>;
  return { agents, browser: true };
}

/** Settings of one agent in one project: the default, the project's changes, the result. */
export function effectiveAgent(defaults: AgentSettings, override?: AgentOverride): AgentSettings {
  return {
    ...defaults,
    ...Object.fromEntries(Object.entries(override ?? {}).filter(([, v]) => v !== undefined)),
  };
}

export const agentKeySchema = z.object({ env: z.string(), label: z.string(), set: z.boolean() });

export const agentInfoSchema = z
  .object({
    id: agentIdSchema,
    name: z.string(),
    packages: z.array(z.string()),
    /** The install command, for agents that don't come from npm. */
    install: z.string().nullable(),
    login: z.string(),
    note: z.string().nullable(),
    keys: z.array(agentKeySchema),
    /** Whether a login is stored (from a box that reported it). */
    loggedIn: z.boolean(),
    /** The models it offers, as a box last reported them (empty until one did). */
    models: z.array(agentModelSchema),
    defaults: agentSettingsSchema,
  })
  .meta({ id: "AgentInfo" });
export type AgentInfo = z.infer<typeof agentInfoSchema>;

export const projectAgentsSchema = z
  .object({
    agents: z.array(
      z.object({
        id: agentIdSchema,
        name: z.string(),
        defaults: agentSettingsSchema,
        override: agentOverrideSchema,
        effective: agentSettingsSchema,
        /** Session names this agent gets in this project. */
        sessions: z.array(z.object({ name: z.string(), cwd: z.string() })),
      }),
    ),
    browser: z.object({ default: z.boolean(), override: z.boolean().nullable() }),
  })
  .meta({ id: "ProjectAgents" });
export type ProjectAgents = z.infer<typeof projectAgentsSchema>;

export const projectAgentsSetSchema = z.object({
  agents: agentOverridesSchema,
  browser: z.boolean().nullable(),
});
export type ProjectAgentsSet = z.infer<typeof projectAgentsSetSchema>;

// ---------------------------------------------------------------- instructions, files, secrets

export const secretNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "Use 1–40 lower-case letters, digits or dashes");
export const envNameSchema = z
  .string()
  .regex(/^[A-Z_][A-Z0-9_]{0,63}$/, "Use upper-case letters, digits and underscores");

/** A file placed into the box on every start. Paths are under /home/dev or /src. */
export const fileEntrySchema = z
  .object({
    path: z
      .string()
      .max(400)
      .regex(/^\/(home\/dev|src)\/[^\0]+$/, "Use an absolute path under /home/dev or /src")
      .refine((p) => !p.split("/").includes(".."), "No .. in paths"),
    /** Text content, or the name of a project secret whose value is written. */
    content: z.string().max(100_000).optional(),
    secret: secretNameSchema.optional(),
  })
  .refine((f) => (f.content === undefined) !== (f.secret === undefined), {
    message: "Give either content or a secret",
  })
  .meta({ id: "FileEntry" });
export type FileEntry = z.infer<typeof fileEntrySchema>;

export const secretDeclSchema = z.object({
  name: secretNameSchema,
  description: z.string().max(200).default(""),
  /** Environment variable in the box; without one the secret is only used in files. */
  env: envNameSchema.nullable().default(null),
});
export type SecretDecl = z.infer<typeof secretDeclSchema>;

export const projectSecretSchema = secretDeclSchema
  .extend({ set: z.boolean() })
  .meta({ id: "ProjectSecret" });
export type ProjectSecret = z.infer<typeof projectSecretSchema>;

export const secretValueSchema = z.object({ value: z.string().min(1).max(20_000) });

export const instructionsSettingsSchema = z
  .object({
    instructions: z.string().max(50_000),
    files: z.array(fileEntrySchema).max(50),
  })
  .meta({ id: "InstructionsSettings" });
export type InstructionsSettings = z.infer<typeof instructionsSettingsSchema>;

export const desktopSchema = z
  .object({
    enabled: z.boolean(),
    /** RustDesk next to the web view, for a native client. */
    rustdesk: z.boolean(),
    resolution: z.string().regex(/^\d{3,4}x\d{3,4}$/, "Use a size like 1600x900"),
  })
  .meta({ id: "Desktop" });
export type Desktop = z.infer<typeof desktopSchema>;
export const DEFAULT_DESKTOP: Desktop = { enabled: false, rustdesk: false, resolution: "1600x900" };

/**
 * Which VS Code serves the browser variant: OpenVSCode Server (MIT, extensions from Open VSX) or
 * Microsoft's `code serve-web` (Microsoft's marketplace; its license allows one person and no
 * hosting as a service).
 */
export const vscodeEngineSchema = z.enum(["openvscode", "microsoft"]);
export type VsCodeEngine = z.infer<typeof vscodeEngineSchema>;

/** VS Code with the box: in the browser, and over the box's SSH port from your computer. */
export const vscodeSchema = z
  .object({
    /** VS Code in the browser, installed into the box when it starts. */
    browser: z.boolean(),
    engine: vscodeEngineSchema,
    /** "Open in VS Code" (Remote-SSH) in the project. */
    remote: z.boolean(),
  })
  .meta({ id: "VsCode" });
export type VsCode = z.infer<typeof vscodeSchema>;
export const DEFAULT_VSCODE: VsCode = { browser: false, engine: "openvscode", remote: false };

/** Where the browser VS Code of a project lives, on the server's code port and in the box. */
export const vscodeBasePath = (project: string) => `/code/${project}`;
/** The port the browser VS Code listens on inside the box (127.0.0.1 only). */
export const VSCODE_BOX_PORT = 13370;

/** What the browser VS Code in a running box is doing. */
export const vscodeStateSchema = z.enum(["installing", "starting", "ready", "failed"]);
export type VsCodeState = z.infer<typeof vscodeStateSchema>;

const hostPort = z
  .string()
  .max(253)
  .regex(/^([A-Za-z0-9.-]+(:\d{1,5})?)?$/, "Use a host name or IP, optionally with :port");

/**
 * Settings › General: how boxes with RustDesk are reached.
 * public: RustDesk's public servers; own: your server (hbbs/hbbr); lan: no server at all, only
 * direct connections to `host:port`.
 */
export const rustdeskModeSchema = z.enum(["public", "own", "lan"]);
export type RustDeskMode = z.infer<typeof rustdeskModeSchema>;

export const rustdeskSettingsSchema = z
  .object({
    mode: rustdeskModeSchema,
    /** ID server (hbbs), `host` or `host:port`; used with mode "own". */
    idServer: hostPort,
    /** Relay server (hbbr); empty: derived from the ID server. */
    relayServer: hostPort,
    /** The server's public key (`id_ed25519.pub`). */
    key: z
      .string()
      .max(200)
      .regex(/^[A-Za-z0-9+/=]*$/, "Paste the content of id_ed25519.pub"),
    /** API server, for logins and the address book; empty: none. */
    apiServer: z
      .string()
      .max(300)
      .regex(/^(https?:\/\/\S+)?$/, "Use a URL like https://rustdesk.example.com"),
    /** Also accept direct connections on a published port (always on with mode "lan"). */
    direct: z.boolean(),
    /** box: a generated password per box; shared: one password for all boxes. */
    password: z.enum(["box", "shared"]),
  })
  .refine((r) => r.mode !== "own" || r.idServer.trim() !== "", {
    message: "Enter the ID server",
    path: ["idServer"],
  })
  .meta({ id: "RustDeskSettings" });
export type RustDeskSettings = z.infer<typeof rustdeskSettingsSchema>;
export const DEFAULT_RUSTDESK: RustDeskSettings = {
  mode: "public",
  idServer: "",
  relayServer: "",
  key: "",
  apiServer: "",
  direct: false,
  password: "box",
};
/** Whether boxes accept direct connections on a published port. */
export const rustdeskDirect = (r: RustDeskSettings) => r.mode === "lan" || r.direct;

export const rustdeskSettingsInfoSchema = rustdeskSettingsSchema
  .safeExtend({
    /** Whether the shared password was set (it is generated otherwise). */
    sharedPasswordSet: z.boolean(),
    /** Host ports for direct connections, e.g. "21200–21299 on 0.0.0.0". */
    directPorts: z.string(),
  })
  .meta({ id: "RustDeskSettingsInfo" });
export type RustDeskSettingsInfo = z.infer<typeof rustdeskSettingsInfoSchema>;

export const desktopInfoSchema = z
  .object({
    enabled: z.boolean(),
    running: z.boolean(),
    rustdesk: z
      .object({
        mode: rustdeskModeSchema,
        /** The box's RustDesk ID (not used with mode "lan"). */
        id: z.string().nullable(),
        /** The ID server with mode "own". */
        server: z.string().nullable(),
        /** Host port for direct connections, when they are on. */
        port: z.number().int().nullable(),
        /** The password is the one for all boxes. */
        sharedPassword: z.boolean(),
      })
      .nullable(),
  })
  .meta({ id: "DesktopInfo" });
export type DesktopInfo = z.infer<typeof desktopInfoSchema>;

// ---------------------------------------------------------------- sessions

export const sessionStateSchema = z.enum([
  /** No agent process; the next prompt starts one. */
  "stopped",
  "starting",
  "idle",
  "working",
  /** Open in the terminal (herdr); the chat is read-only until it is taken back. */
  "terminal",
  "error",
]);
export type SessionState = z.infer<typeof sessionStateSchema>;

export const sessionSchema = z
  .object({
    id: z.string(),
    project: z.string(),
    agent: agentIdSchema,
    name: z.string(),
    cwd: z.string(),
    state: sessionStateSchema,
    /** Named sessions come from the agent settings; others were added by hand or by a task. */
    named: z.boolean(),
    title: z.string().nullable(),
    /** The model asked for; null: the agent settings' model, or the agent's own default. */
    model: z.string().nullable(),
    /** The model the agent runs with, as it last reported it. */
    currentModel: agentModelSchema.nullable(),
    lastText: z.string().nullable(),
    error: z.string().nullable(),
    openQuestions: z.number().int(),
    queued: z.number().int(),
    createdAt: z.string(),
    lastActivityAt: z.string(),
  })
  .meta({ id: "Session" });
export type Session = z.infer<typeof sessionSchema>;

export const sessionCreateSchema = z.object({
  agent: agentIdSchema,
  /** /src or a repository folder. */
  cwd: z.string().regex(/^\/src(\/[A-Za-z0-9._-]+)?$/),
  name: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,59}$/, "Use lower-case letters, digits or dashes")
    .optional(),
  /** A model the agent offers (see AgentInfo.models); default: the agent settings' model. */
  model: modelIdSchema.optional(),
});

export const sessionModelSchema = z.object({ model: modelIdSchema.nullable() });

export const sessionEventKindSchema = z.enum([
  "user",
  "agent",
  "thought",
  "tool",
  "plan",
  "question",
  "system",
]);
export type SessionEventKind = z.infer<typeof sessionEventKindSchema>;

export const sessionEventSchema = z
  .object({
    id: z.number().int(),
    at: z.string(),
    kind: sessionEventKindSchema,
    data: z.record(z.string(), z.unknown()),
  })
  .meta({ id: "SessionEvent" });
export type SessionEvent = z.infer<typeof sessionEventSchema>;

export const promptSchema = z.object({ text: z.string().trim().min(1).max(100_000) });

// ---------------------------------------------------------------- questions

export const questionOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  /** For permission requests: allow_once, allow_always, reject_once, reject_always. */
  kind: z.string().nullable().default(null),
});
export type QuestionOption = z.infer<typeof questionOptionSchema>;

export const questionSchema = z
  .object({
    id: z.number().int(),
    project: z.string(),
    session: z.string().nullable(),
    sessionName: z.string().nullable(),
    agent: agentIdSchema.nullable(),
    /** permission: the agent wants to run a tool; ask: a question via ask_user or elicitation. */
    kind: z.enum(["permission", "ask"]),
    /** Blocking questions hold the agent until answered. */
    blocking: z.boolean(),
    text: z.string(),
    detail: z.string().nullable(),
    options: z.array(questionOptionSchema),
    allowText: z.boolean(),
    needsHuman: z.boolean(),
    state: z.enum(["open", "answered", "cancelled"]),
    answer: z.object({ option: z.string().nullable(), text: z.string().nullable() }).nullable(),
    answeredBy: actorSchema.nullable(),
    createdAt: z.string(),
    answeredAt: z.string().nullable(),
  })
  .meta({ id: "Question" });
export type Question = z.infer<typeof questionSchema>;

export const answerSchema = z
  .object({ option: z.string().max(200).optional(), text: z.string().max(20_000).optional() })
  .refine((a) => a.option !== undefined || (a.text?.trim().length ?? 0) > 0, {
    message: "Pick an option or write an answer",
  });
export type Answer = z.infer<typeof answerSchema>;

/** ask_user from the agentbox MCP server in a box. */
export const askSchema = z.object({
  session: z.string().nullable().optional(),
  text: z.string().min(1).max(5000),
  options: z.array(z.string().min(1).max(200)).max(10).optional(),
  blocking: z.boolean().default(true),
  needsHuman: z.boolean().default(false),
});
export type Ask = z.infer<typeof askSchema>;

// ---------------------------------------------------------------- push

export const pushSubscriptionSchema = z.object({
  endpoint: z.url().max(2000),
  keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }),
});
export type PushSubscriptionInput = z.infer<typeof pushSubscriptionSchema>;

/** What a device can be notified about (Settings › General › Notifications, per device). */
export const PUSH_EVENTS = [
  "question",
  "permission",
  "task_review",
  "pr_merged",
  "task_stalled",
  "box_failed",
] as const;
export const pushEventSchema = z.enum(PUSH_EVENTS);
export type PushEvent = z.infer<typeof pushEventSchema>;

export const PUSH_EVENT_LABELS: Record<PushEvent, string> = {
  question: "An agent asks you something",
  permission: "An agent asks for permission",
  task_review: "A task's pull request waits for review",
  pr_merged: "A task's pull request was merged",
  task_stalled: "A task stalled or failed",
  box_failed: "A box crashed or can't start",
};

export const pushDeviceSchema = z
  .object({
    /** Derived from the subscription's endpoint (the endpoint itself stays on the server). */
    id: z.string(),
    /** Browser and system, from the user agent. */
    device: z.string(),
    events: z.array(pushEventSchema),
    /** Notifications without text: only the project and that it needs you. */
    private: z.boolean(),
    createdAt: z.string(),
  })
  .meta({ id: "PushDevice" });
export type PushDevice = z.infer<typeof pushDeviceSchema>;

export const pushDevicePatchSchema = z.object({
  events: z.array(pushEventSchema).optional(),
  private: z.boolean().optional(),
});
export type PushDevicePatch = z.infer<typeof pushDevicePatchSchema>;

// ---------------------------------------------------------------- box link

/** What the server sends a box over the link: everything agents need, applied without recreate. */
export interface BoxConfig {
  project: { id: string; name: string };
  agents: {
    id: AgentId;
    enabled: boolean;
    packages: string[];
    install: string | null;
    credentials: string[];
    instructions: string;
    mcp: AgentDef["mcp"];
  }[];
  /** The agentbox block for every agent's instructions file. */
  instructions: string;
  files: { path: string; content: string; mode: number }[];
  /** MCP servers registered with every agent: a command (stdio) or a URL (HTTP). */
  mcp: Record<
    string,
    { command?: string; args?: string[]; env?: Record<string, string>; url?: string }
  >;
  browser: boolean;
  desktop: Desktop;
  /** The browser VS Code, when it is on (and the server has a code port). */
  vscode: { engine: VsCodeEngine } | null;
  /** Knowledge vaults the agents may read, mirrored read-only to ~/knowledge/<id> (by commit). */
  knowledge?: { id: string; head: string }[];
  /** Agent plugins to have installed (agentbox's own; others are left alone). */
  plugins: import("./agent-plugins.ts").BoxPlugin[];
  /** Who commits and with which co-authors; the GitHub host the credential helper serves. */
  git: {
    committer: { name: string; email: string } | null;
    coAuthors: { name: string; email: string }[];
    github: { host: string } | null;
    /** Other forges whose git access agentbox hands out (host names). */
    forges?: string[];
  };
}

export interface LinkSession {
  id: string;
  agent: AgentId;
  name: string;
  cwd: string;
  acpSessionId: string | null;
  resume: boolean;
  acp: string[];
  tui: string[];
  tuiResume: string[] | null;
  /** Extra environment for the agent (tasks: their ID, ports, database). */
  env?: Record<string, string>;
  /** The model to switch to after starting; null: leave the agent's default. */
  model?: string | null;
}

export type ServerToBox =
  | { t: "config"; config: BoxConfig }
  | { t: "open"; session: LinkSession }
  | { t: "prompt"; session: string; text: string }
  | { t: "cancel"; session: string }
  /** Switch a running session's model. */
  | { t: "model"; session: string; model: string }
  | { t: "close"; session: string }
  | { t: "terminal"; session: LinkSession }
  | { t: "chat"; session: string }
  | { t: "permission.answer"; request: string; option: string | null; text: string | null }
  | { t: "tunnel.open"; ch: number; port: number }
  | { t: "tunnel.close"; ch: number }
  | { t: "req"; id: number; op: BoxRequest };

/** Things the server asks a box and waits for (answered with `res`). */
export type BoxRequest =
  | { op: "ports" }
  /** The desktop's clipboard: reads it, or sets it to `text` first. Answers `{ text }`. */
  | { op: "clipboard"; text?: string }
  | {
      op: "screenshot";
      port: number;
      width: number;
      height: number;
      mobile: boolean;
      /** A browser already listens on this debugging port (the server started one next to the box). */
      cdp?: number;
    }
  | {
      op: "exec";
      cmd: string[];
      cwd?: string;
      env?: Record<string, string>;
      timeoutMs?: number;
    }
  /** Git in the box's repositories (Project › Changes); `dir` is always under /src. */
  | { op: "git.changes"; repos: GitRepoRef[]; against: ChangesAgainst }
  | {
      op: "git.diff";
      repo: GitRepoRef;
      against: ChangesAgainst;
      path: string;
      oldPath?: string | null;
    }
  | { op: "git.commit"; repo: GitRepoRef; message: string; paths?: string[] }
  | { op: "git.discard"; repo: GitRepoRef; paths: string[] }
  | { op: "git.push"; repo: GitRepoRef };

/** A repository in the box: its name, folder and base branch. */
export interface GitRepoRef {
  repo: string;
  dir: string;
  base: string;
}

export type BoxToServer =
  | {
      t: "hello";
      version: string;
      logins: AgentId[];
      installed: AgentId[];
      rustdeskId: string | null;
      desktop: boolean;
    }
  | {
      t: "state";
      session: string;
      state: SessionState;
      acpSessionId?: string | null;
      error?: string | null;
    }
  | { t: "chunk"; session: string; kind: "agent" | "thought" | "user"; text: string }
  | {
      t: "tool";
      session: string;
      id: string;
      title?: string | null;
      kind?: string | null;
      status?: string | null;
      text?: string | null;
    }
  | { t: "plan"; session: string; entries: { content: string; status: string }[] }
  | { t: "title"; session: string; title: string }
  /** The models a session's agent offers and the one it runs with (after start and on change). */
  | { t: "model"; session: string; current: AgentModel | null; available: AgentModel[] }
  /** The browser VS Code: null when it is off. */
  | { t: "vscode"; state: VsCodeState | null }
  | { t: "notice"; session: string; text: string }
  | {
      t: "permission";
      session: string;
      request: string;
      kind: "permission" | "ask";
      text: string;
      detail: string | null;
      options: QuestionOption[];
      allowText: boolean;
    }
  | { t: "permission.cancel"; request: string }
  | { t: "logins"; logins: AgentId[]; installed: AgentId[] }
  | { t: "tunnel.close"; ch: number }
  | { t: "res"; id: number; ok: boolean; data?: unknown; error?: string }
  | { t: "plugins"; status: import("./agent-plugins.ts").PluginStatus[] }
  /** agentboxd's setup steps (agents, browser, plugins), sent on every change and reconnect. */
  | { t: "setup"; steps: import("./boxes.ts").SetupStep[] };

/** Binary frames on the link: 4-byte channel number, then the payload. */
export function tunnelFrame(ch: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + data.byteLength);
  new DataView(out.buffer).setUint32(0, ch);
  out.set(data, 4);
  return out;
}

export function parseTunnelFrame(frame: Uint8Array): { ch: number; data: Uint8Array } {
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  return { ch: view.getUint32(0), data: frame.subarray(4) };
}
