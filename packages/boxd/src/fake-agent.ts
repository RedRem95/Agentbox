import { randomUUID } from "node:crypto";
import { agent, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

/**
 * A stand-in agent that speaks ACP, for tests, the demo and the end-to-end run. It thinks, makes
 * a plan, reads a file, answers – and asks for permission when the prompt mentions "install" or
 * "permission", or asks the user via the box API when it mentions "ask".
 */

const DELAY = Number(process.env.AGENTBOX_FAKE_DELAY ?? 25);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function askUser(text: string, options: string[]): Promise<string> {
  const url = process.env.AGENTBOX_SERVER_URL;
  const token = process.env.AGENTBOX_TOKEN;
  if (!url || !token) return "(no connection to agentbox)";
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const q = (await (
    await fetch(`${url}/api/v1/box/questions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        session: process.env.AGENTBOX_SESSION,
        text,
        options,
        blocking: true,
      }),
    })
  ).json()) as { id: number };
  for (;;) {
    const r = (await (
      await fetch(`${url}/api/v1/box/questions/${q.id}?wait=20`, { headers })
    ).json()) as {
      state: string;
      answer: { option: string | null; text: string | null } | null;
      options: { id: string; label: string }[];
    };
    if (r.state === "cancelled") return "(cancelled)";
    if (r.state === "answered") {
      const label = r.options.find((o) => o.id === r.answer?.option)?.label;
      return [label, r.answer?.text].filter(Boolean).join(" – ");
    }
  }
}

export function runFakeAgent(): void {
  const sessions = new Set<string>();
  const cancelled = new Set<string>();

  const app = agent({ name: "fake-agent" })
    .onRequest("initialize", () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: { loadSession: true },
      agentInfo: { name: "fake-agent", version: "1.0.0" },
    }))
    .onRequest("session/new", () => {
      const id = randomUUID();
      sessions.add(id);
      return { sessionId: id };
    })
    .onRequest("session/load", ({ params }) => {
      sessions.add(params.sessionId);
    })
    .onNotification("session/cancel", ({ params }) => {
      cancelled.add(params.sessionId);
    })
    .onRequest("session/prompt", async ({ params, client }) => {
      const sessionId = params.sessionId;
      cancelled.delete(sessionId);
      const text = params.prompt
        .map((b) => (b.type === "text" ? b.text : ""))
        .join(" ")
        .trim();
      const update = (u: object) =>
        client.notify("session/update", { sessionId, update: u as never });
      const say = async (kind: "agent_message_chunk" | "agent_thought_chunk", t: string) => {
        for (const part of t.match(/.{1,40}(\s|$)/gs) ?? [t]) {
          if (cancelled.has(sessionId)) return;
          await update({ sessionUpdate: kind, content: { type: "text", text: part } });
          await sleep(DELAY);
        }
      };
      const stop = () =>
        ({ stopReason: cancelled.has(sessionId) ? "cancelled" : "end_turn" }) as const;

      await say("agent_thought_chunk", "Reading the request and the repository layout first.");
      await update({
        sessionUpdate: "plan",
        entries: [
          { content: "Read the relevant files", priority: "high", status: "in_progress" },
          { content: "Make the change", priority: "high", status: "pending" },
          { content: "Run the tests", priority: "medium", status: "pending" },
        ],
      });
      await update({
        sessionUpdate: "tool_call",
        toolCallId: "read-1",
        title: "Read README.md",
        kind: "read",
        status: "in_progress",
      });
      await sleep(DELAY);
      await update({
        sessionUpdate: "tool_call_update",
        toolCallId: "read-1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "42 lines" } }],
      });
      if (cancelled.has(sessionId)) return stop();

      const lower = text.toLowerCase();
      if (lower.includes("install") || lower.includes("permission")) {
        await update({
          sessionUpdate: "tool_call",
          toolCallId: "exec-1",
          title: "Run `sudo apt-get install -y libvips-dev`",
          kind: "execute",
          status: "pending",
        });
        const r = await client.request("session/request_permission", {
          sessionId,
          toolCall: { toolCallId: "exec-1", title: "Run `sudo apt-get install -y libvips-dev`" },
          options: [
            { optionId: "allow", name: "Allow once", kind: "allow_once" },
            { optionId: "always", name: "Always allow", kind: "allow_always" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        });
        const allowed = r.outcome.outcome === "selected" && r.outcome.optionId !== "reject";
        await update({
          sessionUpdate: "tool_call_update",
          toolCallId: "exec-1",
          status: allowed ? "completed" : "failed",
        });
        if (!allowed) {
          await say(
            "agent_message_chunk",
            "Okay, I won't install it. I'll use the pure-JS fallback instead.",
          );
          return stop();
        }
      }
      if (lower.includes("ask")) {
        const answer = await askUser("Which database should the tests use?", [
          "The postgres helper",
          "SQLite in memory",
        ]);
        await say("agent_thought_chunk", `The user answered: ${answer}.`);
      }
      await update({
        sessionUpdate: "plan",
        entries: [
          { content: "Read the relevant files", priority: "high", status: "completed" },
          { content: "Make the change", priority: "high", status: "completed" },
          { content: "Run the tests", priority: "medium", status: "completed" },
        ],
      });
      await say(
        "agent_message_chunk",
        "Done. I made the change and ran the tests: all green. It's in the working tree for you to review, nothing is committed yet.",
      );
      return stop();
    });

  app.connect(
    ndJsonStream(
      new WritableStream<Uint8Array>({
        write(chunk) {
          process.stdout.write(chunk);
        },
      }),
      new ReadableStream<Uint8Array>({
        start(controller) {
          process.stdin.on("data", (d: Buffer) => controller.enqueue(new Uint8Array(d)));
          process.stdin.on("end", () => {
            controller.close();
            process.exit(0);
          });
        },
      }),
    ),
  );
}
