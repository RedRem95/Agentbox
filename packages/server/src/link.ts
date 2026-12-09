import {
  type Actor,
  AGENTS,
  type AgentId,
  type BoxRequest,
  type BoxToServer,
  type LinkSession,
  parseTunnelFrame,
  type ServerToBox,
  type Session,
  type SetupStep,
  tunnelFrame,
  type VsCodeState,
} from "@agentbox/shared";
import type { Agents } from "./agents.ts";
import { record, SYSTEM } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { HttpError } from "./errors.ts";
import type { Questions, Sessions } from "./sessions.ts";

export interface LinkSocket {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

interface Tunnel {
  onData: (d: Uint8Array) => void;
  onClose: () => void;
}

interface Link {
  ws: LinkSocket;
  logins: AgentId[];
  installed: AgentId[];
  rustdeskId: string | null;
  desktop: boolean;
  version: string;
  /** agentboxd's setup steps (agents, browser, plugins). */
  setup: SetupStep[];
  /** The browser VS Code, as last reported. */
  vscode: VsCodeState | null;
  tunnels: Map<number, Tunnel>;
  requests: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
}

const notRunning = () => new HttpError(409, "box_not_running", "The box is not running");

/**
 * The boxes' links to the server: each box's daemon (agentboxd) dials in over a WebSocket with
 * its box token. Prompts, permission answers and configuration go down, agent output comes up.
 */
export class Links {
  private links = new Map<string, Link>();
  private queues = new Map<string, string[]>();
  private nextCh = 1;

  constructor(
    private db: Db,
    private sessions: Sessions,
    private questions: Questions,
    private agents: Agents,
  ) {
    sessions.queuedOf = (id) => this.queues.get(id)?.length ?? 0;
    questions.onAnswered = (q, request) => {
      if (!q.session || request?.includes(":knowledge:")) return;
      const project = q.project;
      if (request) {
        this.send(project, {
          t: "permission.answer",
          request: request.slice(project.length + 1),
          option: q.answer?.option ?? null,
          text: q.answer?.text ?? null,
        });
        return;
      }
      if (!q.blocking && q.answer) {
        const label = q.options.find((o) => o.id === q.answer?.option)?.label;
        const answer = [label, q.answer.text].filter(Boolean).join(" – ");
        this.enqueue(q.session, `Answer to your question "${q.text}": ${answer}`);
      }
    };
  }

  /** agentboxd's setup steps for a box, as last reported. */
  setup(project: string): SetupStep[] {
    return this.links.get(project)?.setup ?? [];
  }

  /** What the browser VS Code in a box is doing, as last reported. */
  vscode(project: string): VsCodeState | null {
    return this.links.get(project)?.vscode ?? null;
  }

  /** Called when a box reports a new state of its browser VS Code. */
  onVsCode: (project: string) => void = () => {};

  connected(project: string): boolean {
    return this.links.has(project);
  }

  info(project: string): Omit<Link, "ws" | "tunnels"> | null {
    const l = this.links.get(project);
    if (!l) return null;
    const { ws: _ws, tunnels: _t, ...rest } = l;
    return rest;
  }

  attach(project: string, ws: LinkSocket): void {
    const old = this.links.get(project);
    if (old) {
      for (const t of old.tunnels.values()) t.onClose();
      old.ws.close(4000, "replaced");
    }
    this.links.set(project, {
      ws,
      logins: [],
      installed: [],
      rustdeskId: null,
      desktop: false,
      version: "",
      setup: [],
      vscode: null,
      tunnels: new Map(),
      requests: new Map(),
    });
    this.sessions.ensurePlanned(project, this.agents.plan(project));
    // Whatever ran before belonged to the previous connection.
    this.sessions.stopAll(project);
    this.pushConfig(project);
  }

  detach(project: string, ws: LinkSocket): void {
    const l = this.links.get(project);
    if (!l || l.ws !== ws) return;
    for (const t of l.tunnels.values()) t.onClose();
    for (const r of l.requests.values()) r.reject(notRunning());
    this.links.delete(project);
    this.sessions.stopAll(project);
    this.questions.cancelBlocking(project);
  }

  private send(project: string, msg: ServerToBox): boolean {
    const l = this.links.get(project);
    if (!l) return false;
    l.ws.send(JSON.stringify(msg));
    return true;
  }

  /** New configuration for one box, or every box (null). */
  pushConfig(project: string | null): void {
    for (const p of project ? [project] : [...this.links.keys()]) {
      if (!this.links.has(p)) continue;
      try {
        this.sessions.ensurePlanned(p, this.agents.plan(p));
        this.send(p, { t: "config", config: this.agents.boxConfig(p) });
      } catch {
        // project deleted meanwhile
      }
    }
  }

