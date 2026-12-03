import { ALLOWED_DEVICES } from "@agentbox/shared";
import {
  type ContainerSpec,
  type ContainerState,
  type DiskUsage,
  type DockerApi,
  DockerError,
  type ExecOptions,
  type ExecSession,
  type HostFacts,
  type ImageInfo,
  type RunResult,
  type Stats,
} from "./docker.ts";
import { LABEL } from "./layout.ts";

/**
 * Docker on another machine, through the runner's connection to the server (one WebSocket that
 * the runner dials). The server side is `RemoteDocker`, a `DockerApi` like the local client; the
 * runner side is `DockerServer`, which answers with the runner's own Docker and refuses anything
 * that isn't this server's (see `guarded`). Messages are JSON; terminal bytes are base64.
 */
export type Wire =
  | { t: "call"; id: number; op: string; args: unknown[] }
  | { t: "ok"; id: number; value?: unknown }
  | { t: "err"; id: number; status: number; message: string }
  /** logs: a piece of text; exec: bytes (base64) */
  | { t: "data"; id: number; data: string }
  | { t: "exit"; id: number }
  | { t: "in"; id: number; data: string }
  | { t: "resize"; id: number; cols: number; rows: number }
  | { t: "cancel"; id: number };

const MIN = 60_000;

