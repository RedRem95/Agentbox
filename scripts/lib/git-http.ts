/**
 * A tiny smart-HTTP git server (git http-backend behind Bun.serve) for demo data and tests, so
 * the quickstart reads repositories exactly as it would from GitHub.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export type RepoFiles = Record<string, string>;

function git(args: string[], cwd: string, date = "2026-01-01T12:00:00Z") {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "agentbox demo",
      GIT_AUTHOR_EMAIL: "demo@example.com",
      GIT_COMMITTER_NAME: "agentbox demo",
      GIT_COMMITTER_EMAIL: "demo@example.com",
      // fixed dates: the same demo data gives the same commit IDs on every run
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    },
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
}

/** Serves `{ "your-org/name": { path: content } }` at http://127.0.0.1:<port>/your-org/name.git */
export function serveRepos(repos: Record<string, RepoFiles & { ".branch"?: string }>) {
  const root = mkdtempSync(join(tmpdir(), "agentbox-git-"));
  for (const [full, files] of Object.entries(repos)) {
    const work = join(root, "work", full);
    for (const [path, content] of Object.entries(files)) {
      if (path === ".branch") continue;
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), content);
    }
    git(["init", "-q", "-b", files[".branch"] ?? "main"], work);
    git(["add", "-A"], work);
    git(["commit", "-q", "-m", "Initial commit"], work);
    git(["clone", "-q", "--bare", work, join(root, "srv", `${full}.git`)], root);
    git(["remote", "add", "origin", join(root, "srv", `${full}.git`)], work);
  }

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.body ? new Uint8Array(await req.arrayBuffer()) : undefined;
      const proc = Bun.spawn(["git", "http-backend"], {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          GIT_PROJECT_ROOT: join(root, "srv"),
          GIT_HTTP_EXPORT_ALL: "1",
          REQUEST_METHOD: req.method,
          PATH_INFO: decodeURIComponent(url.pathname),
          QUERY_STRING: url.search.slice(1),
          CONTENT_TYPE: req.headers.get("content-type") ?? "",
          CONTENT_LENGTH: body ? String(body.length) : "",
          HTTP_CONTENT_ENCODING: req.headers.get("content-encoding") ?? "",
          GIT_PROTOCOL: req.headers.get("git-protocol") ?? "",
          REMOTE_ADDR: "127.0.0.1",
        },
        stdin: body ?? "ignore",
        stdout: "pipe",
        stderr: "ignore",
      });
      const out = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
      await proc.exited;
      let split = -1;
      for (let i = 0; i < out.length - 3; i++) {
        if (out[i] === 13 && out[i + 1] === 10 && out[i + 2] === 13 && out[i + 3] === 10) {
          split = i;
          break;
        }
      }
      const head = new TextDecoder().decode(out.slice(0, split));
      const headers = new Headers();
      let status = 200;
      for (const line of head.split("\r\n")) {
        const i = line.indexOf(":");
        const k = line.slice(0, i).trim();
        const v = line.slice(i + 1).trim();
        if (k.toLowerCase() === "status") status = Number.parseInt(v, 10);
        else if (k) headers.append(k, v);
      }
      return new Response(out.slice(split + 4), { status, headers });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/`,
    /** A second commit (fixed date as well), pushed to the served repository. */
    update(full: string, files: RepoFiles) {
      const work = join(root, "work", full);
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(work, path)), { recursive: true });
        writeFileSync(join(work, path), content);
      }
      git(["add", "-A"], work, "2026-01-02T09:00:00Z");
      git(["commit", "-q", "-m", "Update"], work, "2026-01-02T09:00:00Z");
      git(["push", "-q", "origin", "HEAD"], work);
    },
    stop() {
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    },
  };
}
