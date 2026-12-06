import { randomBytes } from "node:crypto";
import { VSCODE_BOX_PORT, vscodeBasePath } from "@agentbox/shared";
import type { Socket } from "bun";
import { Hono } from "hono";
import { upgradeWebSocket } from "hono/bun";
import { getCookie, setCookie } from "hono/cookie";

/**
 * VS Code in the browser, on its own port: what it serves comes from the box, so it must not run
 * on the web UI's origin (it would act with the user's agentbox session). The web UI's
 * `/api/v1/projects/<id>/code/open` hands out a one-time ticket; the code port turns it into a
 * cookie for that project's path and passes requests through the box's link to the VS Code server
 * inside the box.
 */
export interface CodeOptions {
  port: number;
  /** How browsers reach the code port (AGENTBOX_CODE_URL); null: the web UI's host on `port`. */
  url: string | null;
}

export const TICKET_PARAM = "agentbox-ticket";
const TICKET_MS = 60_000;

interface Ticket {
  project: string;
  parent: string;
  expires: number;
}

/** One-time tickets and the sessions they turn into, each tied to a web UI session. */
export class CodeGate {
  private tickets = new Map<string, Ticket>();
  private sessions = new Map<string, { project: string; parent: string }>();

  constructor(
    /** Whether the web UI session is still signed in. */
    private valid: (parent: string) => boolean,
    private now = () => Date.now(),
  ) {}

  issue(project: string, parent: string): string {
    const t = this.now();
    for (const [k, v] of this.tickets) if (v.expires < t) this.tickets.delete(k);
    const id = randomBytes(24).toString("base64url");
    this.tickets.set(id, { project, parent, expires: t + TICKET_MS });
    return id;
  }

  /** A session for the ticket, or null when it is unknown, used, expired or for another project. */
  redeem(ticket: string, project: string): string | null {
    const t = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (!t || t.expires < this.now() || t.project !== project || !this.valid(t.parent)) return null;
    const id = randomBytes(24).toString("base64url");
    this.sessions.set(id, { project, parent: t.parent });
    return id;
  }

  check(session: string, project: string): boolean {
    const s = this.sessions.get(session);
    if (!s || s.project !== project) return false;
    if (this.valid(s.parent)) return true;
    this.sessions.delete(session);
    return false;
  }
}

type Tunnel = { send(d: Uint8Array): void; close(): void };
type OpenTunnel = (
  project: string,
  port: number,
  t: { onData: (d: Uint8Array) => void; onClose: () => void },
) => Tunnel;

interface BridgeSocket {
  tunnel: Tunnel | null;
  pending: Uint8Array[];
}

/** Writes all of `d`, keeping what the socket did not take for its next drain. */
function write(sock: Socket<BridgeSocket>, d: Uint8Array): void {
  if (sock.data.pending.length) {
    sock.data.pending.push(d);
    return;
  }
  const n = sock.write(d);
  if (n < d.length) sock.data.pending.push(d.subarray(Math.max(n, 0)));
}

function flush(sock: Socket<BridgeSocket>): void {
  const q = sock.data.pending;
  while (q.length) {
    const d = q[0] as Uint8Array;
    const n = sock.write(d);
    if (n < d.length) {
      q[0] = d.subarray(Math.max(n, 0));
      return;
    }
    q.shift();
  }
}

/**
 * A local TCP port per project that leads to the VS Code server in its box, so plain fetch and
 * WebSocket clients can talk to it: every connection opens a tunnel over the box's link.
 */
export class BoxBridge {
  private ports = new Map<string, number>();

  constructor(private openTunnel: OpenTunnel) {}

  port(project: string): number {
    const known = this.ports.get(project);
    if (known) return known;
    const openTunnel = this.openTunnel;
    const server = Bun.listen<BridgeSocket>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(sock) {
          sock.data = { tunnel: null, pending: [] };
          try {
            sock.data.tunnel = openTunnel(project, VSCODE_BOX_PORT, {
              onData: (d) => write(sock, d),
              onClose: () => sock.end(),
            });
          } catch {
            sock.end();
          }
        },
        data(sock, d) {
          sock.data.tunnel?.send(new Uint8Array(d));
        },
        drain(sock) {
          flush(sock);
        },
        close(sock) {
          sock.data.tunnel?.close();
        },
        error(sock) {
          sock.data.tunnel?.close();
        },
      },
    });
    this.ports.set(project, server.port);
    return server.port;
  }
}

const HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
];

const cookieName = (project: string) => `agentbox_code_${project}`;

/** The request's cookies without agentbox's own. */
function upstreamCookies(header: string | undefined): string {
  return (header ?? "")
    .split(";")
    .map((c) => c.trim())
    .filter((c) => c && !c.startsWith("agentbox"))
    .join("; ");
}

