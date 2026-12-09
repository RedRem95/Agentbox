#!/usr/bin/env bun
/**
 * Entry point of the agentbox image: `server` (API, MCP later, and the web UI unless --no-ui) or
 * `ui` (the web UI only, pointed at a server).
 */
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Daemon, fakeAgentCommand } from "@agentbox/boxd";
import { type DockerApi, DockerClient, FakeDocker, LABEL, RunnerAgent } from "@agentbox/runner";
import { DEFAULT_PORT, toolchainLabel } from "@agentbox/shared";
import { codename } from "@agentbox/shared/codename";
import { VERSION } from "@agentbox/shared/version";
import { Hono } from "hono";
import { upgradeWebSocket, websocket } from "hono/bun";
import { createApp, mountUi } from "./app.ts";
import { Auth } from "./auth.ts";
import { type BoxOptions, PREVIEW_IMAGE } from "./boxes.ts";
import type { CodeOptions } from "./code-proxy.ts";
import { openDb } from "./db/index.ts";
import { hostName } from "./host-name.ts";
import { DEFAULT_UPDATE_REPO, githubReleases, type UpdateSource } from "./updates.ts";
import { Vault } from "./vault.ts";

const USAGE = `agentbox ${VERSION}

Usage:
  agentbox server [--no-ui] [--port N] [--data DIR]
  agentbox ui --server URL [--port N]
  agentbox runner --server URL [--data DIR]

Environment:
  AGENTBOX_PORT             port to listen on (default ${DEFAULT_PORT})
  AGENTBOX_HOST             address to bind (default 0.0.0.0)
  AGENTBOX_HOST_NAME        name shown for this machine (default: the Docker host's name)
  AGENTBOX_DATA_DIR         where the database lives (default ./data)
  AGENTBOX_UI_DIR           folder with the built web UI
  AGENTBOX_ADMIN_USER       admin user created on first start (default admin)
  AGENTBOX_ADMIN_PASSWORD   admin password; without it the server prints a setup code
  AGENTBOX_SERVER_URL       server the ui role talks to
  AGENTBOX_GIT_INSTEAD_OF   git URL rewrites, "from=to" separated by spaces (e.g. for a mirror)
  AGENTBOX_PUBLIC_URL       how browsers and external agents reach the server (for passkeys and the
                            URLs shown in Settings › API & MCP; default: from each request)
  AGENTBOX_CODE_PORT        port for VS Code in the browser, a separate origin from the web UI
                            (default: AGENTBOX_PORT + 1); off: no VS Code in the browser
  AGENTBOX_CODE_URL         how browsers reach that port, e.g. https://code.example.com behind a
                            reverse proxy (default: the web UI's host on AGENTBOX_CODE_PORT)
  AGENTBOX_SECRET_KEY       64 hex characters; default: generated into <data>/server.key
  AGENTBOX_UPDATE_CHECK     off: never look for new versions (default: once a day, Settings › About)
  AGENTBOX_UPDATE_REPO      GitHub repository whose releases are new versions (default
                            ${DEFAULT_UPDATE_REPO}; for forks)

Runner (boxes and helpers on this machine):
  AGENTBOX_RUNNER           local (default), off, or demo (made-up containers, for screenshots)
  AGENTBOX_DOCKER_SOCKET    Docker socket (default /var/run/docker.sock)
  AGENTBOX_BOX_IMAGE        box image (default ghcr.io/redrem95/agentbox-box:${VERSION})
  AGENTBOX_SSH_PORTS        host ports for SSH into boxes (default 2222-2299)
  AGENTBOX_SSH_BIND         address they bind to (default 0.0.0.0)
  AGENTBOX_RUSTDESK_PORTS   host ports for direct RustDesk connections (default 21200-21299)
  AGENTBOX_RUSTDESK_BIND    address they bind to (default: AGENTBOX_SSH_BIND)
  AGENTBOX_APP_PORTS        host ports for the apps agents build, a few per box (default 8100-8199)
  AGENTBOX_APP_BIND         address they bind to (default: AGENTBOX_SSH_BIND)
  AGENTBOX_PREVIEW_IMAGE    headless Chromium for screenshots of boxes without a browser
                            (default ${PREVIEW_IMAGE})
  AGENTBOX_BOX_SERVER_URL   how boxes reach this server (default: worked out)
  AGENTBOX_CONTAINER_NAME   this server's container, when it runs in one (default: its hostname)
  AGENTBOX_KVM_GID          group of /dev/kvm on the host, if the server can't see the device
  AGENTBOX_NAME_PREFIX      prefix of container, network and volume names (default agentbox)
  AGENTBOX_BOX_ENV          extra environment for every box, "NAME=value" separated by spaces
  AGENTBOX_SNAPSHOT_DIR     where snapshot repositories live (default <data>/snapshots)

Runner on another machine (agentbox runner; also AGENTBOX_DOCKER_SOCKET, the port ranges, the
binds, AGENTBOX_KVM_GID, AGENTBOX_CONTAINER_NAME and AGENTBOX_BOX_SERVER_URL from above):
  AGENTBOX_SERVER_URL       the server it connects to
  AGENTBOX_JOIN_TOKEN       one-time token from Settings › Runners (first start only)
  AGENTBOX_RUNNER_NAME      its name (default: the host name)
  AGENTBOX_HOST_NAME        how people reach this machine for SSH, RustDesk and app ports
                            (default: the Docker host's name)
  AGENTBOX_PORT             port of the proxy its boxes reach the server through (default ${DEFAULT_PORT})
  AGENTBOX_DATA_DIR         where its key and identity live (default ./data)
`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) {
    console.error(`${name} needs a value`);
    process.exit(2);
  }
  return v;
}

