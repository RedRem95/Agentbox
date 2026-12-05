import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  VSCODE_BOX_PORT,
  type VsCodeEngine,
  type VsCodeState,
  vscodeBasePath,
} from "@agentbox/shared";
import type { Subprocess } from "bun";
import { run, type SetupPaths } from "./setup.ts";

/** The OpenVSCode Server release boxes install. */
export const OPENVSCODE_VERSION = "1.109.5";

const arch = () => (process.arch === "arm64" ? "arm64" : "x64");

/**
 * Machine settings for a box's VS Code, written once (people's own changes stay): agentbox has its
 * own agents, and nothing phones home.
 */
export const DEFAULT_SETTINGS = {
  "chat.disableAIFeatures": true,
  "telemetry.telemetryLevel": "off",
};

export interface Engine {
  /** Where its machine settings live (in the box's home). */
  settings: string;
  /** Where it is installed (in the tools volume, so it stays across recreates). */
  dir: string;
  url: string;
  /** Leading folders to drop when unpacking. */
  strip: number;
  bin: string;
  args: (basePath: string) => string[];
}

const common = (base: string) => [
  "--host",
  "127.0.0.1",
  "--port",
  String(VSCODE_BOX_PORT),
  "--without-connection-token",
  "--server-base-path",
  base,
];

export function engine(tools: string, home: string, e: VsCodeEngine): Engine {
  const root = join(tools, "vscode");
  if (e === "microsoft") {
    const dir = join(root, `code-cli-${arch()}`);
    return {
      settings: join(home, ".vscode-server", "data", "Machine", "settings.json"),
      dir,
      url: `https://update.code.visualstudio.com/latest/cli-alpine-${arch()}/stable`,
      strip: 0,
      bin: join(dir, "code"),
      args: (base) => ["serve-web", ...common(base), "--accept-server-license-terms"],
    };
  }
  const name = `openvscode-server-v${OPENVSCODE_VERSION}-linux-${arch()}`;
  const dir = join(root, name);
  return {
    settings: join(home, ".openvscode-server", "data", "Machine", "settings.json"),
    dir,
    url: `https://github.com/gitpod-io/openvscode-server/releases/download/openvscode-server-v${OPENVSCODE_VERSION}/${name}.tar.gz`,
    strip: 1,
    bin: join(dir, "bin", "openvscode-server"),
    args: (base) => [...common(base), "--telemetry-level", "off"],
  };
}

/**
 * Runs the browser VS Code in the box: installs it once into the tools volume, starts it on
 * 127.0.0.1 (the server reaches it through the box's link), restarts it when it stops and says
 * what it is doing.
 */
export class VsCodeServer {
  private proc: Subprocess | null = null;
  private want: { engine: VsCodeEngine; base: string } | null = null;
  private state: VsCodeState | null = null;
  private restarts = 0;

  constructor(
    private paths: SetupPaths,
    private report: (s: VsCodeState | null) => void,
    private log: (m: string) => void,
  ) {}

  current(): VsCodeState | null {
    return this.state;
  }

  private set(s: VsCodeState | null): void {
    if (s === this.state) return;
    this.state = s;
    this.report(s);
  }

  needsInstall(e: VsCodeEngine): boolean {
    return !existsSync(engine(this.paths.tools, this.paths.home, e).bin);
  }

  /** Downloads and unpacks the engine; older OpenVSCode Server releases go. */
  async install(e: VsCodeEngine, log: (m: string) => void): Promise<boolean> {
    const eng = engine(this.paths.tools, this.paths.home, e);
    this.set("installing");
    log(`installing VS Code from ${eng.url}`);
    mkdirSync(join(this.paths.tools, "vscode"), { recursive: true });
    const ok = await run(
      [
        "bash",
        "-c",
        'set -eo pipefail; rm -rf "$1.partial"; mkdir -p "$1.partial"; curl -fsSL "$2" | tar -xz -C "$1.partial" --strip-components="$3"; rm -rf "$1"; mv "$1.partial" "$1"',
        "install-vscode",
        eng.dir,
        eng.url,
        String(eng.strip),
      ],
      log,
    );
    if (!ok) {
      this.set("failed");
      return false;
    }
    const root = join(this.paths.tools, "vscode");
    for (const d of readdirSync(root)) {
      if (d.startsWith("openvscode-server-") && join(root, d) !== eng.dir && e === "openvscode") {
        rmSync(join(root, d), { recursive: true, force: true });
      }
    }
    return true;
  }

  /** Runs what the configuration asks for: nothing, or the engine for this project. */
  apply(want: { engine: VsCodeEngine; project: string } | null): void {
    const next = want ? { engine: want.engine, base: vscodeBasePath(want.project) } : null;
    if (JSON.stringify(next) === JSON.stringify(this.want) && (this.proc || !next)) return;
    this.stop();
    this.want = next;
    this.restarts = 0;
    if (!next) {
      this.set(null);
      return;
    }
    if (this.needsInstall(next.engine)) {
      this.set("failed");
      return;
    }
    this.start();
  }

  private start(): void {
    const w = this.want;
    if (!w) return;
    const eng = engine(this.paths.tools, this.paths.home, w.engine);
    this.set("starting");
    if (!existsSync(eng.settings)) {
      mkdirSync(dirname(eng.settings), { recursive: true });
      writeFileSync(eng.settings, `${JSON.stringify(DEFAULT_SETTINGS, null, 2)}\n`);
    }
    mkdirSync(this.paths.run, { recursive: true });
    const out = openSync(join(this.paths.run, "vscode.log"), "a");
    // its own process group, so stopping it also stops the node processes it starts
    const p = Bun.spawn(["setsid", eng.bin, ...eng.args(w.base)], {
      cwd: this.paths.home,
      env: { ...process.env },
      stdout: out,
      stderr: out,
    });
    closeSync(out);
    this.proc = p;
    void this.waitReady(p, w.base);
    void p.exited.then((code) => {
      if (this.proc !== p) return;
      this.proc = null;
      this.log(`VS Code stopped (${code})`);
      if (this.restarts++ < 5) {
        this.set("starting");
        setTimeout(() => {
          if (this.want === w && !this.proc) this.start();
        }, 3000);
      } else {
        this.set("failed");
      }
    });
  }

  /** "ready" once it answers; Microsoft's downloads its server first, so this can take a while. */
  private async waitReady(p: Subprocess, base: string): Promise<void> {
    for (let i = 0; i < 300 && this.proc === p; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${VSCODE_BOX_PORT}${base}/`, {
          redirect: "manual",
        });
        if (r.status < 500) {
          if (this.proc === p) {
            this.restarts = 0;
            this.set("ready");
          }
          return;
        }
      } catch {
        // not listening yet
      }
      await Bun.sleep(1000);
    }
  }

  stop(): void {
    const p = this.proc;
    this.proc = null;
    if (!p) return;
    try {
      process.kill(-p.pid, "SIGTERM");
    } catch {
      p.kill();
    }
  }
}
