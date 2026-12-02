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
    expect(d.kept.map((k: { section: string }) => k.section)).toEqual([
      "Helpers",
      "Agents",
      "Secrets",
    ]);
    expect(d.kept[0].items).toEqual(["db (postgres)", "phone (android-emulator, shared)"]);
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
    const audit = await s.call("GET", "/api/v1/audit?limit=1");
    expect(audit.data[0].detail).toMatchObject({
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
});
