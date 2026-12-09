import {
  AGENTS,
  type AgentId,
  type BoxConfig,
  type BoxRequest,
  type BoxToServer,
  type LinkSession,
  type ListeningPort,
  parseTunnelFrame,
  type ServerToBox,
  type SetupStep,
  tunnelFrame,
  type VsCodeState,
} from "@agentbox/shared";
import { VERSION } from "@agentbox/shared/version";
import { AgentProcess } from "./agent.ts";
import * as changes from "./changes.ts";
import { applyGit, refreshGh } from "./git.ts";
import { Terminals } from "./herdr.ts";
import { syncKnowledge } from "./knowledge.ts";
import { syncPlugins } from "./plugins.ts";
import {
  browserArgs,
  capture,
  findChromium,
  freePort,
  probeHttp,
  scanPorts,
  waitForCdp,
} from "./preview.ts";
import {
  agentsToInstall,
  antigravityApiKey,
  browserToInstall,
  desktopRunning,
  installAgent,
  installBrowser,
  installedAgents,
  registerMcp,
  rustdeskId,
  type SetupPaths,
  syncLogins,
  writeFiles,
  writeInstructions,
} from "./setup.ts";
import { runSteps, type StepRun } from "./setup-steps.ts";
import { VsCodeServer } from "./vscode.ts";

export interface DaemonOptions {
  serverUrl: string;
  token: string;
  paths: SetupPaths;
  /**
   * The command for an agent's ACP side. Default: the agent's own; the fake agent replaces it in
   * tests, the demo and the end-to-end run.
   */
  agentCommand?: (s: LinkSession) => string[];
  /** Demo and tests: don't install, register or write anything outside the paths. */
  dryRun?: boolean;
  /** Fake agents: configure everything, but install no agents or browser. */
  skipInstalls?: boolean;
  /** Where the box's /src is (the demo and tests point it at a folder of their own). */
  src?: string;
  /** Demo: what `ports` and `screenshot` answer instead of looking at this machine. */
  demo?: {
    ports: Omit<ListeningPort, "label">[];
    screenshot: (port: number, mobile: boolean) => Uint8Array | null;
    /** The box's RustDesk ID in the demo. */
    rustdeskId?: string;
  };
  log?: (msg: string) => void;
}

interface TcpSocket {
  write(d: Uint8Array): number;
  end(): void;
}

/**
 * agentboxd: the box's end of the link to the server. Dials out (no ports opened in the box),
 * applies the configuration it gets, runs agents over ACP, hands sessions to herdr and tunnels
 * the desktop.
 */
export class Daemon {
  private ws: WebSocket | null = null;
  private stopped = false;
  private backoff = 1000;
  private agents = new Map<string, AgentProcess>();
  private tunnels = new Map<number, TcpSocket>();
  private terminals: Terminals;
  private config: BoxConfig | null = null;
  private logins: AgentId[] = [];
  private installed: AgentId[] = [];
  private loginTimer: ReturnType<typeof setInterval> | null = null;
  private ghTimer: ReturnType<typeof setInterval> | null = null;
  private setupRunning: Promise<void> = Promise.resolve();
  private vscode: VsCodeServer;
  /** The browser VS Code's state as last reported (the demo sets it without running anything). */
  private vscodeState: VsCodeState | null = null;
  private log: (msg: string) => void;
  /** Resolves once connected the first time (tests). */
  readonly connected: Promise<void>;
  private onConnected: () => void = () => {};

  constructor(private opts: DaemonOptions) {
    this.terminals = new Terminals(opts.paths.run);
    this.log = opts.log ?? ((m) => console.error(`[agentboxd] ${m}`));
    this.vscode = new VsCodeServer(opts.paths, (state) => this.reportVsCode(state), this.log);
    this.connected = new Promise((r) => {
      this.onConnected = r;
    });
  }

  start(): void {
    this.connect();
    if (!this.opts.dryRun) {
      this.loginTimer = setInterval(() => this.refreshLogins(), 10_000);
      // gh's token expires after an hour: renew it well before.
      this.ghTimer = setInterval(() => {
        if (this.config) void refreshGh(this.opts.paths.home, this.config.git).catch(() => {});
      }, 20 * 60_000);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.loginTimer) clearInterval(this.loginTimer);
    if (this.ghTimer) clearInterval(this.ghTimer);
    for (const a of this.agents.values()) a.close();
    this.agents.clear();
    for (const t of this.tunnels.values()) t.end();
    this.vscode.stop();
    this.ws?.close();
  }

