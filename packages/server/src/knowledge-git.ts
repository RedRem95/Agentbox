import type { Actor } from "@agentbox/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import type { Env } from "./http.ts";
import type { Knowledge } from "./knowledge.ts";
import { hasRight, reachesProject, type TokenAccess } from "./tokens.ts";

/**
 * Git over HTTP for the knowledge vaults (docs/CONCEPTS.md › Knowledge): Obsidian (with its git
 * plugin) or any git client clones `/git/knowledge/<vault>.git` with an API token as password.
 * Reading needs the token's "read" right, pushing "manage"; tokens limited to projects only
 * reach their projects' vaults. A box's own token may fetch the vaults its agents may read.
 * `git http-backend` does the protocol; after a push the vault's index is rebuilt.
 */

export interface GitAuth {
  token: (secret: string) => TokenAccess | null;
  box: (secret: string) => string | null;
}

const unauthorized = () =>
  new Response("Use an agentbox API token as the password\n", {
    status: 401,
    headers: { "www-authenticate": 'Basic realm="agentbox knowledge"' },
  });

export function knowledgeGit(app: OpenAPIHono<Env>, k: Knowledge, db: Db, auth: GitAuth): void {
  app.all("/git/knowledge/:rest{.+}", async (c) => {
    const rest = c.req.param("rest");
    const m = /^([a-z0-9][a-z0-9-]{0,80})\.git(\/.*)?$/.exec(rest);
    if (!m) return c.text("Not a vault\n", 404);
    const vault = m[1] as string;
    const sub = m[2] ?? "/";
    let project: string | null;
    try {
      k.vault(vault);
      project = k.projectOf(vault);
    } catch {
      return c.text("No such vault\n", 404);
    }
    const push = sub.endsWith("/git-receive-pack") || c.req.query("service") === "git-receive-pack";

    // Basic auth: any user name, a token as password
    const header = c.req.header("authorization") ?? "";
    const basic = /^Basic\s+(.+)$/i.exec(header);
    let secret = "";
    if (basic?.[1]) {
      const decoded = Buffer.from(basic[1], "base64").toString("utf8");
      secret = decoded.slice(decoded.indexOf(":") + 1);
    } else if (/^Bearer\s+/i.test(header)) secret = header.replace(/^Bearer\s+/i, "");
    if (!secret) return unauthorized();
    let actor: Actor;
    const token = auth.token(secret);
    if (token) {
      if (!hasRight(token, push ? "manage" : "read")) {
        return c.text(`The token ${token.name} may not ${push ? "push" : "read"}\n`, 403);
      }
      if (token.projects !== null && (project === null || !reachesProject(token, project))) {
        return c.text(`The token ${token.name} has no access to this vault\n`, 403);
      }
      actor = { kind: "token", name: token.name, via: "api" };
    } else {
      const boxProject = auth.box(secret);
      if (!boxProject) return unauthorized();
      if (push || k.level(vault, boxProject, null) === "none") {
        return c.text("This box may not do that\n", 403);
      }
      actor = { kind: "token", name: `box:${boxProject}`, via: "api" };
    }

    const body = ["GET", "HEAD"].includes(c.req.method)
      ? new Uint8Array()
      : new Uint8Array(await c.req.arrayBuffer());
    const proc = Bun.spawn(["git", "http-backend"], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: k.dir(""),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_PROJECT_ROOT: k.dir(""),
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: `/${vault}${sub}`,
        QUERY_STRING: new URL(c.req.url).search.slice(1),
        REQUEST_METHOD: c.req.method,
        CONTENT_TYPE: c.req.header("content-type") ?? "",
        CONTENT_LENGTH: String(body.byteLength),
        HTTP_CONTENT_ENCODING: c.req.header("content-encoding") ?? "",
        GIT_PROTOCOL: c.req.header("git-protocol") ?? "",
        REMOTE_USER: actor.name,
        REMOTE_ADDR: "127.0.0.1",
        // the pushed commits keep their authors; agentbox commits as itself afterwards
        GIT_COMMITTER_NAME: actor.name,
        GIT_COMMITTER_EMAIL: "git@agentbox",
      },
      stdin: body,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0 && out.byteLength === 0) {
      console.error(`agentbox: git http-backend for ${vault}: ${err.trim()}`);
      return c.text("git failed\n", 500);
    }
    // CGI: headers, an empty line, the body
    const bytes = new Uint8Array(out);
    let split = -1;
    for (let i = 0; i < bytes.length - 3; i++) {
      if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) {
        split = i;
        break;
      }
    }
    const headText = new TextDecoder().decode(bytes.subarray(0, Math.max(split, 0)));
    const headers = new Headers();
    let status = 200;
    for (const line of headText.split("\r\n")) {
      const i = line.indexOf(":");
      if (i < 0) continue;
      const name = line.slice(0, i).trim();
      const value = line.slice(i + 1).trim();
      if (name.toLowerCase() === "status") status = Number(value.split(" ")[0]) || 200;
      else headers.append(name, value);
    }
    if (push && c.req.method === "POST" && status === 200) {
      k.reindex(vault);
      record(db, actor, "knowledge.push", project, { vault });
    }
    return new Response(bytes.subarray(split < 0 ? 0 : split + 4), { status, headers });
  });
}
