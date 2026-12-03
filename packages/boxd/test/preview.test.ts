import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listeningSockets, scanPorts } from "../src/preview.ts";

const root = mkdtempSync(join(tmpdir(), "agentboxd-proc-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A made-up /proc: processes with parents, command lines, environment and sockets. */
function proc(
  procs: {
    pid: number;
    ppid: number;
    cmd: string[];
    env?: Record<string, string>;
    cwd?: string;
    sockets?: string[];
  }[],
  tcp: { port: number; inode: string; addr?: string; state?: string }[],
  tcp6: { port: number; inode: string }[] = [],
) {
  const dir = mkdtempSync(join(root, "p-"));
  mkdirSync(join(dir, "net"));
  const head =
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
  const line = (i: number, addr: string, port: number, state: string, inode: string) =>
    `   ${i}: ${addr}:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 100 0 0 10 0`;
  writeFileSync(
    join(dir, "net/tcp"),
    head +
      tcp.map((t, i) => line(i, t.addr ?? "00000000", t.port, t.state ?? "0A", t.inode)).join("\n"),
  );
  writeFileSync(
    join(dir, "net/tcp6"),
    head +
      tcp6
        .map((t, i) => line(i, "00000000000000000000000001000000", t.port, "0A", t.inode))
        .join("\n"),
  );
  for (const p of procs) {
    const d = join(dir, String(p.pid));
    mkdirSync(join(d, "fd"), { recursive: true });
    writeFileSync(join(d, "stat"), `${p.pid} (${p.cmd[0]}) S ${p.ppid} 1 1 0 -1`);
    writeFileSync(join(d, "cmdline"), `${p.cmd.join("\0")}\0`);
    writeFileSync(
      join(d, "environ"),
      Object.entries({ PATH: "/usr/bin", ...p.env })
        .map(([k, v]) => `${k}=${v}`)
        .join("\0"),
    );
    if (p.cwd) symlinkSync(p.cwd, join(d, "cwd"));
    (p.sockets ?? []).forEach((inode, i) => {
      symlinkSync(`socket:[${inode}]`, join(d, "fd", String(10 + i)));
    });
  }
  return dir;
}

describe("ports in the box", () => {
  test("reads LISTEN sockets from tcp and tcp6", () => {
    const dir = proc(
      [],
      [
        { port: 8100, inode: "1", addr: "00000000" },
        { port: 5173, inode: "2", addr: "0100007F" },
        { port: 443, inode: "3", state: "01" },
      ],
      [{ port: 3000, inode: "4" }],
    );
    expect(listeningSockets(dir)).toEqual([
      { port: 8100, address: "0.0.0.0", inode: "1" },
      { port: 5173, address: "127.0.0.1", inode: "2" },
      { port: 3000, address: "::1", inode: "4" },
    ]);
  });

  test("decided by the process behind the port, not by its number", () => {
    const dir = proc(
      [
        { pid: 1, ppid: 0, cmd: ["/usr/bin/tini", "--", "entrypoint"] },
        // agentbox's own services
        { pid: 10, ppid: 1, cmd: ["/usr/sbin/sshd", "-D"], sockets: ["22"] },
        { pid: 11, ppid: 1, cmd: ["x11vnc", "-display", ":0"], sockets: ["5900"] },
        { pid: 12, ppid: 1, cmd: ["/usr/local/bin/agentboxd", "run"] },
        // an agent session, its MCP server and the browser it drives
        {
          pid: 20,
          ppid: 12,
          cmd: ["claude-agent-acp"],
          env: { AGENTBOX_SESSION_NAME: "mosaicast" },
        },
        {
          pid: 21,
          ppid: 20,
          cmd: ["npm", "exec", "@playwright/mcp@1"],
          env: { AGENTBOX_SESSION_NAME: "mosaicast" },
          sockets: ["40001"],
        },
        {
          pid: 22,
          ppid: 21,
          cmd: ["/opt/tools/ms-playwright/chromium-1200/chrome", "--remote-debugging-port=0"],
          env: { AGENTBOX_SESSION_NAME: "mosaicast" },
          sockets: ["40002"],
        },
        // what the agent started: a dev server (through a shell)
        {
          pid: 30,
          ppid: 20,
          cmd: ["bash", "-c", "npm run dev"],
          env: { AGENTBOX_SESSION_NAME: "mosaicast" },
        },
        {
          pid: 31,
          ppid: 30,
          cmd: ["node", "node_modules/.bin/vite", "--host", "0.0.0.0"],
          env: { AGENTBOX_SESSION_NAME: "mosaicast" },
          cwd: "/src/web",
          sockets: ["5173"],
        },
        // the user's web terminal
        { pid: 40, ppid: 0, cmd: ["bash", "-l"], env: { AGENTBOX_TERMINAL: "web" } },
        { pid: 41, ppid: 40, cmd: ["python3", "-m", "http.server", "8000"], sockets: ["8000"] },
        // an MCP server registered for the agents (helper plugin)
        { pid: 50, ppid: 20, cmd: ["npx", "-y", "mongodb-mcp-server@latest"], sockets: ["7777"] },
      ],
      [
        { port: 22, inode: "22" },
        { port: 5900, inode: "5900" },
        { port: 40001, inode: "40001" },
        { port: 40002, inode: "40002" },
        { port: 5173, inode: "5173" },
        { port: 8000, inode: "8000" },
        { port: 7777, inode: "7777" },
        // a root process we can't look into: known agentbox port → left out, else "other"
        { port: 21118, inode: "99" },
        { port: 9000, inode: "98" },
      ],
    );
    const found = scanPorts({ proc: dir, mcpCommands: ["npx -y mongodb-mcp-server@latest"] });
    expect(found.map((p) => [p.port, p.origin, p.session])).toEqual([
      [5173, "agent", "mosaicast"],
      [8000, "terminal", null],
      [9000, "other", null],
    ]);
    expect(found[0]).toMatchObject({ pid: 31, cwd: "/src/web" });
  });
});