  private reportVsCode(state: VsCodeState | null): void {
    this.vscodeState = state;
    this.send({ t: "vscode", state });
  }

  private connect(): void {
    if (this.stopped) return;
    const url = `${this.opts.serverUrl.replace(/^http/, "ws")}/api/v1/box/connect`;
    const ws = new WebSocket(url, {
      headers: { authorization: `Bearer ${this.opts.token}` },
    } as never);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onopen = () => {
      this.backoff = 1000;
      void this.hello();
      this.onConnected();
    };
    ws.onmessage = (e) => {
      if (typeof e.data === "string") {
        try {
          this.handle(JSON.parse(e.data) as ServerToBox);
        } catch (err) {
          this.log(`bad message: ${(err as Error).message}`);
        }
      } else {
        const { ch, data } = parseTunnelFrame(new Uint8Array(e.data as ArrayBuffer));
        const t = this.tunnels.get(ch);
        // still connecting: kept until the socket is there (HTTP clients talk first)
        if (t) t.write(data);
        else this.connecting.get(ch)?.push(data.slice());
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      // The server ends every session with the connection.
      for (const a of this.agents.values()) a.close();
      this.agents.clear();
      for (const t of this.tunnels.values()) t.end();
      this.tunnels.clear();
      this.connecting.clear();
      if (this.stopped) return;
      setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 30_000);
    };
    ws.onerror = () => {};
  }

  private send(msg: BoxToServer): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private async hello(): Promise<void> {
    if (!this.opts.dryRun) {
      this.logins = syncLogins(this.opts.paths, this.log);
      this.installed = installedAgents();
    }
    const desktop = this.opts.dryRun ? false : desktopRunning();
    this.send({
      t: "hello",
      version: VERSION,
      logins: this.logins,
      installed: this.installed,
      rustdeskId: this.opts.demo?.rustdeskId ?? (desktop ? await rustdeskId() : null),
      desktop,
    });
    // a reconnect in the middle of the setup: the server starts with an empty list
    if (this.setup.length) this.send({ t: "setup", steps: this.setup });
    if (this.vscodeState) this.send({ t: "vscode", state: this.vscodeState });
  }

  /** What the setup does now (agents, browser, plugins), as the web UI shows it. */
  private setup: SetupStep[] = [];

  /** Runs the installs one after another, reporting each as a setup step. */
  private async runSetup(config: BoxConfig): Promise<void> {
    const { paths } = this.opts;
    const steps: StepRun[] = [];
    if (!this.opts.skipInstalls) {
      for (const a of agentsToInstall(paths, config)) {
        steps.push({
          label: `Install ${AGENTS[a.id].name}`,
          run: async (log) => {
            const ok = await installAgent(paths, a, log);
            if (ok) this.refreshLogins();
            return ok;
          },
        });
      }
      if (browserToInstall(paths, config)) {
        steps.push({
          label: "Install Chromium for the browser",
          run: (log) => installBrowser(paths, config, log),
        });
      }
    }
    if (config.plugins.length) {
      steps.push({ label: "Install agent plugins", run: (log) => this.syncPlugins(config, log) });
    }
    const code = config.vscode;
    if (code && this.vscode.needsInstall(code.engine)) {
      steps.push({ label: "Install VS Code", run: (log) => this.vscode.install(code.engine, log) });
    }
    await runSteps(
      steps,
      (list) => {
        this.setup = list;
        this.send({ t: "setup", steps: list });
      },
      this.log,
    );
    this.vscode.apply(code ? { engine: code.engine, project: config.project.id } : null);
  }

  private refreshLogins(): void {
    const logins = syncLogins(this.opts.paths, this.log);
    const installed = installedAgents();
    if (JSON.stringify([logins, installed]) !== JSON.stringify([this.logins, this.installed])) {
      this.logins = logins;
      this.installed = installed;
      this.send({ t: "logins", logins, installed });
    }
  }

