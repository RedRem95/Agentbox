import {
  MATCH_END,
  MATCH_START,
  type SearchKind,
  type SearchResult,
  type SearchResults,
} from "@agentbox/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "./db/index.ts";
import type { ToolSet } from "./mcp-server.ts";

/**
 * Search (Ctrl+K, `GET /api/v1/search`): names and titles of projects, sessions and tasks, and the
 * text of chat messages through the FTS5 index `search_messages` (trigram tokens, so any three
 * characters match, in any language). The caller filters by what it may see.
 */

const ALL: SearchKind[] = ["project", "session", "task", "message"];

/** A query for FTS5: the words as one phrase each, so operators in the input mean nothing. */
function ftsQuery(q: string): string | null {
  const words = q
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => [...w].length >= 3);
  if (!words.length) return null;
  return words.map((w) => `"${w.replace(/"/g, '""')}"`).join(" ");
}

const like = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** The text around the first match, marked. */
function around(text: string, q: string, width = 80): string | null {
  const i = text.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return null;
  const from = Math.max(0, i - width / 2);
  const to = Math.min(text.length, i + q.length + width / 2);
  return `${from > 0 ? "…" : ""}${text.slice(from, i)}${MATCH_START}${text.slice(i, i + q.length)}${MATCH_END}${text.slice(i + q.length, to)}${to < text.length ? "…" : ""}`.replace(
    /\s+/g,
    " ",
  );
}

interface Row {
  kind: SearchKind;
  id: string;
  project: string;
  projectName: string;
  title: string | null;
  text: string | null;
  session: string | null;
  at: string | null;
}

export class Search {
  constructor(private db: Db) {}

  search(
    q: string,
    opts: { kinds?: SearchKind[]; limit?: number; sees: (project: string) => boolean },
  ): SearchResults {
    const query = q.trim().slice(0, 200);
    const kinds = new Set(opts.kinds?.length ? opts.kinds : ALL);
    const limit = Math.min(Math.max(opts.limit ?? 30, 1), 100);
    if (!query) return { query, results: [] };
    const pattern = like(query);
    const rows: Row[] = [];
    const run = (s: ReturnType<typeof sql>) => this.db.all<Row>(s);

    if (kinds.has("project")) {
      rows.push(
        ...run(sql`
          SELECT 'project' AS kind, id, id AS project, name AS projectName, name AS title,
                 description AS text, NULL AS session, created_at AS at
          FROM projects
          WHERE name LIKE ${pattern} ESCAPE '\\' OR id LIKE ${pattern} ESCAPE '\\'
             OR description LIKE ${pattern} ESCAPE '\\'
          ORDER BY lower(name) LIMIT ${limit}`),
      );
    }
    if (kinds.has("session")) {
      rows.push(
        ...run(sql`
          SELECT 'session' AS kind, s.id, s.project_id AS project, p.name AS projectName,
                 coalesce(s.title, s.name) AS title, s.name AS text, s.id AS session,
                 s.last_activity_at AS at
          FROM agent_sessions s JOIN projects p ON p.id = s.project_id
          WHERE s.name LIKE ${pattern} ESCAPE '\\' OR s.title LIKE ${pattern} ESCAPE '\\'
          ORDER BY s.last_activity_at DESC LIMIT ${limit}`),
      );
    }
    if (kinds.has("task")) {
      rows.push(
        ...run(sql`
          SELECT 'task' AS kind, t.id, t.project_id AS project, p.name AS projectName,
                 t.title, t.prompt AS text, t.session_id AS session, t.created_at AS at
          FROM tasks t JOIN projects p ON p.id = t.project_id
          WHERE t.id LIKE ${pattern} ESCAPE '\\' OR t.title LIKE ${pattern} ESCAPE '\\'
             OR t.prompt LIKE ${pattern} ESCAPE '\\'
          ORDER BY t.created_at DESC LIMIT ${limit}`),
      );
    }
    const fts = kinds.has("message") ? ftsQuery(query) : null;
    if (fts) {
      rows.push(
        ...run(sql`
          SELECT 'message' AS kind, CAST(e.id AS TEXT) AS id, s.project_id AS project,
                 p.name AS projectName, coalesce(s.title, s.name) AS title,
                 snippet(search_messages, 0, ${MATCH_START}, ${MATCH_END}, '…', 64) AS text,
                 s.id AS session, e.at AS at
          FROM search_messages m
          JOIN session_events e ON e.id = m.rowid
          JOIN agent_sessions s ON s.id = e.session_id
          JOIN projects p ON p.id = s.project_id
          WHERE search_messages MATCH ${fts}
          ORDER BY e.id DESC LIMIT ${limit * 3}`),
      );
    }

    const results: SearchResult[] = [];
    for (const r of rows) {
      if (!opts.sees(r.project)) continue;
      results.push({
        kind: r.kind,
        id: r.id,
        project: r.project,
        projectName: r.projectName,
        title: r.title ?? r.id,
        snippet:
          r.kind === "message"
            ? (r.text ?? "").replace(/\s+/g, " ")
            : r.text
              ? around(r.text, query)
              : null,
        session: r.session,
        at: r.at,
      });
    }
    // per kind up to the limit, messages last
    const out: SearchResult[] = [];
    for (const k of ALL) out.push(...results.filter((r) => r.kind === k).slice(0, limit));
    return { query, results: out };
  }
}

/** MCP: the same search for external agents. */
export const searchTools: ToolSet = (server, api, safe) => {
  server.registerTool(
    "search",
    {
      description:
        "Search projects, sessions, tasks and the chat history of all sessions this token can see. Messages match from three characters on.",
      inputSchema: {
        query: z.string().min(1),
        kinds: z.array(z.enum(["project", "session", "task", "message"])).optional(),
      },
    },
    safe(async ({ query, kinds }) => {
      const qs = new URLSearchParams({
        q: query,
        ...(kinds?.length ? { kinds: kinds.join(",") } : {}),
      });
      const res = (await api("GET", `/api/v1/search?${qs}`)) as SearchResults;
      const plain = res.results.map((r) => ({
        ...r,
        snippet: r.snippet?.replaceAll(MATCH_START, "**").replaceAll(MATCH_END, "**") ?? null,
      }));
      return { content: [{ type: "text" as const, text: JSON.stringify(plain, null, 2) }] };
    }),
  );
};
