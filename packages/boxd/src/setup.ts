import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { AGENTS, type AgentId, type BoxConfig, type McpConfigKind } from "@agentbox/shared";

export interface SetupPaths {
  home: string;
  tools: string;
  /** Shared volume with the agents' logins. */
  logins: string;
  /** Runtime state (/run/agentbox). */
  run: string;
}

type Log = (msg: string) => void;
type McpServers = BoxConfig["mcp"];

const BEGIN = "<!-- agentbox:begin -->";
const END = "<!-- agentbox:end -->";
const TOML_BEGIN = "# agentbox:begin (managed by agentbox, changes are overwritten)";
const TOML_END = "# agentbox:end";

const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");

function write(path: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
  chmodSync(path, mode);
}

/** Replaces the block between the markers, or appends it. */
export function replaceBlock(text: string, block: string, begin = BEGIN, end = END): string {
  const wrapped = `${begin}\n${block.trimEnd()}\n${end}`;
  const i = text.indexOf(begin);
  const j = text.indexOf(end, i);
  if (i >= 0 && j > i) return text.slice(0, i) + wrapped + text.slice(j + end.length);
  return text.trim() ? `${text.trimEnd()}\n\n${wrapped}\n` : `${wrapped}\n`;
}

function readJson(path: string): Record<string, unknown> {
  try {
    const v = JSON.parse(read(path) || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** Names agentbox registered earlier, per agent; only those are replaced or removed. */
function managedNames(paths: SetupPaths, agent: AgentId): string[] {
  const all = readJson(join(paths.home, ".config/agentbox/mcp.json"));
  return Array.isArray(all[agent]) ? (all[agent] as string[]) : [];
}
function setManagedNames(paths: SetupPaths, agent: AgentId, names: string[]): void {
  const file = join(paths.home, ".config/agentbox/mcp.json");
  write(file, `${JSON.stringify({ ...readJson(file), [agent]: names }, null, 2)}\n`);
}

const tomlKey = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));

export function codexToml(mcp: McpServers): string {
  const out: string[] = [];
  for (const [name, s] of Object.entries(mcp)) {
    out.push(`[mcp_servers.${tomlKey(name)}]`);
    if (s.url) out.push(`url = ${JSON.stringify(s.url)}`);
    else {
      out.push(`command = ${JSON.stringify(s.command)}`);
      out.push(`args = [${(s.args ?? []).map((a) => JSON.stringify(a)).join(", ")}]`);
      const env = Object.entries(s.env ?? {});
      if (env.length) {
        out.push(`[mcp_servers.${tomlKey(name)}.env]`);
        for (const [k, v] of env) out.push(`${tomlKey(k)} = ${JSON.stringify(v)}`);
      }
    }
    out.push("");
  }
  return out.join("\n");
}

function jsonEntry(kind: McpConfigKind, s: McpServers[string]): unknown {
  if (kind === "opencode") {
    return s.url
      ? { type: "remote", url: s.url, enabled: true }
      : {
          type: "local",
          command: [s.command, ...(s.args ?? [])],
          environment: s.env ?? {},
          enabled: true,
        };
  }
  if (kind === "claude") {
    return s.url
      ? { type: "http", url: s.url }
      : { type: "stdio", command: s.command, args: s.args ?? [], env: s.env ?? {} };
  }
  return s.url ? { httpUrl: s.url } : { command: s.command, args: s.args ?? [], env: s.env ?? {} };
}

/** Registers agentbox's MCP servers in an agent's own config (used by its terminal UI too). */
export function registerMcp(paths: SetupPaths, agent: AgentId, mcp: McpServers): void {
  const def = AGENTS[agent].mcp;
  if (!def) return;
  const file = join(paths.home, def.file);
  const names = Object.keys(mcp);
  if (def.kind === "codex") {
    write(file, replaceBlock(read(file), codexToml(mcp), TOML_BEGIN, TOML_END));
    setManagedNames(paths, agent, names);
    return;
  }
  const data = readJson(file);
  const key = def.kind === "opencode" ? "mcp" : "mcpServers";
  const servers = { ...((data[key] as Record<string, unknown>) ?? {}) };
  for (const old of managedNames(paths, agent)) delete servers[old];
  for (const [name, s] of Object.entries(mcp)) servers[name] = jsonEntry(def.kind, s);
  data[key] = servers;
  if (def.kind === "claude") data.hasCompletedOnboarding = true;
  write(file, `${JSON.stringify(data, null, 2)}\n`, def.kind === "claude" ? 0o600 : 0o644);
  setManagedNames(paths, agent, names);
}

/** The agentbox block in every agent's instructions file; the user's own content stays. */
export function writeInstructions(paths: SetupPaths, config: BoxConfig): void {
  for (const a of config.agents) {
    const file = join(paths.home, a.instructions);
    write(file, replaceBlock(read(file), config.instructions));
  }
}

export function writeFiles(config: BoxConfig, log: Log): void {
  for (const f of config.files) {
    try {
      write(f.path, f.content, f.mode);
    } catch (e) {
      log(`writing ${f.path} failed: ${(e as Error).message}`);
    }
  }
}

// ---------------------------------------------------------------- logins

const mtime = (p: string) => {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return null;
  }
};

