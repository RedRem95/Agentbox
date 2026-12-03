import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpError } from "../errors.ts";
import type { RepoFiles } from "./detect.ts";

export interface GitOptions {
  /** Branch to read instead of the default branch. */
  branch?: string;
  /** Protocols git may use. Defaults to https, http and ssh. */
  allowProtocols?: string[];
  /** `url.<to>.insteadOf <from>` rewrites, e.g. for a mirror. */
  insteadOf?: [from: string, to: string][];
  timeoutMs?: number;
  /** An Authorization header for a repository URL (GitHub App or token), or null. */
  auth?: (url: string) => Promise<string | null>;
}

export interface RepoSnapshot extends RepoFiles {
  commit: string;
  defaultBranch: string | null;
  close(): Promise<void>;
}

const MAX_FILES = 50_000;
const MAX_READ_BYTES = 1_000_000;

/**
 * Reads a repository without checking it out: a shallow clone into a temporary folder, isolated
 * from any git configuration and credentials of the host. Only the files that are asked for are
 * read, and none of them is executed.
 */
function gitEnv(dir: string, opts: GitOptions, auth: string | null = null): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_LFS_SKIP_SMUDGE: "1",
    GIT_ALLOW_PROTOCOL: (opts.allowProtocols ?? ["https", "http", "ssh"]).join(":"),
    GIT_SSH_COMMAND: `ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${dir}/known_hosts`,
  };
  const pairs: [string, string][] = (opts.insteadOf ?? []).map(([from, to]) => [
    `url.${to}.insteadOf`,
    from,
  ]);
  // Only in the environment of this one git process, never on disk.
  if (auth) pairs.push(["http.extraHeader", `Authorization: ${auth}`]);
  env.GIT_CONFIG_COUNT = String(pairs.length);
  pairs.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return env;
}

async function run(args: string[], cwd: string, env: Record<string, string>, timeoutMs: number) {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    const reason = err.trim().split("\n").filter(Boolean).pop() ?? `git exited with ${code}`;
    throw new Error(proc.signalCode ? "Timed out" : reason);
  }
  return out;
}

/** The commit a branch points to on the remote, without cloning. null if there is no such branch. */
export async function lsRemote(
  url: string,
  branch: string,
  opts: GitOptions = {},
): Promise<string | null> {
  const dir = await mkdtemp(join(tmpdir(), "agentbox-ls-"));
  try {
    const out = await run(
      ["ls-remote", "--", url, `refs/heads/${branch}`],
      dir,
      gitEnv(dir, opts, (await opts.auth?.(url).catch(() => null)) ?? null),
      opts.timeoutMs ?? 30_000,
    );
    return out.split(/\s/)[0] || null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function openRepo(url: string, opts: GitOptions = {}): Promise<RepoSnapshot> {
  const dir = await mkdtemp(join(tmpdir(), "agentbox-repo-"));
  const env = gitEnv(dir, opts, (await opts.auth?.(url).catch(() => null)) ?? null);
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const work = join(dir, "repo");

  const git = (args: string[], cwd = work) => run(args, cwd, env, timeoutMs);

  const close = () => rm(dir, { recursive: true, force: true });
  try {
    await git(
      [
        "clone",
        "--quiet",
        "--depth",
        "1",
        "--no-checkout",
        ...(opts.branch ? ["--branch", opts.branch] : []),
        "--",
        url,
        work,
      ],
      dir,
    );
    const commit = (await git(["rev-parse", "HEAD"])).trim();
    const branch = (
      await git(["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")
    ).trim();
    const paths = (await git(["ls-tree", "-r", "--name-only", "-z", "HEAD"]))
      .split("\0")
      .filter(Boolean)
      .slice(0, MAX_FILES);
    const known = new Set(paths);
    return {
      commit,
      defaultBranch: branch || null,
      paths,
      async read(path: string) {
        if (!known.has(path)) return null;
        const size = Number((await git(["cat-file", "-s", `HEAD:${path}`])).trim());
        if (!(size <= MAX_READ_BYTES)) return null;
        return git(["cat-file", "blob", `HEAD:${path}`]);
      },
      close,
    };
  } catch (e) {
    await close();
    throw new HttpError(
      422,
      "repo_unreadable",
      `Could not read the repository: ${(e as Error).message}. Private repositories need GitHub access that reaches them (Settings › Git).`,
    );
  }
}
