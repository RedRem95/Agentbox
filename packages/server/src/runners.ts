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
import {
  authText,
  challengeText,
  keyFingerprint,
  publicKeyOf,
  RemoteDocker,
} from "@agentbox/runner";
import {
  type Actor,
  LOCAL_RUNNER,
  type Runner,
  type RunnerHello,
  type RunnerJoinToken,
  runnerHelloSchema,
  type runnerJoinSchema,
} from "@agentbox/shared";
import { VERSION } from "@agentbox/shared/version";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import { record } from "./audit.ts";
import type { Boxes, RunnerOptions } from "./boxes.ts";
import type { Db } from "./db/index.ts";
import { projects as projectsTable, runners as runnersTable } from "./db/schema.ts";
import { HttpError, notFound } from "./errors.ts";
import type { Settings, Vault } from "./vault.ts";

/** One-time join tokens: `abxr_<secret>_<fingerprint of the server's key>`. */
const JOIN_PREFIX = "abxr_";
const JOIN_TTL_MS = 60 * 60_000;

interface JoinRecord {
  hash: string;
  name: string;
  expiresAt: string;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** The server side of one runner connection: handshake first, then Docker calls. */
export interface RunnerSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

const DEFAULT_RANGES = {
  ssh: { bind: "0.0.0.0", from: 2222, to: 2299 },
  rustdesk: { bind: "0.0.0.0", from: 21200, to: 21299 },
  apps: { bind: "0.0.0.0", from: 8100, to: 8199 },
};

export function optionsFrom(hello: RunnerHello | null, name: string): RunnerOptions {
  return {
    hostName: hello?.hostName ?? name,
    serverUrl: hello?.boxServerUrl ?? null,
    // the runner joins its project networks itself
    selfContainer: null,
    ssh: hello?.ssh ?? DEFAULT_RANGES.ssh,
    rustdesk: hello?.rustdesk ?? DEFAULT_RANGES.rustdesk,
    apps: hello?.apps ?? DEFAULT_RANGES.apps,
    kvmGid: hello?.kvmGid ?? null,
    kvm: hello?.kvm ?? false,
    gpu: hello?.gpu ?? false,
  };
}

type Row = typeof runnersTable.$inferSelect;

/**
 * Runners on other machines: one-time join tokens, the keys both sides prove on every connect
 * (Ed25519 challenges both ways, so it works behind proxies that end TLS), and the connections,
 * which Boxes uses as their Docker.
 */
export class Runners {
  private conns = new Map<string, { docker: RemoteDocker; socket: RunnerSocket }>();
  private key: KeyObject | null = null;
  /** After a runner connected (its leftovers are cleaned up). */
  onOnline: (id: string) => void = () => {};

  constructor(
    private db: Db,
    private settings: Settings,
    private vault: Vault,
    private boxes: Boxes,
  ) {
    for (const r of this.rows()) this.register(r, null);
  }

  private rows(): Row[] {
    return this.db.select().from(runnersTable).all();
  }

  private row(id: string): Row {
    const r = this.db.select().from(runnersTable).where(eq(runnersTable.id, id)).get();
    if (!r) throw notFound(`Runner "${id}"`);
    return r;
  }

  private register(r: Row, docker: RemoteDocker | null): void {
    const hello = r.hello as RunnerHello | null;
    this.boxes.setRunner(r.id, r.name, docker, optionsFrom(hello, r.name), r.draining);
  }

  // ---- the server's key

  private privateKey(): KeyObject {
    if (this.key) return this.key;
    let pem = this.vault.get("server", "runner-key");
    if (!pem) {
      const { privateKey } = generateKeyPairSync("ed25519");
      pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      this.vault.set("server", "runner-key", pem);
    }
    this.key = createPrivateKey(pem);
    return this.key;
  }

  /** The server's public key (SPKI DER, base64). */
  publicKey(): string {
    return createPublicKey(this.privateKey())
      .export({ type: "spki", format: "der" })
      .toString("base64");
  }

  // ---- joining

