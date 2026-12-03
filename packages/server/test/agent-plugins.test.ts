import { afterAll, describe, expect, test } from "bun:test";
import { login, makeApp, makeRepos } from "./helpers.ts";

const repos = makeRepos({
  "claude-plugins": {
    ".claude-plugin/marketplace.json": JSON.stringify({
      name: "acme",
      plugins: [
        { name: "formatter", description: "Formats on save", version: "1.2.0" },
        { name: "reviewer", description: "Reviews diffs" },
      ],
    }),
  },
});
afterAll(() => repos.cleanup());

const sources = [
  {
    id: "acme",
    kind: "marketplace",
    url: "https://git.example/your-org/claude-plugins.git",
    marketplace: "acme",
    ref: null,
    description: "Our plugins",
  },
  { id: "npm-acme", kind: "npm", url: "@acme/*", marketplace: null, ref: null, description: "" },
  {
    id: "gh-ext",
    kind: "git",
    url: "https://github.com/acme/",
    marketplace: null,
    ref: null,
    description: "",
  },
];

describe("agent plugins", () => {
  test("only from allowed sources, per agent the right kind", async () => {
    const { app } = await makeApp({ reposDir: repos.root });
    const s = await login(app);
    const ok = await s.call("PUT", "/api/v1/settings/agent-plugins", {
      sources,
      plugins: [
        { agent: "claude", source: "acme", plugin: "formatter", version: null },
        { agent: "qwen", source: "acme", plugin: "formatter", version: null },
        { agent: "opencode", source: "npm-acme", plugin: "@acme/opencode-notes", version: "1.0.0" },
      ],
    });
    expect(ok.status).toBe(200);
    const bad = async (plugin: Record<string, unknown>) =>
      (
        await s.call("PUT", "/api/v1/settings/agent-plugins", {
          sources,
          plugins: [plugin],
        })
      ).data.error.message;
    expect(await bad({ agent: "claude", source: "nope", plugin: "x", version: null })).toContain(
      'the source "nope" is not allowed',
    );
    expect(await bad({ agent: "gemini", source: "acme", plugin: "x", version: null })).toContain(
      "gemini can't install plugins from acme",
    );
    expect(
      await bad({ agent: "opencode", source: "npm-acme", plugin: "left-pad", version: null }),
    ).toContain("doesn't come from the source npm-acme");
    expect(
      await bad({
        agent: "gemini",
        source: "gh-ext",
        plugin: "https://github.com/evil/ext",
        version: null,
      }),
    ).toContain("doesn't come from the source gh-ext");

    // reading the marketplace offers its plugins
    const m = await s.call("POST", "/api/v1/agent-plugins/inspect", {
      kind: "marketplace",
      url: "https://git.example/your-org/claude-plugins.git",
      ref: null,
      marketplace: null,
    });
    expect(m.data).toEqual({
      marketplace: "acme",
      plugins: [
        { name: "formatter", description: "Formats on save", version: "1.2.0" },
        { name: "reviewer", description: "Reviews diffs", version: null },
      ],
    });
  });

  test("a project turns defaults off and adds its own; the box gets the agents that are on", async () => {
    const { app } = await makeApp({ reposDir: repos.root });
    const s = await login(app);
    await s.call("PUT", "/api/v1/settings/agent-plugins", {
      sources,
      plugins: [
        { agent: "claude", source: "acme", plugin: "formatter", version: null },
        { agent: "qwen", source: "acme", plugin: "formatter", version: null },
      ],
    });
    await s.call("POST", "/api/v1/projects", { name: "Demo", repos: [] });
    const put = await s.call("PUT", "/api/v1/projects/demo/agent-plugins", {
      add: [{ agent: "claude", source: "acme", plugin: "reviewer", version: null }],
      off: ["claude:acme:formatter"],
    });
    expect(put.status).toBe(200);
    expect(put.data.effective.map((p: { key: string; from: string }) => [p.key, p.from])).toEqual([
      ["qwen:acme:formatter", "default"],
      ["claude:acme:reviewer", "project"],
    ]);
    expect(
      put.data.defaults.find((d: { key: string }) => d.key === "claude:acme:formatter").off,
    ).toBe(true);
    // qwen is off in this project: its plugins don't go to the box
    const box = app.services.agents.boxConfig("demo").plugins;
    expect(box).toEqual([
      {
        key: "claude:acme:reviewer",
        agent: "claude",
        kind: "marketplace",
        url: "https://git.example/your-org/claude-plugins.git",
        marketplace: "acme",
        plugin: "reviewer",
        version: null,
      },
    ]);
    // the box reports how it went
    app.services.agentPlugins.report("demo", [
      {
        key: "claude:acme:reviewer",
        state: "failed",
        error: "not found",
        at: "2026-12-03T00:00:00Z",
      },
    ]);
    const info = (await s.call("GET", "/api/v1/projects/demo/agent-plugins")).data;
    expect(info.effective[1].status).toMatchObject({ state: "failed", error: "not found" });
  });
});
