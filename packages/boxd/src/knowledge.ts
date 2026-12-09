import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BoxConfig } from "@agentbox/shared";

/**
 * A read-only copy of the knowledge vaults the agents may read, in ~/knowledge/<id>, for grep and
 * reading many notes at once (docs/CONCEPTS.md › Knowledge). Pulled from the server's git endpoint
 * with the box token whenever a vault's commit changes; local edits are thrown away.
 */

type Log = (msg: string) => void;

async function git(args: string[], cwd: string, token: string): Promise<string | null> {
  const p = Bun.spawn(["git", "-c", `http.extraHeader=Authorization: Bearer ${token}`, ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
  return code === 0 ? null : err.trim() || `git ${args[0]} failed`;
}

export async function syncKnowledge(
  home: string,
  vaults: NonNullable<BoxConfig["knowledge"]>,
  server: string,
  token: string,
  log: Log,
): Promise<void> {
  const root = join(home, "knowledge");
  mkdirSync(root, { recursive: true });
  const want = new Set(vaults.map((v) => v.id));
  for (const d of readdirSync(root)) {
    if (!want.has(d)) rmSync(join(root, d), { recursive: true, force: true });
  }
  if (!existsSync(join(root, "README.md"))) {
    writeFileSync(
      join(root, "README.md"),
      "# Knowledge (read-only copy)\n\nThe knowledge vaults this box's agents may read, kept up to date by agentbox. Changes here are thrown away: write with the knowledge tools of the agentbox MCP server.\n",
    );
  }
  for (const v of vaults) {
    const dir = join(root, v.id);
    const marker = join(dir, ".git", "agentbox-head");
    if (existsSync(marker) && readFileSync(marker, "utf8").trim() === v.head) continue;
    const url = `${server.replace(/\/+$/, "")}/git/knowledge/${v.id}.git`;
    let err: string | null;
    if (!existsSync(join(dir, ".git"))) {
      rmSync(dir, { recursive: true, force: true });
      err = await git(["clone", "-q", url, dir], root, token);
    } else {
      err =
        (await git(["fetch", "-q", "origin"], dir, token)) ??
        (await git(["reset", "-q", "--hard", "FETCH_HEAD"], dir, token)) ??
        (await git(["clean", "-qfd"], dir, token));
    }
    if (err) {
      log(`knowledge ${v.id}: ${err}`);
      continue;
    }
    writeFileSync(marker, `${v.head}\n`);
  }
}
