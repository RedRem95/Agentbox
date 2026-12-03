import { VERSION } from "@agentbox/shared/version";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

/**
 * The MCP server for external agents (`/api/v1/mcp`, Streamable HTTP, stateless). Every tool calls
 * the REST API in-process with the caller's credentials, so a token can do exactly what it can do
 * over REST, and every action is recorded with via "mcp".
 */

type Text = {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  isError?: boolean;
};
const out = (v: unknown): Text => ({
  content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }],
});
const fail = (msg: string): Text => ({ content: [{ type: "text", text: msg }], isError: true });

export type ApiCall = (method: string, path: string, body?: unknown) => Promise<unknown>;
/** The same, for binary answers (screenshots). */
export type ApiBytes = (path: string) => Promise<Uint8Array>;

/** Extra tools from other parts of the server (tasks, ports). */
export type ToolSet = (server: McpServer, api: ApiCall, guard: typeof safe) => void;

const enc = encodeURIComponent;

function safe<A>(fn: (a: A) => Promise<Text>) {
  return async (a: A): Promise<Text> => {
    try {
      return await fn(a);
    } catch (e) {
      return fail((e as Error).message);
    }
  };
}

interface Q {
  id: number;
  project: string;
  sessionName: string | null;
  text: string;
  options: { id: string; label: string }[];
  allowText: boolean;
  needsHuman: boolean;
}

