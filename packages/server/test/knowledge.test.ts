import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncKnowledge } from "@agentbox/boxd";
import { login, makeApp } from "./helpers.ts";

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const { app } = await makeApp();
  const s = await login(app);
  for (const name of ["Demo", "Other"]) {
    expect((await s.call("POST", "/api/v1/projects", { name })).status).toBe(201);
  }
  // the box token is made when the box starts
  await s.call("POST", "/api/v1/projects/demo/box/start");
  const token = `demo.${app.services.vault.get("box:demo", "token")}`;
  const session = app.services.sessions.create(
    "demo",
    { agent: "claude", cwd: "/src", name: "demo" },
    null,
  );
  /** The box API, as the `agentbox` MCP server in the box calls it. */
  const box = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    // biome-ignore lint/suspicious/noExplicitAny: test convenience
    return { status: res.status, data: (await res.json()) as any };
  };
  return { app, s, box, session, token };
}

beforeAll(async () => {
  ctx = await setup();
});

const note = (path: string) =>
  `/api/v1/knowledge/vaults/project-demo/note?path=${encodeURIComponent(path)}`;

describe("knowledge vaults", () => {
  test("every project has a vault, a git repository with a notebook and a knowledge area", async () => {
    const { s, app } = ctx;
    const vaults = (await s.call("GET", "/api/v1/knowledge/vaults")).data as {
      id: string;
      kind: string;
      project: string;
    }[];
    expect(vaults.map((v) => v.id).sort()).toEqual(["project-demo", "project-other"]);
    const dir = app.services.knowledge.dir("project-demo");
    expect(existsSync(join(dir, ".git"))).toBe(true);
    expect(existsSync(join(dir, "notebook"))).toBe(true);
    expect(existsSync(join(dir, "knowledge"))).toBe(true);
  });

  test("people write notes; links, backlinks, tags, search and history come from them", async () => {
    const { s } = ctx;
    const build = await s.call("PUT", note("knowledge/Build.md"), {
      content:
        "---\ntags: [build]\nrepos: [web]\n---\n# How to build\n\nRun `bun run build`. See [[Ports]] and [[Missing note]].\n",
    });
    expect(build.status).toBe(200);
    expect(build.data).toMatchObject({ title: "How to build", tags: ["build"] });
    await s.call("PUT", note("knowledge/Ports.md"), {
      content: "# Ports\n\nThe dev server listens on 5173. #dev\n",
    });

    const ports = (await s.call("GET", note("knowledge/Ports.md"))).data;
    expect(ports.backlinks).toEqual([{ path: "knowledge/Build.md", title: "How to build" }]);
    expect(ports.tags).toEqual(["dev"]);
    const b = (await s.call("GET", note("knowledge/Build.md"))).data;
    expect(b.links).toEqual([
      { target: "Ports", path: "knowledge/Ports.md" },
      { target: "Missing note", path: null },
    ]);

    // a change based on an old version is refused
    const stale = await s.call("PUT", note("knowledge/Build.md"), {
      content: "x",
      base: "0".repeat(40),
    });
    expect(stale.status).toBe(409);
    const fresh = await s.call("PUT", note("knowledge/Build.md"), {
      content: `${b.content}\nAlso \`bun test\`.\n`,
      base: b.hash,
    });
    expect(fresh.status).toBe(200);

    const hits = (await s.call("GET", "/api/v1/knowledge/search?q=listens")).data;
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ vault: "project-demo", path: "knowledge/Ports.md" });
    expect(hits[0].snippet).toContain("\u0002listens\u0003");

    const history = (
      await s.call("GET", `/api/v1/knowledge/vaults/project-demo/history?path=knowledge%2FBuild.md`)
    ).data as { commit: string; author: string }[];
    expect(history).toHaveLength(2);
    expect(history[0]?.author).toBe("admin");
    const old = await s.call(
      "GET",
      `/api/v1/knowledge/vaults/project-demo/version?path=knowledge%2FBuild.md&commit=${history[1]?.commit}`,
    );
    expect(old.data.content).not.toContain("bun test");

    // credentials and paths outside the two areas are refused
    expect(
      (
        await s.call("PUT", note("knowledge/Keys.md"), {
          content: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789",
        })
      ).status,
    ).toBe(400);
    expect((await s.call("PUT", note("src/x.md"), { content: "x" })).status).toBe(400);
    expect((await s.call("PUT", note("knowledge/../x.md"), { content: "x" })).status).toBe(400);
  });

  test("agents read and search what they may and write their notebook, nothing else", async () => {
    const { box, session } = ctx;
    const sid = session.id;
    const vaults = (await box("GET", `/api/v1/box/knowledge/vaults?session=${sid}`)).data;
    expect(vaults.map((v: { id: string; level: string }) => `${v.id}:${v.level}`)).toEqual([
      "project-demo:propose",
    ]);
    const found = await box("GET", `/api/v1/box/knowledge/search?q=dev%20server&session=${sid}`);
    expect(found.data.map((h: { path: string }) => h.path)).toEqual(["knowledge/Ports.md"]);

    const wrote = await box("PUT", "/api/v1/box/knowledge/note", {
      vault: "project-demo",
      path: "notebook/Cache misses.md",
      content: "Tiles from zoom 14 miss the cache. Look at [[Ports]] later.",
      session: sid,
    });
    expect(wrote.status).toBe(200);
    expect(wrote.data.updatedBy).toBe("Claude Code (demo)");
    // knowledge/ only through proposals
    const direct = await box("PUT", "/api/v1/box/knowledge/note", {
      vault: "project-demo",
      path: "knowledge/Ports.md",
      content: "changed",
      session: sid,
    });
    expect(direct.status).toBe(400);
    // another project's vault is closed
    const other = await box(
      "GET",
      `/api/v1/box/knowledge/note?vault=project-other&path=knowledge%2FX.md&session=${sid}`,
    );
    expect(other.status).toBe(403);
    const del = await box(
      "DELETE",
      `/api/v1/box/knowledge/note?vault=project-demo&path=${encodeURIComponent("notebook/Cache misses.md")}&session=${sid}`,
    );
    expect(del.status).toBe(200);
  });

  test("the agents' instructions name the vaults and the tools", async () => {
    const instructions = ctx.app.services.agents.boxConfig("demo").instructions;
    expect(instructions).toContain("## Knowledge");
    expect(instructions).toContain("project-demo (Demo: read, notebook, proposals)");
    expect(instructions).toContain("knowledge_propose");
  });

  test("agents propose changes to knowledge/; a person approves or rejects them", async () => {
    const { s, box, session } = ctx;
    const sid = session.id;
    const before = (await s.call("GET", note("knowledge/Ports.md"))).data;
    const proposed = await box("POST", "/api/v1/box/knowledge/proposals", {
      vault: "project-demo",
      path: "knowledge/Ports.md",
      content: `${before.content}The preview build uses 8100.\n`,
      reason: "Found while starting the preview",
      base: before.hash,
      session: sid,
    });
    expect(proposed.status).toBe(200);
    expect(proposed.data.state).toBe("open");
    // it is a question for a person, with the diff
    const question = async (id: number) =>
      ((await s.call("GET", `/api/v1/questions?session=${sid}`)).data as { id: number }[]).find(
        (x) => x.id === id,
        // biome-ignore lint/suspicious/noExplicitAny: test convenience
      ) as any;
    const q = await question(proposed.data.question);
    expect(q).toMatchObject({ kind: "permission", needsHuman: true, session: sid });
    expect(q.text).toContain("knowledge/Ports.md");
    expect(q.detail).toContain("+ The preview build uses 8100.");
    // nothing changed yet
    expect((await s.call("GET", note("knowledge/Ports.md"))).data.content).not.toContain("8100");
    const answered = await s.call("POST", `/api/v1/questions/${q.id}/answer`, {
      option: "approve",
    });
    expect(answered.status).toBe(200);
    const after = (await s.call("GET", note("knowledge/Ports.md"))).data;
    expect(after.content).toContain("8100");
    expect(after.updatedBy).toBe("claude (approved by admin)");
    const p1 = (await s.call("GET", "/api/v1/knowledge/proposals?vault=project-demo")).data[0];
    expect(p1).toMatchObject({ state: "applied", agent: "claude", decidedBy: { name: "admin" } });

    // rejected in the Knowledge tab: the question closes, the note stays
    const second = await box("POST", "/api/v1/box/knowledge/proposals", {
      vault: "project-demo",
      path: "knowledge/Ports.md",
      content: null,
      reason: "Outdated",
      session: sid,
    });
    const rejected = await s.call("POST", `/api/v1/knowledge/proposals/${second.data.id}/decide`, {
      approve: false,
    });
    expect(rejected.data.state).toBe("rejected");
    expect((await question(second.data.question)).state).toBe("cancelled");
    expect((await s.call("GET", note("knowledge/Ports.md"))).status).toBe(200);

    // approved after the note changed: a conflict, nothing overwritten
    const third = await box("POST", "/api/v1/box/knowledge/proposals", {
      vault: "project-demo",
      path: "knowledge/Ports.md",
      content: "# Ports\n\nShort.\n",
      reason: "Shorter",
      session: sid,
    });
    const now = (await s.call("GET", note("knowledge/Ports.md"))).data;
    await s.call("PUT", note("knowledge/Ports.md"), {
      content: `${now.content}Edited.\n`,
      base: now.hash,
    });
    const late = await s.call("POST", `/api/v1/knowledge/proposals/${third.data.id}/decide`, {
      approve: true,
    });
    expect(late.data.state).toBe("conflict");
    expect((await s.call("GET", note("knowledge/Ports.md"))).data.content).toContain("Edited.");

    // the session hears about decisions
    const events = (await s.call("GET", `/api/v1/sessions/${sid}/events`)).data as {
      kind: string;
      data: { text?: string };
    }[];
    expect(events.filter((e) => e.kind === "system").map((e) => e.data.text)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("applied"),
        expect.stringContaining("rejected by admin"),
        expect.stringContaining("not applied"),
      ]),
    );

    // with auto-approve, proposals go in at once
    await s.call("PATCH", "/api/v1/knowledge/vaults/project-demo", { autoApprove: true });
    const auto = await box("POST", "/api/v1/box/knowledge/proposals", {
      vault: "project-demo",
      path: "knowledge/Deploy.md",
      content: "# Deploy\n\nWith the release workflow.\n",
      reason: "New",
      session: sid,
    });
    expect(auto.data.state).toBe("applied");
    expect(auto.data.question).toBeNull();
    await s.call("PATCH", "/api/v1/knowledge/vaults/project-demo", { autoApprove: false });
  });

  test("global vaults: every project reads them, rules decide more, always notes reach the instructions", async () => {
    const { s, box, session } = ctx;
    const sid = session.id;
    const made = await s.call("POST", "/api/v1/knowledge/vaults", {
      id: "standards",
      name: "Coding standards",
      description: "For every project",
    });
    expect(made.status).toBe(201);
    expect(
      (await s.call("POST", "/api/v1/knowledge/vaults", { id: "project-x", name: "X" })).status,
    ).toBe(400);
    await s.call("PUT", "/api/v1/knowledge/vaults/standards/note?path=knowledge%2FJava.md", {
      content: "---\nalways: true\n---\n# Java\n\nRecords for value types.\n",
    });
    const levels = async () =>
      (await box("GET", `/api/v1/box/knowledge/vaults?session=${sid}`)).data.map(
        (v: { id: string; level: string }) => `${v.id}:${v.level}`,
      );
    expect(await levels()).toEqual(["project-demo:propose", "standards:read"]);
    const write = () =>
      box("PUT", "/api/v1/box/knowledge/note", {
        vault: "standards",
        path: "notebook/Idea.md",
        content: "x",
        session: sid,
      });
    expect((await write()).status).toBe(403);
    // claude in demo may write its notebook; everyone else still only reads
    const rules = await s.call("PUT", "/api/v1/knowledge/vaults/standards/rules", {
      rules: [
        { project: "*", agent: "*", level: "read" },
        { project: "demo", agent: "claude", level: "notebook" },
        { project: "other", agent: "*", level: "none" },
      ],
    });
    expect(rules.status).toBe(200);
    expect(await levels()).toEqual(["project-demo:propose", "standards:notebook"]);
    expect((await write()).status).toBe(200);
    expect(ctx.app.services.knowledge.level("standards", "other", "claude")).toBe("none");
    expect(ctx.app.services.knowledge.level("standards", "demo", "codex")).toBe("read");

    const instructions = ctx.app.services.agents.boxConfig("demo").instructions;
    expect(instructions).toContain("### Always applies");
    expect(instructions).toContain("Records for value types.");
    expect(ctx.app.services.agents.boxConfig("other").instructions).not.toContain(
      "Records for value types.",
    );

    expect((await s.call("DELETE", "/api/v1/knowledge/vaults/standards")).status).toBe(200);
    expect((await s.call("DELETE", "/api/v1/knowledge/vaults/project-demo")).status).toBe(400);
  });

  test("git over HTTP: clone with a token, push changes, the index follows", async () => {
    const { app, s } = ctx;
    const server = Bun.serve({ port: 0, fetch: app.fetch });
    const dir = mkdtempSync(join(tmpdir(), "agentbox-vault-clone-"));
    try {
      const reader = (
        await s.call("POST", "/api/v1/tokens", {
          name: "obsidian-read",
          rights: ["read"],
          answers: "none",
          projects: null,
          expiresInDays: null,
        })
      ).data.secret as string;
      const writer = (
        await s.call("POST", "/api/v1/tokens", {
          name: "obsidian",
          rights: ["manage"],
          answers: "none",
          projects: null,
          expiresInDays: null,
        })
      ).data.secret as string;
      const url = (t: string) =>
        `http://obsidian:${t}@127.0.0.1:${server.port}/git/knowledge/project-demo.git`;
      const git = async (cwd: string, ...args: string[]) => {
        const r = Bun.spawn(["git", ...args], {
          cwd,
          env: {
            PATH: process.env.PATH ?? "",
            HOME: dir,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_TERMINAL_PROMPT: "0",
            GIT_AUTHOR_NAME: "Rita",
            GIT_AUTHOR_EMAIL: "rita@example.com",
            GIT_COMMITTER_NAME: "Rita",
            GIT_COMMITTER_EMAIL: "rita@example.com",
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [o, e, code] = await Promise.all([
          new Response(r.stdout).text(),
          new Response(r.stderr).text(),
          r.exited,
        ]);
        return { code, out: o + e };
      };
      // no token, a wrong one: refused
      const anonymous = await git(
        dir,
        "clone",
        "-q",
        `http://127.0.0.1:${server.port}/git/knowledge/project-demo.git`,
        "a",
      );
      expect(anonymous.code).not.toBe(0);
      expect((await git(dir, "clone", "-q", url("abx_nope"), "b")).code).not.toBe(0);

      const clone = await git(dir, "clone", "-q", url(reader), "vault");
      expect(clone.code).toBe(0);
      const work = join(dir, "vault");
      expect(readFileSync(join(work, "knowledge", "Build.md"), "utf8")).toContain("How to build");
      // the read token can't push
      writeFileSync(
        join(work, "knowledge", "From Obsidian.md"),
        "# From Obsidian\n\nWritten on the laptop, see [[Build]].\n",
      );
      await git(work, "add", "-A");
      await git(work, "commit", "-q", "-m", "A note from Obsidian");
      expect((await git(work, "push", "-q", "origin", "main")).code).not.toBe(0);
      // the manage token can
      await git(work, "remote", "set-url", "origin", url(writer));
      const pushed = await git(work, "push", "-q", "origin", "main");
      expect(pushed.out).toBe("");
      expect(pushed.code).toBe(0);
      const n = (await s.call("GET", note("knowledge/From Obsidian.md"))).data;
      expect(n).toMatchObject({ title: "From Obsidian", updatedBy: "Rita" });
      expect((await s.call("GET", note("knowledge/Build.md"))).data.backlinks).toContainEqual({
        path: "knowledge/From Obsidian.md",
        title: "From Obsidian",
      });
      // agentbox keeps committing on top
      await s.call("PUT", note("notebook/After push.md"), { content: "x" });
      expect((await git(work, "pull", "-q", "--ff-only")).code).toBe(0);
      expect(readFileSync(join(work, "notebook", "After push.md"), "utf8")).toBe("x");
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("boxes keep a read-only copy of the vaults their agents read", async () => {
    const { app, s, token } = ctx;
    const server = Bun.serve({ port: 0, fetch: app.fetch });
    const home = mkdtempSync(join(tmpdir(), "agentbox-box-home-"));
    const url = `http://127.0.0.1:${server.port}`;
    const logs: string[] = [];
    try {
      const vaults = () => app.services.agents.boxConfig("demo").knowledge ?? [];
      expect(vaults().map((v) => v.id)).toEqual(["project-demo"]);
      await syncKnowledge(home, vaults(), url, token, (m) => logs.push(m));
      const copy = join(home, "knowledge", "project-demo");
      expect(readFileSync(join(copy, "knowledge", "Build.md"), "utf8")).toContain("How to build");

      // a change on the server is a new commit; local edits are thrown away
      writeFileSync(join(copy, "knowledge", "Build.md"), "scribbled");
      await s.call("PUT", note("knowledge/Mirror.md"), { content: "# Mirror\n" });
      await syncKnowledge(home, vaults(), url, token, (m) => logs.push(m));
      expect(readFileSync(join(copy, "knowledge", "Mirror.md"), "utf8")).toBe("# Mirror\n");
      expect(readFileSync(join(copy, "knowledge", "Build.md"), "utf8")).toContain("How to build");

      // another project's vault: the box token can't fetch it
      await syncKnowledge(home, [{ id: "project-other", head: "x" }], url, token, (m) =>
        logs.push(m),
      );
      expect(logs.some((l) => l.startsWith("knowledge project-other:"))).toBe(true);
      // vaults that are no longer readable go
      expect(existsSync(copy)).toBe(false);
    } finally {
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("the graph: notes and the links between them", async () => {
    const g = (await ctx.s.call("GET", "/api/v1/knowledge/vaults/project-demo/graph")).data as {
      nodes: { path: string; area: string }[];
      edges: { from: string; to: string }[];
    };
    expect(g.nodes.map((n) => n.path)).toContain("knowledge/Build.md");
    expect(g.edges).toContainEqual({ from: "knowledge/Build.md", to: "knowledge/Ports.md" });
    // [[Missing note]] has no node, so no edge
    expect(g.edges.every((e) => g.nodes.some((n) => n.path === e.to))).toBe(true);
  });
});