function uiDir(): string | null {
  const dir =
    process.env.AGENTBOX_UI_DIR ?? fileURLToPath(new URL("../../ui/dist", import.meta.url));
  return existsSync(join(dir, "index.html")) ? dir : null;
}

function parsePairs(value: string | undefined): [string, string][] {
  return (value ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .map((pair) => {
      const i = pair.indexOf("=");
      return [pair.slice(0, i), pair.slice(i + 1)] as [string, string];
    })
    .filter(([from, to]) => from && to);
}

const range = (v: string | undefined, def: string, bind: string) => {
  const [from, to] = (v ?? def).split("-").map(Number);
  const [dFrom, dTo] = def.split("-").map(Number) as [number, number];
  return { bind, from: from || dFrom, to: to || from || dTo };
};

/** The port ranges of the machine's runner, from the environment. */
function ranges() {
  const env = process.env;
  const sshBind = env.AGENTBOX_SSH_BIND ?? "0.0.0.0";
  return {
    ssh: range(env.AGENTBOX_SSH_PORTS, "2222-2299", sshBind),
    rustdesk: range(
      env.AGENTBOX_RUSTDESK_PORTS,
      "21200-21299",
      env.AGENTBOX_RUSTDESK_BIND ?? sshBind,
    ),
    apps: range(env.AGENTBOX_APP_PORTS, "8100-8199", env.AGENTBOX_APP_BIND ?? sshBind),
  };
}

/** Where new versions come from: GitHub releases (a fork's with AGENTBOX_UPDATE_REPO); the demo reads a file. */
function updateOptions(): { source?: UpdateSource; lockedOff?: boolean } {
  const env = process.env;
  const lockedOff = ["off", "false", "0", "no"].includes(
    (env.AGENTBOX_UPDATE_CHECK ?? "").toLowerCase(),
  );
  const demo = env.AGENTBOX_DEMO_LATEST_RELEASE;
  if (demo) {
    return {
      lockedOff,
      source: {
        name: "GitHub releases of RedRem95/Agentbox",
        latest: async () => (existsSync(demo) ? JSON.parse(readFileSync(demo, "utf8")) : null),
      },
    };
  }
  return {
    lockedOff,
    source: githubReleases(env.AGENTBOX_UPDATE_REPO || DEFAULT_UPDATE_REPO, VERSION),
  };
}

async function runnerOptions(port: number): Promise<Partial<BoxOptions>> {
  const env = process.env;
  const mode = env.AGENTBOX_RUNNER ?? "local";
  let docker: DockerApi | null = null;
  if (mode === "demo") {
    docker = demoDocker();
  } else if (mode !== "off") {
    const socket = env.AGENTBOX_DOCKER_SOCKET ?? "/var/run/docker.sock";
    if (existsSync(socket)) docker = new DockerClient(socket);
    else console.warn(`agentbox: no Docker socket at ${socket}, boxes can't start`);
  }
  const inContainer = existsSync("/.dockerenv");
  const self = inContainer ? (env.AGENTBOX_CONTAINER_NAME ?? hostname()) : null;
  return {
    docker,
    hostName: await hostName(docker, inContainer),
    demo: mode === "demo",
    ...(mode === "demo" ? { kvmGid: 993 } : {}),
    ...(env.AGENTBOX_BOX_IMAGE ? { image: env.AGENTBOX_BOX_IMAGE } : {}),
    serverUrl:
      env.AGENTBOX_BOX_SERVER_URL ??
      (self ? `http://agentbox:${port}` : `http://host.docker.internal:${port}`),
    selfContainer: env.AGENTBOX_BOX_SERVER_URL ? null : self,
    ...ranges(),
    ...(env.AGENTBOX_PREVIEW_IMAGE ? { previewImage: env.AGENTBOX_PREVIEW_IMAGE } : {}),
  };
}

/** AGENTBOX_CODE_PORT and AGENTBOX_CODE_URL; null when VS Code in the browser is off. */
function codeOptions(port: number): CodeOptions | null {
  const raw = process.env.AGENTBOX_CODE_PORT?.trim();
  if (raw === "off") return null;
  const codePort = raw ? Number(raw) : port + 1;
  if (!Number.isInteger(codePort) || codePort < 1 || codePort > 65535 || codePort === port) {
    console.error(`agentbox: AGENTBOX_CODE_PORT must be a free port other than ${port}, or off`);
    process.exit(2);
  }
  return { port: codePort, url: process.env.AGENTBOX_CODE_URL?.trim() || null };
}

async function server(args: string[]) {
  const port = Number(flag(args, "--port") ?? process.env.AGENTBOX_PORT ?? DEFAULT_PORT);
  const dataDir = flag(args, "--data") ?? process.env.AGENTBOX_DATA_DIR ?? "./data";
  const db = openDb(join(dataDir, "agentbox.db"));
  const auth = new Auth(db);
  auth.pruneExpired();
  const code = await auth.bootstrap({
    username: process.env.AGENTBOX_ADMIN_USER ?? "admin",
    password: process.env.AGENTBOX_ADMIN_PASSWORD ?? "",
  });
  const dir = args.includes("--no-ui") ? null : uiDir();
  if (!args.includes("--no-ui") && !dir) {
    console.warn("agentbox: web UI not built (bun run build), serving the API only");
  }
  const app = createApp({
    db,
    auth,
    uiDir: dir,
    git: { insteadOf: parsePairs(process.env.AGENTBOX_GIT_INSTEAD_OF) },
    secretKey: Vault.keyFromFile(join(dataDir, "server.key")),
    runner: await runnerOptions(port),
    snapshotDir: process.env.AGENTBOX_SNAPSHOT_DIR || join(dataDir, "snapshots"),
    knowledgeDir: process.env.AGENTBOX_KNOWLEDGE_DIR || join(dataDir, "knowledge"),
    boxEnv: Object.fromEntries(parsePairs(process.env.AGENTBOX_BOX_ENV)),
    // The demo pretends to have KVM, so screenshots look the same on every machine.
    ...(process.env.AGENTBOX_RUNNER === "demo" ? { host: { kvm: true, gpu: false } } : {}),
    updates: updateOptions(),
    // The demo shows "What's new" as after an update from this version.
    ...(process.env.AGENTBOX_DEMO_SEEN ? { whatsNewSince: process.env.AGENTBOX_DEMO_SEEN } : {}),
    code: codeOptions(port),
  });
  app.services.boxes.start();
  app.services.follows.start();
  app.services.updates.start();
  const s = Bun.serve({
    port,
    hostname: process.env.AGENTBOX_HOST ?? "0.0.0.0",
    fetch: app.fetch,
    websocket,
    // Log streams stay open; they send a keep-alive line in between.
    idleTimeout: 120,
  });
  console.log(
    `agentbox ${VERSION} “${codename(VERSION)}” server on http://${s.hostname}:${s.port}`,
  );
  if (app.code) {
    const c = Bun.serve({
      port: codeOptions(port)?.port,
      hostname: process.env.AGENTBOX_HOST ?? "0.0.0.0",
      fetch: app.code.fetch,
      websocket,
      idleTimeout: 120,
    });
    console.log(`agentbox: VS Code in the browser on http://${c.hostname}:${c.port}`);
  }
  if (process.env.AGENTBOX_RUNNER === "demo") {
    await demoRunner(app, s.port ?? port);
    demoDaemons(app, s.port ?? port);
    demoGithub(app);
    demoRustdeskApi(app);
  }
  if (code) {
    console.log(
      `agentbox: no admin yet. Open the web UI and use this setup code: ${code}\n` +
        "          (or set AGENTBOX_ADMIN_PASSWORD before the first start)",
    );
  }
}

function ui(args: string[]) {
  const target = (flag(args, "--server") ?? process.env.AGENTBOX_SERVER_URL ?? "").replace(
    /\/+$/,
    "",
  );
  if (!target) {
    console.error("agentbox ui: --server URL (or AGENTBOX_SERVER_URL) is required");
    process.exit(2);
  }
  const dir = uiDir();
  if (!dir) {
    console.error("agentbox ui: web UI not built");
    process.exit(1);
  }
  const port = Number(flag(args, "--port") ?? process.env.AGENTBOX_PORT ?? DEFAULT_PORT);
  const app = new Hono();
  const proxy = async (req: Request) => {
    const url = new URL(req.url);
    const headers = new Headers(req.headers);
    headers.set("x-forwarded-host", url.host);
    headers.set("x-forwarded-proto", url.protocol.replace(":", ""));
    headers.delete("host");
    return fetch(`${target}${url.pathname}${url.search}`, {
      method: req.method,
      headers,
      body: req.body,
      redirect: "manual",
    });
  };
  // Terminals: a WebSocket to the browser, piped to a WebSocket to the server.
  app.get(
    "/api/v1/projects/:id/terminal",
    async (c, next) => {
      const origin = c.req.header("origin");
      if (origin && new URL(origin).host !== new URL(c.req.url).host) {
        return c.json({ error: { code: "forbidden_origin", message: "Foreign origin" } }, 403);
      }
      await next();
    },
    upgradeWebSocket((c) => {
      const url = new URL(c.req.url);
      const cookie = c.req.header("cookie") ?? "";
      let upstream: WebSocket | null = null;
      const queue: (string | ArrayBuffer)[] = [];
      return {
        onOpen(_e, ws) {
          upstream = new WebSocket(`${target.replace(/^http/, "ws")}${url.pathname}${url.search}`, {
            headers: {
              cookie,
              origin: `${url.protocol}//${url.host}`,
              "x-forwarded-host": url.host,
            },
          } as unknown as string[]);
          upstream.binaryType = "arraybuffer";
          upstream.onopen = () => {
            for (const m of queue.splice(0)) upstream?.send(m);
          };
          upstream.onmessage = (m) => ws.send(m.data as ArrayBuffer);
          upstream.onclose = () => ws.close();
        },
        onMessage(e) {
          const data = e.data as string | ArrayBuffer;
          if (upstream?.readyState === WebSocket.OPEN) upstream.send(data);
          else queue.push(data);
        },
        onClose() {
          upstream?.close();
        },
      };
    }),
  );
  app.all("/api/*", (c) => proxy(c.req.raw));
  app.get("/openapi.json", (c) => proxy(c.req.raw));
  mountUi(app, dir);
  const s = Bun.serve({
    port,
    hostname: process.env.AGENTBOX_HOST ?? "0.0.0.0",
    fetch: app.fetch,
    websocket,
  });
  console.log(
    `agentbox ${VERSION} “${codename(VERSION)}” ui on http://${s.hostname}:${s.port}, server ${target}`,
  );
}

/** A runner on another machine: boxes and helpers here, for a server elsewhere. */
async function runner(args: string[]) {
  const env = process.env;
  const serverUrl = (flag(args, "--server") ?? env.AGENTBOX_SERVER_URL ?? "").replace(/\/+$/, "");
  if (!serverUrl) {
    console.error("agentbox runner: --server URL (or AGENTBOX_SERVER_URL) is required");
    process.exit(2);
  }
  const socket = env.AGENTBOX_DOCKER_SOCKET ?? "/var/run/docker.sock";
  if (!existsSync(socket)) {
    console.error(`agentbox runner: no Docker socket at ${socket}`);
    process.exit(1);
  }
  const docker = new DockerClient(socket);
  const self = existsSync("/.dockerenv") ? (env.AGENTBOX_CONTAINER_NAME ?? hostname()) : null;
  const port = Number(env.AGENTBOX_PORT ?? DEFAULT_PORT);
  const host = await hostName(docker, self !== null);
  const name = env.AGENTBOX_RUNNER_NAME || host;
  const kvm = process.platform === "linux" && existsSync("/dev/kvm");
  let kvmGid: number | null = env.AGENTBOX_KVM_GID ? Number(env.AGENTBOX_KVM_GID) : null;
  if (kvmGid === null && kvm) kvmGid = statSync("/dev/kvm").gid;
  let gpu = existsSync("/dev/dri");
  try {
    gpu ||= (await docker.facts()).runtimes.includes("nvidia");
  } catch (e) {
    console.error(`agentbox runner: Docker isn't reachable: ${(e as Error).message}`);
    process.exit(1);
  }
  const agent = new RunnerAgent({
    serverUrl,
    dataDir: flag(args, "--data") ?? env.AGENTBOX_DATA_DIR ?? "./data",
    joinToken: env.AGENTBOX_JOIN_TOKEN || undefined,
    name,
    docker,
    selfContainer: self,
    proxyPort: port,
    hello: {
      version: VERSION,
      hostName: host,
      arch: process.arch,
      kvm: kvm || kvmGid !== null,
      kvmGid,
      gpu,
      ...ranges(),
      boxServerUrl:
        env.AGENTBOX_BOX_SERVER_URL ??
        (self ? `http://agentbox:${port}` : `http://host.docker.internal:${port}`),
    },
  });
  try {
    await agent.start();
  } catch (e) {
    console.error(`agentbox runner: ${(e as Error).message}`);
    process.exit(1);
  }
}

const [role, ...rest] = process.argv.slice(2);
if (role === "server") await server(rest);
else if (role === "ui") ui(rest);
else if (role === "runner") await runner(rest);
else if (role === "--version" || role === "version") console.log(VERSION);
else {
  console.log(USAGE);
  process.exit(role === "--help" || role === "-h" ? 0 : 2);
}

/**
 * The demo's second machine: a runner ("Laptop") with made-up containers, joined and connected
 * like a real one (over the WebSocket, with its own key).
 */
async function demoRunner(app: ReturnType<typeof createApp>, port: number) {
  const url = `http://127.0.0.1:${port}`;
  const docker = demoDocker();
  docker.facts = async () => ({
    name: "laptop",
    version: "28.5.2",
    cpus: 8,
    memoryBytes: 32 * 1024 ** 3,
    runtimes: ["runc", "nvidia"],
  });
  const { token } = app.services.runners.createJoin("Laptop", url, {
    kind: "system",
    name: "demo",
    via: "system",
  });
  const agent = new RunnerAgent({
    serverUrl: url,
    dataDir: mkdtempSync(join(tmpdir(), "agentbox-demo-runner-")),
    joinToken: token,
    name: "Laptop",
    docker,
    selfContainer: null,
    proxyPort: 0,
    hello: {
      version: VERSION,
      hostName: "laptop.tailnet.example",
      arch: "arm64",
      kvm: false,
      kvmGid: null,
      gpu: true,
      ssh: { bind: "0.0.0.0", from: 2222, to: 2299 },
      rustdesk: { bind: "0.0.0.0", from: 21200, to: 21299 },
      apps: { bind: "0.0.0.0", from: 8100, to: 8199 },
      boxServerUrl: "http://agentbox:8420",
    },
    log: () => {},
  });
  await agent.start();
  await agent.connected;
}

/**
 * Made-up containers for the demo. The box of the project in AGENTBOX_DEMO_SETUP never finishes
 * setting up: its steps (from its spec) stay at the third one, for the screenshots.
 */
function demoDocker(): FakeDocker {
  const docker = new FakeDocker();
  const project = process.env.AGENTBOX_DEMO_SETUP;
  docker.health = (spec) => {
    if (!project || spec.labels[LABEL.kind] !== "box" || spec.labels[LABEL.project] !== project) {
      return null;
    }
    const box = JSON.parse(spec.env.AGENTBOX_SPEC ?? "{}") as {
      toolchains?: string[];
      repos?: { name: string; setup?: string }[];
      desktop?: { enabled?: boolean };
    };
    const labels = [
      ...(box.toolchains ?? []).map((t) => `Install ${toolchainLabel(t)}`),
      ...(box.repos ?? []).flatMap((r) => [
        `Clone ${r.name}`,
        ...(r.setup ? [`Set up ${r.name}`] : []),
      ]),
      ...(box.desktop?.enabled ? ["Install the desktop"] : []),
    ];
    const steps = labels.map((label, i) => ({
      label,
      state: i < 2 ? "done" : i === 2 ? "running" : "pending",
    }));
    return { status: "starting", output: `${JSON.stringify({ steps })}\n` };
  };
  return docker;
}

/** The demo's RustDesk API server: one account with a personal address book, in memory. */
function demoRustdeskApi(app: ReturnType<typeof createApp>) {
  const peers: { id: string; alias: string; tags: string[] }[] = [
    { id: "811 902 377", alias: "Living room PC", tags: [] },
  ];
  app.services.rustdeskAb.fetch = async (url, init) => {
    const u = new URL(url);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (u.pathname === "/api/login") return Response.json({ access_token: "demo" });
    if (u.pathname === "/api/ab/personal") return Response.json({ guid: "1-1-0", name: "Mine" });
    if (u.pathname === "/api/ab/peers") return Response.json({ total: peers.length, data: peers });
    if (u.pathname.startsWith("/api/ab/peer/add/")) peers.push(body);
    if (u.pathname.startsWith("/api/ab/peer/update/")) {
      const p = peers.find((x) => x.id === body.id);
      if (p) Object.assign(p, body);
    }
    return Response.json("");
  };
}

/**
 * The demo's GitHub: AGENTBOX_DEMO_GITHUB is a JSON file of answers by path (without the query);
 * GraphQL answers which of the listed repositories have an .agentbox.yaml (`agentboxFiles`).
 */
function demoGithub(app: ReturnType<typeof createApp>) {
  const file = process.env.AGENTBOX_DEMO_GITHUB;
  if (!file || !existsSync(file)) return;
  // other forges in the demo: every token belongs to "agentbox-bot", nothing else exists
  app.services.forges.fetch = async (url) =>
    url.endsWith("/user")
      ? Response.json({ login: "agentbox-bot", username: "agentbox-bot" })
      : Response.json({ message: "Not Found" }, { status: 404 });
  const data = JSON.parse(readFileSync(file, "utf8")) as {
    routes: Record<string, unknown>;
    agentboxFiles: string[];
  };
  app.services.github.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/graphql")) {
      const q = JSON.parse(String(init?.body ?? "{}")).query as string;
      const answer: Record<string, unknown> = {};
      for (const m of q.matchAll(/(r\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\)/g)) {
        const has = data.agentboxFiles.includes(`${m[2]}/${m[3]}`);
        answer[m[1] as string] = { object: has ? { id: "x" } : null };
      }
      return Response.json({ data: answer });
    }
    const body = data.routes[u.pathname];
    return body === undefined
      ? Response.json({ message: "Not Found" }, { status: 404 })
      : Response.json(body);
  };
}

