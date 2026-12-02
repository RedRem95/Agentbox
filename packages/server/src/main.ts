#!/usr/bin/env bun
/**
 * Entry point of the agentbox image: `server` (API, MCP later, and the web UI unless --no-ui) or
 * `ui` (the web UI only, pointed at a server).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PORT } from "@agentbox/shared";
import { VERSION } from "@agentbox/shared/version";
import { Hono } from "hono";
import { createApp, mountUi } from "./app.ts";
import { Auth } from "./auth.ts";
import { openDb } from "./db/index.ts";

const USAGE = `agentbox ${VERSION}

Usage:
  agentbox server [--no-ui] [--port N] [--data DIR]
  agentbox ui --server URL [--port N]

Environment:
  AGENTBOX_PORT             port to listen on (default ${DEFAULT_PORT})
  AGENTBOX_HOST             address to bind (default 0.0.0.0)
  AGENTBOX_HOST_NAME        name shown for this machine (default: its hostname)
  AGENTBOX_DATA_DIR         where the database lives (default ./data)
  AGENTBOX_UI_DIR           folder with the built web UI
  AGENTBOX_ADMIN_USER       admin user created on first start (default admin)
  AGENTBOX_ADMIN_PASSWORD   admin password; without it the server prints a setup code
  AGENTBOX_SERVER_URL       server the ui role talks to
  AGENTBOX_GIT_INSTEAD_OF   git URL rewrites, "from=to" separated by spaces (e.g. for a mirror)
`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) {
    console.error(`${name} needs a value`);
    process.exit(2);
  }
  return v;
}

function uiDir(): string | null {
  const dir =
    process.env.AGENTBOX_UI_DIR ?? fileURLToPath(new URL("../../ui/dist", import.meta.url));
  return existsSync(join(dir, "index.html")) ? dir : null;
}

function parseInsteadOf(value: string | undefined): [string, string][] {
  return (value ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .map((pair) => {
      const i = pair.indexOf("=");
      return [pair.slice(0, i), pair.slice(i + 1)] as [string, string];
    })
    .filter(([from, to]) => from && to);
}

async function server(args: string[]) {
  const port = Number(flag(args, "--port") ?? process.env.AGENTBOX_PORT ?? DEFAULT_PORT);
  const dataDir = flag(args, "--data") ?? process.env.AGENTBOX_DATA_DIR ?? "./data";
  const db = openDb(join(dataDir, "agentbox.db"));
  const auth = new Auth(db);
  auth.pruneExpired();
  const code = await auth.bootstrap({
    username: process.env.AGENTBOX_ADMIN_USER ?? "admin",
    password: process.env.AGENTBOX_ADMIN_PASSWORD ?? "",
  });
  const dir = args.includes("--no-ui") ? null : uiDir();
  if (!args.includes("--no-ui") && !dir) {
    console.warn("agentbox: web UI not built (bun run build), serving the API only");
  }
  const app = createApp({
    db,
    auth,
    uiDir: dir,
    git: { insteadOf: parseInsteadOf(process.env.AGENTBOX_GIT_INSTEAD_OF) },
  });
  const s = Bun.serve({
    port,
    hostname: process.env.AGENTBOX_HOST ?? "0.0.0.0",
    fetch: app.fetch,
  });
  console.log(`agentbox ${VERSION} server on http://${s.hostname}:${s.port}`);
  if (code) {
    console.log(
      `agentbox: no admin yet. Open the web UI and use this setup code: ${code}\n` +
        "          (or set AGENTBOX_ADMIN_PASSWORD before the first start)",
    );
  }
}

function ui(args: string[]) {
  const target = (flag(args, "--server") ?? process.env.AGENTBOX_SERVER_URL ?? "").replace(
    /\/+$/,
    "",
  );
  if (!target) {
    console.error("agentbox ui: --server URL (or AGENTBOX_SERVER_URL) is required");
    process.exit(2);
  }
  const dir = uiDir();
  if (!dir) {
    console.error("agentbox ui: web UI not built");
    process.exit(1);
  }
  const port = Number(flag(args, "--port") ?? process.env.AGENTBOX_PORT ?? DEFAULT_PORT);
  const app = new Hono();
  const proxy = async (req: Request) => {
    const url = new URL(req.url);
    const headers = new Headers(req.headers);
    headers.set("x-forwarded-host", url.host);
    headers.set("x-forwarded-proto", url.protocol.replace(":", ""));
    headers.delete("host");
    return fetch(`${target}${url.pathname}${url.search}`, {
      method: req.method,
      headers,
      body: req.body,
      redirect: "manual",
    });
  };
  app.all("/api/*", (c) => proxy(c.req.raw));
  app.get("/openapi.json", (c) => proxy(c.req.raw));
  mountUi(app, dir);
  const s = Bun.serve({ port, hostname: process.env.AGENTBOX_HOST ?? "0.0.0.0", fetch: app.fetch });
  console.log(`agentbox ${VERSION} ui on http://${s.hostname}:${s.port}, server ${target}`);
}

const [role, ...rest] = process.argv.slice(2);
if (role === "server") await server(rest);
else if (role === "ui") ui(rest);
else if (role === "--version" || role === "version") console.log(VERSION);
else {
  console.log(USAGE);
  process.exit(role === "--help" || role === "-h" ? 0 : 2);
}
