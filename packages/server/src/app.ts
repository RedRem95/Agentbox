import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { cpus, hostname, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { Names } from "@agentbox/runner";
import {
  type Actor,
  apiErrorSchema,
  authStateSchema,
  credentialsSchema,
  draftRequestSchema,
  draftSchema,
  LOCAL_RUNNER,
  metaSchema,
  parseHelperPlugin,
  projectCloneSchema,
  projectCreateSchema,
  projectPatchSchema,
  projectSchema,
  projectToFile,
  type Question,
  repoInputSchema,
  repoPatchSchema,
  runnerJoinSchema,
  rustdeskAlias,
  rustdeskDirect,
  type SearchKind,
  searchResultsSchema,
  setupSchema,
  stringifyAgentboxFile,
  vscodeBasePath,
} from "@agentbox/shared";
import { codename } from "@agentbox/shared/codename";
import { VERSION } from "@agentbox/shared/version";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Hono, Env as HonoEnv } from "hono";
import { getConnInfo, upgradeWebSocket } from "hono/bun";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { secureHeaders } from "hono/secure-headers";
import { checkToken, type Lookups, MCP_PATH, sees } from "./access.ts";
import { AgentPlugins } from "./agent-plugins.ts";
import { Agents } from "./agents.ts";
import { record } from "./audit.ts";
import { type Auth, SESSION_COOKIE, sessionMaxAge } from "./auth.ts";
import { Boxes, type BoxOptions, PREVIEW_IMAGE } from "./boxes.ts";
import { Changes } from "./changes.ts";
import {
  BoxBridge,
  CodeGate,
  type CodeOptions,
  codeApp,
  codeOrigin,
  TICKET_PARAM,
} from "./code-proxy.ts";
import type { Db } from "./db/index.ts";
import { Embeddings } from "./embeddings.ts";
import { HttpError } from "./errors.ts";
import { Follows } from "./follow.ts";
import { Forges } from "./forges.ts";
import { GitHub } from "./github.ts";
import { Helpers } from "./helpers.ts";
import { body, type Env, errorBody, errors, idParam, json, repoParam } from "./http.ts";
import { Identity } from "./identity.ts";
import { Knowledge } from "./knowledge.ts";
import { knowledgeGit } from "./knowledge-git.ts";
import { Leases } from "./leases.ts";
import { type LinkSocket, Links } from "./link.ts";
import { type ApiBytes, type ApiCall, handleMcp, type ToolSet } from "./mcp-server.ts";
import { Passkeys } from "./passkeys.ts";
import { Plugins } from "./plugins.ts";
import { Ports } from "./ports.ts";
import { Projects, projectSecretScope } from "./projects.ts";
import { Push } from "./push.ts";
import { detect } from "./quickstart/detect.ts";
import {
  draftFromRepo,
  draftFromRepos,
  draftFromTemplate,
  draftFromYaml,
} from "./quickstart/draft.ts";
import { type GitOptions, openRepo } from "./quickstart/git.ts";
import { aboutRoutes } from "./routes-about.ts";
import { accessRoutes } from "./routes-access.ts";
import { agentPluginRoutes } from "./routes-agent-plugins.ts";
import { agentRoutes } from "./routes-agents.ts";
import { boxRoutes, followRoutes } from "./routes-boxes.ts";
import { changesRoutes, changesTools } from "./routes-changes.ts";
import { embeddingRoutes } from "./routes-embeddings.ts";
import { gitRoutes } from "./routes-git.ts";
import { knowledgeBoxRoutes, knowledgeRoutes, knowledgeTools } from "./routes-knowledge.ts";
import { portRoutes } from "./routes-ports.ts";
import { runnerRoutes } from "./routes-runners.ts";
import { rustdeskAbRoutes } from "./routes-rustdesk-ab.ts";
import { taskRoutes, taskTools } from "./routes-tasks.ts";
import { templateRoutes, templateTools } from "./routes-templates.ts";
import { Runners } from "./runners.ts";
import { type AbEntry, RustDeskAddressBookSync } from "./rustdesk-ab.ts";
import { Search, searchTools } from "./search.ts";
import { Hub, Questions, Sessions } from "./sessions.ts";
import { resticRest, Snapshots } from "./snapshots.ts";
import { Spaces } from "./spaces.ts";
import { Tasks } from "./tasks.ts";
import { Templates } from "./templates.ts";
import { TOKEN_PREFIX, Tokens } from "./tokens.ts";
import { DEFAULT_UPDATE_REPO, githubReleases, type UpdateSource, Updates } from "./updates.ts";
import { Settings, Vault } from "./vault.ts";
import { Webhooks } from "./webhooks.ts";
import { WhatsNew } from "./whats-new.ts";

export interface AppOptions {
  db: Db;
  auth: Auth;
  git?: GitOptions;
  /** Folder with the built web UI; null serves the API only (`--no-ui`). */
  uiDir?: string | null;
  /** Key for generated secrets (32 bytes). Tests get a random one. */
  secretKey?: Buffer;
  /** The runner. Without docker, projects can be configured but boxes don't start. */
  runner?: Partial<BoxOptions>;
  /** Extra environment for every box (tests: AGENTBOX_FAKE_AGENTS=1). */
  boxEnv?: Record<string, string>;
  /** What this host offers to helper plugins; default: looked up. */
  host?: { kvm: boolean; gpu: boolean };
  /** Where snapshot repositories live; default: a temporary folder (tests). */
  snapshotDir?: string;
  /** Where the knowledge vaults (git repositories) live; default: a temporary folder (tests). */
  knowledgeDir?: string;
  /** Where new versions are looked up (default: GitHub releases); off with lockedOff. */
  updates?: { source?: UpdateSource; lockedOff?: boolean };
  /** Where "What's new" starts for users from before (the demo); default: the last release without it. */
  whatsNewSince?: string;
  /** VS Code in the browser on its own port; null or left out: off. */
  code?: CodeOptions | null;
}

const PUBLIC_PATHS = new Set([
  "/api/v1/health",
  "/api/v1/auth/state",
  "/api/v1/auth/login",
  "/api/v1/auth/setup",
  "/api/v1/auth/passkey/options",
  "/api/v1/auth/passkey",
]);
const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function hasKvm(): boolean {
  return process.platform === "linux" && existsSync("/dev/kvm");
}