/**
 * Ports and screenshots of the demo boxes: AGENTBOX_DEMO_PREVIEWS is a folder with ports.json
 * ({ project: ListeningPort[] }) and <project>-<port>-<desktop|phone>.png (scripts/screenshots.ts).
 */
function demoPreviews(project: string) {
  const dir = process.env.AGENTBOX_DEMO_PREVIEWS;
  const read = (f: string) => (dir && existsSync(join(dir, f)) ? readFileSync(join(dir, f)) : null);
  const all = JSON.parse(read("ports.json")?.toString() ?? "{}") as Record<string, never[]>;
  // a made-up RustDesk ID, the same on every run
  const n = [...project].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 900_000_000, 7);
  return {
    rustdeskId: String(100_000_000 + n),
    ports: all[project] ?? [],
    screenshot: (p: number, mobile: boolean) =>
      read(`${project}-${p}-${mobile ? "phone" : "desktop"}.png`),
  };
}

/**
 * The demo has no real boxes: each running demo box gets an agentboxd in this process, with the
 * fake agent, so sessions, questions and the chat work as with real ones.
 */
function demoDaemons(app: ReturnType<typeof createApp>, port: number) {
  const running = new Map<string, Daemon>();
  const dir = mkdtempSync(join(tmpdir(), "agentbox-demo-"));
  setInterval(() => {
    for (const p of app.services.projects.list()) {
      const up = app.services.boxes.state(p.id) === "running";
      const d = running.get(p.id);
      if (up && !d) {
        const secret = app.services.vault.get(`box:${p.id}`, "token");
        if (!secret) continue;
        const daemon = new Daemon({
          serverUrl: `http://127.0.0.1:${port}`,
          token: `${p.id}.${secret}`,
          paths: { home: dir, tools: dir, logins: dir, run: join(dir, p.id) },
          agentCommand: fakeAgentCommand,
          dryRun: true,
          // the demo's repositories with changes (scripts/screenshots.ts), if there are any
          ...(process.env.AGENTBOX_DEMO_SRC
            ? { src: join(process.env.AGENTBOX_DEMO_SRC, p.id) }
            : {}),
          demo: demoPreviews(p.id),
          log: () => {},
        });
        daemon.start();
        running.set(p.id, daemon);
      } else if (!up && d) {
        void d.stop();
        running.delete(p.id);
      }
    }
  }, 1000);
}