  private applyConfig(config: BoxConfig): void {
    this.config = config;
    if (this.opts.dryRun) {
      // the demo shows every plugin as installed and VS Code running
      if (this.opts.demo) {
        this.reportVsCode(config.vscode ? "ready" : null);
        const at = new Date().toISOString();
        this.send({
          t: "plugins",
          status: config.plugins.map((p) => ({ key: p.key, state: "installed", error: null, at })),
        });
      }
      return;
    }
    const { paths } = this.opts;
    try {
      writeInstructions(paths, config);
      for (const a of config.agents) registerMcp(paths, a.id, config.mcp);
      antigravityApiKey(paths, config, Boolean(process.env.GEMINI_API_KEY));
      writeFiles(config, this.log);
      applyGit(paths.home, config.git, this.log);
      void refreshGh(paths.home, config.git).catch(() => {});
    } catch (e) {
      this.log(`applying the configuration failed: ${(e as Error).message}`);
    }
    // Installs take a while; one at a time, in the background.
    this.setupRunning = this.setupRunning.then(() => this.runSetup(config));
    // the read-only copy of the knowledge vaults, one pull after the other
    const vaults = config.knowledge ?? [];
    this.knowledgeRunning = this.knowledgeRunning
      .then(() => syncKnowledge(paths.home, vaults, this.opts.serverUrl, this.opts.token, this.log))
      .catch((e) => this.log(`knowledge copy failed: ${(e as Error).message}`));
  }

  private knowledgeRunning: Promise<void> = Promise.resolve();

  /** Updates plugins without a pinned version once per daemon start. */
  private pluginsUpdated = false;

  /** False when a plugin failed. */
  private async syncPlugins(config: BoxConfig, log = this.log): Promise<boolean> {
    try {
      const at = new Date().toISOString();
      this.send({
        t: "plugins",
        status: config.plugins.map((p) => ({ key: p.key, state: "installing", error: null, at })),
      });
      const status = await syncPlugins(this.opts.paths.home, config.plugins, {
        update: !this.pluginsUpdated,
      });
      this.pluginsUpdated = true;
      this.send({ t: "plugins", status });
      for (const s of status) if (s.state === "failed") log(`plugin ${s.key}: ${s.error}`);
      return status.every((s) => s.state !== "failed");
    } catch (e) {
      log(`agent plugins: ${(e as Error).message}`);
      return false;
    }
  }

  private command(s: LinkSession): string[] {
    return this.opts.agentCommand?.(s) ?? s.acp;
  }

  private agentFor(s: LinkSession): AgentProcess {
    let a = this.agents.get(s.id);
    if (!a) {
      a = new AgentProcess(s, (m) => this.send(m), {
        command: this.command(s),
        // Inside a box these are set already; the demo and tests run daemons in one process.
        env: { AGENTBOX_SERVER_URL: this.opts.serverUrl, AGENTBOX_TOKEN: this.opts.token },
      });
      this.agents.set(s.id, a);
      const created = a;
      void created.exited().then(() => {
        if (this.agents.get(s.id) === created) this.agents.delete(s.id);
      });
    }
    return a;
  }

  handle(msg: ServerToBox): void {
    switch (msg.t) {
      case "config":
        this.applyConfig(msg.config);
        return;
      case "open": {
        const s = msg.session;
        if (!this.opts.agentCommand && !Bun.which(s.acp[0] ?? "")) {
          const installing = this.config?.agents.find((a) => a.id === s.agent)?.enabled;
          this.send({
            t: "state",
            session: s.id,
            state: "error",
            error: installing
              ? `${s.agent} is still being installed in this box; try again in a minute.`
              : `${s.agent} is not installed in this box. Turn it on in the project's agents.`,
          });
          return;
        }
        this.agentFor(s);
        return;
      }
      case "prompt":
        this.agents.get(msg.session)?.prompt(msg.text);
        return;
      case "cancel":
        this.agents.get(msg.session)?.cancel();
        return;
      case "model":
        this.agents.get(msg.session)?.setModel(msg.model);
        return;
      case "close": {
        const a = this.agents.get(msg.session);
        this.agents.delete(msg.session);
        a?.close();
        void this.terminals.close(msg.session).catch(() => {});
        return;
      }
      case "terminal": {
        const a = this.agents.get(msg.session.id);
        const acpId = a?.acpSessionId ?? msg.session.acpSessionId;
        this.agents.delete(msg.session.id);
        a?.close();
        void this.terminals.open(msg.session, acpId).catch((e) => {
          this.send({ t: "notice", session: msg.session.id, text: (e as Error).message });
        });
        return;
      }
      case "chat":
        void this.terminals.close(msg.session).catch(() => {});
        return;
      case "permission.answer":
        for (const a of this.agents.values())
          if (a.answer(msg.request, msg.option, msg.text)) return;
        return;
      case "tunnel.open":
        void this.openTunnel(msg.ch, msg.port);
        return;
      case "tunnel.close":
        this.connecting.delete(msg.ch);
        this.tunnels.get(msg.ch)?.end();
        this.tunnels.delete(msg.ch);
        return;
      case "req":
        void this.request(msg.op).then(
          (data) => this.send({ t: "res", id: msg.id, ok: true, data }),
          (e: Error) => this.send({ t: "res", id: msg.id, ok: false, error: e.message }),
        );
        return;
    }
  }

