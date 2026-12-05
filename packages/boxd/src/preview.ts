import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { type ListeningPort, type PortOrigin, VSCODE_BOX_PORT } from "@agentbox/shared";

/**
 * What listens in the box, and screenshots of it. Ports are found in /proc/net/tcp{,6}; the
 * process behind each one decides whether it is shown: agentbox's own services and the tools it
 * gives the agents are left out, everything an agent or a terminal started is listed.
 */

// ---------------------------------------------------------------- ports

interface Socket {
  port: number;
  address: string;
  inode: string;
}

/** Ports agentbox's own services use, for listeners whose process can't be read. */
const OWN_PORTS = new Set([22, 5900, 5901, 6000, 6080, 21115, 21116, 21117, 21118, 21119]);

function hexAddress(hex: string, v6: boolean): string {
  if (!v6) {
    const n = Number.parseInt(hex, 16);
    return [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255].join(".");
  }
  if (/^0+$/.test(hex)) return "::";
  if (hex === "00000000000000000000000001000000") return "::1";
  if (hex.startsWith("0000000000000000FFFF0000")) {
    return `::ffff:${hexAddress(hex.slice(24), false)}`;
  }
  return "v6";
}

/** LISTEN sockets (state 0A) from /proc/net/tcp and tcp6. */
export function listeningSockets(proc = "/proc"): Socket[] {
  const out: Socket[] = [];
  for (const [file, v6] of [
    ["net/tcp", false],
    ["net/tcp6", true],
  ] as const) {
    let text = "";
    try {
      text = readFileSync(join(proc, file), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f[3] !== "0A" || !f[1] || !f[9]) continue;
      const [addr, port] = f[1].split(":");
      out.push({
        port: Number.parseInt(port ?? "0", 16),
        address: hexAddress(addr ?? "", v6),
        inode: f[9],
      });
    }
  }
  return out;
}

interface Proc {
  pid: number;
  ppid: number;
  cmd: string;
  env: Record<string, string>;
  cwd: string | null;
}

function readProc(proc: string, pid: number): Proc | null {
  try {
    const stat = readFileSync(join(proc, String(pid), "stat"), "utf8");
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    const cmd = readFileSync(join(proc, String(pid), "cmdline"), "utf8")
      .split("\0")
      .filter(Boolean)
      .join(" ");
    const env: Record<string, string> = {};
    try {
      for (const kv of readFileSync(join(proc, String(pid), "environ"), "utf8").split("\0")) {
        const i = kv.indexOf("=");
        if (i > 0 && kv.startsWith("AGENTBOX_")) env[kv.slice(0, i)] = kv.slice(i + 1);
      }
    } catch {
      // another user's process
    }
    let cwd: string | null = null;
    try {
      cwd = readlinkSync(join(proc, String(pid), "cwd"));
    } catch {
      // another user's process
    }
    return { pid, ppid, cmd, env, cwd };
  } catch {
    return null;
  }
}

/** Socket inode → PID, for the processes we may look into. */
function socketOwners(proc: string, inodes: Set<string>): Map<string, number> {
  const owners = new Map<string, number>();
  for (const d of readdirSync(proc)) {
    if (!/^\d+$/.test(d)) continue;
    let fds: string[];
    try {
      fds = readdirSync(join(proc, d, "fd"));
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const m = readlinkSync(join(proc, d, "fd", fd)).match(/^socket:\[(\d+)\]$/);
        if (m?.[1] && inodes.has(m[1])) owners.set(m[1], Number(d));
      } catch {
        // gone
      }
    }
  }
  return owners;
}

/** Command lines of agentbox's own services and of the tools it configures for agents. */
const OWN_COMMANDS = [
  /(^|\/)sshd\b/,
  /(^|\/)(Xvfb|x11vnc|openbox|websockify)\b/,
  /(^|\/)rustdesk\b/,
  /(^|\/)agentboxd\b/,
  /(^|\/)herdr (server|--server)\b/,
  /--remote-debugging-(port|pipe)/,
  /ms-playwright\//,
  /@playwright\/mcp/,
];

export interface PortScanOptions {
  proc?: string;
  /** Commands of the MCP servers agentbox registered (left out too). */
  mcpCommands?: string[];
}

