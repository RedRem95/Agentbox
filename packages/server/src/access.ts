import type { TokenRight } from "@agentbox/shared";
import type { Context } from "hono";
import type { Env } from "./http.ts";
import { forbidden, hasRight, reachesProject, type TokenAccess } from "./tokens.ts";

/**
 * Who is calling, for the checks below. Users (web UI, CLI sign-in) may do everything; API tokens
 * only what they were created with; a box only its own `/api/v1/box/*`.
 */
export type Access =
  | { kind: "user" }
  | { kind: "anonymous" }
  | { kind: "box"; project: string }
  | { kind: "token"; token: TokenAccess };

/** What a token needs for a request: a right, or "user" for things tokens never do. */
export type Need = TokenRight | "answer" | "user" | "nothing";

export const MCP_PATH = "/api/v1/mcp";

const USER_ONLY = [
  /^\/api\/v1\/tokens(\/|$)/,
  /^\/api\/v1\/auth\/passkeys(\/|$)/,
  /^\/api\/v1\/webhooks(\/|$)/,
  /^\/api\/v1\/github\/(app|token)(\/|$)/,
  // tokens for other forges
  /^\/api\/v1\/forges(\/|$)/,
  // the embedding API's key
  /^\/api\/v1\/settings\/embeddings(\/|$)/,
  /^\/api\/v1\/settings\/rustdesk\/address-book$/,
  /^\/api\/v1\/push(\/|$)/,
  /^\/api\/v1\/whats-new(\/|$)/,
  // a runner gets Docker access to its machine for this server
  /^\/api\/v1\/runners(\/|$)/,
  /^\/api\/v1\/projects\/[^/]+\/tokens(\/|$)/,
  // a shell in the box and the desktop can do anything there
  /^\/api\/v1\/projects\/[^/]+\/terminal$/,
  /^\/api\/v1\/projects\/[^/]+\/desktop\/(vnc|password)$/,
];

const BY_RIGHT: [RegExp, TokenRight | "answer"][] = [
  [/^\/api\/v1\/projects\/[^/]+\/box\/(start|stop|recreate)$/, "boxes"],
  [/^\/api\/v1\/projects\/[^/]+\/(move|snapshots(\/\d+\/restore)?)$/, "boxes"],
  [/^\/api\/v1\/projects\/[^/]+\/tasks$/, "tasks"],
  [/^\/api\/v1\/tasks\/[^/]+\/(cancel|follow-up|worktrees)$/, "tasks"],
  [/^\/api\/v1\/projects\/[^/]+\/task-groups$/, "tasks"],
  [/^\/api\/v1\/task-groups\/[^/]+\/pick$/, "tasks"],
  [/^\/api\/v1\/projects\/[^/]+\/sessions$/, "sessions"],
  [/^\/api\/v1\/projects\/[^/]+\/changes\/comments$/, "sessions"],
  [/^\/api\/v1\/sessions\/[^/]+(\/(prompt|cancel|stop|mode|model))?$/, "sessions"],
  [/^\/api\/v1\/questions\/[^/]+\/answer$/, "answer"],
];

export function need(method: string, path: string): Need {
  // the MCP endpoint itself: every tool call goes through the REST API and is checked there
  if (path === MCP_PATH) return "nothing";
  if (USER_ONLY.some((r) => r.test(path))) return "user";
  if (method === "GET" || method === "HEAD") return "read";
  for (const [re, right] of BY_RIGHT) if (re.test(path)) return right;
  return "manage";
}

/** Global endpoints a token limited to some projects may still call (lists are filtered). */
const GLOBAL_FOR_LIMITED = [
  /^\/api\/v1\/(projects|sessions|questions|tasks|task-groups|agents|meta|stream|mcp|templates|search)$/,
  /^\/api\/v1\/knowledge\/(vaults|search|proposals)$/,
  /^\/api\/v1\/auth\/state$/,
];

/** The project a path is about, if it names one; lookups resolve sessions, questions, tasks. */
export interface Lookups {
  session(id: string): string | null;
  question(id: number): string | null;
  task(id: string): string | null;
  taskGroup(id: string): string | null;
  /** A vault's project; undefined for a global vault (not one project's). */
  vault(id: string): string | null | undefined;
  proposal(id: number): string | null | undefined;
}

export function projectOfPath(path: string, l: Lookups): string | null | undefined {
  let m =
    path.match(/^\/api\/v1\/projects\/([^/]+)\//) ?? path.match(/^\/api\/v1\/projects\/([^/]+)$/);
  if (m?.[1]) return m[1];
  m = path.match(/^\/api\/v1\/sessions\/([^/]+)/);
  if (m?.[1]) return l.session(m[1]);
  m = path.match(/^\/api\/v1\/questions\/(\d+)/);
  if (m?.[1]) return l.question(Number(m[1]));
  m = path.match(/^\/api\/v1\/tasks\/([^/]+)/);
  if (m?.[1]) return l.task(m[1]);
  m = path.match(/^\/api\/v1\/task-groups\/([^/]+)/);
  if (m?.[1]) return l.taskGroup(m[1]);
  m = path.match(/^\/api\/v1\/knowledge\/vaults\/([^/]+)/);
  if (m?.[1]) return l.vault(m[1]);
  m = path.match(/^\/api\/v1\/knowledge\/proposals\/(\d+)/);
  if (m?.[1]) return l.proposal(Number(m[1]));
  return undefined;
}

/**
 * Checks a token against a request. Returns an error message, or null when allowed.
 * Requests that name a project in their body check it in the route with `checkProject`.
 */
export function checkToken(
  t: TokenAccess,
  method: string,
  path: string,
  l: Lookups,
): string | null {
  const n = need(method, path);
  if (n === "user") return "Only a signed-in user can do this, not an API token";
  if (n === "nothing") return null;
  if (n === "answer") {
    if (t.answers === "none") return `The token ${t.name} may not answer questions`;
  } else if (!hasRight(t, n)) {
    return `The token ${t.name} lacks the right "${n}"`;
  }
  if (t.projects === null) return null;
  const project = projectOfPath(path, l);
  if (project === undefined) {
    // Only reading lists (filtered to its projects) and the MCP endpoint; nothing global changes.
    const reading = method === "GET" || method === "HEAD" || path === MCP_PATH;
    return reading && GLOBAL_FOR_LIMITED.some((r) => r.test(path))
      ? null
      : `The token ${t.name} is limited to some projects`;
  }
  // unknown session/question/task: let the route answer 404
  if (project === null) return null;
  return reachesProject(t, project) ? null : `The token ${t.name} has no access to ${project}`;
}

/** Whether the caller may see a project (filters lists). */
export function sees(c: Context<Env>, project: string): boolean {
  const a = c.get("access");
  if (a.kind === "token") return reachesProject(a.token, project);
  if (a.kind === "box") return a.project === project;
  return a.kind === "user";
}

/** For routes that take the project from the body. */
export function checkProject(c: Context<Env>, project: string): void {
  if (!sees(c, project)) throw forbidden(`No access to ${project}`);
}