  /** Debugging ports of browsers the server started next to the box (not the user's ports). */
  private cdpPorts = new Set<number>();

  private async request(r: BoxRequest): Promise<unknown> {
    switch (r.op) {
      case "ports":
        return this.ports();
      case "screenshot":
        return this.screenshot(r);
      case "exec":
        return this.exec(r);
      case "clipboard":
        return this.clipboard(r.text);
      case "git.changes": {
        const src = this.src();
        return Promise.all(r.repos.map((ref) => changes.repoChanges(src, ref, r.against)));
      }
      case "git.diff":
        return changes.fileDiff(this.src(), r.repo, r.against, r.path, r.oldPath);
      case "git.commit":
        return changes.commit(this.src(), r.repo, r.message, r.paths);
      case "git.discard":
        return changes.discard(this.src(), r.repo, r.paths);
      case "git.push":
        return changes.push(this.src(), r.repo);
    }
  }

  /** The box's /src: the real one, or the demo's and tests' stand-in (none: nothing to read). */
  private src(): string {
    if (this.opts.src) return this.opts.src;
    if (this.opts.dryRun) throw new Error("No repositories here");
    return "/src";
  }

  /** The demo's clipboard (no X server there). */
  private demoClipboard = "";

  /** The desktop's clipboard (X CLIPBOARD selection, through xclip), set first when text is given. */
  private async clipboard(text?: string): Promise<{ text: string }> {
    if (this.opts.dryRun) {
      if (text !== undefined) this.demoClipboard = text;
      return { text: this.demoClipboard };
    }
    if (!desktopRunning()) throw new Error("The desktop isn't running");
    if (!Bun.which("xclip")) throw new Error("xclip is missing in the box: restart the box");
    const env = { ...process.env, DISPLAY: ":0" };
    if (text !== undefined) {
      // xclip stays in the background and hands the text out until something else is copied
      const set = Bun.spawn(["xclip", "-selection", "clipboard", "-i"], {
        env,
        stdin: new Blob([text]),
        stdout: "ignore",
        stderr: "ignore",
      });
      if ((await set.exited) !== 0) throw new Error("Setting the clipboard failed");
    }
    const get = Bun.spawn(["xclip", "-o", "-selection", "clipboard"], {
      env,
      stdout: "pipe",
      stderr: "ignore",
    });
    const timer = setTimeout(() => get.kill(), 3000);
    try {
      const [out, code] = await Promise.all([new Response(get.stdout).text(), get.exited]);
      // nothing copied yet: xclip fails
      return { text: code === 0 ? out : "" };
    } finally {
      clearTimeout(timer);
    }
  }

  private async ports(): Promise<Omit<ListeningPort, "label">[]> {
    if (this.opts.demo) return this.opts.demo.ports;
    const mcpCommands = Object.values(this.config?.mcp ?? {})
      .map((m) => [m.command, ...(m.args ?? [])].filter(Boolean).join(" "))
      .filter(Boolean);
    const found = scanPorts({ mcpCommands }).filter((p) => !this.cdpPorts.has(p.port));
    return Promise.all(
      found.map(async (p) => ({ ...p, http: (await probeHttp(p.port)) !== null })),
    );
  }

