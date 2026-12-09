import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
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
  return { app, s, box, session };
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
});
