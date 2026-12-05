import { describe, expect, test } from "bun:test";
import {
  formatMemory,
  isRepoUrl,
  parseAgentboxFile,
  parseMemoryGb,
  parseSetupSteps,
  pendingSections,
  repoKey,
  repoNameFromUrl,
  slugify,
  toolchainLabel,
} from "../src/index.ts";

describe("repository URLs", () => {
  test.each([
    ["https://github.com/you/repo.git", true],
    ["http://gitea.lan:3000/you/repo", true],
    ["git@github.com:you/repo.git", true],
    ["ssh://git@github.com:22/you/repo.git", true],
    ["file:///etc", false],
    ["/home/me/repo", false],
    ["ext::sh -c touch% /tmp/x", false],
    ["-uhttps://x/y", false],
    ["https://github.com/you/repo.git?x=1", false],
  ])("%s → %p", (url, ok) => expect(isRepoUrl(url)).toBe(ok));

  test("names and keys", () => {
    expect(repoNameFromUrl("git@github.com:you/my-repo.git")).toBe("my-repo");
    expect(repoNameFromUrl("https://github.com/you/app/")).toBe("app");
    expect(repoKey("git@github.com:You/App.git")).toBe(repoKey("https://github.com/you/app"));
    expect(slugify("My Project ✨ 2")).toBe("my-project-2");
    expect(slugify("✨")).toBe("project");
  });
});

describe("units", () => {
  test("memory", () => {
    expect(parseMemoryGb("8g")).toBe(8);
    expect(parseMemoryGb("512m")).toBe(0.5);
    expect(parseMemoryGb("4.5G")).toBe(4.5);
    expect(parseMemoryGb("lots")).toBeNull();
    expect(formatMemory(8)).toBe("8g");
    expect(formatMemory(0.5)).toBe("512m");
  });
  test("toolchain labels", () => {
    expect(toolchainLabel("python@3.12")).toBe("Python 3.12");
    expect(toolchainLabel("android-sdk")).toBe("Android SDK");
    expect(toolchainLabel("zig@0.13")).toBe("zig 0.13");
  });
});

describe(".agentbox.yaml", () => {
  test("valid file with an unknown key", () => {
    const { file, warnings } = parseAgentboxFile("version: 1\nproject: { name: x }\nfoo: 1\n");
    expect(file.project?.name).toBe("x");
    expect(warnings).toEqual(['Unknown key "foo" ignored.']);
  });
  test("errors name the key", () => {
    expect(() => parseAgentboxFile("version: 1\nrepos: [{ url: /etc }]\n")).toThrow("repos.0.url");
    expect(() => parseAgentboxFile("- a\n")).toThrow("mapping");
  });
  test("sections not applied yet", () => {
    const { file } = parseAgentboxFile(
      "version: 1\nagents:\n  claude: { start: both }\n  codex: { enabled: false }\nhelpers:\n  db: { plugin: postgres }\n",
    );
    // Agents are applied since milestone 3; only tasks are kept.
    expect(pendingSections(file)).toEqual([]);
    expect(() =>
      parseAgentboxFile("version: 1\nagents: { claude: { start: everywhere } }\n"),
    ).toThrow("agents.claude.start");
  });
});

describe("setup steps", () => {
  test("read from a box's health check output", () => {
    const line = JSON.stringify({
      steps: [
        { label: "Install Node 22", state: "done" },
        { label: "Clone app", state: "running" },
      ],
    });
    expect(parseSetupSteps(`${line}\n`)).toEqual([
      { label: "Install Node 22", state: "done", detail: null },
      { label: "Clone app", state: "running", detail: null },
    ]);
    // the check also prints errors before it; older box images print nothing
    expect(parseSetupSteps(`cat: no such file\n${line}`)).toHaveLength(2);
    expect(parseSetupSteps("")).toEqual([]);
    expect(parseSetupSteps(null)).toEqual([]);
    expect(parseSetupSteps('{"steps": [{"label": "x", "state": "unknown"}]}')).toEqual([]);
    expect(parseSetupSteps("{not json")).toEqual([]);
  });
});
