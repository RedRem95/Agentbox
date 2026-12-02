import { afterAll, describe, expect, test } from "bun:test";
import { login, makeApp, makeRepos } from "./helpers.ts";

const repos = makeRepos({
  "mosaicast-core": {
    ".agentbox.yaml": `version: 1
project:
  name: Mosaicast
  description: Tile server with plugins
repos:
  - url: https://git.example/your-org/mosaicast-web.git
    base_branch: develop
  - url: https://git.example/your-org/missing.git
setup: uv sync
toolchains: [python@3.12, uv]
box: { cpus: 8, memory: 16g }
helpers:
  db: { plugin: postgres }
  phone: { plugin: android-emulator, shared: true }
agents:
  claude: { enabled: true, start: each-repo }
secrets:
  - { name: tile-api-key, description: API key }
surprise: true
`,
    "pyproject.toml": '[project]\nrequires-python = ">=3.11"\n',
  },
  "mosaicast-web": {
    ".branch": "develop",
    ".agentbox.yaml": "version: 1\nsetup: pnpm install --frozen-lockfile\n",
    "package.json": '{ "engines": { "node": ">=22" } }',
    "pnpm-lock.yaml": "lockfileVersion: 9\n",
  },
  plain: {
    "package.json": "{}",
    "bun.lock": "",
    ".github/workflows/ci.yml":
      "jobs:\n  t:\n    steps:\n      - uses: actions/setup-go@v5\n        with: { go-version: '1.23' }\n",
  },
  broken: { ".agentbox.yaml": "version: 1\nbox: [1, 2]\n", "go.mod": "module x\n\ngo 1.22\n" },
  "with-plugin": {
    ".agentbox.yaml":
      "version: 1\nhelpers:\n  mongo: { plugin: mongodb, memory: 2g }\n  db: { plugin: postgres, shared: true }\n  x: { plugin: nope }\n",
    ".agentbox/plugins/mongodb.yaml":
      "name: mongodb\nshareable: true\nservice: { image: mongo:8 }\nvolumes: { data: /data/db }\n",
  },
});
afterAll(repos.cleanup);

