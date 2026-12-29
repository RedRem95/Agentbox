import { randomUUID } from "node:crypto";
import { agent, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

/**
 * A stand-in agent that speaks ACP, for tests, the demo and the end-to-end run. It thinks, makes
 * a plan, reads a file, answers – and asks for permission when the prompt mentions "install" or
 * "permission" (`npm test` for "npm test", a force push for "force push"), or asks the user via
 * the box API when it mentions "ask". In a task (AGENTBOX_TASK) it calls task_complete with
 * no_changes when the task mentions "finish". For tasks only the task's own text counts.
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

/** task_complete like the agentbox MCP server would call it. */
async function completeTask(task: string): Promise<void> {
  const url = process.env.AGENTBOX_SERVER_URL;
  const token = process.env.AGENTBOX_TOKEN;
  if (!url || !token) return;
  await fetch(`${url}/api/v1/box/tasks/${task}/complete`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ summary: "Checked it: nothing had to change.", noChanges: true }),
  }).catch(() => {});
}

/** A knowledge proposal like the MCP tool `knowledge_propose` makes, in the project's own vault. */
async function proposeKnowledge(): Promise<string> {
  const url = process.env.AGENTBOX_SERVER_URL;
  const token = process.env.AGENTBOX_TOKEN;
  if (!url || !token) return "no connection";
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const session = process.env.AGENTBOX_SESSION;
  const vaults = (await (
    await fetch(`${url}/api/v1/box/knowledge/vaults?session=${session ?? ""}`, { headers })
  ).json()) as { id: string; kind: string }[];
  const own = vaults.find((v) => v.kind === "project");
  if (!own) return "no vault";
  const res = await fetch(`${url}/api/v1/box/knowledge/proposals`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      vault: own.id,
      path: "knowledge/Tile cache.md",
      content:
        "---\ntags: [performance]\nrepos: [mosaicast-core]\n---\n# Tile cache\n\nTiles are cached in `TileCache` by zoom, x and y. Since the fix in t000002 the key includes the zoom level; before, every tile from zoom 14 on missed the cache.\n\n- Size: 2 GB by default, `MOSAICAST_TILE_CACHE_MB`.\n- Evicted least recently used first; entries older than 7 days go at start.\n- Thumbnails for plugins go through [[Plugin SDK|the SDK]] and the same cache.\n\n> Clear it with `DELETE /admin/cache` after changing the tile format.\n",
      reason:
        "Found in TileCache.java: entries older than 7 days are dropped when the core starts.",
      session,
    }),
  });
  return res.ok ? "proposed" : `failed (${res.status})`;
}

/** The models the fake offers: Claude's for claude, two plain ones for the others. */
const FAKE_MODELS =
  process.env.AGENTBOX_AGENT === "claude"
    ? [
        { value: "opus", name: "Opus 5.5", description: "Most capable" },
        { value: "sonnet", name: "Sonnet 5.5", description: "Fast and capable" },
        { value: "haiku", name: "Haiku 5.5", description: "Fastest" },
      ]
    : [
        { value: "default", name: "Default", description: null },
        { value: "fast", name: "Fast", description: null },
      ];

export function runFakeAgent(): void {
  const sessions = new Set<string>();
  const cancelled = new Set<string>();
  const model = new Map<string, string>();
  const configOptions = (sessionId: string) => [
    {
      id: "model",
      name: "Model",
      type: "select",
      category: "model",
      currentValue: model.get(sessionId) ?? FAKE_MODELS[0]?.value,
      options: FAKE_MODELS,
    },
  ];

  const app = agent({ name: "fake-agent" })
    .onRequest("initialize", () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: { loadSession: true },
      agentInfo: { name: "fake-agent", version: "1.0.0" },
    }))
    .onRequest("session/new", () => {
      const id = randomUUID();
      sessions.add(id);
      return { sessionId: id, configOptions: configOptions(id) as never };
    })
    .onRequest("session/load", ({ params }) => {
      sessions.add(params.sessionId);
      return { configOptions: configOptions(params.sessionId) as never };
    })
    .onRequest("session/set_config_option", ({ params }) => {
      const p = params as unknown as { sessionId: string; configId: string; value: string };
      if (p.configId === "model" && FAKE_MODELS.some((m) => m.value === p.value)) {
        model.set(p.sessionId, p.value);
      }
      return { configOptions: configOptions(p.sessionId) as never };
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

      // A task: only its own text counts; agentbox's follow-ups ask for nothing.
      const own = text.includes("The task:")
        ? text.slice(text.indexOf("The task:") + "The task:".length)
        : text.includes("task_complete")
          ? ""
          : text;
      const lower = own.toLowerCase();
      const command = lower.includes("force push")
        ? "git push --force origin main"
        : lower.includes("npm test")
          ? "npm test"
          : "sudo apt-get install -y libvips-dev";
      if (
        lower.includes("install") ||
        lower.includes("permission") ||
        lower.includes("force push") ||
        lower.includes("npm test")
      ) {
        await update({
          sessionUpdate: "tool_call",
          toolCallId: "exec-1",
          title: `Run \`${command}\``,
          kind: "execute",
          status: "pending",
        });
        const r = await client.request("session/request_permission", {
          sessionId,
          toolCall: { toolCallId: "exec-1", title: `Run \`${command}\`` },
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
      if (lower.includes("remember")) {
        const r = await proposeKnowledge();
        await say("agent_thought_chunk", `Proposed a note for the knowledge vault: ${r}.`);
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
        "Done. I made the change and ran the tests: **all green**.\n\n- The change is in the working tree for you to review\n- Nothing is committed yet\n\n`git diff` shows it.",
      );
      const task = process.env.AGENTBOX_TASK;
      if (task && lower.includes("finish")) await completeTask(task);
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