function coreTools(server: McpServer, api: ApiCall, bytes: ApiBytes): void {
  server.registerTool(
    "list_projects",
    {
      description: "Projects this token can see, with the state of their box.",
      inputSchema: {},
    },
    safe(async () => {
      const ps = (await api("GET", "/api/v1/projects")) as {
        id: string;
        name: string;
        status: string;
        description: string;
        repos: { name: string; url: string }[];
      }[];
      return out(
        ps.map((p) => ({
          id: p.id,
          name: p.name,
          status: p.status,
          description: p.description,
          repos: p.repos.map((r) => r.name),
        })),
      );
    }),
  );

  server.registerTool(
    "project_status",
    {
      description: "State of a project's box and its helper containers.",
      inputSchema: { project: z.string() },
    },
    safe(async ({ project }) => out(await api("GET", `/api/v1/projects/${enc(project)}/box`))),
  );

  for (const action of ["start", "stop"] as const) {
    server.registerTool(
      `${action}_box`,
      {
        description:
          action === "start"
            ? "Start a project's box and its helpers."
            : "Stop a project's box and its helpers. Data stays.",
        inputSchema: { project: z.string() },
      },
      safe(async ({ project }) =>
        out(await api("POST", `/api/v1/projects/${enc(project)}/box/${action}`)),
      ),
    );
  }

  server.registerTool(
    "list_ports",
    {
      description:
        "A project's app ports (published on the host, the same number inside the box) and what listens in its box: which agent session started it, whether it answers HTTP.",
      inputSchema: { project: z.string() },
    },
    safe(async ({ project }) => out(await api("GET", `/api/v1/projects/${enc(project)}/ports`))),
  );

  server.registerTool(
    "screenshot_port",
    {
      description:
        "A screenshot of http://localhost:<port>/ inside a project's box, as a desktop or phone browser would show it. No interaction, no login.",
      inputSchema: {
        project: z.string(),
        port: z.number().int().min(1).max(65535),
        device: z.enum(["desktop", "phone"]).optional(),
      },
    },
    safe(async ({ project, port, device }) => {
      const png = await bytes(
        `/api/v1/projects/${enc(project)}/ports/${port}/screenshot?device=${device ?? "desktop"}`,
      );
      return {
        content: [
          { type: "image", data: Buffer.from(png).toString("base64"), mimeType: "image/png" },
        ],
      };
    }),
  );

  server.registerTool(
    "list_sessions",
    {
      description: "Agent sessions, most recent first: state, last message, open questions.",
      inputSchema: { project: z.string().optional() },
    },
    safe(async ({ project }) => {
      const list = (await api(
        "GET",
        `/api/v1/sessions${project ? `?project=${enc(project)}` : ""}`,
      )) as Record<string, unknown>[];
      return out(
        list.map((x) => ({
          id: x.id,
          project: x.project,
          name: x.name,
          agent: x.agent,
          state: x.state,
          openQuestions: x.openQuestions,
          lastText: x.lastText,
          lastActivityAt: x.lastActivityAt,
        })),
      );
    }),
  );

  server.registerTool(
    "read_session",
    {
      description:
        "What happened in a session: messages, tool calls, plans, questions. Pass `after` (the last event ID you saw) to get only what is new.",
      inputSchema: {
        session: z.string(),
        after: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
    },
    safe(async ({ session, after, limit }) =>
      out(
        await api(
          "GET",
          `/api/v1/sessions/${enc(session)}/events?after=${after ?? 0}&limit=${limit ?? 100}`,
        ),
      ),
    ),
  );

  server.registerTool(
    "send_message",
    {
      description:
        "Send a message to an agent session. It waits in a queue while the agent is working.",
      inputSchema: { session: z.string(), text: z.string().min(1) },
    },
    safe(async ({ session, text }) => {
      const s = (await api("POST", `/api/v1/sessions/${enc(session)}/prompt`, { text })) as {
        name: string;
        queued: number;
      };
      return out(`${s.name}: ${s.queued ? "queued" : "sent"}`);
    }),
  );

  server.registerTool(
    "list_questions",
    {
      description:
        "Open questions from agents. Questions marked needsHuman can only be answered by a person.",
      inputSchema: { project: z.string().optional() },
    },
    safe(async ({ project }) => {
      const list = (await api(
        "GET",
        `/api/v1/questions?state=open${project ? `&project=${enc(project)}` : ""}`,
      )) as Q[];
      return out(
        list.map((q) => ({
          id: q.id,
          project: q.project,
          session: q.sessionName,
          text: q.text,
          options: q.options.map((o) => o.label),
          freeText: q.allowText,
          needsHuman: q.needsHuman,
        })),
      );
    }),
  );

  server.registerTool(
    "answer_question",
    {
      description:
        "Answer an open question: pick one of its options (by label) or write an answer. What a token may answer is fixed by the token and the project.",
      inputSchema: {
        question: z.number().int(),
        option: z.string().optional(),
        text: z.string().optional(),
      },
    },
    safe(async ({ question, option, text }) => {
      const open = (await api("GET", "/api/v1/questions?state=open")) as Q[];
      const q = open.find((x) => x.id === question);
      if (!q) return fail(`No open question #${question}`);
      let body: { option?: string; text?: string };
      if (option !== undefined) {
        const o = q.options.find(
          (x) => x.label.toLowerCase() === option.toLowerCase() || x.id === option,
        );
        if (!o)
          return fail(
            `No option "${option}". Options: ${q.options.map((x) => x.label).join(", ")}`,
          );
        body = { option: o.id };
      } else {
        body = { text: text ?? "" };
      }
      await api("POST", `/api/v1/questions/${question}/answer`, body);
      return out(`#${question} answered`);
    }),
  );
}

/** Handles one MCP request (stateless: a fresh server per request). */
export async function handleMcp(
  req: Request,
  api: ApiCall,
  bytes: ApiBytes,
  extra: ToolSet[] = [],
): Promise<Response> {
  const server = new McpServer(
    { name: "agentbox", version: VERSION },
    {
      instructions:
        "agentbox runs coding agents in boxes, one per project. List projects, start boxes, follow sessions, send messages, answer questions and create tasks. A token can only do what it was created for; answers are recorded with its name.",
    },
  );
  coreTools(server, api, bytes);
  for (const add of extra) add(server, api, safe);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    void server.close();
  }
}