/** Group of /dev/kvm (emulators need it), from the device or AGENTBOX_KVM_GID. */
function kvmGid(): number | null {
  if (process.env.AGENTBOX_KVM_GID) return Number(process.env.AGENTBOX_KVM_GID);
  try {
    return hasKvm() ? statSync("/dev/kvm").gid : null;
  } catch {
    return null;
  }
}

function hostInfo(name?: string) {
  const kvm = hasKvm();
  return {
    name: name || process.env.AGENTBOX_HOST_NAME || hostname(),
    cpus: cpus().length,
    memoryGb: Math.round((totalmem() / 1024 ** 3) * 10) / 10,
    platform: process.platform,
    arch: process.arch,
    kvm,
  };
}

export function createApp(opts: AppOptions) {
  const { db, auth } = opts;
  // Server-side reads of repositories (quickstart, following) use agentbox's GitHub access.
  let github: GitHub | null = null;
  let forges: Forges | null = null;
  /** Basic auth for an https repository URL on another forge agentbox has a token for. */
  const forgeAuth = (url: string): string | null => {
    const f = forges?.forUrl(url);
    if (!f || !/^https?:\/\//.test(url)) return null;
    try {
      const c = forges?.credential(f);
      return c ? `Basic ${Buffer.from(`${c.username}:${c.password}`).toString("base64")}` : null;
    } catch {
      return null;
    }
  };
  const git = {
    ...opts.git,
    auth: async (url: string) => forgeAuth(url) ?? (github ? await github.gitAuth(url) : null),
  };
  const settings = new Settings(db);
  const vault = new Vault(db, opts.secretKey ?? randomBytes(32));
  github = new GitHub(db, vault);
  forges = new Forges(db, settings, vault);
  const forgeService = forges;
  const githubService = github;
  const projects = new Projects(db, vault);
  const names = opts.runner?.names ?? new Names(process.env.AGENTBOX_NAME_PREFIX || "agentbox");
  const localHost = opts.host ?? {
    kvm: hasKvm(),
    gpu: existsSync("/dev/dri") || existsSync("/dev/nvidia0"),
  };
  // What the runners offer helper plugins (KVM, a GPU): enough when one of them has it.
  const plugins = new Plugins(db, () => boxes.capabilities());
  const helpers = new Helpers(db, plugins, vault, names);
  const leases = new Leases(db);
  const boxes = new Boxes(db, projects, helpers, leases, settings, vault, {
    docker: null,
    image: `ghcr.io/redrem95/agentbox-box:${VERSION}`,
    serverUrl: null,
    selfContainer: null,
    ssh: { bind: "0.0.0.0", from: 2222, to: 2299 },
    rustdesk: { bind: "0.0.0.0", from: 21200, to: 21299 },
    apps: { bind: "0.0.0.0", from: 8100, to: 8199 },
    previewImage: PREVIEW_IMAGE,
    kvmGid: kvmGid(),
    hostName: hostInfo().name,
    kvm: localHost.kvm,
    gpu: localHost.gpu,
    ...opts.runner,
    names,
  });
  const follows = new Follows(db, projects, helpers, git);
  const spaces = new Spaces(
    db,
    helpers,
    names,
    (c, project) => boxes.dockerFor(c, project),
    kvmGid(),
    (c, project) => boxes.containerRunning(c, project),
    (c, project) => boxes.containerExists(c, project),
  );
  helpers.onRemoved = (project, helper) => spaces.release(project, { helper });
  // Runners on other machines, snapshots and moving projects between runners (milestone 6).
  if (settings.get<boolean>("localRunnerDraining")) {
    const l = boxes.runner(LOCAL_RUNNER);
    if (l) boxes.setRunner(l.id, l.name, l.docker, l.o, true);
  }
  const runners = new Runners(db, settings, vault, boxes);
  const snapshots = new Snapshots(
    db,
    settings,
    vault,
    boxes,
    helpers,
    names,
    runners,
    spaces,
    opts.snapshotDir ?? mkdtempSync(join(tmpdir(), "agentbox-snapshots-")),
  );
  boxes.afterSync = () => {
    void (async () => {
      for (const p of boxes.runningProjectIds()) await spaces.ensureProject(p).catch(() => {});
      await spaces.work();
    })();
  };

  // Agents, sessions and questions (milestone 3).
  const hub = new Hub();
  const agents = new Agents(db, settings, vault, projects, helpers, {
    names,
    kvmGid: kvmGid(),
    vscodeWeb: !!opts.code,
  });
  const sessions = new Sessions(db, hub);
  const questions = new Questions(db, hub, sessions);
  const links = new Links(db, sessions, questions, agents);
  const knowledge = new Knowledge(
    db,
    opts.knowledgeDir ?? mkdtempSync(join(tmpdir(), "agentbox-knowledge-")),
    questions,
  );
  const embeddings = new Embeddings(db, settings, vault);
  knowledge.embeddings = embeddings;
  embeddings.backfill();
  const push = new Push(db, vault);
  const ports = new Ports(db, projects, boxes, links, settings);
  const identity = new Identity(db, settings, githubService);
  identity.forgeHosts = (project) => {
    try {
      const hosts = projects
        .get(project)
        .repos.map((r) => forgeService.forUrl(r.url)?.host)
        .filter((h): h is string => !!h);
      return [...new Set(hosts)];
    } catch {
      return [];
    }
  };
  agents.gitOf = (id) => identity.boxConfig(id);
  const agentPlugins = new AgentPlugins(db, settings, git);
  agents.pluginsOf = (id, enabled) => agentPlugins.boxPlugins(id, enabled);
  links.onPlugins = (project, status) => agentPlugins.report(project, status);
  // The RustDesk address book: an entry per box with RustDesk, in the accounts' books.
  const rustdeskIds = () => settings.get<Record<string, string>>("rustdeskIds") ?? {};
  links.onRustdeskId = (project, id) => {
    const ids = rustdeskIds();
    if (ids[project] === id) return;
    settings.set("rustdeskIds", { ...ids, [project]: id });
    rustdeskAb.schedule();
  };
  const rustdeskAb = new RustDeskAddressBookSync(
    db,
    settings,
    vault,
    () => agents.rustdesk().apiServer,
    (c) => {
      const rd = agents.rustdesk();
      const off = new Set(rustdeskAb.off());
      const ids = rustdeskIds();
      const server = opts.runner?.hostName ?? hostInfo().name;
      const out: AbEntry[] = [];
      for (const p of projects.list()) {
        if (!p.desktop.enabled || !p.desktop.rustdesk || off.has(p.id)) continue;
        let id: string | null = null;
        if (rd.mode === "lan") {
          const port = boxes.rustdeskPort(p.id);
          if (port) id = `${c.lanHost || boxes.hostOf(p.id) || server}:${port}`;
        } else {
          id = ids[p.id] ?? null;
        }
        if (!id) continue;
        out.push({
          id,
          alias: rustdeskAlias(c.alias, { project: p.id, name: p.name, id, server }),
          tags: c.tags,
          password: c.password ? agents.rustdeskPassword(p.id) : null,
        });
      }
      return out;
    },
  );
  const abTimer = setInterval(() => void rustdeskAb.sync(), 10 * 60_000);
  abTimer.unref?.();
  agents.appPorts = (id) => boxes.publishedAppPorts(id);
  const tokens = new Tokens(db);
  const passkeys = new Passkeys(db);
  const webhooks = new Webhooks(db, vault);
  const lookups: Lookups = {
    session: (id) => {
      try {
        return sessions.row(id).projectId;
      } catch {
        return null;
      }
    },
    question: (id) => {
      try {
        return questions.get(id).project;
      } catch {
        return null;
      }
    },
    task: (id) => {
      try {
        return taskService.get(id).project;
      } catch {
        return null;
      }
    },
    taskGroup: (id) => taskService.projectOfGroup(id),
    vault: (id) => {
      try {
        knowledge.vault(id);
      } catch {
        return null;
      }
      return knowledge.projectOf(id) ?? undefined;
    },
    proposal: (id) => {
      try {
        const vid = knowledge.proposal(id).vault;
        return knowledge.projectOf(vid) ?? undefined;
      } catch {
        return null;
      }
    },
  };
  agents.onChange = (p) => links.pushConfig(p);
  knowledge.onChange = (p) => links.pushConfig(p);
  knowledge.onDecided = (p) => {
    if (!p.session) return;
    const what =
      p.state === "applied"
        ? `applied (${p.decidedBy?.name ?? "approved"})`
        : p.state === "conflict"
          ? "not applied: the note changed in the meantime; read it again and propose anew"
          : `rejected by ${p.decidedBy?.name ?? "a person"}`;
    try {
      sessions.add(p.session, "system", { text: `Knowledge proposal for ${p.path}: ${what}.` });
    } catch {
      // the session is gone
    }
  };
  agents.knowledgeOf = (id) => {
    const vaults = knowledge.vaultsFor(id, null);
    return {
      vaults: vaults.map((v) => ({
        id: v.id,
        name: v.name,
        level: v.level,
        own: v.project === id,
        head: knowledge.head(v.id),
      })),
      always: knowledge.alwaysFor(id),
    };
  };
  follows.effectiveAgents = (p) => ({ agents: agents.effective(p), browser: agents.browser(p) });
  const projectName = (id: string) => {
    try {
      return projects.get(id).name;
    } catch {
      return id;
    }
  };
  push.openQuestions = () => questions.list({ state: "open" }).length;
  questions.onAsked = (q) => {
    const p = projectName(q.project);
    void push.send({
      event: q.kind === "permission" ? "permission" : "question",
      project: p,
      title: q.sessionName ? `${q.sessionName} · ${p}` : p,
      body: q.text,
      url: q.session ? `/sessions/${q.session}` : "/sessions",
      tag: `question-${q.id}`,
      question: { id: q.id, actions: notificationActions(q) },
    });
    webhooks.emit("question.asked", q.project, { question: q });
  };
  boxes.setupOf = (p) => links.setup(p);
  boxes.vscodeOf = (p) => (opts.code ? links.vscode(p) : null);
  links.onVsCode = () => hub.emit("all", { type: "changed", what: "box" });
  const codeGate = new CodeGate((t) => auth.resolve(t) !== null);
  const code = opts.code
    ? codeApp({
        gate: codeGate,
        bridge: new BoxBridge((p, port, t) => links.openTunnel(p, port, t)),
        enabled: (p) => {
          try {
            return projects.get(p).vscode.browser;
          } catch {
            return false;
          }
        },
      })
    : null;
  // open pages refresh the project list and the box (the sidebar shows each box's state)
  boxes.onStateChange = () => {
    hub.emit("all", { type: "changed", what: "projects" });
    hub.emit("all", { type: "changed", what: "box" });
  };
  boxes.onFailed = (p, detail) => {
    const name = projectName(p);
    void push.send({
      event: "box_failed",
      project: name,
      title: `Box down · ${name}`,
      body: detail,
      url: `/projects/${p}`,
      tag: `box-${p}`,
    });
  };
  // What a box needs from the agent side: API keys, project secrets, the desktop.
  boxes.extras = (p) => {
    const env: Record<string, string> = { ...opts.boxEnv, ...agents.keyEnv() };
    const secretEnv: Record<string, string> = {};
    for (const sec of p.secrets) {
      const v = sec.env ? vault.get(projectSecretScope(p.id), sec.name) : null;
      if (sec.env && v !== null) secretEnv[sec.env] = v;
    }
    Object.assign(env, secretEnv);
    if (p.desktop.enabled) env.DISPLAY = ":0";
    const rd = p.desktop.enabled && p.desktop.rustdesk ? agents.rustdesk() : null;
    if (rd) env.RUSTDESK_PASSWORD = agents.rustdeskPassword(p.id);
    const server = rd && {
      mode: rd.mode,
      direct: rustdeskDirect(rd),
      ...(rd.mode === "own"
        ? {
            idServer: rd.idServer,
            relayServer: rd.relayServer,
            key: rd.key,
            apiServer: rd.apiServer,
          }
        : {}),
    };
    return {
      env,
      spec: { desktop: server ? { ...p.desktop, server } : p.desktop },
      areas: {
        keys: agents.keyEnv(),
        secrets: secretEnv,
        desktop: [p.desktop, server, env.RUSTDESK_PASSWORD ?? null],
      },
      rustdeskDirect: Boolean(server?.direct),
    };
  };
  // A box that just started: is there a newer .agentbox.yaml?
  boxes.onStarted = (p) => {
    void follows.check(p).catch(() => {});
    webhooks.emit("box.started", p, {});
  };
  boxes.onStopped = (p) => {
    ports.drop(p);
    agentPlugins.forget(p);
    webhooks.emit("box.stopped", p, {});
  };
  const answered = questions.onAnswered;
  questions.onAnswered = (q, request) => {
    if (request?.includes(":knowledge:")) {
      if (q.answeredBy) knowledge.answered(request, q.answer?.option ?? null, q.answeredBy);
    } else answered(q, request);
    webhooks.emit("question.answered", q.project, { question: q });
  };
  sessions.onError = (x) => webhooks.emit("session.error", x.project, { session: x });

  const app = new OpenAPIHono<Env>({
    defaultHook: (result, c) => {
      if (!result.success) {
        const issue = result.error.issues[0];
        const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
        return c.json(errorBody("invalid", `${where}${issue?.message ?? "invalid request"}`), 400);
      }
    },
  });

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json(errorBody(err.code, err.message), err.status);
    console.error(err);
    return c.json(errorBody("internal", "Something went wrong on the server"), 500);
  });

  app.use(
    "*",
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "blob:"],
        fontSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
      },
      referrerPolicy: "same-origin",
    }),
  );

  // Who is calling: session cookie (web UI), sign-in token (CLI) or API token. The external MCP
  // server calls the REST API in-process with the caller's credentials and this marker.
  const internalKey = randomBytes(24).toString("base64url");
  app.use("/api/*", async (c, next) => {
    const bearer = c.req.header("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
    const viaMcp = c.req.header("x-agentbox-internal") === internalKey;
    c.set("boxProject", null);
    // Runners (they prove their key on connect) and snapshot jobs (a token per repository) check
    // their callers themselves.
    if (
      c.req.path.startsWith("/api/v1/runner/") ||
      c.req.path.startsWith("/api/v1/snapshots/repo/")
    ) {
      c.set("signedIn", null);
      c.set("access", { kind: "anonymous" });
      c.set("actor", { kind: "token", name: "runner", via: "api" });
      return next();
    }
    // Agents in a box: only the box API, with the box's own token.
    if (c.req.path.startsWith("/api/v1/box/")) {
      const project = bearer ? boxes.resolveBoxToken(bearer) : null;
      if (!project) return c.json(errorBody("unauthorized", "Box token required"), 401);
      c.set("boxProject", project);
      c.set("signedIn", null);
      c.set("access", { kind: "box", project });
      c.set("actor", { kind: "token", name: `box:${project}`, via: "api" });
      return next();
    }
    if (bearer?.startsWith(TOKEN_PREFIX)) {
      const token = tokens.resolve(bearer);
      if (!token) return c.json(errorBody("unauthorized", "Unknown or expired token"), 401);
      const denied = checkToken(token, c.req.method, c.req.path, lookups);
      if (denied) return c.json(errorBody("forbidden", denied), 403);
      c.set("signedIn", null);
      c.set("access", { kind: "token", token });
      c.set("actor", { kind: "token", name: token.name, via: viaMcp ? "mcp" : "api" });
      return next();
    }
    const cookie = getCookie(c, SESSION_COOKIE);
    const signedIn = auth.resolve(bearer ?? cookie);
    c.set("signedIn", signedIn);
    c.set("access", signedIn ? { kind: "user" } : { kind: "anonymous" });
    c.set("actor", {
      kind: "user",
      name: signedIn?.username ?? "anonymous",
      via: viaMcp ? "mcp" : signedIn?.client === "cli" ? "cli" : "web",
    });

    // Cross-site request forgery: a browser always sends Origin on unsafe requests.
    if (UNSAFE.has(c.req.method) && !bearer) {
      const origin = c.req.header("origin");
      if (origin) {
        const host =
          c.req.header("x-forwarded-host") ?? c.req.header("host") ?? new URL(c.req.url).host;
        let originHost = "";
        try {
          originHost = new URL(origin).host;
        } catch {
          // invalid Origin header: treated as foreign
        }
        if (originHost !== host) {
          return c.json(errorBody("forbidden_origin", "Request from a foreign origin"), 403);
        }
      }
    }
    if (!signedIn && !PUBLIC_PATHS.has(c.req.path)) {
      return c.json(errorBody("unauthorized", "Sign in first"), 401);
    }
    await next();
  });

  // Running boxes get configuration changes at once (instructions, files, helpers, agents).
  app.use("/api/v1/*", async (c, next) => {
    await next();
    if (!UNSAFE.has(c.req.method) || c.res.status >= 400) return;
    const m = c.req.path.match(/^\/api\/v1\/projects\/([a-z0-9-]+)(\/|$)/);
    rustdeskAb.schedule();
    if (m?.[1]) links.pushConfig(m[1]);
    else if (/^\/api\/v1\/(settings|plugins|github)\//.test(c.req.path)) links.pushConfig(null);
  });

  const isHttps = (c: { req: { url: string; header(n: string): string | undefined } }) =>
    c.req.header("x-forwarded-proto") === "https" || c.req.url.startsWith("https:");
  const clientKey = (c: Parameters<typeof getConnInfo>[0]) => {
    try {
      return getConnInfo(c).remote.address ?? "unknown";
    } catch {
      return "unknown";
    }
  };

  // ---- meta and auth
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/health",
      tags: ["Meta"],
      summary: "Liveness check",
      responses: { 200: json(z.object({ ok: z.boolean() }), "Server is up") },
    }),
    (c) => c.json({ ok: true }, 200),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/auth/state",
      tags: ["Auth"],
      summary: "Whether setup is needed and who is signed in",
      responses: { 200: json(authStateSchema, "Sign-in state") },
    }),
    (c) => {
      const s = c.get("signedIn");
      return c.json(
        {
          setupRequired: !auth.hasUsers(),
          user: s ? { name: s.username } : null,
          version: VERSION,
        },
        200,
      );
    },
  );

  const loginResult = z.object({
    user: z.object({ name: z.string() }),
    token: z.string().optional(),
  });

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/auth/setup",
      tags: ["Auth"],
      summary: "Create the admin account with the setup code from the server log",
      request: body(setupSchema),
      responses: { 200: json(loginResult, "Admin created and signed in"), 400: errors[400] },
    }),
    async (c) => {
      const input = c.req.valid("json");
      await auth.setup(input.setupCode, input.username, input.password);
      const { token, username } = await auth.login(
        input.username,
        input.password,
        "web",
        null,
        clientKey(c),
      );
      setCookie(c, SESSION_COOKIE, token, {
        httpOnly: true,
        sameSite: "Lax",
        secure: isHttps(c),
        path: "/",
        maxAge: sessionMaxAge,
      });
      const actor: Actor = { kind: "user", name: username, via: "web" };
      record(db, actor, "auth.setup", null);
      return c.json({ user: { name: username } }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/auth/login",
      tags: ["Auth"],
      summary: "Sign in. The web UI gets a cookie, the CLI a token in the body.",
      request: body(credentialsSchema),
      responses: { 200: json(loginResult, "Signed in"), 401: errors[401] },
    }),
    async (c) => {
      const input = c.req.valid("json");
      const client = input.client ?? "web";
      const { token, username } = await auth.login(
        input.username,
        input.password,
        client,
        input.label ?? null,
        clientKey(c),
      );
      if (client === "cli") return c.json({ user: { name: username }, token }, 200);
      setCookie(c, SESSION_COOKIE, token, {
        httpOnly: true,
        sameSite: "Lax",
        secure: isHttps(c),
        path: "/",
        maxAge: sessionMaxAge,
      });
      return c.json({ user: { name: username } }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/auth/logout",
      tags: ["Auth"],
      summary: "Sign out this session",
      responses: { 204: { description: "Signed out" } },
    }),
    (c) => {
      const s = c.get("signedIn");
      if (s) auth.logout(s.sessionId);
      deleteCookie(c, SESSION_COOKIE, { path: "/" });
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/meta",
      tags: ["Meta"],
      summary: "Version and the machine the server runs on",
      responses: { 200: json(metaSchema, "Server facts"), 401: errors[401] },
    }),
    (c) =>
      c.json(
        {
          version: VERSION,
          codename: codename(VERSION),
          role: "server" as const,
          host: hostInfo(opts.runner?.hostName),
          publicUrl: process.env.AGENTBOX_PUBLIC_URL?.replace(/\/+$/, "") || null,
          vscodeWeb: !!opts.code,
        },
        200,
      ),
  );

  // ---- projects
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/projects",
      tags: ["Projects"],
      summary: "All projects",
      responses: { 200: json(z.array(projectSchema), "Projects"), 401: errors[401] },
    }),
    (c) =>
      c.json(
        projects.list().filter((p) => sees(c, p.id)),
        200,
      ),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/projects",
      tags: ["Projects"],
      summary: "Create a project (usually from a draft)",
      request: body(projectCreateSchema),
      responses: { 201: json(projectSchema, "Created"), ...errors },
    }),
    (c) => {
      const { helpers: wanted = [], plugins: bring = [], ...input } = c.req.valid("json");
      const actor = c.get("actor");
      // Plugins from the repository: installed only if there is none of that name yet.
      for (const { yaml } of bring) {
        let name: string;
        try {
          name = parseHelperPlugin(yaml).name;
        } catch (e) {
          throw new HttpError(
            400,
            "bad_request",
            `A plugin from the repository: ${(e as Error).message}`,
          );
        }
        if (!plugins.get(name)) plugins.save(name, yaml, actor);
      }
      const p = projects.create(input, actor);
      try {
        for (const h of wanted) helpers.add(p.id, h, actor);
      } catch (e) {
        projects.remove(p.id, actor);
        helpers.pruneShared();
        throw e;
      }
      return c.json(projects.get(p.id), 201);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/projects/{id}",
      tags: ["Projects"],
      summary: "One project",
      request: { params: idParam },
      responses: { 200: json(projectSchema, "Project"), ...errors },
    }),
    (c) => c.json(projects.get(c.req.valid("param").id), 200),
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/api/v1/projects/{id}",
      tags: ["Projects"],
      summary: "Change name, description or box resources",
      request: { params: idParam, ...body(projectPatchSchema) },
      responses: { 200: json(projectSchema, "Updated"), ...errors },
    }),
    (c) =>
      c.json(projects.update(c.req.valid("param").id, c.req.valid("json"), c.get("actor")), 200),
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/projects/{id}",
      tags: ["Projects"],
      summary: "Delete a project",
      request: { params: idParam },
      responses: { 204: { description: "Deleted" }, ...errors },
    }),
    async (c) => {
      const id = c.req.valid("param").id;
      // a snapshot that runs now has the volumes in use
      await snapshots.idle(id);
      // data on a runner that is offline goes when it is back
      const loc = boxes.locationOf(id);
      if (loc && !boxes.runner(loc)?.docker) runners.purgeLater(loc, id);
      projects.remove(id, c.get("actor"));
      knowledge.forgetProject(id);
      snapshots.drop(id);
      spaces.release(id);
      helpers.pruneShared();
      await boxes.purge(id).catch((e) => console.error(`agentbox: cleaning up ${id}:`, e));
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/projects/{id}/clone",
      tags: ["Projects"],
      summary: "Copy a project's configuration (never its data)",
      request: { params: idParam, ...body(projectCloneSchema) },
      responses: { 201: json(projectSchema, "Copy"), ...errors },
    }),
    (c) => {
      const input = c.req.valid("json");
      const from = c.req.valid("param").id;
      const copy = projects.clone(from, input.name, input.id, c.get("actor"));
      for (const h of helpers.list(from)) {
        helpers.add(
          copy.id,
          {
            name: h.name,
            plugin: h.plugin,
            shared: h.shared,
            cpus: h.cpus,
            memoryGb: h.memoryGb,
            env: h.env,
          },
          c.get("actor"),
        );
      }
      return c.json(copy, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/projects/{id}/export",
      tags: ["Projects"],
      summary: "The project as YAML (same format as .agentbox.yaml)",
      request: { params: idParam },
      responses: {
        200: { content: { "application/yaml": { schema: z.string() } }, description: "YAML" },
        ...errors,
      },
    }),
    (c) => {
      const p = projects.get(c.req.valid("param").id);
      c.header("content-disposition", `attachment; filename="${p.id}.agentbox.yaml"`);
      return c.body(stringifyAgentboxFile(projectToFile(p, helpers.list(p.id))), 200, {
        "content-type": "application/yaml; charset=utf-8",
      });
    },
  );

  const addRepoResult = z.object({ project: projectSchema, notes: z.array(z.string()) });
  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/projects/{id}/repos",
      tags: ["Repositories"],
      summary: "Add a repository; with detect, its default branch and toolchains are read from it",
      request: {
        params: idParam,
        ...body(repoInputSchema.extend({ detect: z.boolean().optional() })),
      },
      responses: { 201: json(addRepoResult, "Added"), ...errors },
    }),
    async (c) => {
      const { detect: wantDetect, ...input } = c.req.valid("json");
      const id = c.req.valid("param").id;
      projects.get(id);
      const notes: string[] = [];
      if (wantDetect) {
        try {
          const repo = await openRepo(input.url, git);
          try {
            const d = await detect(repo);
            input.baseBranch ??= repo.defaultBranch ?? undefined;
            input.toolchains ??= d.toolchains;
            input.setup ??= d.setup;
            notes.push(...d.notes);
          } finally {
            await repo.close();
          }
        } catch (e) {
          notes.push((e as Error).message);
        }
      }
      return c.json({ project: projects.addRepo(id, input, c.get("actor")), notes }, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/api/v1/projects/{id}/repos/{repoId}",
      tags: ["Repositories"],
      summary: "Change a repository's folder name, base branch, setup, toolchains or task use",
      request: { params: repoParam, ...body(repoPatchSchema) },
      responses: { 200: json(projectSchema, "Updated"), ...errors },
    }),
    (c) => {
      const { id, repoId } = c.req.valid("param");
      return c.json(projects.updateRepo(id, repoId, c.req.valid("json"), c.get("actor")), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/projects/{id}/repos/{repoId}",
      tags: ["Repositories"],
      summary: "Remove a repository from the project",
      request: { params: repoParam },
      responses: { 200: json(projectSchema, "Updated"), ...errors },
    }),
    (c) => {
      const { id, repoId } = c.req.valid("param");
      return c.json(projects.removeRepo(id, repoId, c.get("actor")), 200);
    },
  );

  // ---- search
  const search = new Search(db);
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/search",
      tags: ["Search"],
      summary:
        "Search projects, sessions, tasks and chat messages (three characters or more for messages)",
      request: {
        query: z.object({
          q: z.string().max(200),
          kinds: z
            .string()
            .optional()
            .openapi({ description: "Comma-separated: project,session,task,message" }),
          limit: z.coerce.number().int().min(1).max(100).optional(),
        }),
      },
      responses: { 200: json(searchResultsSchema, "Results"), ...errors },
    }),
    (c) => {
      const { q, kinds, limit } = c.req.valid("query");
      const wanted = (kinds ?? "")
        .split(",")
        .map((k) => k.trim())
        .filter((k): k is SearchKind => ["project", "session", "task", "message"].includes(k));
      return c.json(search.search(q, { kinds: wanted, limit, sees: (p) => sees(c, p) }), 200);
    },
  );

  // ---- templates
  const templates = new Templates(db, settings);
  templateRoutes(app, templates, (id) => ({ p: projects.get(id), helpers: helpers.list(id) }));
  knowledgeRoutes(app, knowledge);
  knowledgeBoxRoutes(app, knowledge, sessions);
  embeddingRoutes(app, embeddings);
  knowledgeGit(app, knowledge, db, {
    token: (secret) => (secret.startsWith(TOKEN_PREFIX) ? tokens.resolve(secret) : null),
    box: (secret) => boxes.resolveBoxToken(secret),
  });

  // ---- quickstart
  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/drafts",
      tags: ["Projects"],
      summary: "Draft a project from a repository URL or from YAML. Creates nothing.",
      request: body(draftRequestSchema),
      responses: {
        200: json(draftSchema, "Draft"),
        422: json(apiErrorSchema, "Repository unreadable"),
        ...errors,
      },
    }),
    async (c) => {
      const input = c.req.valid("json");
      const draft =
        "repoUrl" in input
          ? await draftFromRepo(input.repoUrl, git, plugins)
          : "repoUrls" in input
            ? await draftFromRepos(input.repoUrls, input.name, input.file, git, plugins)
            : "template" in input
              ? draftFromTemplate(templates.yamlFor(input.template), plugins)
              : draftFromYaml(input.yaml, plugins);
      if (draft.project.name) draft.project.id = projects.suggestId(draft.project.name);
      return c.json(draft, 200);
    },
  );

  // ---- boxes, helpers, plugins, monitor
  followRoutes(app, follows);
  boxRoutes(app, {
    boxes,
    helpers,
    plugins,
    leases,
    settings,
    hostKvm: () => opts.host?.kvm ?? hasKvm(),
  });

  const taskService = new Tasks(
    {
      db,
      projects,
      boxes,
      links,
      sessions,
      questions,
      agents,
      spaces,
      settings,
      webhooks,
      push,
      vault,
      github: githubService,
      forges: forgeService,
    },
    { countedIds: Boolean(opts.runner?.demo) },
  );
  links.envOf = (s) => taskService.envOf(s);
  links.decide = (s, text, detail) => taskService.decide(s, text, detail);
  sessions.onState = (s, prev) => taskService.onSessionState(s, prev);
  const asked = questions.onAsked;
  questions.onAsked = (q) => {
    asked(q);
    taskService.onQuestion(q);
  };
  const answeredForTasks = questions.onAnswered;
  questions.onAnswered = (q, request) => {
    answeredForTasks(q, request);
    taskService.onQuestion(q);
  };
  const synced = boxes.afterSync;
  boxes.afterSync = () => {
    synced();
    void taskService.tick();
  };
  const tickTimer = setInterval(() => void taskService.tick(), 10_000);
  tickTimer.unref?.();
  taskRoutes(app, taskService);
  const changes = new Changes({ db, projects, tasks: taskService, links, sessions });
  changesRoutes(app, changes);
  const updates = new Updates(db, settings, {
    current: VERSION,
    source: opts.updates?.source ?? githubReleases(DEFAULT_UPDATE_REPO, VERSION),
    lockedOff: opts.updates?.lockedOff,
  });
  const whatsNew = new WhatsNew(db, settings, VERSION, undefined, opts.whatsNewSince);
  aboutRoutes(app, { updates, whatsNew });

  agentRoutes(app, {
    db,
    agents,
    projects,
    sessions,
    questions,
    links,
    push,
    hub,
    vault,
    boxes,
    tokens,
  });

  // The box's daemon (agentboxd) dials in here with its box token.
  app.get(
    "/api/v1/box/connect",
    async (c, next) => {
      if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
        return c.json(errorBody("bad_request", "WebSocket expected"), 400);
      }
      await next();
    },
    upgradeWebSocket((c) => {
      const project = c.get("boxProject") as string;
      let sock: LinkSocket | null = null;
      return {
        onOpen(_e, ws) {
          sock = {
            send: (d) => ws.send(d as string),
            close: (code, reason) => ws.close(code, reason),
          };
          links.attach(project, sock);
        },
        async onMessage(e) {
          const d = e.data as unknown;
          if (typeof d === "string") {
            try {
              links.handle(project, JSON.parse(d));
            } catch {
              // ignore malformed frames
            }
            return;
          }
          const bytes =
            d instanceof Uint8Array
              ? d
              : d instanceof ArrayBuffer
                ? new Uint8Array(d)
                : d instanceof Blob
                  ? new Uint8Array(await d.arrayBuffer())
                  : null;
          if (bytes) links.handleBinary(project, bytes);
        },
        onClose() {
          if (sock) links.detach(project, sock);
        },
      };
    }),
  );

  // Terminal into a running box over a WebSocket. Text frames are JSON: {"t":"in","d":"..."} or
  // {"t":"resize","cols":80,"rows":24}; the box's output comes back as binary frames.
  app.get(
    "/api/v1/projects/:id/terminal",
    async (c, next) => {
      // Browsers send cookies with WebSocket requests from any site: only our own origin.
      const origin = c.req.header("origin");
      const host = c.req.header("x-forwarded-host") ?? c.req.header("host");
      if (origin && new URL(origin).host !== host) {
        return c.json(errorBody("forbidden_origin", "Request from a foreign origin"), 403);
      }
      if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
        return c.json(errorBody("bad_request", "WebSocket expected"), 400);
      }
      projects.get(c.req.param("id"));
      await next();
    },
    upgradeWebSocket((c) => {
      const id = c.req.param("id") as string;
      const agentSession = c.req.query("session");
      const shell: "bash" | "herdr" | string[] =
        agentSession && /^[a-z0-9]{1,20}$/.test(agentSession)
          ? ["agentboxd", "attach", agentSession]
          : c.req.query("shell") === "herdr"
            ? "herdr"
            : "bash";
      const cols = Math.min(500, Math.max(10, Number(c.req.query("cols")) || 100));
      const rows = Math.min(200, Math.max(5, Number(c.req.query("rows")) || 30));
      const actor = c.get("actor");
      let session: Awaited<ReturnType<typeof boxes.terminal>> | null = null;
      return {
        async onOpen(_e, ws) {
          try {
            session = await boxes.terminal(id, shell, { cols, rows });
            record(db, actor, "box.terminal", id, {
              shell: agentSession ? `session ${agentSession}` : shell,
            });
            session.onData((chunk) => ws.send(new Uint8Array(chunk)));
            session.onExit(() => ws.close(1000, "exited"));
          } catch (e) {
            ws.send(new TextEncoder().encode(`\r\n${(e as Error).message}\r\n`));
            ws.close(1011, "unavailable");
          }
        },
        onMessage(e) {
          if (!session) return;
          try {
            const msg = JSON.parse(String(e.data)) as {
              t: string;
              d?: string;
              cols?: number;
              rows?: number;
            };
            if (msg.t === "in" && typeof msg.d === "string") session.write(msg.d);
            if (msg.t === "resize" && msg.cols && msg.rows) void session.resize(msg.cols, msg.rows);
          } catch {
            // ignore malformed frames
          }
        },
        onClose() {
          session?.close();
        },
      };
    }),
  );

  // The box's desktop (VNC) through its link, for the noVNC viewer in the web UI.
  app.get(
    "/api/v1/projects/:id/desktop/vnc",
    async (c, next) => {
      const origin = c.req.header("origin");
      const host = c.req.header("x-forwarded-host") ?? c.req.header("host");
      if (origin && new URL(origin).host !== host) {
        return c.json(errorBody("forbidden_origin", "Request from a foreign origin"), 403);
      }
      if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
        return c.json(errorBody("bad_request", "WebSocket expected"), 400);
      }
      if (!projects.get(c.req.param("id")).desktop.enabled) {
        return c.json(errorBody("no_desktop", "The desktop is off for this project"), 409);
      }
      await next();
    },
    upgradeWebSocket((c) => {
      const id = c.req.param("id") as string;
      const actor = c.get("actor");
      let tunnel: { send(d: Uint8Array): void; close(): void } | null = null;
      return {
        onOpen(_e, ws) {
          try {
            tunnel = links.openTunnel(id, 5900, {
              onData: (d) => ws.send(d as unknown as ArrayBuffer),
              onClose: () => ws.close(1000, "closed"),
            });
            record(db, actor, "desktop.view", id);
          } catch {
            ws.close(1011, "The box is not running");
          }
        },
        async onMessage(e) {
          const d = e.data as unknown;
          const bytes =
            d instanceof Uint8Array
              ? d
              : d instanceof ArrayBuffer
                ? new Uint8Array(d)
                : d instanceof Blob
                  ? new Uint8Array(await d.arrayBuffer())
                  : null;
          if (bytes) tunnel?.send(bytes);
        },
        onClose() {
          tunnel?.close();
        },
      };
    }),
  );

  // VS Code in the browser: a one-time ticket for the code port (see code-proxy.ts).
  app.get("/api/v1/projects/:id/code/open", (c) => {
    const id = c.req.param("id");
    const p = projects.get(id);
    if (!opts.code) {
      return c.json(
        errorBody("vscode_off", "This server does not serve VS Code in the browser"),
        409,
      );
    }
    if (!p.vscode.browser) {
      return c.json(errorBody("vscode_off", "VS Code in the browser is off for this project"), 409);
    }
    const session = getCookie(c, SESSION_COOKIE);
    if (!session || !c.get("signedIn") || c.req.header("authorization")) {
      return c.json(errorBody("forbidden", "Open VS Code from the web UI"), 403);
    }
    record(db, c.get("actor"), "vscode.open", id);
    const ticket = codeGate.issue(id, session);
    const target = `${codeOrigin(opts.code, c.req)}${vscodeBasePath(id)}/?folder=/src&${TICKET_PARAM}=${ticket}`;
    c.header("cache-control", "no-store");
    return c.redirect(target, 302);
  });

  accessRoutes(app, { db, auth, tokens, passkeys, webhooks, projects });
  portRoutes(app, { ports, boxes });
  gitRoutes(app, { github: githubService, forges: forgeService, identity, projects });
  agentPluginRoutes(app, agentPlugins);
  rustdeskAbRoutes(app, { ab: rustdeskAb, projects });
  runnerRoutes(app, { runners, snapshots, projects });

  // A runner's first call: its join token and its public key.
  app.post("/api/v1/runner/join", async (c) => {
    const parsed = runnerJoinSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(errorBody("invalid", "Not a join request"), 400);
    return c.json(runners.join(parsed.data), 200);
  });

  // The runner's connection: Ed25519 challenges both ways, then Docker calls (RemoteDocker).
  app.get(
    "/api/v1/runner/connect",
    async (c, next) => {
      if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
        return c.json(errorBody("bad_request", "WebSocket expected"), 400);
      }
      await next();
    },
    upgradeWebSocket((c) => {
      const conn = runners.connect(c.req.query("id") ?? "", c.req.query("nonce") ?? "");
      return {
        onOpen(_e, ws) {
          conn.open({
            send: (d) => ws.send(d),
            close: (code, reason) => ws.close(code, reason),
          });
        },
        onMessage(e) {
          if (typeof e.data === "string") conn.message(e.data);
        },
        onClose() {
          conn.close();
        },
      };
    }),
  );

  // Snapshot repositories: restic's REST protocol, one repository per project.
  app.all("/api/v1/snapshots/repo/:project/*", async (c) => {
    const project = c.req.param("project");
    if (
      !/^[a-z0-9][a-z0-9-]{0,62}$/.test(project) ||
      !snapshots.authorized(project, c.req.header("authorization"))
    ) {
      return c.json(errorBody("unauthorized", "Repository token required"), 401);
    }
    const prefix = `/api/v1/snapshots/repo/${project}/`;
    const rest = c.req.path.startsWith(prefix) ? c.req.path.slice(prefix.length) : "";
    return resticRest(snapshots.repoDir(project), c.req.raw, rest);
  });

  app.doc31("/openapi.json", {
    openapi: "3.1.0",
    info: {
      title: "agentbox API",
      version: VERSION,
      description:
        "Sign in with POST /api/v1/auth/login (client: cli) and send the token as a bearer token.",
    },
  });
  app.openAPIRegistry.registerComponent("securitySchemes", "bearer", {
    type: "http",
    scheme: "bearer",
  });

  // MCP for external agents: each tool calls the REST API above with the caller's credentials.
  const mcpTools: ToolSet[] = [taskTools, changesTools, templateTools, searchTools, knowledgeTools];
  app.all(MCP_PATH, async (c) => {
    const auth = c.req.header("authorization");
    const cookie = c.req.header("cookie");
    const send = (method: string, path: string, payload?: unknown) =>
      app.request(path, {
        method,
        headers: {
          ...(auth ? { authorization: auth } : {}),
          ...(cookie ? { cookie } : {}),
          "x-agentbox-internal": internalKey,
          ...(payload === undefined ? {} : { "content-type": "application/json" }),
        },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
    const failed = async (res: Response) => {
      const data = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      return new Error(data?.error?.message ?? `HTTP ${res.status}`);
    };
    const call: ApiCall = async (method, path, payload) => {
      const res = await send(method, path, payload);
      if (!res.ok) throw await failed(res);
      const raw = await res.text();
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    };
    const bytes: ApiBytes = async (path) => {
      const res = await send("GET", path);
      if (!res.ok) throw await failed(res);
      return new Uint8Array(await res.arrayBuffer());
    };
    return handleMcp(c.req.raw, call, bytes, mcpTools);
  });

  app.all("/api/*", (c) => c.json(errorBody("not_found", "No such API endpoint"), 404));

  if (opts.uiDir) mountUi(app, opts.uiDir);
  return Object.assign(app, {
    /** The code port's app (VS Code in the browser), when it is on. */
    code,
    services: {
      updates,
      whatsNew,
      projects,
      helpers,
      plugins,
      leases,
      boxes,
      settings,
      vault,
      follows,
      agents,
      sessions,
      questions,
      links,
      push,
      hub,
      tokens,
      passkeys,
      webhooks,
      mcpTools,
      ports,
      spaces,
      tasks: taskService,
      changes,
      templates,
      github: githubService,
      forges: forgeService,
      identity,
      agentPlugins,
      rustdeskAb,
      runners,
      snapshots,
      knowledge,
      embeddings,
    },
  });
}

/** Option buttons for a question's notification: for permissions, allow once and reject first. */
export function notificationActions(q: Question): { option: string; title: string }[] {
  const rank = (kind: string | null) =>
    q.kind !== "permission"
      ? 0
      : (["allow_once", "reject_once", "allow_always", "reject_always"].indexOf(kind ?? "") + 5) %
        5;
  return [...q.options]
    .map((o, i) => ({ o, i }))
    .sort((a, b) => rank(a.o.kind) - rank(b.o.kind) || a.i - b.i)
    .slice(0, 3)
    .map(({ o }) => ({ option: o.id, title: o.label.slice(0, 40) }));
}

/** Serves the built web UI; every non-file path gets index.html (client-side routing). */
export function mountUi<E extends HonoEnv>(app: Hono<E>, uiDir: string) {
  const index = readFileSync(join(uiDir, "index.html"), "utf8");
  app.get("*", async (c) => {
    const rel = decodeURIComponent(new URL(c.req.url).pathname).replace(/^\/+/, "");
    if (rel && !rel.split("/").includes("..")) {
      const file = Bun.file(join(uiDir, rel));
      if (await file.exists()) {
        const immutable = rel.startsWith("assets/");
        return new Response(file, {
          headers: {
            "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
            ...(rel.endsWith(".webmanifest")
              ? { "content-type": "application/manifest+json" }
              : {}),
          },
        });
      }
    }
    return c.html(index, 200, { "cache-control": "no-cache" });
  });
}

export type App = ReturnType<typeof createApp>;
