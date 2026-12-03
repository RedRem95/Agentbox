import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunnerHello } from "@agentbox/shared";
import type { DockerApi } from "./docker.ts";
import { LABEL } from "./layout.ts";
import { DockerServer, guarded } from "./remote.ts";

/** What both sides sign on connect, so each knows the other holds its key. */
export const challengeText = (runner: string, runnerNonce: string, serverNonce: string) =>
  `agentbox-runner-challenge\n${runner}\n${runnerNonce}\n${serverNonce}`;
export const authText = (runner: string, serverNonce: string, runnerNonce: string) =>
  `agentbox-runner-auth\n${runner}\n${serverNonce}\n${runnerNonce}`;

/** First 24 hex characters of the SHA-256 of a public key (SPKI DER, base64). */
export const keyFingerprint = (publicKeyB64: string) =>
  createHash("sha256").update(Buffer.from(publicKeyB64, "base64")).digest("hex").slice(0, 24);

export const publicKeyOf = (b64: string): KeyObject =>
  createPublicKey({ key: Buffer.from(b64, "base64"), format: "der", type: "spki" });

/** What a runner keeps in its data folder after joining. */
interface Identity {
  serverUrl: string;
  id: string;
  serverId: string;
  /** The server's public key: every connect checks the server signs with it. */
  serverKey: string;
}

export interface RunnerAgentOptions {
  serverUrl: string;
  dataDir: string;
  /** Needed once, for the first start. */
  joinToken?: string;
  name: string;
  /** The machine's Docker (it is limited to this server's objects before use). */
  docker: DockerApi;
  /** This runner's container: it joins the project networks as "agentbox" for the boxes. */
  selfContainer: string | null;
  /** Port of the box proxy (the boxes' AGENTBOX_SERVER_URL points here). */
  proxyPort: number;
  hello: RunnerHello;
  log?: (line: string) => void;
}

/** Paths boxes and snapshot jobs may reach on the server through the runner. */
const PROXIED = ["/api/v1/box/", "/api/v1/snapshots/repo/"];

/**
 * The `runner` role: joins the server once (a one-time token and a new Ed25519 key), then keeps
 * a WebSocket to it. On every connect both sides sign the other's nonce; the server's key is
 * pinned at join (the token carries its fingerprint). Over the socket the server drives this
 * machine's Docker, limited to its own objects (`guarded`). Boxes here reach the server through a
 * small proxy that forwards only the box API and snapshot uploads.
 */
export class RunnerAgent {
  private key: KeyObject | null = null;
  private identity: Identity | null = null;
  private ws: WebSocket | null = null;
  private server: DockerServer | null = null;
  private stopped = false;
  private backoff = 1000;
  private ping: ReturnType<typeof setInterval> | null = null;
  private proxy: ReturnType<typeof Bun.serve> | null = null;
  /** Set once the server welcomed this runner (tests wait for it). */
  connected: Promise<void>;
  private markConnected: () => void = () => {};

  constructor(private readonly o: RunnerAgentOptions) {
    this.connected = new Promise((r) => {
      this.markConnected = r;
    });
  }

  private log(line: string): void {
    (this.o.log ?? ((l) => console.log(`agentbox runner: ${l}`)))(line);
  }

  private file(name: string): string {
    return join(this.o.dataDir, name);
  }

