import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LinkSession } from "@agentbox/shared";

/**
 * Sessions in the terminal: each one gets a tab in herdr's "agents" workspace, labelled with the
 * session name, running the agent's own terminal UI on the same session. herdr keeps it running
 * when the browser closes; `agentboxd attach` focuses the tab and attaches.
 */

const WORKSPACE = "agents";

interface HerdrResult {
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
}

async function herdr(args: string[]): Promise<HerdrResult> {
  const p = Bun.spawn(["herdr", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  const code = await p.exited;
  try {
    return JSON.parse(out) as HerdrResult;
  } catch {
    // Some commands (send-text, send-keys) print nothing on success.
    if (code === 0) return { result: {} };
    return { error: { code: "output", message: (err || out).trim() || "herdr failed" } };
  }
}

function check(r: HerdrResult): Record<string, unknown> {
  if (r.error) throw new Error(`herdr: ${r.error.message}`);
  return r.result ?? {};
}

interface Tab {
  tab_id: string;
  label: string;
  workspace_id: string;
}

async function workspace(): Promise<string> {
  const list = check(await herdr(["workspace", "list"])).workspaces as
    | { workspace_id: string; label: string }[]
    | undefined;
  const found = list?.find((w) => w.label === WORKSPACE);
  if (found) return found.workspace_id;
  const r = check(
    await herdr(["workspace", "create", "--cwd", "/src", "--label", WORKSPACE, "--no-focus"]),
  );
  return (r.workspace as { workspace_id: string }).workspace_id;
}

async function findTab(label: string): Promise<Tab | null> {
  const tabs = (check(await herdr(["tab", "list"])).tabs as Tab[] | undefined) ?? [];
  return tabs.find((t) => t.label === label) ?? null;
}

const shellQuote = (s: string) =>
  /^[A-Za-z0-9_./:@=-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;

export class Terminals {
  constructor(private runDir: string) {}

  private file(id: string) {
    return join(this.runDir, "sessions", `${id}.json`);
  }

  /** Opens (or finds) the session's tab and starts the agent's terminal UI in it. */
  async open(s: LinkSession, acpSessionId: string | null): Promise<void> {
    let tab = await findTab(s.name);
    if (!tab) {
      const ws = await workspace();
      const r = check(
        await herdr([
          "tab",
          "create",
          "--workspace",
          ws,
          "--cwd",
          s.cwd,
          "--label",
          s.name,
          "--env",
          `AGENTBOX_SESSION=${s.id}`,
          "--env",
          `AGENTBOX_SESSION_NAME=${s.name}`,
          ...Object.entries(s.env ?? {}).flatMap(([k, v]) => ["--env", `${k}=${v}`]),
          "--no-focus",
        ]),
      );
      tab = r.tab as Tab;
      this.remember(s, tab);
      const pane = (r.root_pane as { pane_id: string }).pane_id;
      const id = acpSessionId ?? s.acpSessionId;
      const cmd = id && s.tuiResume ? s.tuiResume.map((a) => a.replace("{id}", id)) : s.tui;
      check(await herdr(["pane", "send-text", pane, cmd.map(shellQuote).join(" ")]));
      check(await herdr(["pane", "send-keys", pane, "Enter"]));
    }
    this.remember(s, tab);
  }

  private remember(s: LinkSession, tab: Tab): void {
    mkdirSync(join(this.runDir, "sessions"), { recursive: true });
    writeFileSync(this.file(s.id), JSON.stringify({ tab: tab.tab_id, name: s.name }));
  }

  /** Closes the session's tab (the agent's terminal UI ends with it). */
  async close(id: string): Promise<void> {
    const f = this.file(id);
    if (!existsSync(f)) return;
    const { name } = JSON.parse(readFileSync(f, "utf8")) as { name: string };
    rmSync(f, { force: true });
    const tab = await findTab(name);
    if (tab) await herdr(["tab", "close", tab.tab_id]);
  }
}

/** `agentboxd attach <session>`: focus the session's tab and attach to herdr. */
export async function attach(runDir: string, id: string): Promise<number> {
  const f = join(runDir, "sessions", `${id}.json`);
  if (!existsSync(f)) {
    process.stdout.write(
      '\r\nThis session isn\'t open in the terminal. Use "Terminal" on the session in the web UI.\r\n',
    );
    return 1;
  }
  const { name } = JSON.parse(readFileSync(f, "utf8")) as { name: string };
  const tab = await findTab(name);
  if (tab) await herdr(["tab", "focus", tab.tab_id]);
  const p = Bun.spawn(["herdr"], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  return await p.exited;
}