/** The listening TCP ports worth showing, with the process behind them. */
export function scanPorts(opts: PortScanOptions = {}): Omit<ListeningPort, "http" | "label">[] {
  const proc = opts.proc ?? "/proc";
  const sockets = listeningSockets(proc);
  const owners = socketOwners(proc, new Set(sockets.map((s) => s.inode)));
  const own = [...OWN_COMMANDS, ...(opts.mcpCommands ?? []).filter(Boolean).map(literal)];
  const seen = new Map<number, Omit<ListeningPort, "http" | "label">>();
  for (const s of sockets) {
    // the browser VS Code: agentbox's own, whoever started it
    if (seen.has(s.port) || s.port === VSCODE_BOX_PORT) continue;
    const pid = owners.get(s.inode);
    if (pid === undefined) {
      if (OWN_PORTS.has(s.port)) continue;
      seen.set(s.port, {
        port: s.port,
        address: s.address,
        pid: null,
        command: null,
        cwd: null,
        origin: "other",
        session: null,
      });
      continue;
    }
    const p = readProc(proc, pid);
    if (!p || own.some((re) => re.test(p.cmd))) continue;
    // Walk up: an agent session (AGENTBOX_SESSION_NAME) or a terminal the user opened.
    let origin: PortOrigin = "other";
    let session: string | null = null;
    for (let cur: Proc | null = p, n = 0; cur && n < 64; n++) {
      if (cur.env.AGENTBOX_SESSION_NAME) {
        origin = "agent";
        session = cur.env.AGENTBOX_SESSION_NAME;
        break;
      }
      if (cur.env.AGENTBOX_TERMINAL || /^sshd: /.test(cur.cmd) || /(^|\/)herdr\b/.test(cur.cmd)) {
        origin = "terminal";
        break;
      }
      if (cur.ppid <= 1) break;
      cur = readProc(proc, cur.ppid);
    }
    seen.set(s.port, {
      port: s.port,
      address: s.address,
      pid,
      command: p.cmd.slice(0, 300),
      cwd: p.cwd,
      origin,
      session,
    });
  }
  return [...seen.values()].sort((a, b) => a.port - b.port);
}

function literal(s: string): RegExp {
  return new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
}

/** Whether something answers HTTP on the port (any status counts). */
export async function probeHttp(port: number, timeoutMs = 1500): Promise<string | null> {
  for (const host of ["127.0.0.1", "[::1]"]) {
    try {
      await fetch(`http://${host}:${port}/`, {
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      return host;
    } catch {
      // not HTTP here, or not on this address
    }
  }
  return null;
}

// ---------------------------------------------------------------- screenshots

/** A free TCP port on 127.0.0.1 (for a browser's debugging port). */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const a = srv.address();
      srv.close(() => resolve(typeof a === "object" && a ? a.port : 0));
    });
  });
}

/** Chromium in the tools volume (installed with the agents' browser), if there is one. */
export function findChromium(tools: string): string | null {
  const root = join(tools, "ms-playwright");
  if (!existsSync(root)) return null;
  const dirs = readdirSync(root).sort().reverse();
  for (const d of dirs.filter((x) => x.startsWith("chromium_headless_shell-"))) {
    for (const sub of ["chrome-headless-shell-linux64", "chrome-linux"]) {
      for (const bin of ["chrome-headless-shell", "headless_shell"]) {
        const p = join(root, d, sub, bin);
        if (existsSync(p)) return p;
      }
    }
  }
  for (const d of dirs.filter((x) => /^chromium-\d+/.test(x))) {
    for (const sub of ["chrome-linux64", "chrome-linux"]) {
      const p = join(root, d, sub, "chrome");
      if (existsSync(p)) return p;
    }
  }
  return null;
}

export const browserArgs = (cdpPort: number) => [
  "--headless",
  "--no-sandbox",
  "--disable-gpu",
  "--disable-dev-shm-usage",
  "--hide-scrollbars",
  "--no-first-run",
  "--remote-debugging-address=127.0.0.1",
  `--remote-debugging-port=${cdpPort}`,
  "about:blank",
];

/** Waits until a browser answers on its debugging port. */
export async function waitForCdp(cdpPort: number, timeoutMs = 15_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, {
        signal: AbortSignal.timeout(1000),
      });
      if (r.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() > until) throw new Error("The browser did not start");
    await Bun.sleep(250);
  }
}

/**
 * Opens a tab in the browser on cdpPort, loads the URL at the given size and returns a PNG.
 * No interaction, no login; an error page is a screenshot too.
 */
export async function capture(
  cdpPort: number,
  url: string,
  size: { width: number; height: number; mobile: boolean },
  timeoutMs = 12_000,
): Promise<Uint8Array> {
  const base = `http://127.0.0.1:${cdpPort}`;
  const target = (await (
    await fetch(`${base}/json/new?about:blank`, { method: "PUT" })
  ).json()) as { id: string; webSocketDebuggerUrl: string };
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let next = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let loaded: () => void = () => {};
  const load = new Promise<void>((r) => {
    loaded = r;
  });
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data)) as {
      id?: number;
      method?: string;
      result?: unknown;
      error?: { message: string };
    };
    if (msg.method === "Page.loadEventFired") loaded();
    if (msg.id === undefined) return;
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) p?.reject(new Error(msg.error.message));
    else p?.resolve(msg.result);
  };
  const send = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<unknown>((resolve, reject) => {
      const id = next++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  try {
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("Can't talk to the browser"));
    });
    await send("Page.enable");
    await send("Emulation.setDeviceMetricsOverride", {
      width: size.width,
      height: size.height,
      deviceScaleFactor: 1,
      mobile: size.mobile,
    });
    await send("Page.navigate", { url });
    await Promise.race([load, Bun.sleep(timeoutMs)]);
    // late rendering (fonts, client-side apps)
    await Bun.sleep(700);
    const shot = (await send("Page.captureScreenshot", { format: "png" })) as { data: string };
    return new Uint8Array(Buffer.from(shot.data, "base64"));
  } finally {
    ws.close();
    await fetch(`${base}/json/close/${target.id}`).catch(() => {});
  }
}
