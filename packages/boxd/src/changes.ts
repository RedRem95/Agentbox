import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type {
  ChangeStatus,
  ChangesAgainst,
  FileChange,
  GitRepoRef,
  RepoChanges,
} from "@agentbox/shared";

/**
 * Git in the box's repositories for Project › Changes: what changed (against HEAD or the base
 * branch), one file's diff, commit, discard and push. Runs as the dev user, so commits get the
 * committer and the co-author hook like any other commit in the box.
 */

/** The most files listed per repository. */
export const MAX_FILES = 1000;
/** The longest diff handed out, in bytes. */
export const MAX_DIFF = 1_000_000;
/** Git's empty tree, for repositories without a commit yet. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

interface Run {
  code: number;
  out: string;
  err: string;
}

async function git(dir: string, args: string[], timeoutMs = 30_000): Promise<Run> {
  if (!existsSync(dir)) return { code: 128, out: "", err: `${dir} does not exist` };
  const p = Bun.spawn(["git", "-c", "core.quotePath=false", ...args], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
  });
  const timer = setTimeout(() => p.kill(), timeoutMs);
  try {
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    return { code, out, err };
  } finally {
    clearTimeout(timer);
  }
}

async function ok(dir: string, args: string[], timeoutMs?: number): Promise<string> {
  const r = await git(dir, args, timeoutMs);
  if (r.code !== 0) throw new Error(r.err.trim() || `git ${args[0]} failed`);
  return r.out;
}

/**
 * Where a repository is: `dir` must be a folder under /src (mapped to `src` for the demo and
 * tests). Anything else is refused.
 */
export function repoDir(src: string, dir: string): string {
  const rel = relative("/src", resolve("/src", dir));
  if (!dir.startsWith("/src/") || !rel || rel.startsWith("..")) {
    throw new Error(`Not a repository folder: ${dir}`);
  }
  return join(src, rel);
}

/** Checks paths from the caller: relative, inside the repository. */
function checkPaths(paths: string[]): void {
  for (const p of paths) {
    if (!p || p.startsWith("/") || p.split("/").includes("..")) {
      throw new Error(`Not a path in the repository: ${p}`);
    }
  }
}

/** The ref the base branch is compared at: origin/<base> when it was fetched, else <base>. */
async function baseRef(dir: string, base: string): Promise<string | null> {
  for (const ref of [`refs/remotes/origin/${base}`, `refs/heads/${base}`]) {
    if ((await git(dir, ["rev-parse", "--verify", "-q", ref])).code === 0) return ref;
  }
  return null;
}

async function hasHead(dir: string): Promise<boolean> {
  return (await git(dir, ["rev-parse", "--verify", "-q", "HEAD"])).code === 0;
}

/** The commit `against` compares with. */
async function compareRev(dir: string, base: string, against: ChangesAgainst): Promise<string> {
  if (!(await hasHead(dir))) return EMPTY_TREE;
  if (against === "working") return "HEAD";
  const ref = await baseRef(dir, base);
  if (!ref) return "HEAD";
  const mb = await git(dir, ["merge-base", ref, "HEAD"]);
  return mb.code === 0 ? mb.out.trim() : "HEAD";
}

const STATUS: Record<string, ChangeStatus> = {
  A: "added",
  C: "added",
  D: "deleted",
  M: "modified",
  T: "modified",
  R: "renamed",
};

/** `git diff -z --name-status` and `--numstat` together: one entry per file. */
export function parseDiffLists(nameStatus: string, numstat: string): FileChange[] {
  const files = new Map<string, FileChange>();
  const ns = nameStatus.split("\0");
  for (let i = 0; i < ns.length; ) {
    const code = ns[i++];
    if (!code) continue;
    const kind = code[0] as string;
    const renamed = kind === "R" || kind === "C";
    const oldPath = renamed ? (ns[i++] ?? null) : null;
    const path = ns[i++] ?? "";
    files.set(path, {
      path,
      oldPath: kind === "R" ? oldPath : null,
      status: STATUS[kind] ?? "modified",
      additions: 0,
      deletions: 0,
      binary: false,
    });
  }
  const nums = numstat.split("\0");
  for (let i = 0; i < nums.length; ) {
    const rec = nums[i++];
    if (!rec) continue;
    const m = rec.match(/^(\d+|-)\t(\d+|-)\t(.*)$/s);
    if (!m) continue;
    let path = m[3] as string;
    if (path === "") {
      i++; // the old path of a rename
      path = nums[i++] ?? "";
    }
    const f = files.get(path);
    if (!f) continue;
    if (m[1] === "-") {
      f.binary = true;
      f.additions = null;
      f.deletions = null;
    } else {
      f.additions = Number(m[1]);
      f.deletions = Number(m[2]);
    }
  }
  return [...files.values()];
}

