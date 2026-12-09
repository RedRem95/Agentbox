import { existsSync, readFileSync } from "node:fs";
import { MATCH_END, MATCH_START } from "@agentbox/shared";
import { VERSION } from "@agentbox/shared/version";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

/**
 * The `agentbox` MCP server every agent gets: ask the user, and the box API (helpers, logs,
 * restarts, leases). It runs as a child of the agent, so it knows the agent's session.
 */

/** Values from the box's environment, also when the agent dropped them (from /etc/agentbox/env.sh). */
function env(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  const file = "/etc/agentbox/env.sh";
  if (!existsSync(file)) return undefined;
  try {
    const line = readFileSync(file, "utf8")
      .split("\n")
      .find((l) => l.startsWith(`export ${name}=`));
    return line?.slice(`export ${name}=`.length).replace(/^'(.*)'$/, "$1");
  } catch {
    return undefined;
  }
}

type Text = { content: { type: "text"; text: string }[]; isError?: boolean };
const text = (t: string, isError = false): Text => ({
  content: [{ type: "text", text: t }],
  isError,
});

async function call(method: string, path: string, body?: unknown): Promise<unknown> {
  const url = env("AGENTBOX_SERVER_URL");
  const token = env("AGENTBOX_TOKEN");
  if (!url || !token) throw new Error("This box has no connection to agentbox");
  const res = await fetch(`${url}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await res.text();
  let data: unknown = raw;
  try {
    data = JSON.parse(raw);
  } catch {
    // text, e.g. logs
  }
  if (!res.ok) {
    const msg = (data as { error?: { message?: string } })?.error?.message ?? raw;
    throw new Error(msg || `HTTP ${res.status}`);
  }
  return data;
}

const holder = () =>
  `${env("AGENTBOX_PROJECT") ?? "box"}/${process.env.AGENTBOX_SESSION_NAME ?? "terminal"}`;

const safe =
  <A>(fn: (a: A) => Promise<Text>) =>
  async (a: A): Promise<Text> => {
    try {
      return await fn(a);
    } catch (e) {
      return text((e as Error).message, true);
    }
  };

interface QuestionView {
  id: number;
  state: string;
  options: { id: string; label: string }[];
  answer: { option: string | null; text: string | null } | null;
  answeredBy: { name: string; via: string } | null;
}

export async function runMcp(): Promise<void> {
  const server = new McpServer({ name: "agentbox", version: VERSION });

  server.registerTool(
    "ask_user",
    {
      description:
        "Ask the user a question in the agentbox web UI. Blocking (default) waits for the answer. With blocking: false you keep working and the answer arrives later as a new message. Offer options when the choice is clear; the user can always answer in their own words. Set needs_human when only a person may answer.",
      inputSchema: {
        question: z.string().min(1).max(5000),
        options: z.array(z.string().min(1).max(200)).max(10).optional(),
        blocking: z.boolean().optional(),
        needs_human: z.boolean().optional(),
      },
    },
    safe(async ({ question, options, blocking, needs_human }) => {
      const q = (await call("POST", "/api/v1/box/questions", {
        session: process.env.AGENTBOX_SESSION ?? null,
        text: question,
        options,
        blocking: blocking ?? true,
        needsHuman: needs_human ?? false,
      })) as QuestionView;
      if (blocking === false) return text("Asked. The answer will arrive as a new message.");
      for (;;) {
        const r = (await call("GET", `/api/v1/box/questions/${q.id}?wait=50`)) as QuestionView;
        if (r.state === "cancelled") return text("The question was withdrawn without an answer.");
        if (r.state === "answered" && r.answer) {
          const label = r.options.find((o) => o.id === r.answer?.option)?.label;
          const parts = [label && `Chosen: ${label}`, r.answer.text && `Answer: ${r.answer.text}`];
          const by = r.answeredBy ? ` (answered by ${r.answeredBy.name})` : "";
          return text(`${parts.filter(Boolean).join("\n")}${by}`);
        }
      }
    }),
  );

  server.registerTool(
    "helpers",
    {
      description:
        "The helpers of this project (databases, emulators, …): host names, state, leases.",
      inputSchema: {},
    },
    safe(async () => text(JSON.stringify(await call("GET", "/api/v1/box/helpers"), null, 2))),
  );

  server.registerTool(
    "helper_logs",
    {
      description: "The last lines of a helper's log (if its plugin allows it).",
      inputSchema: { name: z.string(), lines: z.number().int().min(1).max(2000).optional() },
    },
    safe(async ({ name, lines }) =>
      text(
        String(
          await call(
            "GET",
            `/api/v1/box/helpers/${encodeURIComponent(name)}/logs?tail=${lines ?? 200}`,
          ),
        ),
      ),
    ),
  );

  server.registerTool(
    "helper_restart",
    {
      description:
        "Restart a helper (if its plugin allows it). A shared helper someone else holds a lease on is refused.",
      inputSchema: { name: z.string() },
    },
    safe(async ({ name }) => {
      await call("POST", `/api/v1/box/helpers/${encodeURIComponent(name)}/restart`, {
        holder: holder(),
      });
      return text(`${name} restarted.`);
    }),
  );

  server.registerTool(
    "lease",
    {
      description:
        "Reserve a helper (e.g. a shared emulator) before you change it; extend it by calling again.",
      inputSchema: {
        helper: z.string(),
        purpose: z.string().max(200).optional(),
        minutes: z.number().int().min(1).max(1440).optional(),
      },
    },
    safe(async ({ helper, purpose, minutes }) =>
      text(
        JSON.stringify(
          await call("POST", "/api/v1/box/leases", {
            helper,
            holder: holder(),
            purpose: purpose ?? "",
            ...(minutes ? { minutes } : {}),
          }),
        ),
      ),
    ),
  );

  server.registerTool(
    "release",
    { description: "Give a lease back.", inputSchema: { helper: z.string() } },
    safe(async ({ helper }) => {
      await call(
        "DELETE",
        `/api/v1/box/leases/${encodeURIComponent(helper)}?holder=${encodeURIComponent(holder())}`,
      );
      return text(`Released ${helper}.`);
    }),
  );

  server.registerTool(
    "task_complete",
    {
      description:
        "Finish the agentbox task you work on: a short summary and the pull request URLs. agentbox checks the result (commits, pushed branch, pull request) and tells you what is missing. With no_changes: true when nothing had to change.",
      inputSchema: {
        summary: z.string().min(1),
        pull_requests: z.array(z.string()).optional(),
        no_changes: z.boolean().optional(),
        task: z.string().optional(),
      },
    },
    safe(async ({ summary, pull_requests, no_changes, task }) => {
      // The task's ID: given, from the session's environment, or from the folder (/src/.tasks/<id>).
      const id =
        task ??
        process.env.AGENTBOX_TASK ??
        process.cwd().match(/\/src\/\.tasks\/(t[0-9a-f]+)/)?.[1];
      if (!id) return text("This session is not an agentbox task.", true);
      const r = (await call("POST", `/api/v1/box/tasks/${encodeURIComponent(id)}/complete`, {
        summary,
        ...(pull_requests ? { pullRequests: pull_requests } : {}),
        ...(no_changes ? { noChanges: true } : {}),
      })) as { ok: boolean; reasons?: string[] };
      return r.ok
        ? text(`Task ${id} is done. Thank you.`)
        : text(`Not done yet:\n- ${(r.reasons ?? []).join("\n- ")}`, true);
    }),
  );

  server.registerTool(
    "app_ports",
    {
      description:
        "The box's published ports (the same number on the host, for the user to try an app) and what already listens in the box, so you pick a free one.",
      inputSchema: {},
    },
    safe(async () => {
      const r = (await call("GET", "/api/v1/box/ports")) as {
        published: number[];
        listening: { port: number; session: string | null; label: string | null }[];
      };
      const used = new Map(r.listening.map((p) => [p.port, p]));
      const lines = r.published.map((port) => {
        const u = used.get(port);
        return u
          ? `${port}: in use${u.label ? ` (${u.label})` : ""}${u.session ? ` by ${u.session}` : ""}`
          : `${port}: free`;
      });
      return text(
        lines.length
          ? `Published ports (bind your app to 0.0.0.0):\n${lines.join("\n")}`
          : "This box has no published ports. The user can still see apps through the preview in the web UI.",
      );
    }),
  );

  server.registerTool(
    "announce_port",
    {
      description:
        'Tell the user what runs on a port in this box (e.g. "dev server of web"). It shows in their port list with a screenshot.',
      inputSchema: { port: z.number().int().min(1).max(65535), label: z.string().min(1).max(100) },
    },
    safe(async ({ port, label }) => {
      await call("POST", "/api/v1/box/ports", {
        port,
        label,
        session: process.env.AGENTBOX_SESSION_NAME ?? null,
      });
      return text(`Port ${port}: ${label}`);
    }),
  );

  registerKnowledgeTools(server);

  await server.connect(new StdioServerTransport());
}

// ---------------------------------------------------------------- knowledge

const q = (params: Record<string, string | undefined | null>) =>
  Object.entries({ ...params, session: process.env.AGENTBOX_SESSION })
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}=${encodeURIComponent(v as string)}`)
    .join("&");

/** The project's own vault, when a tool is called without one. */
const ownVault = () => `project-${env("AGENTBOX_PROJECT") ?? ""}`;

interface NoteView {
  vault: string;
  path: string;
  title: string;
  tags: string[];
  content: string;
  hash: string;
  links: { target: string; path: string | null }[];
  backlinks: { path: string; title: string }[];
  updatedBy: string;
  updatedAt: string;
}

function registerKnowledgeTools(server: McpServer): void {
  const vault = z
    .string()
    .optional()
    .describe("Vault ID (knowledge_vaults); default: this project's own vault");
  const notePath = z
    .string()
    .describe("Path in the vault: notebook/<name>.md or knowledge/<folder>/<name>.md");

  server.registerTool(
    "knowledge_vaults",
    {
      description:
        "The knowledge vaults you can reach (this project's own and global ones like coding standards) and what you may do in each: read, write the notebook, propose knowledge changes.",
      inputSchema: {},
    },
    safe(async () => {
      const vs = (await call("GET", `/api/v1/box/knowledge/vaults?${q({})}`)) as {
        id: string;
        name: string;
        description: string;
        kind: string;
        level: string;
        notes: number;
      }[];
      return text(
        vs.length
          ? vs
              .map(
                (v) =>
                  `- ${v.id} (${v.kind}, ${v.notes} notes, you may: ${v.level}): ${v.name}${v.description ? ` – ${v.description}` : ""}`,
              )
              .join("\n")
          : "No vault is open to you.",
      );
    }),
  );

  server.registerTool(
    "knowledge_search",
    {
      description:
        "Full-text search in the notes you may read (title and text, any three characters). Search before you start on something: someone may have written it down.",
      inputSchema: { query: z.string().min(3), vault },
    },
    safe(async ({ query, vault: v }) => {
      const hits = (await call(
        "GET",
        `/api/v1/box/knowledge/search?${q({ q: query, vault: v })}`,
      )) as { vault: string; path: string; title: string; snippet: string; match?: string }[];
      if (!hits.length) return text("Nothing found.");
      return text(
        hits
          .map(
            (h) =>
              `${h.vault}:${h.path} – ${h.title}${h.match === "meaning" ? " (by meaning)" : ""}\n  ${h.snippet.replaceAll(MATCH_START, "**").replaceAll(MATCH_END, "**")}`,
          )
          .join("\n"),
      );
    }),
  );

  server.registerTool(
    "knowledge_list",
    {
      description: "The notes of a vault (path, title, tags), optionally of one area or tag.",
      inputSchema: {
        vault,
        area: z.enum(["notebook", "knowledge"]).optional(),
        tag: z.string().optional(),
      },
    },
    safe(async ({ vault: v, area, tag }) => {
      const notes = (await call(
        "GET",
        `/api/v1/box/knowledge/notes?${q({ vault: v ?? ownVault(), area, tag })}`,
      )) as { path: string; title: string; tags: string[] }[];
      if (!notes.length) return text("No notes yet.");
      return text(
        notes
          .map((n) => `${n.path} – ${n.title}${n.tags.length ? ` [${n.tags.join(", ")}]` : ""}`)
          .join("\n"),
      );
    }),
  );

  server.registerTool(
    "knowledge_read",
    {
      description:
        "Read a note: its Markdown, the notes it links to and the ones linking to it. Keep the hash to change it later.",
      inputSchema: { vault, path: notePath },
    },
    safe(async ({ vault: v, path }) => {
      const n = (await call(
        "GET",
        `/api/v1/box/knowledge/note?${q({ vault: v ?? ownVault(), path })}`,
      )) as NoteView;
      const links = n.links.map(
        (l) => `[[${l.target}]]${l.path ? ` → ${l.path}` : " (no such note)"}`,
      );
      return text(
        [
          `${n.vault}:${n.path} (hash ${n.hash}, last changed by ${n.updatedBy} ${n.updatedAt})`,
          "",
          n.content,
          "",
          links.length ? `Links: ${links.join(", ")}` : "Links: none",
          n.backlinks.length
            ? `Linked from: ${n.backlinks.map((b) => `${b.path} (${b.title})`).join(", ")}`
            : "Linked from: nothing",
        ].join("\n"),
      );
    }),
  );

  server.registerTool(
    "notebook_write",
    {
      description:
        "Write a note in a vault's notebook/ (your scratch pad: findings, plans, open questions). Creates or replaces it; pass the hash from knowledge_read to not overwrite someone else's change. Markdown with [[links]] and #tags; no credentials.",
      inputSchema: {
        vault,
        path: z.string().describe("notebook/<name>.md"),
        content: z.string().max(200_000),
        base: z.string().optional().describe("hash of the version you read; omit for a new note"),
      },
    },
    safe(async ({ vault: v, path, content, base }) => {
      await call("PUT", "/api/v1/box/knowledge/note", {
        vault: v ?? ownVault(),
        path,
        content,
        ...(base ? { base } : {}),
        session: process.env.AGENTBOX_SESSION ?? null,
      });
      return text(`Saved ${path}.`);
    }),
  );

  server.registerTool(
    "knowledge_propose",
    {
      description:
        "Propose a change to a vault's knowledge/ (what holds: decisions and why, how to build and run, pitfalls, conventions). A person approves it, so give a short reason. content null deletes the note. Pass the hash from knowledge_read when you change an existing note. You learn the decision with knowledge_proposals.",
      inputSchema: {
        vault,
        path: z.string().describe("knowledge/<folder>/<name>.md"),
        content: z.string().max(200_000).nullable(),
        reason: z.string().max(2000).describe("Why: what you found out, and where"),
        base: z.string().optional(),
      },
    },
    safe(async ({ vault: v, path, content, reason, base }) => {
      const p = (await call("POST", "/api/v1/box/knowledge/proposals", {
        vault: v ?? ownVault(),
        path,
        content,
        reason,
        ...(base ? { base } : {}),
        session: process.env.AGENTBOX_SESSION ?? null,
      })) as { id: number; state: string };
      return text(
        p.state === "applied"
          ? `Applied right away (this vault takes proposals without asking). Proposal ${p.id}.`
          : `Proposal ${p.id} is waiting for a person. Keep working; check knowledge_proposals later.`,
      );
    }),
  );

  server.registerTool(
    "knowledge_proposals",
    {
      description:
        "This project's knowledge proposals and their state: open, applied, rejected, conflict.",
      inputSchema: { state: z.enum(["open", "applied", "rejected", "conflict"]).optional() },
    },
    safe(async ({ state }) => {
      const ps = (await call("GET", `/api/v1/box/knowledge/proposals?${q({ state })}`)) as {
        id: number;
        vault: string;
        path: string;
        state: string;
        decidedBy: { name: string } | null;
        createdAt: string;
      }[];
      if (!ps.length) return text("No proposals.");
      return text(
        ps
          .map(
            (p) =>
              `#${p.id} ${p.vault}:${p.path} – ${p.state}${p.decidedBy ? ` (${p.decidedBy.name})` : ""}`,
          )
          .join("\n"),
      );
    }),
  );

  server.registerTool(
    "notebook_delete",
    {
      description: "Delete a note in a vault's notebook/ (it stays in the vault's history).",
      inputSchema: { vault, path: z.string().describe("notebook/<name>.md") },
    },
    safe(async ({ vault: v, path }) => {
      await call("DELETE", `/api/v1/box/knowledge/note?${q({ vault: v ?? ownVault(), path })}`);
      return text(`Deleted ${path}.`);
    }),
  );
}
