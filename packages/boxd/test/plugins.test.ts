import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoxPlugin } from "@agentbox/shared";
import { syncPlugins } from "../src/plugins.ts";

const root = mkdtempSync(join(tmpdir(), "agentboxd-plugins-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const claude: BoxPlugin = {
  key: "claude:acme:formatter",
  agent: "claude",
  kind: "marketplace",
  url: "acme/claude-plugins",
  marketplace: "acme",
  plugin: "formatter",
  version: null,
};
const gemini: BoxPlugin = {
  key: "gemini:ext:https://github.com/acme/gemini-docs",
  agent: "gemini",
  kind: "git",
  url: "https://github.com/acme/gemini-docs",
  marketplace: null,
  plugin: "https://github.com/acme/gemini-docs",
  version: "v1.2.0",
};
const opencode: BoxPlugin = {
  key: "opencode:npm:opencode-wakatime",
  agent: "opencode",
  kind: "npm",
  url: "opencode-wakatime",
  marketplace: null,
  plugin: "opencode-wakatime",
  version: "1.0.3",
};

describe("agent plugins in the box", () => {
  test("installs, updates on change, removes only its own", async () => {
    const home = join(root, "a");
    const ran: string[] = [];
    const run = async (cmd: string[]) => {
      ran.push(cmd.join(" "));
      return { code: 0, output: "" };
    };
    const has = (cmd: string) => cmd !== "codex";
    // opencode: a plugin the user put there stays
    mkdirSync(join(home, ".config", "opencode"), { recursive: true });
    writeFileSync(
      join(home, ".config", "opencode", "opencode.json"),
      JSON.stringify({ theme: "dark", plugin: ["my-own-plugin"] }),
    );

    const first = await syncPlugins(home, [claude, gemini, opencode], { run, has });
    expect(first.map((s) => [s.key, s.state])).toEqual([
      [claude.key, "installed"],
      [gemini.key, "installed"],
      [opencode.key, "installed"],
    ]);
    expect(ran).toEqual([
      "claude plugin marketplace add acme/claude-plugins",
      "claude plugin install formatter@acme --scope user",
      "gemini extensions install https://github.com/acme/gemini-docs --ref v1.2.0 --consent",
    ]);
    const cfg = () =>
      JSON.parse(readFileSync(join(home, ".config", "opencode", "opencode.json"), "utf8"));
    expect(cfg()).toEqual({ theme: "dark", plugin: ["my-own-plugin", "opencode-wakatime@1.0.3"] });

    // nothing changed: nothing runs (without the update of the first start)
    ran.length = 0;
    await syncPlugins(home, [claude, gemini, opencode], { run, has });
    expect(ran).toEqual([]);
    // update on start: only what isn't pinned
    await syncPlugins(home, [claude, gemini, opencode], { run, has, update: true });
    expect(ran).toEqual([
      "claude plugin marketplace update acme",
      "claude plugin update formatter@acme",
    ]);

    // a new pin: removed and installed again; the opencode plugin dropped
    ran.length = 0;
    await syncPlugins(home, [claude, { ...gemini, version: "v2.0.0" }], { run, has });
    expect(ran).toEqual([
      "gemini extensions uninstall gemini-docs",
      "gemini extensions install https://github.com/acme/gemini-docs --ref v2.0.0 --consent",
    ]);
    expect(cfg().plugin).toEqual(["my-own-plugin"]);

    // gone from the list: removed
    ran.length = 0;
    await syncPlugins(home, [], { run, has });
    expect(ran).toEqual([
      "claude plugin uninstall formatter@acme",
      "gemini extensions uninstall gemini-docs",
    ]);
  });

  test("failures and agents that aren't installed yet", async () => {
    const home = join(root, "b");
    const run = async (cmd: string[]) =>
      cmd.includes("install") && cmd[0] === "claude"
        ? { code: 1, output: "Plugin formatter not found in marketplace acme" }
        : { code: 0, output: "" };
    const codex: BoxPlugin = {
      ...claude,
      key: "codex:x:y",
      agent: "codex",
      kind: "codex-marketplace",
    };
    const status = await syncPlugins(home, [claude, codex], { run, has: (c) => c === "claude" });
    expect(status[0]).toMatchObject({
      state: "failed",
      error: "claude plugin install: Plugin formatter not found in marketplace acme",
    });
    expect(status[1]).toMatchObject({
      state: "waiting",
      error: "codex is not installed in this box yet",
    });
    // a failed install is tried again next time
    const again = await syncPlugins(home, [claude], {
      run: async () => ({ code: 0, output: "" }),
      has: () => true,
    });
    expect(again[0]?.state).toBe("installed");
  });
});