  /** A one-time token (an hour) and a compose file for the runner's machine. */
  createJoin(name: string, serverUrl: string, actor: Actor): RunnerJoinToken {
    const now = Date.now();
    const kept = (this.settings.get<JoinRecord[]>("runnerJoins") ?? []).filter(
      (j) => Date.parse(j.expiresAt) > now,
    );
    const secret = randomBytes(16).toString("hex");
    const token = `${JOIN_PREFIX}${secret}_${keyFingerprint(this.publicKey())}`;
    const expiresAt = new Date(now + JOIN_TTL_MS).toISOString();
    this.settings.set("runnerJoins", [...kept, { hash: sha(secret), name, expiresAt }]);
    record(this.db, actor, "runner.invite", null, { name });
    return { name, token, expiresAt, serverUrl, compose: composeFile(name, serverUrl, token) };
  }

  /** The runner's first call: checks and uses up the token, stores the runner's key. */
  join(body: z.infer<typeof runnerJoinSchema>): {
    id: string;
    serverId: string;
    serverKey: string;
  } {
    const m = body.token.match(/^abxr_([0-9a-f]{32})_([0-9a-f]{24})$/);
    const joins = this.settings.get<JoinRecord[]>("runnerJoins") ?? [];
    const now = Date.now();
    const j =
      m && joins.find((x) => x.hash === sha(m[1] as string) && Date.parse(x.expiresAt) > now);
    if (!j) throw new HttpError(401, "unauthorized", "Unknown or expired join token");
    try {
      publicKeyOf(body.publicKey);
    } catch {
      throw new HttpError(400, "bad_request", "Not an Ed25519 public key");
    }
    this.settings.set(
      "runnerJoins",
      joins.filter((x) => x !== j),
    );
    const slug =
      j.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "runner";
    let id = slug.slice(0, 30);
    while (
      id === LOCAL_RUNNER ||
      this.db.select().from(runnersTable).where(eq(runnersTable.id, id)).get()
    ) {
      id = `${slug.slice(0, 25)}-${randomBytes(2).toString("hex")}`;
    }
    this.db
      .insert(runnersTable)
      .values({ id, name: j.name, publicKey: body.publicKey, hello: body.hello })
      .run();
    record(this.db, { kind: "token", name: `runner:${id}`, via: "api" }, "runner.join", null, {
      name: j.name,
    });
    this.register(this.row(id), null);
    return { id, serverId: this.settings.serverId(), serverKey: this.publicKey() };
  }

  // ---- connections

  /**
   * A runner dialed in: returns the handlers for its socket. The server signs the runner's nonce
   * first; only after the runner signed the server's nonce do Docker calls flow.
   */
  connect(
    id: string,
    runnerNonce: string,
  ): {
    open: (socket: RunnerSocket) => void;
    message: (data: string) => void;
    close: () => void;
  } {
    const serverNonce = randomBytes(24).toString("base64url");
    let socket: RunnerSocket | null = null;
    let docker: RemoteDocker | null = null;
    const row = this.db.select().from(runnersTable).where(eq(runnersTable.id, id)).get();
    return {
      open: (s) => {
        socket = s;
        if (!row || !/^[A-Za-z0-9_-]{16,64}$/.test(runnerNonce)) {
          s.close(4401, "unknown runner");
          return;
        }
        const sig = sign(
          null,
          Buffer.from(challengeText(id, runnerNonce, serverNonce)),
          this.privateKey(),
        );
        s.send(
          JSON.stringify({
            t: "challenge",
            nonce: serverNonce,
            key: this.publicKey(),
            sig: sig.toString("base64"),
          }),
        );
      },
      message: (data) => {
        if (docker) {
          docker.receive(data);
          return;
        }
        if (!row || !socket) return;
        let m: { t?: string; sig?: string; hello?: unknown };
        try {
          m = JSON.parse(data);
        } catch {
          return;
        }
        const hello = runnerHelloSchema.safeParse(m.hello);
        const ok =
          m.t === "auth" &&
          typeof m.sig === "string" &&
          hello.success &&
          verify(
            null,
            Buffer.from(authText(id, serverNonce, runnerNonce)),
            publicKeyOf(row.publicKey),
            Buffer.from(m.sig, "base64"),
          );
        if (!ok || !hello.success) {
          socket.close(4401, "the runner's key doesn't match");
          return;
        }
        const s = socket;
        docker = new RemoteDocker((d) => s.send(d));
        const old = this.conns.get(id);
        this.conns.set(id, { docker, socket: s });
        old?.socket.close(4409, "replaced by a new connection");
        this.db
          .update(runnersTable)
          .set({ hello: hello.data, lastSeenAt: new Date().toISOString() })
          .where(eq(runnersTable.id, id))
          .run();
        s.send(JSON.stringify({ t: "welcome", serverId: this.settings.serverId() }));
        this.register(this.row(id), docker);
        console.log(`agentbox: runner ${row.name} connected (${hello.data.hostName})`);
        void this.cleanUp(id);
        this.onOnline(id);
      },
      close: () => {
        docker?.disconnect();
        if (!docker || this.conns.get(id)?.docker !== docker) return;
        this.conns.delete(id);
        const r = this.db.select().from(runnersTable).where(eq(runnersTable.id, id)).get();
        if (!r) return;
        this.db
          .update(runnersTable)
          .set({ lastSeenAt: new Date().toISOString() })
          .where(eq(runnersTable.id, id))
          .run();
        this.register(r, null);
        console.log(`agentbox: runner ${r.name} disconnected`);
      },
    };
  }

