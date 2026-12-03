#!/usr/bin/env bun
import { VERSION } from "@agentbox/shared/version";
import { Daemon } from "./daemon.ts";
import { fakeAgentCommand } from "./fake-command.ts";
import { attach } from "./herdr.ts";

/**
 * agentboxd – the agentbox daemon in a box.
 *
 *   agentboxd [daemon]        connect to the server and run agents (started by the entrypoint)
 *   agentboxd mcp             the `agentbox` MCP server (agents start it)
 *   agentboxd attach <id>     open a session's terminal (the web UI's session terminal)
 *   agentboxd fake-agent      an ACP agent for tests and the demo
 *   agentboxd git-credential get     git's credential helper: agentbox's GitHub access
 *   agentboxd git-hook <name> [args] agentbox's git hooks (co-authors), then the repository's
 */

const [cmd = "daemon", ...args] = process.argv.slice(2);
const home = process.env.HOME ?? "/home/dev";
const runDir = process.env.AGENTBOX_RUN_DIR ?? "/run/agentbox";

switch (cmd) {
  case "daemon": {
    const serverUrl = process.env.AGENTBOX_SERVER_URL;
    const token = process.env.AGENTBOX_TOKEN;
    if (!serverUrl || !token) {
      console.error("[agentboxd] AGENTBOX_SERVER_URL and AGENTBOX_TOKEN are needed");
      process.exit(1);
    }
    const fake = process.env.AGENTBOX_FAKE_AGENTS === "1";
    const daemon = new Daemon({
      serverUrl,
      token,
      paths: {
        home,
        tools: process.env.AGENTBOX_TOOLS ?? "/opt/tools",
        logins: process.env.AGENTBOX_LOGINS ?? "/persist/logins",
        run: runDir,
      },
      ...(fake ? { agentCommand: fakeAgentCommand, skipInstalls: true } : {}),
      dryRun: process.env.AGENTBOX_DRY_RUN === "1",
    });
    daemon.start();
    console.error(
      `[agentboxd] ${VERSION} connecting to ${serverUrl}${fake ? " (fake agents)" : ""}`,
    );
    for (const sig of ["SIGTERM", "SIGINT"] as const) {
      process.on(sig, () => {
        void daemon.stop().then(() => process.exit(0));
      });
    }
    break;
  }
  case "mcp": {
    const { runMcp } = await import("./mcp.ts");
    await runMcp();
    break;
  }
  case "attach": {
    const id = args[0];
    if (!id || !/^[a-z0-9]{1,20}$/.test(id)) {
      console.error("usage: agentboxd attach <session>");
      process.exit(2);
    }
    process.exit(await attach(runDir, id));
    break;
  }
  case "fake-agent": {
    const { runFakeAgent } = await import("./fake-agent.ts");
    runFakeAgent();
    break;
  }
  case "git-credential": {
    const { credentialHelper } = await import("./git.ts");
    await credentialHelper(args[0] ?? "", home);
    break;
  }
  case "git-hook": {
    const { runHook } = await import("./git.ts");
    process.exit(await runHook(args[0] ?? "", args.slice(1), home));
    break;
  }
  case "--version":
  case "version":
    console.log(VERSION);
    break;
  default:
    console.error(`unknown command: ${cmd}`);
    process.exit(2);
}