/** How long a call may take before the server gives up on it. */
function timeoutOf(op: string, args: unknown[]): number {
  switch (op) {
    case "pull":
      return 60 * MIN;
    case "runOnce":
      return ((args[1] as number | undefined) ?? 60 * MIN) + MIN;
    case "run":
      return ((args[1] as { timeoutMs?: number } | undefined)?.timeoutMs ?? MIN) + 30_000;
    case "stop":
      return ((args[1] as number | undefined) ?? 20) * 1000 + MIN;
    default:
      return 2 * MIN;
  }
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface Stream {
  push: (text: string) => void;
  end: (err?: Error) => void;
}

interface Exec {
  data: ((c: Uint8Array) => void)[];
  exit: (() => void)[];
  buffered: Uint8Array[];
  exited: boolean;
}

/** The server's side: a `DockerApi` whose calls go to a runner. */
export class RemoteDocker implements DockerApi {
  private next = 1;
  private calls = new Map<number, Pending>();
  private streams = new Map<number, Stream>();
  private execs = new Map<number, Exec>();
  private offline: string | null = null;

  constructor(private readonly send: (msg: string) => void) {}

  /** A message from the runner. */
  receive(raw: string): void {
    let m: Wire;
    try {
      m = JSON.parse(raw) as Wire;
    } catch {
      return;
    }
    if (m.t === "ok" || m.t === "err") {
      const err = m.t === "err" ? new DockerError(m.status, m.message) : null;
      const call = this.calls.get(m.id);
      if (call) {
        clearTimeout(call.timer);
        this.calls.delete(m.id);
        if (err) call.reject(err);
        else call.resolve(m.t === "ok" ? m.value : undefined);
        return;
      }
      const stream = this.streams.get(m.id);
      if (stream) {
        this.streams.delete(m.id);
        stream.end(err ?? undefined);
      }
      return;
    }
    if (m.t === "data") {
      const stream = this.streams.get(m.id);
      if (stream) {
        stream.push(m.data);
        return;
      }
      const ex = this.execs.get(m.id);
      if (ex) {
        const bytes = unb64(m.data);
        if (ex.data.length) for (const cb of ex.data) cb(bytes);
        else ex.buffered.push(bytes);
      }
      return;
    }
    if (m.t === "exit") this.endExec(m.id);
  }

  /** The connection is gone: everything waiting fails, terminals end. */
  disconnect(reason = "the runner disconnected"): void {
    this.offline = reason;
    const err = new DockerError(503, `Runner offline: ${reason}`);
    for (const [id, c] of this.calls) {
      clearTimeout(c.timer);
      c.reject(err);
      this.calls.delete(id);
    }
    for (const [id, s] of this.streams) {
      s.end();
      this.streams.delete(id);
    }
    for (const id of [...this.execs.keys()]) this.endExec(id);
  }

  private endExec(id: number): void {
    const ex = this.execs.get(id);
    if (!ex || ex.exited) return;
    ex.exited = true;
    this.execs.delete(id);
    for (const cb of ex.exit) cb();
  }

  private post(m: Wire): void {
    if (this.offline) return;
    try {
      this.send(JSON.stringify(m));
    } catch {
      // the socket closed under us: disconnect() follows
    }
  }

  private call<T>(op: string, args: unknown[], id = this.next++): Promise<T> {
    if (this.offline) {
      return Promise.reject(new DockerError(503, `Runner offline: ${this.offline}`));
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.calls.delete(id);
          this.post({ t: "cancel", id });
          reject(new DockerError(504, `The runner didn't answer in time (${op})`));
        },
        timeoutOf(op, args),
      );
      this.calls.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.post({ t: "call", id, op, args });
    });
  }

  facts(): Promise<HostFacts> {
    return this.call("facts", []);
  }
  diskUsage(): Promise<DiskUsage> {
    return this.call("diskUsage", []);
  }
  list(labels: Record<string, string>): Promise<ContainerState[]> {
    return this.call("list", [labels]);
  }
  inspect(name: string): Promise<ContainerState | null> {
    return this.call("inspect", [name]);
  }
  create(spec: ContainerSpec): Promise<void> {
    return this.call("create", [spec]);
  }
  start(name: string): Promise<void> {
    return this.call("start", [name]);
  }
  stop(name: string, timeoutSec?: number): Promise<void> {
    return this.call("stop", [name, timeoutSec]);
  }
  restart(name: string): Promise<void> {
    return this.call("restart", [name]);
  }
  remove(name: string): Promise<void> {
    return this.call("remove", [name]);
  }
  stats(name: string): Promise<Stats | null> {
    return this.call("stats", [name]);
  }
  hasImage(ref: string): Promise<boolean> {
    return this.call("hasImage", [ref]);
  }
  pull(ref: string): Promise<void> {
    return this.call("pull", [ref]);
  }
  inspectImage(ref: string): Promise<ImageInfo | null> {
    return this.call("inspectImage", [ref]);
  }
  ensureNetwork(name: string, labels: Record<string, string>): Promise<void> {
    return this.call("ensureNetwork", [name, labels]);
  }
  connect(network: string, container: string, aliases: string[]): Promise<void> {
    return this.call("connect", [network, container, aliases]);
  }
  removeNetwork(name: string): Promise<void> {
    return this.call("removeNetwork", [name]);
  }
  ensureVolume(name: string, labels: Record<string, string>): Promise<void> {
    return this.call("ensureVolume", [name, labels]);
  }
  removeVolume(name: string): Promise<void> {
    return this.call("removeVolume", [name]);
  }
  listVolumes(labels: Record<string, string>): Promise<string[]> {
    return this.call("listVolumes", [labels]);
  }
  listNetworks(labels: Record<string, string>): Promise<string[]> {
    return this.call("listNetworks", [labels]);
  }
  run(name: string, opts: ExecOptions & { timeoutMs?: number }): Promise<RunResult> {
    return this.call("run", [name, opts]);
  }
  runOnce(spec: ContainerSpec, timeoutMs?: number): Promise<RunResult> {
    return this.call("runOnce", [spec, timeoutMs]);
  }

  async *logs(
    name: string,
    opts: { tail: number; follow?: boolean; signal?: AbortSignal },
  ): AsyncIterable<string> {
    if (this.offline) throw new DockerError(503, `Runner offline: ${this.offline}`);
    const id = this.next++;
    const queue: string[] = [];
    let done = false;
    let failure: Error | undefined;
    let wake: (() => void) | null = null;
    this.streams.set(id, {
      push: (text) => {
        queue.push(text);
        wake?.();
      },
      end: (err) => {
        done = true;
        failure = err;
        wake?.();
      },
    });
    const abort = () => {
      if (!this.streams.has(id)) return;
      this.streams.delete(id);
      this.post({ t: "cancel", id });
      done = true;
      wake?.();
    };
    opts.signal?.addEventListener("abort", abort);
    this.post({
      t: "call",
      id,
      op: "logs",
      args: [name, { tail: opts.tail, follow: opts.follow }],
    });
    try {
      while (true) {
        const text = queue.shift();
        if (text !== undefined) {
          yield text;
          continue;
        }
        if (done) break;
        await new Promise<void>((r) => {
          wake = r;
        });
        wake = null;
      }
      if (failure) throw failure;
    } finally {
      opts.signal?.removeEventListener("abort", abort);
      abort();
    }
  }

  async exec(name: string, opts: ExecOptions): Promise<ExecSession> {
    const id = this.next++;
    const ex: Exec = { data: [], exit: [], buffered: [], exited: false };
    this.execs.set(id, ex);
    try {
      await this.call("exec", [name, opts], id);
    } catch (e) {
      this.execs.delete(id);
      throw e;
    }
    return {
      write: (data) => {
        const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
        this.post({ t: "in", id, data: b64(bytes) });
      },
      resize: async (cols, rows) => this.post({ t: "resize", id, cols, rows }),
      onData: (cb) => {
        ex.data.push(cb);
        for (const b of ex.buffered.splice(0)) cb(b);
      },
      onExit: (cb) => {
        if (ex.exited) cb();
        else ex.exit.push(cb);
      },
      close: () => {
        this.post({ t: "cancel", id });
        this.endExec(id);
      },
    };
  }
}