function page(status: number, text: string): Response {
  const body = `<!doctype html><meta charset="utf-8"><title>VS Code</title><body style="font:15px system-ui;margin:40px;max-width:560px"><p>${text}</p></body>`;
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

export interface CodeAppDeps {
  gate: CodeGate;
  bridge: Pick<BoxBridge, "port">;
  /** Whether the project has the browser VS Code switched on (false for unknown projects). */
  enabled: (project: string) => boolean;
}

/** The code port's app: tickets, then everything under /code/<project>/ to that box. */
export function codeApp({ gate, bridge, enabled }: CodeAppDeps) {
  const app = new Hono();

  app.get("/code/:id", (c) => c.redirect(`${vscodeBasePath(c.req.param("id"))}/`, 302));

  app.use("/code/:id/*", async (c, next) => {
    const id = c.req.param("id") as string;
    if (!enabled(id)) return page(404, "VS Code in the browser is off for this project.");
    const url = new URL(c.req.url);
    const ticket = url.searchParams.get(TICKET_PARAM);
    if (ticket) {
      const session = gate.redeem(ticket, id);
      if (!session) return page(401, "This link has expired. Open VS Code again from agentbox.");
      setCookie(c, cookieName(id), session, {
        path: `${vscodeBasePath(id)}/`,
        httpOnly: true,
        sameSite: "Lax",
        secure: c.req.header("x-forwarded-proto") === "https" || url.protocol === "https:",
      });
      url.searchParams.delete(TICKET_PARAM);
      return c.redirect(`${url.pathname}${url.search}`, 302);
    }
    const session = getCookie(c, cookieName(id));
    if (!session || !gate.check(session, id)) {
      return page(401, "Signed out. Open VS Code again from agentbox.");
    }
    await next();
  });

  app.get(
    "/code/:id/*",
    upgradeWebSocket((c) => {
      const id = c.req.param("id") as string;
      const url = new URL(c.req.url);
      const headers: Record<string, string> = {
        "x-forwarded-host": c.req.header("host") ?? url.host,
        "x-forwarded-proto": url.protocol.replace(":", ""),
      };
      const origin = c.req.header("origin");
      if (origin) headers.origin = origin;
      const cookies = upstreamCookies(c.req.header("cookie"));
      if (cookies) headers.cookie = cookies;
      let upstream: WebSocket | null = null;
      const queue: (string | ArrayBuffer)[] = [];
      return {
        onOpen(_e, ws) {
          const target = `ws://127.0.0.1:${bridge.port(id)}${url.pathname}${url.search}`;
          upstream = new WebSocket(target, { headers } as unknown as string[]);
          upstream.binaryType = "arraybuffer";
          upstream.onopen = () => {
            for (const m of queue.splice(0)) upstream?.send(m);
          };
          upstream.onmessage = (m) => ws.send(m.data as ArrayBuffer);
          upstream.onclose = (e) => ws.close(e.code === 1005 ? 1000 : e.code, e.reason);
          upstream.onerror = () => ws.close(1011, "VS Code is not reachable");
        },
        onMessage(e) {
          const d = e.data as string | ArrayBuffer | Blob;
          const data = d instanceof Blob ? null : d;
          if (data === null) {
            void (d as Blob).arrayBuffer().then((b) => {
              if (upstream?.readyState === WebSocket.OPEN) upstream.send(b);
              else queue.push(b);
            });
            return;
          }
          if (upstream?.readyState === WebSocket.OPEN) upstream.send(data);
          else queue.push(data);
        },
        onClose() {
          upstream?.close();
        },
      };
    }),
  );

  app.all("/code/:id/*", async (c) => {
    const id = c.req.param("id") as string;
    const url = new URL(c.req.url);
    const headers = new Headers(c.req.raw.headers);
    for (const h of HOP) headers.delete(h);
    // The body passes through as it is: no compression the client did not ask the box for.
    headers.delete("accept-encoding");
    const cookies = upstreamCookies(c.req.header("cookie"));
    if (cookies) headers.set("cookie", cookies);
    else headers.delete("cookie");
    headers.set("x-forwarded-host", c.req.header("host") ?? url.host);
    headers.set("x-forwarded-proto", url.protocol.replace(":", ""));
    const method = c.req.method;
    let res: Response;
    try {
      res = await fetch(`http://127.0.0.1:${bridge.port(id)}${url.pathname}${url.search}`, {
        method,
        headers,
        body: method === "GET" || method === "HEAD" ? undefined : c.req.raw.body,
        redirect: "manual",
        duplex: "half",
      });
    } catch {
      return page(
        502,
        "VS Code is not reachable. The box may be stopped, or VS Code is still starting.",
      );
    }
    const out = new Headers(res.headers);
    for (const h of [...HOP, "content-encoding", "content-length"]) out.delete(h);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
  });

  app.all("*", () => page(404, "Nothing here. Open VS Code from agentbox."));
  return app;
}

/** Where the browser goes for a project's VS Code: AGENTBOX_CODE_URL, or the request's host. */
export function codeOrigin(
  code: CodeOptions,
  req: { url: string; header(n: string): string | undefined },
): string {
  if (code.url) return code.url.replace(/\/+$/, "");
  const proto = req.header("x-forwarded-proto") ?? new URL(req.url).protocol.replace(":", "");
  const host = req.header("x-forwarded-host") ?? req.header("host") ?? new URL(req.url).host;
  const u = new URL(`${proto}://${host}`);
  u.port = String(code.port);
  return u.origin;
}
