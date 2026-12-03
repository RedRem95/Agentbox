import { existsSync } from "node:fs";
import type { BoxToServer, LinkSession, QuestionOption } from "@agentbox/shared";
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
        await agent.request("session/load", {
          sessionId: s.acpSessionId,
          cwd: s.cwd,
          mcpServers: [],
        });
        this.acpId = s.acpSessionId;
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
    }
    this.state("idle");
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