  private privateKey(): KeyObject {
    if (this.key) return this.key;
    const path = this.file("runner.key");
    if (!existsSync(path)) {
      mkdirSync(this.o.dataDir, { recursive: true });
      const { privateKey } = generateKeyPairSync("ed25519");
      writeFileSync(path, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    }
    this.key = createPrivateKey(readFileSync(path, "utf8"));
    return this.key;
  }

  private publicKey(): string {
    return createPublicKey(this.privateKey())
      .export({ type: "spki", format: "der" })
      .toString("base64");
  }

  /** The stored identity, or a new one from the join token. */
  async join(): Promise<Identity> {
    const path = this.file("runner.json");
    if (existsSync(path)) {
      const id = JSON.parse(readFileSync(path, "utf8")) as Identity;
      if (id.serverUrl === this.o.serverUrl) {
        this.identity = id;
        return id;
      }
      this.log(`joined ${id.serverUrl} before; joining ${this.o.serverUrl} now`);
    }
    const token = this.o.joinToken;
    const fp = token?.match(/^abxr_[0-9a-f]{32}_([0-9a-f]{24})$/)?.[1];
    if (!token || !fp) {
      throw new Error("Not joined yet: set AGENTBOX_JOIN_TOKEN (Settings › Runners › Add)");
    }
    const res = await fetch(`${this.o.serverUrl}/api/v1/runner/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token,
        publicKey: this.publicKey(),
        name: this.o.name,
        hello: this.o.hello,
      }),
    });
    if (!res.ok) {
      const msg = ((await res.json().catch(() => null)) as { error?: { message?: string } } | null)
        ?.error?.message;
      throw new Error(`Joining failed: ${msg ?? res.status}`);
    }
    const j = (await res.json()) as { id: string; serverId: string; serverKey: string };
    if (keyFingerprint(j.serverKey) !== fp) {
      throw new Error("The server's key doesn't match the join token: not joining");
    }
    const identity = { serverUrl: this.o.serverUrl, ...j };
    writeFileSync(path, JSON.stringify(identity, null, 2), { mode: 0o600 });
    this.identity = identity;
    this.log(`joined as ${j.id}`);
    return identity;
  }

  async start(): Promise<void> {
    await this.join();
    this.startProxy();
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.ping) clearInterval(this.ping);
    this.server?.close();
    this.ws?.close();
    this.proxy?.stop(true);
  }

  private connect(): void {
    const id = this.identity;
    if (this.stopped || !id) return;
    const nonce = randomBytes(24).toString("base64url");
    const url = `${this.o.serverUrl.replace(/^http/, "ws")}/api/v1/runner/connect?id=${encodeURIComponent(id.id)}&nonce=${nonce}`;
    const ws = new WebSocket(url);
    this.ws = ws;
    let authed = false;
    ws.onmessage = (e) => {
      const data = typeof e.data === "string" ? e.data : "";
      if (authed) {
        this.server?.receive(data);
        return;
      }
      let m: { t?: string; nonce?: string; key?: string; sig?: string; serverId?: string };
      try {
        m = JSON.parse(data);
      } catch {
        return;
      }
      if (m.t === "challenge" && m.nonce && m.key && m.sig) {
        const ok =
          m.key === id.serverKey &&
          verify(
            null,
            Buffer.from(challengeText(id.id, nonce, m.nonce)),
            publicKeyOf(id.serverKey),
            Buffer.from(m.sig, "base64"),
          );
        if (!ok) {
          this.log("the server didn't prove its key: not connecting");
          ws.close();
          return;
        }
        const sig = sign(null, Buffer.from(authText(id.id, m.nonce, nonce)), this.privateKey());
        ws.send(JSON.stringify({ t: "auth", sig: sig.toString("base64"), hello: this.o.hello }));
        return;
      }
      if (m.t === "welcome") {
        authed = true;
        this.backoff = 1000;
        const docker = guarded(this.o.docker, id.serverId, {
          networkReady: (net) => this.joinNetwork(net),
        });
        this.server = new DockerServer(docker, (d) => ws.send(d));
        void this.joinAll(id.serverId);
        this.ping = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "ping" }));
        }, 30_000);
        this.log(`connected to ${this.o.serverUrl}`);
        this.markConnected();
      }
    };
    ws.onclose = (e) => {
      if (this.ping) clearInterval(this.ping);
      this.ping = null;
      this.server?.close();
      this.server = null;
      if (this.stopped) return;
      if (e.code === 4410) {
        this.log("the server removed this runner; join again with a new token");
        this.stopped = true;
        return;
      }
      const wait = this.backoff;
      this.backoff = Math.min(this.backoff * 2, 30_000);
      if (authed) this.log(`disconnected (${e.code}); reconnecting`);
      setTimeout(() => this.connect(), wait);
    };
    ws.onerror = () => {};
  }

  private async joinNetwork(net: string): Promise<void> {
    if (!this.o.selfContainer) return;
    await this.o.docker.connect(net, this.o.selfContainer, ["agentbox"]).catch((e) => {
      this.log(`joining ${net}: ${(e as Error).message}`);
    });
  }

  /** After a restart: back on every project network, so boxes reach the server again. */
  private async joinAll(serverId: string): Promise<void> {
    if (!this.o.selfContainer) return;
    try {
      for (const n of await this.o.docker.listNetworks({ [LABEL.server]: serverId })) {
        await this.joinNetwork(n);
      }
    } catch (e) {
      this.log(`joining networks: ${(e as Error).message}`);
    }
  }

  /** Box traffic to the server: HTTP and the box link's WebSocket, nothing else. */
  private startProxy(): void {
    const target = this.o.serverUrl.replace(/\/+$/, "");
    type Upstream = { up: WebSocket | null; queue: (string | Uint8Array)[] };
    this.proxy = Bun.serve<Upstream, never>({
      port: this.o.proxyPort,
      hostname: "0.0.0.0",
      idleTimeout: 120,
      maxRequestBodySize: 256 * 1024 * 1024,
      fetch: async (req, srv) => {
        const url = new URL(req.url);
        if (url.pathname === "/api/v1/health") {
          return Response.json(
            { ok: this.server !== null, role: "runner" },
            {
              status: this.server ? 200 : 503,
            },
          );
        }
        if (!PROXIED.some((p) => url.pathname.startsWith(p))) {
          return new Response("Not here: this runner only forwards box traffic", { status: 404 });
        }
        if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
          const headers: Record<string, string> = {};
          const auth = req.headers.get("authorization");
          if (auth) headers.authorization = auth;
          const up = new WebSocket(`${target.replace(/^http/, "ws")}${url.pathname}${url.search}`, {
            headers,
          } as unknown as string[]);
          up.binaryType = "arraybuffer";
          const data: Upstream = { up, queue: [] };
          return srv.upgrade(req, { data })
            ? undefined
            : new Response("Upgrade failed", { status: 400 });
        }
        const headers = new Headers(req.headers);
        headers.delete("host");
        const body =
          req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
        return fetch(`${target}${url.pathname}${url.search}`, {
          method: req.method,
          headers,
          body,
          redirect: "manual",
        });
      },
      websocket: {
        open: (ws) => {
          const d = ws.data;
          const up = d.up;
          if (!up) return ws.close();
          up.onopen = () => {
            for (const m of d.queue.splice(0)) up.send(m);
          };
          up.onmessage = (m) =>
            ws.send(typeof m.data === "string" ? m.data : new Uint8Array(m.data as ArrayBuffer));
          up.onclose = (e) => ws.close(e.code === 1005 ? 1000 : e.code, e.reason);
          up.onerror = () => ws.close();
        },
        message: (ws, msg) => {
          const up = ws.data.up;
          const m = typeof msg === "string" ? msg : new Uint8Array(msg);
          if (up?.readyState === WebSocket.OPEN) up.send(m);
          else ws.data.queue.push(m);
        },
        close: (ws) => {
          ws.data.up?.close();
        },
      },
    });
    this.log(`box proxy on port ${this.proxy.port}`);
  }
}
