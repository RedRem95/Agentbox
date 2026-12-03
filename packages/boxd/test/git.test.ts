import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addTrailers, gitDir, HOOKS, runHook, writeHooks } from "../src/git.ts";

const root = mkdtempSync(join(tmpdir(), "agentboxd-git-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
};

describe("co-authors", () => {
  const rita = { name: "Rita Schmidt", email: "1234+rita@users.noreply.github.com" };
  const sam = { name: "Sam", email: "sam@example.com" };

  test("trailers are added once, after the message", () => {
    const f = join(root, "msg");
    writeFileSync(f, "Fix the typo\n\nIn the README.\n");
    addTrailers(f, [rita, sam]);
    addTrailers(f, [rita, sam]);
    expect(readFileSync(f, "utf8")).toBe(
      "Fix the typo\n\nIn the README.\n\nCo-authored-by: Rita Schmidt <1234+rita@users.noreply.github.com>\nCo-authored-by: Sam <sam@example.com>\n",
    );
    // already named (any case): not added again
    writeFileSync(f, "Pair work\n\nco-authored-by: rita <1234+RITA@users.noreply.github.com>\n");
    addTrailers(f, [rita]);
    expect(readFileSync(f, "utf8")).not.toContain("Rita Schmidt");
  });

  test("the hook adds them and still runs the repository's own commit-msg", async () => {
    const home = join(root, "home");
    mkdirSync(gitDir(home), { recursive: true });
    writeFileSync(
      join(gitDir(home), "git.json"),
      JSON.stringify({ committer: null, coAuthors: [rita], github: null }),
    );
    writeHooks(join(gitDir(home), "hooks"));
    expect(readFileSync(join(gitDir(home), "hooks", "commit-msg"), "utf8")).toContain(
      "exec agentboxd git-hook commit-msg",
    );
    expect(HOOKS).toContain("pre-push");

    const repo = join(root, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q");
    const own = join(repo, ".git", "hooks", "commit-msg");
    writeFileSync(own, '#!/bin/sh\necho "checked by the repository" >> "$1"\n');
    chmodSync(own, 0o755);
    const msg = join(repo, ".git", "COMMIT_EDITMSG");
    writeFileSync(msg, "Add a test\n");
    const cwd = process.cwd();
    process.chdir(repo);
    try {
      expect(await runHook("commit-msg", [msg], home)).toBe(0);
    } finally {
      process.chdir(cwd);
    }
    const text = readFileSync(msg, "utf8");
    expect(text).toContain("Co-authored-by: Rita Schmidt <1234+rita@users.noreply.github.com>");
    expect(text).toContain("checked by the repository");

    // a failing hook of the repository still fails the commit
    writeFileSync(own, "#!/bin/sh\nexit 3\n");
    process.chdir(repo);
    try {
      expect(await runHook("commit-msg", [msg], home)).toBe(3);
    } finally {
      process.chdir(cwd);
    }
  });
});
