import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createApp } from "../src/app.ts";
import { Auth } from "../src/auth.ts";
import { openDb } from "../src/db/index.ts";

export const PASSWORD = "correct-horse-battery";

/** A server on an in-memory database with an admin "admin" and git rewrites to local repos. */
export async function makeApp(opts: { admin?: boolean; reposDir?: string } = {}) {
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
  const app = createApp({ db, auth, git });
  return { app, db, auth };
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
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