  /** Projects that moved away while the runner was offline: their data there goes now. */
  private async cleanUp(id: string): Promise<void> {
    const r = this.row(id);
    const left: string[] = [];
    for (const project of r.purge) {
      try {
        await this.boxes.clearProject(project, id);
      } catch {
        left.push(project);
      }
    }
    this.db.update(runnersTable).set({ purge: left }).where(eq(runnersTable.id, id)).run();
  }

  /** Remembers to remove a project's data from an offline runner once it is back. */
  purgeLater(id: string, project: string): void {
    const r = this.db.select().from(runnersTable).where(eq(runnersTable.id, id)).get();
    if (!r || r.purge.includes(project)) return;
    this.db
      .update(runnersTable)
      .set({ purge: [...r.purge, project] })
      .where(eq(runnersTable.id, id))
      .run();
  }

  // ---- the list

  private projectsOn(id: string): string[] {
    return this.db
      .select({ id: projectsTable.id })
      .from(projectsTable)
      .where(eq(projectsTable.location, id))
      .all()
      .map((r) => r.id);
  }

  list(): Runner[] {
    const out: Runner[] = [];
    const local = this.boxes.runner(LOCAL_RUNNER);
    if (local) {
      const info = this.boxes.runnerInfo(LOCAL_RUNNER);
      out.push({
        id: LOCAL_RUNNER,
        name: local.name,
        local: true,
        online: local.docker !== null,
        lastSeenAt: null,
        draining: this.settings.get<boolean>("localRunnerDraining") ?? false,
        version: VERSION,
        hostName: local.o.hostName,
        arch: process.arch,
        cpus: info?.facts?.cpus ?? null,
        memoryGb: info?.facts ? Math.round((info.facts.memoryBytes / 1024 ** 3) * 10) / 10 : null,
        dockerVersion: info?.facts?.version ?? null,
        kvm: local.o.kvm,
        gpu: local.o.gpu,
        projects: this.projectsOn(LOCAL_RUNNER),
        memoryAllocatedGb: info?.memoryAllocatedGb ?? 0,
        error: info?.error ?? null,
      });
    }
    for (const r of this.rows()) {
      const hello = r.hello as RunnerHello | null;
      const info = this.boxes.runnerInfo(r.id);
      const online = this.conns.has(r.id);
      out.push({
        id: r.id,
        name: r.name,
        local: false,
        online,
        lastSeenAt: online ? new Date().toISOString() : r.lastSeenAt,
        draining: r.draining,
        version: hello?.version ?? null,
        hostName: hello?.hostName ?? null,
        arch: hello?.arch ?? null,
        cpus: info?.facts?.cpus ?? null,
        memoryGb: info?.facts ? Math.round((info.facts.memoryBytes / 1024 ** 3) * 10) / 10 : null,
        dockerVersion: info?.facts?.version ?? null,
        kvm: hello?.kvm ?? false,
        gpu: hello?.gpu ?? false,
        projects: this.projectsOn(r.id),
        memoryAllocatedGb: info?.memoryAllocatedGb ?? 0,
        error: online ? (info?.error ?? null) : null,
      });
    }
    return out;
  }

