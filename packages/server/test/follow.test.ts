import { afterAll, describe, expect, test } from "bun:test";
import { login, makeApp, makeRepos } from "./helpers.ts";

const FILE = `version: 1
project: { name: Shop }
toolchains: [node@22]
box: { cpus: 2, memory: 4g }
repos:
  - url: https://git.example/your-org/shop-api.git
helpers:
  db: { plugin: postgres, cpus: 1 }
`;

const repos = makeRepos({
  shop: { ".agentbox.yaml": FILE, "package.json": "{}" },
  "shop-api": { "go.mod": "module x\n\ngo 1.23\n" },
  plain: { "README.md": "hi\n" },
});
afterAll(repos.cleanup);

async function project() {
  const { app } = await makeApp({ reposDir: repos.root });
  const s = await login(app);
  const d = (
    await s.call("POST", "/api/v1/drafts", { repoUrl: "https://git.example/your-org/shop.git" })
  ).data;
  const r = await s.call("POST", "/api/v1/projects", { ...d.project, source: d.source });
  expect(r.status).toBe(201);
  return { s, id: r.data.id as string };
}

describe("following the .agentbox.yaml", () => {
  test("a project from a repository follows it; changes become suggestions", async () => {
    const { s, id } = await project();
    let f = (await s.call("GET", `/api/v1/projects/${id}/follow`)).data;
    expect(f).toMatchObject({ repoName: "shop", branch: "main", incoming: null });

    // Nothing changed upstream.
    f = (await s.call("POST", `/api/v1/projects/${id}/follow/check`)).data;
    expect(f.incoming).toBeNull();
    expect(f.error).toBeNull();

    // The user changes the box; upstream adds a helper, a repository and changes the box too.
    await s.call("PATCH", `/api/v1/projects/${id}`, { box: { cpus: 3, memoryGb: 4 } });
    repos.update("shop", {
      ".agentbox.yaml": FILE.replace("cpus: 2, memory: 4g", "cpus: 4, memory: 6g")
        .replace("toolchains: [node@22]", "toolchains: [node@24, pnpm]")
        .replace(
          "  db: { plugin: postgres, cpus: 1 }",
          "  db: { plugin: postgres, cpus: 2 }\n  browser: { plugin: playwright }",
        )
        .replace("repos:\n", "repos:\n  - url: https://git.example/your-org/plain.git\n")
        .concat("agents:\n  claude: { start: both }\n"),
    });
    f = (await s.call("POST", `/api/v1/projects/${id}/follow/check`)).data;
    expect(f.incoming?.commit).toMatch(/^[0-9a-f]{40}$/);

    const sug = (await s.call("GET", `/api/v1/projects/${id}/suggestions`)).data;
    expect(sug.kept).toEqual([]);
    const byKey = Object.fromEntries(sug.sections.map((x: { key: string }) => [x.key, x]));
    expect(byKey.agents.items).toEqual([
      { label: "claude: start", current: "root", next: "both", conflict: false },
    ]);
    // Box: changed on both sides → conflict.
    expect(byKey.box).toMatchObject({
      conflict: true,
      items: [
        { label: "CPUs and memory", current: "3 CPUs, 4 GB", next: "4 CPUs, 6 GB", conflict: true },
      ],
    });
    expect(byKey.repos.items.map((i: { label: string }) => i.label)).toEqual([
      "shop: toolchains",
      "Add plain",
    ]);
    expect(byKey.repos.conflict).toBe(false);
    expect(byKey.helpers.items).toEqual([
      { label: "db: CPUs", current: "1", next: "2", conflict: false },
      { label: "Add browser", current: null, next: "playwright", conflict: false },
    ]);

    // Take repositories and helpers, keep my box.
    const r = await s.call("POST", `/api/v1/projects/${id}/suggestions/apply`, {
      sections: ["repos", "helpers"],
    });
    expect(r.status).toBe(200);
    expect(r.data.notes).toEqual([]);
    expect(r.data.project.box).toEqual({ cpus: 3, memoryGb: 4 });
    expect(r.data.project.repos.map((x: { name: string }) => x.name)).toEqual([
      "shop",
      "shop-api",
      "plain",
    ]);
    expect(r.data.project.repos[0].toolchains).toEqual(["node@24", "pnpm"]);
    const helpers = (await s.call("GET", `/api/v1/projects/${id}/helpers`)).data;
    expect(helpers.map((h: { name: string; cpus: number }) => [h.name, h.cpus])).toEqual([
      ["browser", 2],
      ["db", 2],
    ]);
    expect((await s.call("GET", `/api/v1/projects/${id}/suggestions`)).data).toBeNull();

    // Up to date now: the same commit is not suggested again, and the box I kept stays quiet.
    f = (await s.call("POST", `/api/v1/projects/${id}/follow/check`)).data;
    expect(f.incoming).toBeNull();
    const audit = (await s.call("GET", "/api/v1/audit?limit=30")).data;
    expect(audit.some((e: { action: string }) => e.action === "follow.apply")).toBe(true);
  });

  test("another branch; following can stop; removing the repository stops it", async () => {
    const { s, id } = await project();
    repos.update("shop", { ".agentbox.yaml": FILE.replace("cpus: 1 }", "cpus: 3 }") }, "release");
    let f = (await s.call("PUT", `/api/v1/projects/${id}/follow`, { repoId: 1, branch: "release" }))
      .data;
    // A new branch has no earlier file: every difference is a suggestion, none a conflict.
    expect(f.branch).toBe("release");
    const sug = (await s.call("GET", `/api/v1/projects/${id}/suggestions`)).data;
    expect(sug.sections.every((x: { conflict: boolean }) => !x.conflict)).toBe(true);
    expect(sug.sections.find((x: { key: string }) => x.key === "helpers").items[0]).toMatchObject({
      label: "db: CPUs",
      next: "3",
    });

    const missing = (
      await s.call("PUT", `/api/v1/projects/${id}/follow`, { repoId: 1, branch: "nope" })
    ).data;
    expect(missing.error).toBe("There is no branch nope in shop");

    f = (await s.call("PUT", `/api/v1/projects/${id}/follow`, { repoId: null })).data;
    expect(f).toMatchObject({ repoId: null, incoming: null });

    await s.call("PUT", `/api/v1/projects/${id}/follow`, { repoId: 1 });
    const current = (await s.call("GET", `/api/v1/projects/${id}`)).data;
    await s.call("DELETE", `/api/v1/projects/${id}/repos/${current.repos[0].id}`);
    f = (await s.call("GET", `/api/v1/projects/${id}/follow`)).data;
    expect(f.repoId).toBeNull();
    expect(f.error).toContain("removed");
  });

  test("a project not following anything notices a repository that gains the file", async () => {
    const { app } = await makeApp({ reposDir: repos.root });
    const s = await login(app);
    const p = (
      await s.call("POST", "/api/v1/projects", {
        name: "Plain",
        repos: [{ url: "https://git.example/your-org/plain.git" }],
      })
    ).data;
    let f = (await s.call("POST", `/api/v1/projects/${p.id}/follow/check`)).data;
    expect(f.offer).toBeNull();
    repos.update("plain", {
      ".agentbox.yaml": "version: 1\nhelpers:\n  db: { plugin: postgres }\n",
    });
    f = (await s.call("POST", `/api/v1/projects/${p.id}/follow/check`)).data;
    expect(f.offer).toEqual({ repoId: p.repos[0].id, repoName: "plain" });

    f = (await s.call("PUT", `/api/v1/projects/${p.id}/follow`, { repoId: p.repos[0].id })).data;
    expect(f.offer).toBeNull();
    const sug = (await s.call("GET", `/api/v1/projects/${p.id}/suggestions`)).data;
    expect(sug.sections).toEqual([
      {
        key: "helpers",
        title: "Helpers",
        conflict: false,
        items: [{ label: "Add db", current: null, next: "postgres", conflict: false }],
      },
    ]);
  });
});