  /**
   * A PNG of http://localhost:<port>/ as base64, with the browser installed for the agents. When
   * there is none, answers `{ browser: false, cdp }`: the server then starts one next to the box
   * on that debugging port and asks again.
   */
  private async screenshot(
    r: Extract<BoxRequest, { op: "screenshot" }>,
  ): Promise<{ png: string; via: "box" | "container" } | { browser: false; cdp: number }> {
    const size = { width: r.width, height: r.height, mobile: r.mobile };
    if (this.opts.demo) {
      const png = this.opts.demo.screenshot(r.port, r.mobile);
      if (!png) throw new Error("Nothing to show on this port");
      return { png: Buffer.from(png).toString("base64"), via: "box" };
    }
    const host = (await probeHttp(r.port)) ?? "127.0.0.1";
    const url = `http://${host}:${r.port}/`;
    if (r.cdp) {
      this.cdpPorts.add(r.cdp);
      try {
        await waitForCdp(r.cdp);
        const png = await capture(r.cdp, url, size);
        return { png: Buffer.from(png).toString("base64"), via: "container" };
      } finally {
        this.cdpPorts.delete(r.cdp);
      }
    }
    const chrome = findChromium(this.opts.paths.tools);
    const cdp = await freePort();
    if (!chrome) return { browser: false, cdp };
    this.cdpPorts.add(cdp);
    const proc = Bun.spawn([chrome, ...browserArgs(cdp)], {
      stdout: "ignore",
      stderr: "ignore",
      env: { ...process.env, AGENTBOX_PREVIEW: "1" },
    });
    try {
      await waitForCdp(cdp);
      const png = await capture(cdp, url, size);
      return { png: Buffer.from(png).toString("base64"), via: "box" };
    } finally {
      proc.kill();
      this.cdpPorts.delete(cdp);
    }
  }

  /** Runs a command as dev (tasks: worktrees, git, gh). Output is cut at 200 kB. */
  private async exec(
    r: Extract<BoxRequest, { op: "exec" }>,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    if (this.opts.dryRun) return { code: 0, stdout: "", stderr: "" };
    const proc = Bun.spawn(r.cmd, {
      cwd: r.cwd,
      env: { ...process.env, ...r.env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => proc.kill(), r.timeoutMs ?? 120_000);
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { code, stdout: stdout.slice(-200_000), stderr: stderr.slice(-200_000) };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Tunnels whose socket is still connecting, with what arrived for them meanwhile. */
  private connecting = new Map<number, Uint8Array[]>();

  private async openTunnel(ch: number, port: number): Promise<void> {
    this.connecting.set(ch, []);
    try {
      const pending: Uint8Array[] = [];
      const write = (sock: { write(d: Uint8Array): number }, d: Uint8Array) => {
        if (pending.length) {
          pending.push(d);
          return;
        }
        const n = sock.write(d);
        if (n < d.length) pending.push(d.subarray(Math.max(n, 0)));
      };
      const sock = await Bun.connect({
        hostname: "127.0.0.1",
        port,
        socket: {
          data: (_s, d) => {
            this.ws?.send(tunnelFrame(ch, new Uint8Array(d)));
          },
          drain: (s) => {
            while (pending.length) {
              const d = pending[0] as Uint8Array;
              const n = s.write(d);
              if (n < d.length) {
                pending[0] = d.subarray(Math.max(n, 0));
                return;
              }
              pending.shift();
            }
          },
          close: () => {
            if (this.tunnels.delete(ch)) this.send({ t: "tunnel.close", ch });
          },
          error: () => {
            if (this.tunnels.delete(ch)) this.send({ t: "tunnel.close", ch });
          },
        },
      });
      const early = this.connecting.get(ch);
      this.connecting.delete(ch);
      if (!early) {
        // closed by the server while connecting
        sock.end();
        return;
      }
      const t = {
        write: (d: Uint8Array) => {
          write(sock, d);
          return d.length;
        },
        end: () => sock.end(),
      };
      this.tunnels.set(ch, t);
      for (const d of early) t.write(d);
    } catch {
      this.connecting.delete(ch);
      this.send({ t: "tunnel.close", ch });
    }
  }
}