  private linkSession(id: string): LinkSession {
    const r = this.sessions.row(id);
    const agent = r.agent as AgentId;
    const def = AGENTS[agent];
    const settings = this.agents.project(r.projectId).agents.find((a) => a.id === agent);
    const resume = r.named ? (settings?.effective.resume ?? true) : true;
    return {
      id,
      agent,
      name: r.name,
      cwd: r.cwd,
      acpSessionId: r.acpSessionId,
      resume,
      acp: def.acp,
      tui: def.tui,
      tuiResume: def.resume,
      model: r.model ?? settings?.effective.model ?? null,
      ...(this.envOf(id) ? { env: this.envOf(id) as Record<string, string> } : {}),
    };
  }

  /** A box told its RustDesk ID (for the address book). */
  onRustdeskId: (project: string, id: string) => void = () => {};
  /** A box reported how installing its agent plugins went. */
  onPlugins: (project: string, status: import("@agentbox/shared").PluginStatus[]) => void =
    () => {};
  /** Extra environment for a session's agent (set by tasks). */
  envOf: (session: string) => Record<string, string> | null = () => null;
  /**
   * Decides a permission request without asking (tasks' permission profile). null: ask the user.
   * Returns the decision and why, for the session's history.
   */
  decide: (
    session: string,
    text: string,
    detail: string | null,
  ) => { allow: boolean; why: string } | null = () => null;

  // ---- from the UI and the API

  prompt(id: string, text: string, actor: Actor): void {
    const r = this.sessions.row(id);
    if (!this.connected(r.projectId)) throw notRunning();
    if (r.state === "terminal") {
      throw new HttpError(
        409,
        "in_terminal",
        "The session is open in the terminal; take it back first",
      );
    }
    this.sessions.add(id, "user", { text, by: actor.name });
    record(this.db, actor, "session.prompt", r.projectId, { session: id, length: text.length });
    this.enqueue(id, text, true);
  }

  private enqueue(id: string, text: string, shown = false): void {
    const r = this.sessions.row(id);
    if (!shown) this.sessions.add(id, "user", { text, by: "agentbox" });
    const busy = r.state === "working" || r.state === "starting";
    if (busy || !this.connected(r.projectId) || r.state === "terminal") {
      const q = this.queues.get(id) ?? [];
      q.push(text);
      this.queues.set(id, q);
      this.sessions.setState(id, r.state as never);
      return;
    }
    this.start(id, text);
  }

  private start(id: string, text: string): void {
    const r = this.sessions.row(id);
    if (r.state === "stopped" || r.state === "error") {
      this.send(r.projectId, { t: "open", session: this.linkSession(id) });
      this.sessions.setState(id, "starting");
    } else {
      this.sessions.setState(id, "working");
    }
    this.send(r.projectId, { t: "prompt", session: id, text });
  }

  cancel(id: string, actor: Actor): void {
    const r = this.sessions.row(id);
    this.queues.delete(id);
    this.send(r.projectId, { t: "cancel", session: id });
    for (const q of this.questions.list({ session: id, state: "open" })) {
      if (q.blocking) this.questions.cancel(q.id);
    }
    record(this.db, actor, "session.cancel", r.projectId, { session: id });
  }

  /** Asks for another model; a running agent switches at once, a stopped one when it starts. */
  setModel(id: string, model: string | null, actor: Actor): Session {
    const s = this.sessions.setModel(id, model, actor);
    const r = this.sessions.row(id);
    const want = this.linkSession(id).model;
    if (want && this.connected(r.projectId) && !["stopped", "error"].includes(r.state)) {
      this.send(r.projectId, { t: "model", session: id, model: want });
    }
    return s;
  }

  stop(id: string, actor: Actor): void {
    const r = this.sessions.row(id);
    this.queues.delete(id);
    this.send(r.projectId, { t: "close", session: id });
    this.sessions.setState(id, "stopped");
    record(this.db, actor, "session.stop", r.projectId, { session: id });
  }

  /** Hands the session to herdr (terminal) or takes it back into the chat. */
  mode(id: string, mode: "chat" | "terminal", actor: Actor): void {
    const r = this.sessions.row(id);
    if (!this.connected(r.projectId)) throw notRunning();
    if (mode === "terminal") {
      this.send(r.projectId, { t: "terminal", session: this.linkSession(id) });
      this.sessions.setState(id, "terminal");
      this.sessions.add(id, "system", { text: "Opened in the terminal." });
    } else {
      this.send(r.projectId, { t: "chat", session: id });
      this.sessions.setState(id, "stopped");
      this.sessions.add(id, "system", { text: "Back in the chat." });
      this.flush(id);
    }
    record(this.db, actor, "session.mode", r.projectId, { session: id, mode });
  }

  removed(project: string, id: string): void {
    this.queues.delete(id);
    this.send(project, { t: "close", session: id });
  }

  private flush(id: string): void {
    const q = this.queues.get(id);
    const next = q?.shift();
    if (q && !q.length) this.queues.delete(id);
    if (next !== undefined) this.start(id, next);
  }

  // ---- tunnels (desktop)

