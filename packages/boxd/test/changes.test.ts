import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  commit,
  discard,
  fileDiff,
  parseDiffLists,
  push,
  repoChanges,
  repoDir,
} from "../src/changes.ts";

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: ENV });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
}

/** /src with one repository `web`: base `main` pushed to a bare origin, a feature branch on top. */
function setup() {
  const root = mkdtempSync(join(tmpdir(), "agentbox-changes-"));
  const src = join(root, "src");
  const web = join(src, "web");
  mkdirSync(web, { recursive: true });
  git(web, "init", "-q", "-b", "main");
  // git in the box has its identity from the box; CI runners have none
  git(web, "config", "user.name", "t");
  git(web, "config", "user.email", "t@example.com");
  writeFileSync(join(web, "app.ts"), "const a = 1;\nconst b = 2;\nexport { a, b };\n");
  writeFileSync(join(web, "old-name.ts"), "export const x = 'renamed';\n".repeat(5));
  writeFileSync(join(web, "gone.txt"), "bye\n");
  git(web, "add", "-A");
  git(web, "commit", "-q", "-m", "init");
  git(root, "clone", "-q", "--bare", web, join(root, "origin.git"));
  git(web, "remote", "add", "origin", join(root, "origin.git"));
  git(web, "fetch", "-q", "origin");
  git(web, "checkout", "-q", "-b", "feature");
  writeFileSync(join(web, "feature.ts"), "export const f = true;\n");
  git(web, "add", "-A");
  git(web, "commit", "-q", "-m", "feature");
  // uncommitted: a change, a rename, a deletion, a new file, a binary file
  writeFileSync(join(web, "app.ts"), "const a = 1;\nconst b = 3;\nexport { a, b };\n");
  git(web, "mv", "old-name.ts", "new-name.ts");
  git(web, "rm", "-q", "gone.txt");
  writeFileSync(join(web, "notes.md"), "# Notes\n\nline\n");
  writeFileSync(join(web, "logo.bin"), new Uint8Array([0, 1, 2, 0, 3]));
  return { root, src, web, ref: { repo: "web", dir: "/src/web", base: "main" } };
}

describe("changes in the box's repositories", () => {
  test("only folders under /src", () => {
    expect(repoDir("/x", "/src/web")).toBe("/x/web");
    expect(repoDir("/x", "/src/.tasks/t1/web")).toBe("/x/.tasks/t1/web");
    for (const bad of ["/etc", "/src", "/src/../etc", "web"]) {
      expect(() => repoDir("/x", bad)).toThrow();
    }
  });

  test("parses renames and binary files from -z lists", () => {
    const files = parseDiffLists(
      "M\0a.ts\0R090\0old.ts\0new.ts\0A\0img.png\0",
      "2\t1\ta.ts\0" + "1\t1\t\0old.ts\0new.ts\0" + "-\t-\timg.png\0",
    );
    expect(files).toEqual([
      {
        path: "a.ts",
        oldPath: null,
        status: "modified",
        additions: 2,
        deletions: 1,
        binary: false,
      },
      {
        path: "new.ts",
        oldPath: "old.ts",
        status: "renamed",
        additions: 1,
        deletions: 1,
        binary: false,
      },
      {
        path: "img.png",
        oldPath: null,
        status: "added",
        additions: null,
        deletions: null,
        binary: true,
      },
    ]);
  });

  test("lists uncommitted work, or everything since the base", async () => {
    const { src, ref } = setup();
    const working = await repoChanges(src, ref, "working");
    expect(working).toMatchObject({
      repo: "web",
      branch: "feature",
      base: "main",
      ahead: 1,
      behind: 0,
      upstream: null,
      unpushed: null,
      uncommitted: 5,
      truncated: false,
      error: null,
    });
    const byPath = Object.fromEntries(working.files.map((f) => [f.path, f]));
    expect(Object.keys(byPath).sort()).toEqual([
      "app.ts",
      "gone.txt",
      "logo.bin",
      "new-name.ts",
      "notes.md",
    ]);
    expect(byPath["app.ts"]).toMatchObject({ status: "modified", additions: 1, deletions: 1 });
    expect(byPath["new-name.ts"]).toMatchObject({ status: "renamed", oldPath: "old-name.ts" });
    expect(byPath["gone.txt"]).toMatchObject({ status: "deleted", deletions: 1 });
    expect(byPath["notes.md"]).toMatchObject({ status: "untracked", additions: 3 });
    expect(byPath["logo.bin"]).toMatchObject({
      status: "untracked",
      binary: true,
      additions: null,
    });

    const base = await repoChanges(src, ref, "base");
    expect(base.files.map((f) => f.path)).toContain("feature.ts");
    expect(base.uncommitted).toBe(5);

    const missing = await repoChanges(src, { ...ref, repo: "api", dir: "/src/api" }, "working");
    expect(missing.error).toContain("not a git repository");
  });

  test("diffs one file, also new and renamed ones", async () => {
    const { src, ref } = setup();
    const d = await fileDiff(src, ref, "working", "app.ts");
    expect(d.diff).toContain("-const b = 2;");
    expect(d.diff).toContain("+const b = 3;");
    expect(d.binary).toBe(false);
    const fresh = await fileDiff(src, ref, "working", "notes.md");
    expect(fresh.diff).toContain("+# Notes");
    const renamed = await fileDiff(src, ref, "working", "new-name.ts", "old-name.ts");
    expect(renamed.diff).toContain("rename from old-name.ts");
    expect((await fileDiff(src, ref, "working", "logo.bin")).binary).toBe(true);
    expect((await fileDiff(src, ref, "base", "feature.ts")).diff).toContain("+export const f");
    await expect(fileDiff(src, ref, "working", "../etc/passwd")).rejects.toThrow();
  });

  test("commits some files, discards others, pushes the branch", async () => {
    const { src, web, root, ref } = setup();
    const c = await commit(src, ref, "Change b", ["app.ts"]);
    expect(c.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(git(web, "log", "-1", "--format=%s")).toBe("Change b");
    expect(git(web, "show", "--name-only", "--format=", "HEAD")).toBe("app.ts");

    await discard(src, ref, ["notes.md", "gone.txt"]);
    expect(existsSync(join(web, "notes.md"))).toBe(false);
    expect(readFileSync(join(web, "gone.txt"), "utf8")).toBe("bye\n");
    await expect(commit(src, ref, "nothing", ["notes.md"])).rejects.toThrow();

    await push(src, ref);
    expect(git(join(root, "origin.git"), "rev-parse", "feature")).toBe(
      git(web, "rev-parse", "HEAD"),
    );
    const after = await repoChanges(src, ref, "working");
    expect(after).toMatchObject({ upstream: "origin/feature", unpushed: 0 });
  });
});
