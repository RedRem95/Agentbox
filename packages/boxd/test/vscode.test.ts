import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { VSCODE_BOX_PORT, type VsCodeState } from "@agentbox/shared";
import { DEFAULT_SETTINGS, engine, OPENVSCODE_VERSION, VsCodeServer } from "../src/vscode.ts";

describe("browser VS Code in the box", () => {
  test("engines: where they go, what they download, how they start", () => {
    const o = engine("/opt/tools", "/home/dev", "openvscode");
    expect(o.dir).toContain(`/opt/tools/vscode/openvscode-server-v${OPENVSCODE_VERSION}-linux-`);
    expect(o.url).toStartWith("https://github.com/gitpod-io/openvscode-server/releases/download/");
    expect(o.settings).toBe("/home/dev/.openvscode-server/data/Machine/settings.json");
    const args = o.args("/code/shop");
    expect(args).toContain("--without-connection-token");
    expect(args.join(" ")).toContain(`--host 127.0.0.1 --port ${VSCODE_BOX_PORT}`);
    expect(args.join(" ")).toContain("--server-base-path /code/shop");

    const m = engine("/opt/tools", "/home/dev", "microsoft");
    expect(m.url).toStartWith("https://update.code.visualstudio.com/latest/cli-alpine-");
    expect(m.args("/code/shop")[0]).toBe("serve-web");
    expect(m.args("/code/shop")).toContain("--accept-server-license-terms");
  });

  test("runs the engine, reports its state, writes default settings once, stops it", async () => {
    const root = mkdtempSync(join(tmpdir(), "agentbox-vscode-"));
    const paths = {
      home: join(root, "home"),
      tools: join(root, "tools"),
      logins: join(root, "logins"),
      run: join(root, "run"),
    };
    // a stand-in engine that answers on the VS Code port
    const eng = engine(paths.tools, paths.home, "openvscode");
    mkdirSync(dirname(eng.bin), { recursive: true });
    writeFileSync(
      eng.bin,
      `#!/usr/bin/env bash\nexec bun -e 'Bun.serve({ hostname: "127.0.0.1", port: ${VSCODE_BOX_PORT}, fetch: () => new Response("ok") })'\n`,
    );
    chmodSync(eng.bin, 0o755);
    mkdirSync(dirname(eng.settings), { recursive: true });

    const states: (VsCodeState | null)[] = [];
    const server = new VsCodeServer(
      paths,
      (s) => states.push(s),
      () => {},
    );
    expect(server.needsInstall("openvscode")).toBe(false);
    expect(server.needsInstall("microsoft")).toBe(true);
    // not installed: nothing to run
    server.apply({ engine: "microsoft", project: "shop" });
    expect(server.current()).toBe("failed");

    server.apply({ engine: "openvscode", project: "shop" });
    for (let i = 0; i < 100 && server.current() !== "ready"; i++) await Bun.sleep(100);
    expect(server.current()).toBe("ready");
    expect(JSON.parse(readFileSync(eng.settings, "utf8"))).toEqual(DEFAULT_SETTINGS);
    expect(await (await fetch(`http://127.0.0.1:${VSCODE_BOX_PORT}/`)).text()).toBe("ok");

    server.apply(null);
    expect(server.current()).toBeNull();
    let down = false;
    for (let i = 0; i < 50 && !down; i++) {
      await Bun.sleep(100);
      down = await fetch(`http://127.0.0.1:${VSCODE_BOX_PORT}/`).then(
        () => false,
        () => true,
      );
    }
    expect(down).toBe(true);
    expect(states).toEqual(["failed", "starting", "ready", null]);
  });
});
