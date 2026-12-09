import { existsSync } from "node:fs";
import type { AgentModel, BoxToServer, LinkSession, QuestionOption } from "@agentbox/shared";
import { VERSION } from "@agentbox/shared/version";
import {
  client,
  ndJsonStream,
  PROTOCOL_VERSION,
  type SessionUpdate,
  type ToolCallContent,
} from "@agentclientprotocol/sdk";

type Send = (msg: BoxToServer) => void;

interface PendingAnswer {
  resolve: (a: { option: string | null; text: string | null } | null) => void;
}

const MAX_TEXT = 4000;
const clip = (t: string) => (t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT)}…` : t);

/** Readable text of tool call content: messages, edited files. */
function toolText(content: ToolCallContent[] | null | undefined): string | null {
  if (!content?.length) return null;
  const parts: string[] = [];
  for (const c of content) {
    if (c.type === "content" && c.content.type === "text") parts.push(c.content.text);
    else if (c.type === "diff") parts.push(`Edited ${c.path}`);
  }
  return parts.length ? clip(parts.join("\n")) : null;
}

/** Writable side of a Bun subprocess as a web stream. */
function sinkStream(sink: { write(d: Uint8Array): unknown; flush(): unknown; end(): unknown }) {
  return new WritableStream<Uint8Array>({
    write(chunk) {
      sink.write(chunk);
      sink.flush();
    },
    close() {
      sink.end();
    },
  });
}

let requestSeq = 0;

/** Where an agent's models come from: a config option (ACP) or the older `models` field. */
type ModelSource = { kind: "option"; configId: string } | { kind: "legacy" };

interface SelectValue {
  value: string;
  name: string;
  description?: string | null;
}

/**
 * The models an agent offers, from a session/new, session/load or set_config_option response or
 * a config_option_update: the select option of category "model" (or with the ID "model"), else
 * the earlier `models` state.
 */
export function readModels(r: unknown): {
  source: ModelSource;
  current: AgentModel | null;
  available: AgentModel[];
} | null {
  const res = (r ?? {}) as {
    configOptions?:
      | {
          id: string;
          type?: string;
          category?: string | null;
          currentValue?: unknown;
          options?: (SelectValue | { options?: SelectValue[] })[];
        }[]
      | null;
    models?: {
      currentModelId?: string;
      availableModels?: { modelId: string; name: string; description?: string | null }[];
    } | null;
  };
  const opts = (res.configOptions ?? []).filter((o) => o.type === undefined || o.type === "select");
  const opt = opts.find((o) => o.category === "model") ?? opts.find((o) => o.id === "model");
  if (opt) {
    const values = (opt.options ?? []).flatMap((o) =>
      "value" in o ? [o] : ((o as { options?: SelectValue[] }).options ?? []),
    );
    const available = values.map((v) => ({
      id: v.value,
      name: v.name,
      description: v.description ?? null,
    }));
    const cur = typeof opt.currentValue === "string" ? opt.currentValue : null;
    return {
      source: { kind: "option", configId: opt.id },
      available,
      current: cur
        ? (available.find((m) => m.id === cur) ?? { id: cur, name: cur, description: null })
        : null,
    };
  }
  if (res.models?.availableModels) {
    const available = res.models.availableModels.map((m) => ({
      id: m.modelId,
      name: m.name,
      description: m.description ?? null,
    }));
    const cur = res.models.currentModelId ?? null;
    return {
      source: { kind: "legacy" },
      available,
      current: cur
        ? (available.find((m) => m.id === cur) ?? { id: cur, name: cur, description: null })
        : null,
    };
  }
  return null;
}

/**
 * One agent process speaking ACP on stdin/stdout, for one agentbox session. Translates the
 * agent's updates into link messages and the server's answers back into ACP responses.
 */
export class AgentProcess {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private conn: ReturnType<ReturnType<typeof client>["connect"]> | null = null;
  private acpId: string | null = null;
  private ready: Promise<void>;
  private loading = false;
  private closed = false;
  private stderr = "";
  private pending = new Map<string, PendingAnswer>();
  private turn: Promise<void> = Promise.resolve();
  private models: ReturnType<typeof readModels> = null;

  constructor(
    readonly session: LinkSession,
    private send: Send,
    private opts: { command: string[]; env: Record<string, string> },
  ) {
    this.ready = this.open().catch((e) => {
      this.fail(`Could not start ${session.agent}: ${(e as Error).message}${this.stderrTail()}`);
      throw e;
    });
    this.ready.catch(() => {});
  }

  private state(state: "starting" | "idle" | "working" | "error" | "stopped", error?: string) {
    this.send({
      t: "state",
      session: this.session.id,
      state,
      ...(this.acpId ? { acpSessionId: this.acpId } : {}),
      ...(error ? { error } : {}),
    });
  }

  private fail(message: string) {
    if (this.closed) return;
    this.state("error", message);
    this.close();
  }

  private stderrTail(): string {
    const t = this.stderr.trim().split("\n").slice(-5).join("\n");
    return t ? `\n${t}` : "";
  }

  private async open(): Promise<void> {
    const s = this.session;
    this.state("starting");
    const proc = Bun.spawn(this.opts.command, {
      // Outside a box (tests, demo) the folder may not exist.
      cwd: existsSync(s.cwd) ? s.cwd : undefined,
      env: {
        ...process.env,
        ...this.opts.env,
        ...s.env,
        AGENTBOX_SESSION: s.id,
        AGENTBOX_AGENT: s.agent,
        AGENTBOX_SESSION_NAME: s.name,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.proc = proc;
    void (async () => {
      const dec = new TextDecoder();
      for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) {
        this.stderr = (this.stderr + dec.decode(chunk)).slice(-4000);
      }
    })().catch(() => {});
    void proc.exited.then((code) => {
      if (!this.closed) this.fail(`${s.agent} exited (code ${code})${this.stderrTail()}`);
    });

    const app = client({ name: "agentboxd" })
      .onNotification("session/update", ({ params }) => {
        if (!this.loading) this.update(params.update);
      })
      .onRequest("session/request_permission", async ({ params, signal }) => {
        const options: QuestionOption[] = params.options.map((o) => ({
          id: o.optionId,
          label: o.name,
          kind: o.kind,
        }));
        const tc = params.toolCall;
        const answer = await this.ask(
          {
            kind: "permission",
            text: tc.title ?? "The agent wants to use a tool",
            detail:
              toolText(tc.content) ??
              (tc.rawInput ? clip(JSON.stringify(tc.rawInput, null, 2)) : null),
            options,
            allowText: false,
          },
          signal,
        );
        if (!answer?.option) return { outcome: { outcome: "cancelled" } };
        return { outcome: { outcome: "selected", optionId: answer.option } };
      })
      .onRequest("elicitation/create", async ({ params, signal }) => {
        if (params.mode !== "form") return { action: "decline" };
        const schema = params.requestedSchema as {
          title?: string | null;
          properties?: Record<string, unknown>;
        };
        const props = Object.entries(schema.properties ?? {});
        const first = props[0];
        const values = (first?.[1] as { enum?: unknown[] } | undefined)?.enum;
        const options: QuestionOption[] =
          props.length === 1 && Array.isArray(values)
            ? values.map((v) => ({ id: String(v), label: String(v), kind: null }))
            : [];
        const message = (params as { message?: string }).message;
        const answer = await this.ask(
          {
            kind: "ask",
            text: message || schema.title || "The agent has a question",
            detail: null,
            options,
            allowText: true,
          },
          signal,
        );
        if (!answer) return { action: "cancel" };
        const key = first?.[0] ?? "answer";
        return { action: "accept", content: { [key]: answer.option ?? answer.text ?? "" } };
      });

    this.conn = app.connect(
      ndJsonStream(sinkStream(proc.stdin as never), proc.stdout as ReadableStream<Uint8Array>),
    );
    const agent = this.conn.agent;
    const init = await agent.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} },
      } as never,
      clientInfo: { name: "agentbox", version: VERSION },
    });
    if (s.acpSessionId && s.resume && init.agentCapabilities?.loadSession) {
      // The agent replays the history on load; agentbox has it already.
      this.loading = true;
      try {
        const r = await agent.request("session/load", {
          sessionId: s.acpSessionId,
          cwd: s.cwd,
          mcpServers: [],
        });
        this.acpId = s.acpSessionId;
        this.gotModels(r);
      } catch {
        this.send({
          t: "notice",
          session: s.id,
          text: "The earlier session could not be resumed; this is a new one.",
        });
      } finally {
        this.loading = false;
      }
    }
    if (!this.acpId) {
      const r = await agent.request("session/new", { cwd: s.cwd, mcpServers: [] });
      this.acpId = r.sessionId;
      this.gotModels(r);
    }
    if (s.model) await this.switchModel(s.model);
    this.state("idle");
  }

  /** Keeps and reports the models from a response or update. */
  private gotModels(r: unknown): void {
    const m = readModels(r);
    if (!m) return;
    this.models = m;
    this.send({
      t: "model",
      session: this.session.id,
      current: m.current,
      available: m.available,
    });
  }

  private async switchModel(model: string): Promise<void> {
    const m = this.models;
    if (!this.conn || !this.acpId || !m || m.current?.id === model) return;
    if (!m.available.some((a) => a.id === model)) {
      this.send({
        t: "notice",
        session: this.session.id,
        text: `${this.session.agent} doesn't offer the model ${model}; it keeps ${m.current?.name ?? "its default"}.`,
      });
      return;
    }
    try {
      if (m.source.kind === "option") {
        const r = await this.conn.agent.request(
          "session/set_config_option" as never,
          {
            sessionId: this.acpId,
            configId: m.source.configId,
            value: model,
          } as never,
        );
        this.gotModels(r);
        if (this.models?.current?.id !== model) this.pick(model);
      } else {
        await this.conn.agent.request(
          "session/set_model" as never,
          {
            sessionId: this.acpId,
            modelId: model,
          } as never,
        );
        this.pick(model);
      }
    } catch (e) {
      this.send({
        t: "notice",
        session: this.session.id,
        text: `Switching to ${model} failed: ${(e as Error).message}`,
      });
    }
  }

  /** The agent took the model without sending its options back. */
  private pick(model: string): void {
    const m = this.models;
    const chosen = m?.available.find((a) => a.id === model);
    if (!m || !chosen) return;
    this.gotModels({
      configOptions:
        m.source.kind === "option"
          ? [
              {
                id: m.source.configId,
                type: "select",
                category: "model",
                currentValue: model,
                options: m.available.map((a) => ({
                  value: a.id,
                  name: a.name,
                  description: a.description,
                })),
              },
            ]
          : undefined,
      models:
        m.source.kind === "legacy"
          ? {
              currentModelId: model,
              availableModels: m.available.map((a) => ({
                modelId: a.id,
                name: a.name,
                description: a.description,
              })),
            }
          : undefined,
    });
  }

  /** Switches the model of the running session (between turns as far as the agent is concerned). */
  setModel(model: string): void {
    void this.ready.then(() => (this.closed ? undefined : this.switchModel(model))).catch(() => {});
  }

  private ask(
    q: {
      kind: "permission" | "ask";
      text: string;
      detail: string | null;
      options: QuestionOption[];
      allowText: boolean;
    },
    signal: AbortSignal,
  ): Promise<{ option: string | null; text: string | null } | null> {
    const request = `${this.session.id}-${++requestSeq}`;
    return new Promise((resolve) => {
      this.pending.set(request, { resolve });
      signal.addEventListener("abort", () => {
        if (this.pending.delete(request)) {
          this.send({ t: "permission.cancel", request });
          resolve(null);
        }
      });
      this.send({ t: "permission", session: this.session.id, request, ...q });
    });
  }

  /** The server's answer to a permission request or question of this process. */
  answer(request: string, option: string | null, text: string | null): boolean {
    const p = this.pending.get(request);
    if (!p) return false;
    this.pending.delete(request);
    p.resolve(option === null && text === null ? null : { option, text });
    return true;
  }

  private update(u: SessionUpdate): void {
    const session = this.session.id;
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk":
        if (u.content.type === "text") {
          this.send({
            t: "chunk",
            session,
            kind: u.sessionUpdate === "agent_message_chunk" ? "agent" : "thought",
            text: u.content.text,
          });
        }
        return;
      case "tool_call":
      case "tool_call_update":
        this.send({
          t: "tool",
          session,
          id: u.toolCallId,
          title: u.title ?? null,
          kind: u.kind ?? null,
          status: u.status ?? null,
          text: toolText(u.content),
        });
        return;
      case "plan":
        this.send({
          t: "plan",
          session,
          entries: u.entries.map((e) => ({ content: e.content, status: e.status })),
        });
        return;
      case "config_option_update":
        this.gotModels(u);
        return;
      case "session_info_update": {
        const title = (u as { title?: string | null }).title;
        if (title) this.send({ t: "title", session, title });
        return;
      }
      default:
        return;
    }
  }

  /** Runs one prompt turn; turns run one after the other. */
  prompt(text: string): void {
    this.turn = this.turn.then(async () => {
      try {
        await this.ready;
      } catch {
        return;
      }
      if (this.closed || !this.conn || !this.acpId) return;
      this.state("working");
      try {
        const r = await this.conn.agent.request("session/prompt", {
          sessionId: this.acpId,
          prompt: [{ type: "text", text }],
        });
        if (r.stopReason === "cancelled") {
          this.send({ t: "notice", session: this.session.id, text: "Stopped." });
        } else if (r.stopReason !== "end_turn") {
          this.send({
            t: "notice",
            session: this.session.id,
            text: `The turn ended: ${r.stopReason.replace(/_/g, " ")}.`,
          });
        }
        if (!this.closed) this.state("idle");
      } catch (e) {
        this.fail(`${(e as Error).message}${this.stderrTail()}`);
      }
    });
  }

  cancel(): void {
    for (const [request, p] of this.pending) {
      this.pending.delete(request);
      p.resolve(null);
    }
    if (this.conn && this.acpId) {
      void this.conn.agent.notify("session/cancel", { sessionId: this.acpId }).catch(() => {});
    }
  }

  get acpSessionId(): string | null {
    return this.acpId;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.resolve(null);
    this.pending.clear();
    try {
      this.conn?.close();
    } catch {
      // closed already
    }
    try {
      this.proc?.kill();
    } catch {
      // gone already
    }
  }

  /** Resolves when the process has exited. */
  async exited(): Promise<void> {
    await this.proc?.exited;
  }
}