function copy(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  copyFileSync(from, to);
  chmodSync(to, 0o600);
  const st = statSync(from);
  utimesSync(to, st.atime, st.mtime);
}

/**
 * Logins are kept in a volume all boxes share: newer files win in both directions, so logging in
 * once in any box is enough. Returns the agents that have a stored login.
 */
export function syncLogins(paths: SetupPaths, log: Log): AgentId[] {
  const out: AgentId[] = [];
  for (const def of Object.values(AGENTS)) {
    let has = false;
    for (const rel of def.credentials) {
      const h = join(paths.home, rel);
      const s = join(paths.logins, def.id, rel);
      const mh = mtime(h);
      const ms = mtime(s);
      try {
        if (mh !== null && (ms === null || mh > ms + 1000)) copy(h, s);
        else if (ms !== null && (mh === null || ms > mh + 1000)) copy(s, h);
      } catch (e) {
        log(`sharing the ${def.id} login failed: ${(e as Error).message}`);
      }
      if (existsSync(s)) has = true;
    }
    if (has) out.push(def.id);
  }
  return out;
}

// ---------------------------------------------------------------- installs

export function installedAgents(): AgentId[] {
  return Object.values(AGENTS)
    .filter((a) => a.acp[0] && Bun.which(a.acp[0]) && a.tui[0] && Bun.which(a.tui[0]))
    .map((a) => a.id);
}

export async function run(
  cmd: string[],
  log: Log,
  env: Record<string, string> = {},
): Promise<boolean> {
  const p = Bun.spawn(cmd, {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  if (code !== 0) {
    log(
      `${cmd.join(" ")} failed (${code}): ${(err || out).trim().split("\n").slice(-5).join(" | ")}`,
    );
    return false;
  }
  return true;
}

type BoxAgent = BoxConfig["agents"][number];

const agentMarker = (paths: SetupPaths, a: BoxAgent) =>
  join(paths.tools, ".installed", `agent-${a.id}`);

/** Enabled agents whose npm packages are not installed (in this version). */
export function agentsToInstall(paths: SetupPaths, config: BoxConfig): BoxAgent[] {
  const installed = installedAgents();
  return config.agents.filter(
    (a) =>
      a.enabled &&
      !(read(agentMarker(paths, a)).trim() === a.packages.join(" ") && installed.includes(a.id)),
  );
}

/** An agent's npm packages, into the tools volume; once per package list. */
export async function installAgent(paths: SetupPaths, a: BoxAgent, log: Log): Promise<boolean> {
  const want = a.packages.join(" ");
  log(`installing ${AGENTS[a.id].name}: ${want}`);
  if (!(await run(["npm", "install", "-g", "--no-fund", "--no-audit", ...a.packages], log))) {
    return false;
  }
  write(agentMarker(paths, a), `${want}\n`);
  return true;
}

function browserPlan(paths: SetupPaths, config: BoxConfig) {
  const b = config.mcp.browser;
  const pkg = config.browser ? b?.args?.find((a) => a.startsWith("@playwright/mcp@")) : undefined;
  if (!pkg) return null;
  return {
    pkg,
    deps: join(paths.run, ".playwright-deps"),
    marker: join(paths.tools, "ms-playwright", `.agentbox-${pkg.replace(/[^a-z0-9.@-]/gi, "_")}`),
  };
}

/** Whether the `browser` MCP server still needs Chromium or its system libraries. */
export function browserToInstall(paths: SetupPaths, config: BoxConfig): boolean {
  const p = browserPlan(paths, config);
  return p !== null && !(existsSync(p.deps) && existsSync(p.marker));
}

/** Chromium for the `browser` MCP server: into the tools volume, system libraries per container. */
export async function installBrowser(
  paths: SetupPaths,
  config: BoxConfig,
  log: Log,
): Promise<boolean> {
  const p = browserPlan(paths, config);
  if (!p) return true;
  const env = { PLAYWRIGHT_BROWSERS_PATH: join(paths.tools, "ms-playwright") };
  const cli = ["npx", "-y", "-p", p.pkg, "playwright"];
  let deps = true;
  if (!existsSync(p.deps)) {
    log("installing the browser's system libraries");
    deps = await run(
      ["sudo", "-n", "env", `PATH=${process.env.PATH ?? ""}`, ...cli, "install-deps", "chromium"],
      log,
      env,
    );
    if (deps) write(p.deps, "");
  }
  if (existsSync(p.marker)) return deps;
  log("installing Chromium for the browser MCP server");
  if (!(await run([...cli, "install", "chromium"], log, env))) return false;
  write(p.marker, "");
  return deps;
}

// ---------------------------------------------------------------- desktop

export function desktopRunning(): boolean {
  return existsSync("/tmp/.X11-unix/X0");
}

export async function rustdeskId(): Promise<string | null> {
  if (!Bun.which("rustdesk")) return null;
  try {
    const p = Bun.spawn(["rustdesk", "--get-id"], {
      env: { ...process.env, DISPLAY: ":0" },
      stdout: "pipe",
      stderr: "ignore",
    });
    const timer = setTimeout(() => p.kill(), 5000);
    const out = await new Response(p.stdout).text();
    clearTimeout(timer);
    const id = out.replace(/\D/g, "");
    return id.length >= 6 ? id : null;
  } catch {
    return null;
  }
}