  openTunnel(
    project: string,
    port: number,
    t: Tunnel,
  ): { send(d: Uint8Array): void; close(): void } {
    const l = this.links.get(project);
    if (!l) throw notRunning();
    const ch = this.nextCh++;
    l.tunnels.set(ch, t);
    this.send(project, { t: "tunnel.open", ch, port });
    return {
      send: (d) => l.ws.send(tunnelFrame(ch, d)),
      close: () => {
        if (l.tunnels.delete(ch)) this.send(project, { t: "tunnel.close", ch });
      },
    };
  }

  // ---- requests (ports, screenshots, commands)

  private nextReq = 1;

  /** Asks the box something and waits for its answer. */
  request<T>(project: string, op: BoxRequest, timeoutMs = 30_000): Promise<T> {
    const l = this.links.get(project);
    if (!l) return Promise.reject(notRunning());
    const id = this.nextReq++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        l.requests.delete(id);
        reject(new HttpError(504, "box_timeout", "The box did not answer in time"));
      }, timeoutMs);
      l.requests.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.send(project, { t: "req", id, op });
    });
  }

  // ---- from the box

  handleBinary(project: string, frame: Uint8Array): void {
    const { ch, data } = parseTunnelFrame(frame);
    this.links.get(project)?.tunnels.get(ch)?.onData(data);
  }

  handle(project: string, msg: BoxToServer): void {
    const l = this.links.get(project);
    if (!l) return;
    const own = (session: string) => {
      try {
        return this.sessions.row(session).projectId === project;
      } catch {
        return false;
      }
    };
    switch (msg.t) {
      case "hello":
        l.version = msg.version;
        l.rustdeskId = msg.rustdeskId;
        if (msg.rustdeskId) this.onRustdeskId(project, msg.rustdeskId);
        l.desktop = msg.desktop;
        l.logins = msg.logins;
        l.installed = msg.installed;
        // Logins live in a volume all boxes share: any box's view is the whole picture.
        this.agents.recordLogins(msg.logins);
        return;
      case "logins":
        l.logins = msg.logins;
        l.installed = msg.installed;
        this.agents.recordLogins(msg.logins);
        return;
      case "tunnel.close": {
        const t = l.tunnels.get(msg.ch);
        l.tunnels.delete(msg.ch);
        t?.onClose();
        return;
      }
      case "permission.cancel":
        this.questions.cancelRequest(`${project}:${msg.request}`);
        return;
      case "plugins":
        this.onPlugins(project, msg.status);
        return;
      case "setup":
        l.setup = msg.steps;
        return;
      case "vscode":
        l.vscode = msg.state;
        this.onVsCode(project);
        return;
      case "res": {
        const r = l.requests.get(msg.id);
        l.requests.delete(msg.id);
        if (msg.ok) r?.resolve(msg.data);
        else r?.reject(new HttpError(502, "box_error", msg.error ?? "The box could not do it"));
        return;
      }
    }
    if (!own(msg.session)) return;
    switch (msg.t) {
      case "state": {
        this.sessions.setState(msg.session, msg.state, {
          acpSessionId: msg.acpSessionId,
          error: msg.error,
        });
        if (msg.state === "error" && msg.error) {
          this.sessions.add(msg.session, "system", { text: msg.error, error: true });
        }
        if (msg.state === "idle") this.flush(msg.session);
        return;
      }
      case "chunk":
        if (msg.kind !== "user") this.sessions.chunk(msg.session, msg.kind, msg.text);
        return;
      case "tool":
        this.sessions.tool(msg.session, msg);
        return;
      case "plan":
        this.sessions.plan(msg.session, msg.entries);
        return;
      case "title":
        this.sessions.setTitle(msg.session, msg.title);
        return;
      case "model": {
        this.sessions.setCurrentModel(msg.session, msg.current);
        const agent = this.sessions.row(msg.session).agent as AgentId;
        this.agents.recordModels(agent, msg.available);
        return;
      }
      case "notice":
        this.sessions.add(msg.session, "system", { text: msg.text });
        return;
      case "permission": {
        const d = msg.kind === "permission" ? this.decide(msg.session, msg.text, msg.detail) : null;
        if (d) {
          const kinds = d.allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
          const opt =
            msg.options.find((o) => o.kind === kinds[0]) ??
            msg.options.find((o) => kinds.includes(o.kind ?? "")) ??
            msg.options.find((o) => (d.allow ? /allow|yes/i : /reject|deny|no/i).test(o.label));
          if (opt) {
            this.send(project, {
              t: "permission.answer",
              request: msg.request,
              option: opt.id,
              text: null,
            });
            this.sessions.add(msg.session, "system", { text: d.why });
            record(this.db, SYSTEM, d.allow ? "task.allow" : "task.reject", project, {
              session: msg.session,
              what: msg.text,
            });
            return;
          }
        }
        this.questions.ask(project, {
          session: msg.session,
          kind: msg.kind,
          blocking: true,
          text: msg.text,
          detail: msg.detail,
          options: msg.options,
          allowText: msg.allowText,
          request: `${project}:${msg.request}`,
        });
        return;
      }
    }
  }
}