  get(id: string): Runner {
    const r = this.list().find((x) => x.id === id);
    if (!r) throw notFound(`Runner "${id}"`);
    return r;
  }

  update(id: string, patch: { name?: string; draining?: boolean }, actor: Actor): Runner {
    if (id === LOCAL_RUNNER) {
      if (!this.boxes.runner(LOCAL_RUNNER)) throw notFound(`Runner "${id}"`);
      if (patch.name !== undefined) {
        throw new HttpError(400, "bad_request", "The built-in runner is named after its machine");
      }
      if (patch.draining !== undefined) {
        this.settings.set("localRunnerDraining", patch.draining);
        const l = this.boxes.runner(LOCAL_RUNNER);
        if (l) this.boxes.setRunner(l.id, l.name, l.docker, l.o, patch.draining);
      }
      record(this.db, actor, "runner.update", null, { runner: id, ...patch });
      return this.get(id);
    }
    this.row(id);
    this.db
      .update(runnersTable)
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.draining !== undefined ? { draining: patch.draining } : {}),
      })
      .where(eq(runnersTable.id, id))
      .run();
    this.register(this.row(id), this.conns.get(id)?.docker ?? null);
    record(this.db, actor, "runner.update", null, { runner: id, ...patch });
    return this.get(id);
  }

  /**
   * Removes a runner. Projects with data there must move first; with `force` (the machine is gone
   * for good) they start from their last snapshot next time.
   */
  remove(id: string, force: boolean, actor: Actor): void {
    if (id === LOCAL_RUNNER) {
      throw new HttpError(400, "bad_request", "The built-in runner can't be removed");
    }
    const r = this.row(id);
    const here = this.projectsOn(id);
    if (here.length && !force) {
      throw new HttpError(
        409,
        "in_use",
        `Projects have their data on ${r.name}: ${here.join(", ")}. Move them first.`,
      );
    }
    for (const p of here) this.boxes.setLocation(p, null);
    this.db.update(projectsTable).set({ runner: null }).where(eq(projectsTable.runner, id)).run();
    this.conns.get(id)?.socket.close(4410, "removed");
    this.conns.delete(id);
    this.db.delete(runnersTable).where(eq(runnersTable.id, id)).run();
    this.boxes.dropRunner(id);
    record(this.db, actor, "runner.remove", null, { runner: id, name: r.name, projects: here });
  }
}

/** The compose file shown when a runner is added. */
export function composeFile(name: string, serverUrl: string, token: string): string {
  return `# agentbox runner "${name}": boxes and helpers on this machine for ${serverUrl}.
#
#   echo "DOCKER_GID=$(stat -c %g /var/run/docker.sock)" > .env
#   docker compose up -d
#
# The join token works once, within an hour; after that the runner signs in with its own key
# (in the volume). Boxes reach the server through the runner; it needs no open port.
services:
  agentbox-runner:
    image: ghcr.io/redrem95/agentbox:${VERSION}
    container_name: agentbox-runner
    command: runner
    restart: unless-stopped
    volumes:
      - agentbox-runner:/data
      - /var/run/docker.sock:/var/run/docker.sock
    group_add:
      - "\${DOCKER_GID:?set DOCKER_GID to the group of /var/run/docker.sock}"
    environment:
      AGENTBOX_SERVER_URL: ${serverUrl}
      AGENTBOX_JOIN_TOKEN: ${token}
      AGENTBOX_RUNNER_NAME: ${JSON.stringify(name)}
      AGENTBOX_CONTAINER_NAME: agentbox-runner
      # how people reach this machine for SSH, RustDesk and app ports (default: its host name)
      # AGENTBOX_HOST_NAME: ${name.toLowerCase().replace(/[^a-z0-9.-]+/g, "-")}.example
      # AGENTBOX_SSH_PORTS: 2222-2299
      # AGENTBOX_APP_PORTS: 8100-8199
      # AGENTBOX_RUSTDESK_PORTS: 21200-21299
    # emulator helpers need KVM:
    # devices:
    #   - /dev/kvm:/dev/kvm

volumes:
  agentbox-runner:
`;
}