const SPECIAL_NETWORKS = new Set(["host", "bridge", "none", "default"]);

/**
 * The runner's Docker, limited to what belongs to one server: containers, volumes and networks
 * with its `agentbox.server` label. Containers only mount this server's volumes, join its
 * networks (or share one of its containers' network) and get the devices helper plugins may ask
 * for. Whatever the server sends, the rest of the machine stays out of reach.
 */
export function guarded(
  docker: DockerApi,
  serverId: string,
  hooks: { networkReady?: (name: string) => Promise<void> } = {},
): DockerApi {
  const own = { [LABEL.server]: serverId };
  const notFound = (what: string) => new DockerError(404, `No such ${what} of this server`);
  const container = async (name: string): Promise<ContainerState> => {
    const c = await docker.inspect(name);
    if (!c || c.labels[LABEL.server] !== serverId) throw notFound(`container: ${name}`);
    return c;
  };
  const network = async (name: string) => {
    if (!(await docker.listNetworks(own)).includes(name)) throw notFound(`network: ${name}`);
  };
  const checkSpec = async (spec: ContainerSpec) => {
    if (spec.labels[LABEL.server] !== serverId) {
      throw new DockerError(403, `${spec.name} doesn't carry this server's label`);
    }
    const volumes = new Set(await docker.listVolumes(own));
    for (const m of spec.mounts) {
      if (!volumes.has(m.source)) throw notFound(`volume: ${m.source}`);
    }
    for (const n of spec.networks) {
      if (SPECIAL_NETWORKS.has(n.name)) throw new DockerError(403, `Network ${n.name} is refused`);
      await network(n.name);
    }
    if (spec.networkMode !== undefined) {
      if (!spec.networkMode.startsWith("container:")) {
        throw new DockerError(403, `Network mode ${spec.networkMode} is refused`);
      }
      await container(spec.networkMode.slice("container:".length));
    }
    for (const d of spec.devices) {
      if (!(ALLOWED_DEVICES as readonly string[]).includes(d)) {
        throw new DockerError(403, `Device ${d} is refused`);
      }
    }
  };
  return {
    facts: () => docker.facts(),
    diskUsage: () => docker.diskUsage(),
    list: (labels) => docker.list({ ...labels, ...own }),
    inspect: async (name) => {
      const c = await docker.inspect(name);
      return c && c.labels[LABEL.server] === serverId ? c : null;
    },
    create: async (spec) => {
      await checkSpec(spec);
      await docker.create(spec);
    },
    start: async (name) => {
      await container(name);
      await docker.start(name);
    },
    stop: async (name, t) => {
      await container(name);
      await docker.stop(name, t);
    },
    restart: async (name) => {
      await container(name);
      await docker.restart(name);
    },
    remove: async (name) => {
      if (!(await docker.inspect(name))) return;
      await container(name);
      await docker.remove(name);
    },
    stats: async (name) => {
      await container(name);
      return docker.stats(name);
    },
    logs: async function* (name, opts) {
      await container(name);
      yield* docker.logs(name, opts);
    },
    hasImage: (ref) => docker.hasImage(ref),
    pull: (ref) => docker.pull(ref),
    inspectImage: (ref) => docker.inspectImage(ref),
    ensureNetwork: async (name, labels) => {
      if (SPECIAL_NETWORKS.has(name)) throw new DockerError(403, `Network ${name} is refused`);
      await docker.ensureNetwork(name, { ...labels, ...own });
      await network(name);
      await hooks.networkReady?.(name);
    },
    connect: async (net, name, aliases) => {
      await network(net);
      await container(name);
      await docker.connect(net, name, aliases);
    },
    removeNetwork: async (name) => {
      if (!(await docker.listNetworks(own)).includes(name)) return;
      await docker.removeNetwork(name);
    },
    ensureVolume: (name, labels) => docker.ensureVolume(name, { ...labels, ...own }),
    removeVolume: async (name) => {
      if (!(await docker.listVolumes(own)).includes(name)) return;
      await docker.removeVolume(name);
    },
    listVolumes: (labels) => docker.listVolumes({ ...labels, ...own }),
    listNetworks: (labels) => docker.listNetworks({ ...labels, ...own }),
    exec: async (name, opts) => {
      await container(name);
      return docker.exec(name, opts);
    },
    run: async (name, opts) => {
      await container(name);
      return docker.run(name, opts);
    },
    runOnce: async (spec, timeoutMs) => {
      await checkSpec(spec);
      return docker.runOnce(spec, timeoutMs);
    },
  };
}

