import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoxConfig } from "@agentbox/shared";
import {
  antigravityApiKey,
  codexToml,
  credentialFiles,
  registerMcp,
  replaceBlock,
  syncLogins,
  writeInstructions,
} from "../src/index.ts";

const root = mkdtempSync(join(tmpdir(), "agentboxd-setup-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const paths = (name: string) => {
  const base = join(root, name);
  const p = {
    home: join(base, "home"),
    tools: join(base, "tools"),
    logins: join(base, "logins"),
    run: join(base, "run"),
  };
  for (const d of Object.values(p)) mkdirSync(d, { recursive: true });
  return p;
};

const mcp: BoxConfig["mcp"] = {
  agentbox: { command: "agentboxd", args: ["mcp"], env: {} },
  "web db": { url: "http://db:8080/mcp" },
  browser: { command: "npx", args: ["-y", "@playwright/mcp@1"], env: { DISPLAY: ":0" } },
};

describe("box setup", () => {
  test("the managed block replaces itself and keeps the user's text", () => {
    const once = replaceBlock("# Mine\n\nkeep this\n", "agentbox v1");
    expect(once).toBe(
      "# Mine\n\nkeep this\n\n<!-- agentbox:begin -->\nagentbox v1\n<!-- agentbox:end -->\n",
    );
    const twice = replaceBlock(`${once}after\n`, "agentbox v2");
    expect(twice).toContain("keep this");
    expect(twice).toContain("agentbox v2");
    expect(twice).not.toContain("agentbox v1");
    expect(twice.endsWith("after\n")).toBe(true);
  });

  test("instructions go into every agent's file", () => {
    const p = paths("instr");
    mkdirSync(join(p.home, ".claude"), { recursive: true });
    writeFileSync(join(p.home, ".claude/CLAUDE.md"), "My own rules\n");
    writeInstructions(p, {
      instructions: "# agentbox\nhello\n",
      agents: [
        { id: "claude", instructions: ".claude/CLAUDE.md" },
        { id: "codex", instructions: ".codex/AGENTS.md" },
      ],
    } as BoxConfig);
    expect(readFileSync(join(p.home, ".claude/CLAUDE.md"), "utf8")).toStartWith(
      "My own rules\n\n<!-- agentbox:begin -->",
    );
    expect(readFileSync(join(p.home, ".codex/AGENTS.md"), "utf8")).toContain("hello");
  });

  test("MCP servers in each agent's own format; earlier ones are replaced", () => {
    const p = paths("mcp");
    writeFileSync(
      join(p.home, ".claude.json"),
      JSON.stringify({ mcpServers: { mine: { command: "x" } } }),
    );
    registerMcp(p, "claude", mcp);
    registerMcp(p, "claude", { agentbox: mcp.agentbox as BoxConfig["mcp"][string] });
    const claude = JSON.parse(readFileSync(join(p.home, ".claude.json"), "utf8"));
    expect(Object.keys(claude.mcpServers).sort()).toEqual(["agentbox", "mine"]);
    expect(claude.mcpServers.agentbox).toEqual({
      type: "stdio",
      command: "agentboxd",
      args: ["mcp"],
      env: {},
    });
    expect(claude.hasCompletedOnboarding).toBe(true);
    expect(statSync(join(p.home, ".claude.json")).mode & 0o777).toBe(0o600);

    registerMcp(p, "opencode", mcp);
    const oc = JSON.parse(readFileSync(join(p.home, ".config/opencode/opencode.json"), "utf8"));
    expect(oc.mcp["web db"]).toEqual({ type: "remote", url: "http://db:8080/mcp", enabled: true });
    expect(oc.mcp.browser.command).toEqual(["npx", "-y", "@playwright/mcp@1"]);

    registerMcp(p, "gemini", mcp);
    const g = JSON.parse(readFileSync(join(p.home, ".gemini/settings.json"), "utf8"));
    expect(g.mcpServers["web db"]).toEqual({ httpUrl: "http://db:8080/mcp" });

    registerMcp(p, "antigravity", mcp);
    const agy = JSON.parse(readFileSync(join(p.home, ".gemini/config/mcp_config.json"), "utf8"));
    expect(agy.mcpServers["web db"]).toEqual({ serverUrl: "http://db:8080/mcp" });
    expect(agy.mcpServers.agentbox).toEqual({ command: "agentboxd", args: ["mcp"], env: {} });
  });

  test("codex: a TOML block", () => {
    expect(codexToml(mcp)).toBe(
      [
        "[mcp_servers.agentbox]",
        'command = "agentboxd"',
        'args = ["mcp"]',
        "",
        '[mcp_servers."web db"]',
        'url = "http://db:8080/mcp"',
        "",
        "[mcp_servers.browser]",
        'command = "npx"',
        'args = ["-y", "@playwright/mcp@1"]',
        "[mcp_servers.browser.env]",
        'DISPLAY = ":0"',
        "",
      ].join("\n"),
    );
    const p = paths("codex");
    mkdirSync(join(p.home, ".codex"), { recursive: true });
    writeFileSync(join(p.home, ".codex/config.toml"), 'model = "o4"\n');
    registerMcp(p, "codex", mcp);
    registerMcp(p, "codex", mcp);
    const toml = readFileSync(join(p.home, ".codex/config.toml"), "utf8");
    expect(toml).toStartWith('model = "o4"\n');
    expect(toml.match(/\[mcp_servers\.agentbox\]/g)).toHaveLength(1);
  });

  test("logins: newer files win, in both directions", () => {
    const a = paths("box-a");
    const b = { ...paths("box-b"), logins: a.logins };
    mkdirSync(join(a.home, ".codex"), { recursive: true });
    writeFileSync(join(a.home, ".codex/auth.json"), '{"token":"one"}');
    expect(syncLogins(a, () => {})).toEqual(["codex"]);
    // Another box gets it.
    expect(syncLogins(b, () => {})).toEqual(["codex"]);
    expect(readFileSync(join(b.home, ".codex/auth.json"), "utf8")).toBe('{"token":"one"}');
    expect(statSync(join(b.home, ".codex/auth.json")).mode & 0o777).toBe(0o600);
    // A refreshed token there travels back.
    writeFileSync(join(b.home, ".codex/auth.json"), '{"token":"two"}');
    const later = new Date(Date.now() + 5000);
    utimesSync(join(b.home, ".codex/auth.json"), later, later);
    syncLogins(b, () => {});
    syncLogins(a, () => {});
    expect(readFileSync(join(a.home, ".codex/auth.json"), "utf8")).toBe('{"token":"two"}');
  });

  test("logins named by pattern: the matching files on either side, shared like the others", () => {
    const a = paths("agy-a");
    const b = { ...paths("agy-b"), logins: a.logins };
    const dir = join(a.home, ".gemini/antigravity-cli");
    mkdirSync(join(dir, "conversations"), { recursive: true });
    writeFileSync(join(dir, "oauth-token.json"), '{"t":1}');
    writeFileSync(join(dir, "settings.json"), "{}");
    expect(credentialFiles(".gemini/antigravity-cli/*token*", [a.home, b.home])).toEqual([
      ".gemini/antigravity-cli/oauth-token.json",
    ]);
    expect(credentialFiles(".codex/auth.json", [a.home])).toEqual([".codex/auth.json"]);
    expect(syncLogins(a, () => {})).toContain("antigravity");
    expect(syncLogins(b, () => {})).toContain("antigravity");
    expect(readFileSync(join(b.home, ".gemini/antigravity-cli/oauth-token.json"), "utf8")).toBe(
      '{"t":1}',
    );
    expect(() => statSync(join(b.home, ".gemini/antigravity-cli/settings.json"))).toThrow();
  });

  test("antigravity uses a stored Gemini API key; agentbox only takes back what it set", () => {
    const p = paths("agy-key");
    const config = {
      agents: [{ id: "antigravity", enabled: true }],
    } as unknown as BoxConfig;
    const file = join(p.home, ".gemini/antigravity-cli/settings.json");
    const settings = () => JSON.parse(readFileSync(file, "utf8"));
    antigravityApiKey(p, config, true);
    expect(settings().modelProvider).toBe("gemini");
    antigravityApiKey(p, config, false);
    expect(settings().modelProvider).toBeUndefined();
    // The user's own choice stays.
    writeFileSync(file, '{"modelProvider":"vertex","colorScheme":"dark"}');
    antigravityApiKey(p, config, true);
    antigravityApiKey(p, config, false);
    expect(settings()).toEqual({ modelProvider: "vertex", colorScheme: "dark" });
  });
});
