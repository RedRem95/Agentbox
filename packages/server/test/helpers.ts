import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type DockerApi, FakeDocker } from "@agentbox/runner";
import { createApp } from "../src/app.ts";
import { Auth } from "../src/auth.ts";
import type { CodeOptions } from "../src/code-proxy.ts";
import { openDb } from "../src/db/index.ts";
import type { UpdateSource } from "../src/updates.ts";

export const PASSWORD = "correct-horse-battery";

/** A server on an in-memory database with an admin "admin" and git rewrites to local repos. */
export async function makeApp(
  opts: {
    admin?: boolean;
    reposDir?: string;
    docker?: DockerApi | null;
    kvm?: boolean;
    updates?: { source?: UpdateSource; lockedOff?: boolean };
    code?: CodeOptions | null;
  } = {},
) {
  const db = openDb(":memory:");
  const auth = new Auth(db);
  await auth.bootstrap(
    opts.admin === false ? undefined : { username: "admin", password: PASSWORD },
  );
  const git = opts.reposDir
    ? {
        allowProtocols: ["file"],
        insteadOf: [["https://git.example/", `file://${opts.reposDir}/`]] as [string, string][],
      }
    : {};
  const docker = opts.docker === undefined ? new FakeDocker() : opts.docker;
  const app = createApp({
    db,
    auth,
    git,
    host: { kvm: opts.kvm ?? false, gpu: false },
    // Tests never ask GitHub.
    updates: opts.updates ?? { source: { name: "none", latest: async () => null } },
    code: opts.code ?? null,
    runner: {
      docker,
      image: "agentbox-box:test",
      serverUrl: "http://agentbox:8420",
      ssh: { bind: "127.0.0.1", from: 2222, to: 2224 },
      rustdesk: { bind: "127.0.0.1", from: 21200, to: 21202 },
      apps: { bind: "127.0.0.1", from: 8100, to: 8105 },
      kvmGid: 993,
      hostName: "test-host",
    },
  });
  return { app, db, auth, docker };
}

export async function login(app: Awaited<ReturnType<typeof makeApp>>["app"]) {
  const res = await app.request("/api/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: PASSWORD, client: "cli" }),
  });
  const { token } = (await res.json()) as { token: string };
  return {
    token,
    async call(method: string, path: string, body?: unknown) {
      const res = await app.request(path, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let data: unknown = text;
      try {
        data = JSON.parse(text);
      } catch {
        // YAML or empty body
      }
      // biome-ignore lint/suspicious/noExplicitAny: test convenience
      return { status: res.status, data: data as any, headers: res.headers };
    },
  };
}

/** Creates git repositories in a temp folder: `{ "x": { "file.txt": "..." } }`. */
export function makeRepos(repos: Record<string, Record<string, string>>) {
  const root = mkdtempSync(join(tmpdir(), "agentbox-test-repos-"));
  for (const [name, files] of Object.entries(repos)) {
    const work = join(root, `${name}-work`);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), content);
    }
    const run = (args: string[], cwd = work) => {
      const r = Bun.spawnSync(["git", ...args], {
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.com",
        },
      });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    };
    run(["init", "-q", "-b", files[".branch"] ?? "main"]);
    run(["add", "-A"]);
    run(["commit", "-q", "-m", "init"]);
    mkdirSync(join(root, "your-org"), { recursive: true });
    run(["clone", "-q", "--bare", work, join(root, "your-org", `${name}.git`)], root);
    run(["remote", "add", "origin", join(root, "your-org", `${name}.git`)]);
  }
  /** Commits changed files and pushes them (to the current branch, or another one). */
  const update = (name: string, files: Record<string, string>, branch?: string) => {
    const work = join(root, `${name}-work`);
    const git = (args: string[]) => {
      const r = Bun.spawnSync(["git", ...args], {
        cwd: work,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.com",
        },
      });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    };
    if (branch) git(["checkout", "-q", "-B", branch]);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), content);
    }
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "update"]);
    git(["push", "-q", "origin", "HEAD"]);
  };
  return { root, update, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