describe("quickstart from a repository", () => {
  test("reads .agentbox.yaml and the repositories it lists", async () => {
    const { app } = await makeApp({ reposDir: repos.root });
    const s = await login(app);
    const r = await s.call("POST", "/api/v1/drafts", {
      repoUrl: "https://git.example/your-org/mosaicast-core.git",
    });
    expect(r.status).toBe(200);
    const d = r.data;
    expect(d.origin).toBe("file");
    expect(d.source.kind).toBe("repo");
    expect(d.source.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(d.source.file).toContain("Tile server");
    expect(d.project).toMatchObject({
      id: "mosaicast",
      name: "Mosaicast",
      description: "Tile server with plugins",
      // more than the defaults is a decision, not applied by itself
      box: { cpus: 4, memoryGb: 8 },
    });
    expect(d.decisions).toEqual([
      expect.objectContaining({ key: "box", apply: { box: { cpus: 8, memoryGb: 16 } } }),
    ]);
    expect(d.project.repos).toEqual([
      {
        url: "https://git.example/your-org/mosaicast-core.git",
        baseBranch: "main",
        setup: "uv sync",
        toolchains: ["python@3.12", "uv"],
      },
      {
        url: "https://git.example/your-org/mosaicast-web.git",
        baseBranch: "develop",
        setup: "pnpm install --frozen-lockfile",
        toolchains: ["node@22", "pnpm"],
      },
      { url: "https://git.example/your-org/missing.git" },
    ]);
    expect(d.kept).toEqual([]);
    expect(d.project.agents).toEqual({ claude: { enabled: true, start: "each-repo" } });
    expect(d.project.secrets).toEqual([
      { name: "tile-api-key", description: "API key", env: null },
    ]);
    // Helpers are applied; this host has no KVM, so the emulator is left out with a note.
    expect(d.project.helpers).toEqual([{ name: "db", plugin: "postgres" }]);
    expect(d.notes).toContain("Helper phone left out: needs KVM, which this host doesn't have.");
    expect(d.notes).toContain('Unknown key "surprise" ignored.');
    expect(d.notes.some((n: string) => n.startsWith("missing could not be read"))).toBe(true);

    // Accepting the decision and creating records where the project came from
    const created = await s.call("POST", "/api/v1/projects", {
      ...d.project,
      ...d.decisions[0].apply,
      source: d.source,
    });
    expect(created.status).toBe(201);
    expect(created.data.box).toEqual({ cpus: 8, memoryGb: 16 });
    expect(created.data.source).toMatchObject({ kind: "repo", commit: d.source.commit });
    const helpers = await s.call("GET", "/api/v1/projects/mosaicast/helpers");
    expect(helpers.data.map((h: { name: string }) => h.name)).toEqual(["db"]);
    const audit = await s.call("GET", "/api/v1/audit?limit=5");
    const created_ = audit.data.find((e: { action: string }) => e.action === "project.create");
    expect(created_.detail).toMatchObject({
      origin: "repo",
      source: "https://git.example/your-org/mosaicast-core.git",
      commit: d.source.commit,
    });
  });

  test("falls back to detection without a file", async () => {
    const { app } = await makeApp({ reposDir: repos.root });
    const s = await login(app);
    const r = await s.call("POST", "/api/v1/drafts", {
      repoUrl: "https://git.example/your-org/plain.git",
    });
    expect(r.data.origin).toBe("detection");
    expect(r.data.source.file).toBeNull();
    expect(r.data.project.repos[0]).toMatchObject({
      toolchains: ["bun", "go@1.23"],
      setup: "bun install",
    });
  });

  test("an invalid file is ignored with a note", async () => {
    const { app } = await makeApp({ reposDir: repos.root });
    const s = await login(app);
    const r = await s.call("POST", "/api/v1/drafts", {
      repoUrl: "https://git.example/your-org/broken.git",
    });
    expect(r.data.origin).toBe("detection");
    expect(r.data.notes[0]).toContain(".agentbox.yaml was ignored: box");
    expect(r.data.project.repos[0].toolchains).toEqual(["go@1.22"]);
  });

  test("an unreadable repository is a clear error", async () => {
    const { app } = await makeApp({ reposDir: repos.root });
    const s = await login(app);
    const r = await s.call("POST", "/api/v1/drafts", {
      repoUrl: "https://git.example/your-org/nope.git",
    });
    expect(r.status).toBe(422);
    expect(r.data.error.code).toBe("repo_unreadable");
  });

  test("adding a repository can read its branch and toolchains", async () => {
    const { app } = await makeApp({ reposDir: repos.root });
    const s = await login(app);
    await s.call("POST", "/api/v1/projects", { name: "p" });
    const r = await s.call("POST", "/api/v1/projects/p/repos", {
      url: "https://git.example/your-org/mosaicast-web.git",
      detect: true,
    });
    expect(r.data.project.repos[0]).toMatchObject({
      baseBranch: "develop",
      toolchains: ["node@22", "pnpm"],
      setup: "pnpm install",
    });
  });

  test("local paths are not allowed by default", async () => {
    const { app } = await makeApp();
    const s = await login(app);
    const r = await s.call("POST", "/api/v1/drafts", { repoUrl: "/etc" });
    expect(r.status).toBe(400);
  });

  test("helpers: plugins from the repository and sharing need a tick", async () => {
    const { app } = await makeApp({ reposDir: repos.root });
    const s = await login(app);
    const d = (
      await s.call("POST", "/api/v1/drafts", {
        repoUrl: "https://git.example/your-org/with-plugin.git",
      })
    ).data;
    expect(d.project.helpers).toEqual([{ name: "db", plugin: "postgres" }]);
    expect(d.decisions.map((x: { key: string }) => x.key)).toEqual(["plugin:mongodb", "shared:db"]);
    expect(d.decisions[0].detail).toContain("mongo:8");
    expect(d.notes).toContain(
      'Helper x left out: there is no plugin "nope" here. Add it in Settings › Plugins.',
    );

    // Without ticks: only the exclusive db, no plugin installed.
    let r = await s.call("POST", "/api/v1/projects", { ...d.project, source: d.source });
    expect(r.status).toBe(201);
    expect((await s.call("GET", `/api/v1/projects/${r.data.id}/helpers`)).data).toMatchObject([
      { name: "db", shared: false },
    ]);
    expect((await s.call("GET", "/api/v1/plugins/mongodb")).status).toBe(404);

    // With both ticks: the plugin is installed and db is shared.
    const { applyDecisions } = await import("@agentbox/shared");
    const body = applyDecisions(
      { ...d.project, id: "with-plugin-2", source: d.source },
      d.decisions.map((x: { apply: object }) => x.apply),
    );
    r = await s.call("POST", "/api/v1/projects", body);
    expect(r.status).toBe(201);
    const helpers = (await s.call("GET", "/api/v1/projects/with-plugin-2/helpers")).data;
    expect(
      helpers.map((h: { name: string; shared: boolean; memoryGb: number }) => [
        h.name,
        h.shared,
        h.memoryGb,
      ]),
    ).toEqual([
      ["db", true, 1],
      ["mongo", false, 2],
    ]);
    expect((await s.call("GET", "/api/v1/plugins/mongodb")).data.source).toBe("yours");

    // The export carries the helpers, and importing it brings them back.
    const exported = (await s.call("GET", "/api/v1/projects/with-plugin-2/export")).data as string;
    expect(exported).toContain("mongo:");
    const again = (await s.call("POST", "/api/v1/drafts", { yaml: exported })).data;
    expect(again.project.helpers.map((h: { name: string }) => h.name)).toEqual(["db", "mongo"]);
  });
});