/** A new file's line count, and whether it is binary (a NUL byte in its first 8 KB). */
function newFile(path: string): { lines: number | null; binary: boolean } {
  try {
    const st = statSync(path);
    if (!st.isFile()) return { lines: null, binary: false };
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(Math.min(st.size, MAX_DIFF));
      readSync(fd, buf, 0, buf.length, 0);
      if (buf.subarray(0, 8192).includes(0)) return { lines: null, binary: true };
      let n = 0;
      for (const b of buf) if (b === 10) n++;
      if (buf.length && buf[buf.length - 1] !== 10) n++;
      return { lines: n, binary: false };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { lines: null, binary: false };
  }
}

async function untracked(dir: string): Promise<string[]> {
  const out = await ok(dir, ["ls-files", "-z", "--others", "--exclude-standard"]);
  return out.split("\0").filter(Boolean);
}

async function count(dir: string, range: string): Promise<number | null> {
  const r = await git(dir, ["rev-list", "--count", range]);
  return r.code === 0 ? Number(r.out.trim()) : null;
}

/** What changed in one repository. */
export async function repoChanges(
  src: string,
  ref: GitRepoRef,
  against: ChangesAgainst,
): Promise<RepoChanges> {
  const empty: RepoChanges = {
    repo: ref.repo,
    branch: null,
    base: ref.base,
    ahead: null,
    behind: null,
    upstream: null,
    unpushed: null,
    uncommitted: 0,
    files: [],
    truncated: false,
    error: null,
  };
  let dir: string;
  try {
    dir = repoDir(src, ref.dir);
  } catch (e) {
    return { ...empty, error: (e as Error).message };
  }
  const top = await git(dir, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) {
    return { ...empty, error: `${ref.dir} is missing or not a git repository` };
  }
  const head = await hasHead(dir);
  const branchOut = (await git(dir, ["symbolic-ref", "-q", "--short", "HEAD"])).out.trim();
  const base = await baseRef(dir, ref.base);
  let ahead: number | null = null;
  let behind: number | null = null;
  if (head && base) {
    ahead = await count(dir, `${base}..HEAD`);
    behind = await count(dir, `HEAD..${base}`);
  }
  const up = head
    ? await git(dir, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"])
    : null;
  const upstream = up && up.code === 0 ? up.out.trim() : null;
  const unpushed = upstream ? await count(dir, `${upstream}..HEAD`) : null;

  const rev = await compareRev(dir, ref.base, against);
  const [nameStatus, numstat, news, dirty] = await Promise.all([
    ok(dir, ["diff", "-z", "--name-status", "-M", rev]),
    ok(dir, ["diff", "-z", "--numstat", "-M", rev]),
    untracked(dir),
    head ? ok(dir, ["diff", "-z", "--name-only", "HEAD"]) : Promise.resolve(""),
  ]);
  const files = parseDiffLists(nameStatus, numstat);
  for (const path of news) {
    const f = newFile(join(dir, path));
    files.push({
      path,
      oldPath: null,
      status: "untracked",
      additions: f.binary ? null : f.lines,
      deletions: f.binary ? null : 0,
      binary: f.binary,
    });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  const tracked = head ? dirty.split("\0").filter(Boolean).length : files.length - news.length;
  return {
    ...empty,
    branch: branchOut || null,
    ahead,
    behind,
    upstream,
    unpushed,
    uncommitted: tracked + news.length,
    files: files.slice(0, MAX_FILES),
    truncated: files.length > MAX_FILES,
  };
}

/** One file's unified diff. */
export async function fileDiff(
  src: string,
  ref: GitRepoRef,
  against: ChangesAgainst,
  path: string,
  oldPath?: string | null,
): Promise<{ diff: string; binary: boolean; truncated: boolean }> {
  checkPaths([path, ...(oldPath ? [oldPath] : [])]);
  const dir = repoDir(src, ref.dir);
  const tracked =
    (await git(dir, ["ls-files", "--error-unmatch", "--", path])).code === 0 ||
    (await git(dir, ["cat-file", "-e", `HEAD:${path}`])).code === 0;
  let r: Run;
  if (!tracked && !oldPath && (await untracked(dir)).includes(path)) {
    // exits 1 when there are differences
    r = await git(dir, ["diff", "--no-color", "--no-index", "--", "/dev/null", path]);
  } else {
    const rev = await compareRev(dir, ref.base, against);
    const paths = oldPath && oldPath !== path ? [oldPath, path] : [path];
    r = await git(dir, ["diff", "--no-color", "-M", rev, "--", ...paths]);
  }
  if (r.code > 1) throw new Error(r.err.trim() || "git diff failed");
  const binary = /^Binary files .* differ$/m.test(r.out) && !/^@@ /m.test(r.out);
  const truncated = r.out.length > MAX_DIFF;
  return { diff: truncated ? r.out.slice(0, MAX_DIFF) : r.out, binary, truncated };
}

/** Commits all changes, or only the given files. */
export async function commit(
  src: string,
  ref: GitRepoRef,
  message: string,
  paths?: string[],
): Promise<{ commit: string | null; output: string }> {
  const dir = repoDir(src, ref.dir);
  if (paths) {
    checkPaths(paths);
    // deleted files too: add -A on the paths, in chunks for long lists
    for (let i = 0; i < paths.length; i += 200) {
      await ok(dir, ["add", "-A", "--", ...paths.slice(i, i + 200)]);
    }
  } else {
    await ok(dir, ["add", "-A"]);
  }
  const args = ["commit", "-m", message];
  if (paths) args.push("--", ...paths);
  const r = await git(dir, args, 120_000);
  if (r.code !== 0) {
    const why = `${r.out}\n${r.err}`.trim();
    throw new Error(/nothing (added )?to commit/.test(why) ? "Nothing to commit" : why);
  }
  const sha = (await ok(dir, ["rev-parse", "HEAD"])).trim();
  return { commit: sha, output: r.out.trim() };
}

/** Throws away the uncommitted changes of some files; new files are deleted. */
export async function discard(
  src: string,
  ref: GitRepoRef,
  paths: string[],
): Promise<{ commit: null; output: string }> {
  checkPaths(paths);
  const dir = repoDir(src, ref.dir);
  const news = new Set(await untracked(dir));
  const fresh = paths.filter((p) => news.has(p));
  const tracked = paths.filter((p) => !news.has(p));
  const head = await hasHead(dir);
  if (tracked.length) {
    if (head) {
      await ok(dir, ["restore", "--source=HEAD", "--staged", "--worktree", "--", ...tracked]);
    } else {
      await ok(dir, ["rm", "-q", "--cached", "--", ...tracked]);
    }
  }
  if (fresh.length) await ok(dir, ["clean", "-f", "-q", "--", ...fresh]);
  return { commit: null, output: `Discarded ${paths.length} file${paths.length === 1 ? "" : "s"}` };
}

/** Pushes the branch (setting its upstream on the first push). */
export async function push(
  src: string,
  ref: GitRepoRef,
): Promise<{ commit: null; output: string }> {
  const dir = repoDir(src, ref.dir);
  const branch = (await git(dir, ["symbolic-ref", "-q", "--short", "HEAD"])).out.trim();
  if (!branch) throw new Error("HEAD is detached: check out a branch first");
  const up = await git(dir, ["rev-parse", "--abbrev-ref", "@{upstream}"]);
  const args = up.code === 0 ? ["push"] : ["push", "-u", "origin", branch];
  const r = await git(dir, args, 120_000);
  const output = `${r.out}\n${r.err}`.trim();
  if (r.code !== 0) throw new Error(output || "git push failed");
  return { commit: null, output };
}