/** The runner's side: answers the server's calls with a (guarded) Docker. */
export class DockerServer {
  private aborts = new Map<number, AbortController>();
  private sessions = new Map<number, ExecSession>();

  constructor(
    private readonly docker: DockerApi,
    private readonly send: (msg: string) => void,
  ) {}

  private post(m: Wire): void {
    try {
      this.send(JSON.stringify(m));
    } catch {
      // the connection is gone; close() follows
    }
  }

  receive(raw: string): void {
    let m: Wire;
    try {
      m = JSON.parse(raw) as Wire;
    } catch {
      return;
    }
    if (m.t === "call") void this.handle(m);
    else if (m.t === "in") this.sessions.get(m.id)?.write(unb64(m.data));
    else if (m.t === "resize") void this.sessions.get(m.id)?.resize(m.cols, m.rows);
    else if (m.t === "cancel") {
      this.aborts.get(m.id)?.abort();
      this.aborts.delete(m.id);
      const s = this.sessions.get(m.id);
      this.sessions.delete(m.id);
      s?.close();
    }
  }

  /** The connection closed: stop log streams and terminals. */
  close(): void {
    for (const a of this.aborts.values()) a.abort();
    this.aborts.clear();
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }

  private fail(id: number, e: unknown): void {
    const status = e instanceof DockerError ? e.status : 500;
    this.post({ t: "err", id, status, message: (e as Error).message ?? String(e) });
  }

  private async handle(m: { id: number; op: string; args: unknown[] }): Promise<void> {
    const { id, op } = m;
    // JSON has no undefined: optional arguments arrive as null
    const args = (Array.isArray(m.args) ? m.args : []).map((a) => (a === null ? undefined : a));
    try {
      if (op === "logs") {
        const ctl = new AbortController();
        this.aborts.set(id, ctl);
        const [name, opts] = args as [string, { tail: number; follow?: boolean }];
        for await (const text of this.docker.logs(name, { ...opts, signal: ctl.signal })) {
          if (ctl.signal.aborted) break;
          this.post({ t: "data", id, data: text });
        }
        this.aborts.delete(id);
        if (!ctl.signal.aborted) this.post({ t: "ok", id });
        return;
      }
      if (op === "exec") {
        const [name, opts] = args as [string, ExecOptions];
        const s = await this.docker.exec(name, opts);
        this.sessions.set(id, s);
        s.onData((c) => this.post({ t: "data", id, data: b64(c) }));
        s.onExit(() => {
          if (this.sessions.delete(id)) this.post({ t: "exit", id });
        });
        this.post({ t: "ok", id });
        return;
      }
      const fn = (this.docker as unknown as Record<string, unknown>)[op];
      if (!CALLS.has(op) || typeof fn !== "function") {
        throw new DockerError(400, `Unknown call: ${op}`);
      }
      const value = await (fn as (...a: unknown[]) => Promise<unknown>).apply(this.docker, args);
      this.post({ t: "ok", id, value: value ?? null });
    } catch (e) {
      if (op === "logs" && this.aborts.get(id)?.signal.aborted) return;
      this.aborts.delete(id);
      this.fail(id, e);
    }
  }
}

const CALLS = new Set([
  "facts",
  "diskUsage",
  "list",
  "inspect",
  "create",
  "start",
  "stop",
  "restart",
  "remove",
  "stats",
  "hasImage",
  "pull",
  "inspectImage",
  "ensureNetwork",
  "connect",
  "removeNetwork",
  "ensureVolume",
  "removeVolume",
  "listVolumes",
  "listNetworks",
  "run",
  "runOnce",
]);
