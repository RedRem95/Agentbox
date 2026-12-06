import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { BoxConfig } from "@agentbox/shared";

/**
 * Git in the box: agentbox's GitHub access as a credential helper, the committer, and the
 * co-authors that a commit-msg hook adds to every commit.
 */

type GitConfig = BoxConfig["git"];

/** Hooks git knows; agentbox's hooks folder passes each on to the repository's own. */
export const HOOKS = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "post-rewrite",
  "push-to-checkout",
];

const MARK = "# agentbox";

/** Values from the box's environment, also when the caller dropped them (git, agents). */
export function boxEnv(name: string): string | undefined {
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

export const gitDir = (home: string) => join(home, ".config", "agentbox");

function git(args: string[], cwd?: string): { code: number; out: string } {
  const p = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString().trim() };
}

/** Writes the hooks folder: every hook runs `agentboxd git-hook <name>`. */
export function writeHooks(dir: string): void {
  mkdirSync(dir, { recursive: true });
  for (const name of HOOKS) {
    const f = join(dir, name);
    writeFileSync(f, `#!/bin/sh\n${MARK}\nexec agentboxd git-hook ${name} "$@"\n`);
    chmodSync(f, 0o755);
  }
}

/** Applies the git part of the configuration to the dev user's git. */
export function applyGit(home: string, cfg: GitConfig, log: (m: string) => void): void {
  const dir = gitDir(home);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "git.json"), `${JSON.stringify(cfg, null, 2)}\n`);
  const hooks = join(dir, "hooks");
  writeHooks(hooks);
  const set = (k: string, v: string) => git(["config", "--global", k, v]);
  const unset = (k: string) => git(["config", "--global", "--unset-all", k]);
  if (cfg.committer) {
    set("user.name", cfg.committer.name);
    set("user.email", cfg.committer.email);
  }
  // Co-authors: a global hooks folder (repositories with their own core.hooksPath keep theirs).
  const current = git(["config", "--global", "core.hooksPath"]).out;
  if (cfg.coAuthors.length) set("core.hooksPath", hooks);
  else if (current === hooks) unset("core.hooksPath");
  const helpers = git(["config", "--global", "--get-all", "credential.helper"]).out.split("\n");
  if (!helpers.some((h) => h.includes("agentboxd"))) {
    git(["config", "--global", "--add", "credential.helper", "!agentboxd git-credential"]);
  }
  set("credential.useHttpPath", "true");
  log(
    `git: ${cfg.committer ? `commits as ${cfg.committer.name}` : "committer unchanged"}, ${cfg.coAuthors.length} co-authors${[cfg.github?.host, ...(cfg.forges ?? [])].filter(Boolean).length ? `, ${[cfg.github?.host, ...(cfg.forges ?? [])].filter(Boolean).join(", ")} through agentbox` : ""}`,
  );
}

function readConfig(home: string): GitConfig | null {
  try {
    return JSON.parse(readFileSync(join(gitDir(home), "git.json"), "utf8")) as GitConfig;
  } catch {
    return null;
  }
}

async function ask(
  host: string,
  path: string,
): Promise<{ username: string; password: string } | null> {
  const url = boxEnv("AGENTBOX_SERVER_URL");
  const token = boxEnv("AGENTBOX_TOKEN");
  if (!url || !token) return null;
  try {
    const res = await fetch(
      `${url}/api/v1/box/git/credential?host=${encodeURIComponent(host)}&path=${encodeURIComponent(path)}`,
      { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) },
    );
    if (!res.ok) return null;
    return (await res.json()) as { username: string; password: string };
  } catch {
    return null;
  }
}

/** `agentboxd git-credential get`: git's credential helper protocol on stdin and stdout. */
export async function credentialHelper(op: string, home: string): Promise<void> {
  if (op !== "get") return;
  const input: Record<string, string> = {};
  for (const line of (await new Response(Bun.stdin.stream()).text()).split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) input[line.slice(0, i)] = line.slice(i + 1);
  }
  const cfg = readConfig(home);
  if (!input.host) return;
  // only hosts agentbox has access to: GitHub, and other forges with a token (git sends the port)
  const forge = cfg?.forges?.includes(input.host.split(":")[0] as string) ?? false;
  // a forge on the local network may be plain http
  if (input.protocol !== "https" && !(forge && input.protocol === "http")) return;
  if (cfg && input.host !== cfg.github?.host && !forge) return;
  const cred = await ask(input.host, (input.path ?? "").replace(/\.git$/, ""));
  if (!cred) return;
  process.stdout.write(`username=${cred.username}\npassword=${cred.password}\n`);
}

/**
 * gh in the box uses agentbox's GitHub access too: hosts.yml with a fresh token, unless the user
 * signed in with gh themselves (a hosts.yml agentbox didn't write is left alone).
 */
export async function refreshGh(home: string, cfg: GitConfig): Promise<void> {
  if (!cfg.github) return;
  const file = join(home, ".config", "gh", "hosts.yml");
  if (existsSync(file) && !readFileSync(file, "utf8").startsWith(MARK)) return;
  const cred = await ask(cfg.github.host, "");
  if (!cred) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${MARK}: written by agentboxd with a short-lived token; \`gh auth login\` replaces it\n${cfg.github.host}:\n    oauth_token: ${cred.password}\n    git_protocol: https\n    user: x-access-token\n`,
    { mode: 0o600 },
  );
  chmodSync(file, 0o600);
}

/**
 * Where a repository's own hooks are: its core.hooksPath (e.g. husky; a task worktree points
 * its own at agentbox's folder), or .git/hooks.
 */
function ownHooks(home: string): string | null {
  const local = git(["config", "--local", "core.hooksPath"]).out;
  if (local && local !== join(gitDir(home), "hooks")) {
    return isAbsolute(local) ? local : join(git(["rev-parse", "--show-toplevel"]).out, local);
  }
  const common = git(["rev-parse", "--git-common-dir"]).out;
  return common ? join(common, "hooks") : null;
}

/** Adds every co-author as a Co-authored-by trailer, if it isn't there yet. */
export function addTrailers(file: string, coAuthors: { name: string; email: string }[]): void {
  if (!coAuthors.length) return;
  const text = readFileSync(file, "utf8");
  const missing = coAuthors.filter(
    (c) => !text.toLowerCase().includes(`<${c.email.toLowerCase()}>`),
  );
  if (!missing.length) return;
  git([
    "interpret-trailers",
    "--in-place",
    "--if-exists",
    "addIfDifferent",
    ...missing.flatMap((c) => ["--trailer", `Co-authored-by: ${c.name} <${c.email}>`]),
    file,
  ]);
}

/** `agentboxd git-hook <name> [args]`: agentbox's part, then the repository's own hook. */
export async function runHook(name: string, args: string[], home: string): Promise<number> {
  if (name === "commit-msg" && args[0]) {
    addTrailers(args[0], readConfig(home)?.coAuthors ?? []);
  }
  const own = ownHooks(home);
  const hook = own ? join(own, name) : null;
  if (!hook || !existsSync(hook)) return 0;
  const p = Bun.spawn([hook, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  return p.exited;
}
