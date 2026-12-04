/**
 * A small client for the Docker Engine API over its Unix socket. Only what the runner needs; no
 * Compose, no CLI. Everything agentbox creates carries the label `agentbox.server=<id>`, and the
 * runner only ever touches containers, networks and volumes with that label.
 */

export const API = "/v1.44";

export interface Mount {
  /** Shared by every project (e.g. agent logins): no project label, kept when a project goes. */
  shared?: boolean;
  /** Volume name. */
  source: string;
  target: string;
  readOnly?: boolean;
}

export interface PortBinding {
  container: number;
  host: number;
  hostIp: string;
}

/** Everything needed to create one container. */
export interface ContainerSpec {
  name: string;
  image: string;
  hostname: string;
  env: Record<string, string>;
  labels: Record<string, string>;
  cmd?: string[];
  entrypoint?: string[];
  user?: string;
  mounts: Mount[];
  /** The first network is joined on create, the others right after. */
  networks: { name: string; aliases: string[] }[];
  cpus: number;
  memoryBytes: number;
  devices: string[];
  groupAdd: string[];
  ports: PortBinding[];
  extraHosts: string[];
  shmSizeBytes?: number;
  init?: boolean;
  /** e.g. "container:<name>": share another container's network (then no networks, no hostname). */
  networkMode?: string;
  /** Default: restart unless stopped. */
  restart?: "no" | "unless-stopped";
}

export interface ContainerState {
  id: string;
  name: string;
  image: string;
  labels: Record<string, string>;
  status: "created" | "running" | "restarting" | "paused" | "exited" | "dead" | "removing";
  health: string | null;
  /** What the last health check printed (a box prints its setup steps there). */
  healthOutput: string | null;
  startedAt: string | null;
  restarts: number;
  oomKilled: boolean;
  exitCode: number | null;
  error: string | null;
  tty: boolean;
}

export interface Stats {
  /** CPU cores in use. */
  cpu: number;
  memoryBytes: number;
}

export interface ImageInfo {
  ports: number[];
  volumes: string[];
  env: Record<string, string>;
  cmd: string[] | null;
  entrypoint: string[] | null;
  user: string | null;
}

export interface HostFacts {
  /** The Docker host's name (`docker info`), also when asked from inside a container. */
  name: string;
  version: string;
  cpus: number;
  memoryBytes: number;
  runtimes: string[];
}

export interface DiskUsage {
  imagesBytes: number;
  volumesBytes: number;
  buildCacheBytes: number;
}

export interface ExecOptions {
  cmd: string[];
  user?: string;
  workdir?: string;
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
}

/** A command run to its end in a container: exit code and output (stdout and stderr). */
export interface RunResult {
  code: number;
  output: string;
}

/** An interactive process in a container (a terminal). */
export interface ExecSession {
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): Promise<void>;
  onData(cb: (chunk: Uint8Array) => void): void;
  onExit(cb: () => void): void;
  close(): void;
}

/** What the runner needs from Docker. Implemented by DockerClient and, for tests, FakeDocker. */
export interface DockerApi {
  facts(): Promise<HostFacts>;
  diskUsage(): Promise<DiskUsage>;
  list(labels: Record<string, string>): Promise<ContainerState[]>;
  inspect(name: string): Promise<ContainerState | null>;
  create(spec: ContainerSpec): Promise<void>;
  start(name: string): Promise<void>;
  stop(name: string, timeoutSec?: number): Promise<void>;
  restart(name: string): Promise<void>;
  remove(name: string): Promise<void>;
  stats(name: string): Promise<Stats | null>;
  logs(
    name: string,
    opts: { tail: number; follow?: boolean; signal?: AbortSignal },
  ): AsyncIterable<string>;
  hasImage(ref: string): Promise<boolean>;
  pull(ref: string): Promise<void>;
  inspectImage(ref: string): Promise<ImageInfo | null>;
  ensureNetwork(name: string, labels: Record<string, string>): Promise<void>;
  connect(network: string, container: string, aliases: string[]): Promise<void>;
  removeNetwork(name: string): Promise<void>;
  ensureVolume(name: string, labels: Record<string, string>): Promise<void>;
  removeVolume(name: string): Promise<void>;
  listVolumes(labels: Record<string, string>): Promise<string[]>;
  listNetworks(labels: Record<string, string>): Promise<string[]>;
  exec(name: string, opts: ExecOptions): Promise<ExecSession>;
  /** Runs a command and waits for it (helper spaces: attach, detach). */
  run(name: string, opts: ExecOptions & { timeoutMs?: number }): Promise<RunResult>;
  /**
   * Creates a container, waits for it to exit and removes it: its exit code and the end of its
   * output (snapshots). Never restarted.
   */
  runOnce(spec: ContainerSpec, timeoutMs?: number): Promise<RunResult>;
}

export class DockerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const filters = (labels: Record<string, string>) =>
  encodeURIComponent(
    JSON.stringify({ label: Object.entries(labels).map(([k, v]) => `${k}=${v}`) }),
  );

function toState(j: DockerInspect): ContainerState {
  const s = j.State ?? {};
  return {
    id: j.Id,
    name: (j.Name ?? "").replace(/^\//, ""),
    image: j.Config?.Image ?? "",
    labels: j.Config?.Labels ?? {},
    status: (s.Status ?? "created") as ContainerState["status"],
    health: s.Health?.Status ?? null,
    healthOutput: s.Health?.Log?.at(-1)?.Output ?? null,
    startedAt: s.StartedAt && !s.StartedAt.startsWith("0001") ? s.StartedAt : null,
    restarts: j.RestartCount ?? 0,
    oomKilled: Boolean(s.OOMKilled),
    exitCode: s.Status === "exited" || s.Status === "dead" ? (s.ExitCode ?? null) : null,
    error: s.Error || null,
    tty: Boolean(j.Config?.Tty),
  };
}

interface DockerInspect {
  Id: string;
  Name?: string;
  RestartCount?: number;
  Config?: { Image?: string; Labels?: Record<string, string>; Tty?: boolean };
  State?: {
    Status?: string;
    OOMKilled?: boolean;
    ExitCode?: number;
    Error?: string;
    StartedAt?: string;
    Health?: { Status?: string; Log?: { Output?: string }[] };
  };
}

/** Splits Docker's multiplexed stdout/stderr stream into text. */
export class Demuxer {
  private buf = new Uint8Array(0);
  private dec = new TextDecoder();
  push(chunk: Uint8Array): string {
    const b = new Uint8Array(this.buf.length + chunk.length);
    b.set(this.buf);
    b.set(chunk, this.buf.length);
    let out = "";
    let i = 0;
    while (b.length - i >= 8) {
      const size =
        ((b[i + 4] ?? 0) << 24) |
        ((b[i + 5] ?? 0) << 16) |
        ((b[i + 6] ?? 0) << 8) |
        (b[i + 7] ?? 0);
      if (b.length - i - 8 < size) break;
      out += this.dec.decode(b.subarray(i + 8, i + 8 + size), { stream: true });
      i += 8 + size;
    }
    this.buf = b.slice(i);
    return out;
  }
}

export class DockerClient implements DockerApi {
  constructor(readonly socketPath = "/var/run/docker.sock") {}

  private async request(
    method: string,
    path: string,
    body?: unknown,
    opts: { signal?: AbortSignal; ok404?: boolean } = {},
  ): Promise<Response> {
    const res = await fetch(`http://docker${API}${path}`, {
      method,
      unix: this.socketPath,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: opts.signal,
    } as RequestInit);
    if (res.ok || (opts.ok404 && res.status === 404) || res.status === 304) return res;
    let message = `${res.status}`;
    try {
      message = ((await res.json()) as { message?: string }).message ?? message;
    } catch {
      // not JSON
    }
    throw new DockerError(res.status, message);
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await (await this.request(method, path, body)).json()) as T;
  }

  async facts(): Promise<HostFacts> {
    const info = await this.json<{
      Name: string;
      ServerVersion: string;
      NCPU: number;
      MemTotal: number;
      Runtimes?: Record<string, unknown>;
    }>("GET", "/info");
    return {
      name: info.Name,
      version: info.ServerVersion,
      cpus: info.NCPU,
      memoryBytes: info.MemTotal,
      runtimes: Object.keys(info.Runtimes ?? {}),
    };
  }

  async diskUsage(): Promise<DiskUsage> {
    const df = await this.json<{
      LayersSize?: number;
      Volumes?: { UsageData?: { Size?: number } }[];
      BuildCache?: { Size?: number }[];
    }>("GET", "/system/df");
    return {
      imagesBytes: df.LayersSize ?? 0,
      volumesBytes: (df.Volumes ?? []).reduce((n, v) => n + Math.max(0, v.UsageData?.Size ?? 0), 0),
      buildCacheBytes: (df.BuildCache ?? []).reduce((n, b) => n + (b.Size ?? 0), 0),
    };
  }

  async list(labels: Record<string, string>): Promise<ContainerState[]> {
    const rows = await this.json<{ Id: string }[]>(
      "GET",
      `/containers/json?all=1&filters=${filters(labels)}`,
    );
    const out = await Promise.all(rows.map((r) => this.inspect(r.Id)));
    return out.filter((c): c is ContainerState => c !== null);
  }

  async inspect(name: string): Promise<ContainerState | null> {
    const res = await this.request(
      "GET",
      `/containers/${encodeURIComponent(name)}/json`,
      undefined,
      {
        ok404: true,
      },
    );
    if (res.status === 404) return null;
    return toState((await res.json()) as DockerInspect);
  }

  async create(spec: ContainerSpec): Promise<void> {
    const [first, ...rest] = spec.networks;
    const body = {
      Image: spec.image,
      Hostname: spec.networkMode ? undefined : spec.hostname,
      Env: Object.entries(spec.env).map(([k, v]) => `${k}=${v}`),
      Labels: spec.labels,
      Cmd: spec.cmd,
      Entrypoint: spec.entrypoint,
      User: spec.user,
      ExposedPorts: Object.fromEntries(spec.ports.map((p) => [`${p.container}/tcp`, {}])),
      HostConfig: {
        Mounts: spec.mounts.map((m) => ({
          Type: "volume",
          Source: m.source,
          Target: m.target,
          ReadOnly: Boolean(m.readOnly),
        })),
        NanoCpus: Math.round(spec.cpus * 1e9),
        Memory: spec.memoryBytes,
        MemorySwap: spec.memoryBytes,
        Devices: spec.devices.map((d) => ({
          PathOnHost: d,
          PathInContainer: d,
          CgroupPermissions: "rwm",
        })),
        GroupAdd: spec.groupAdd.length ? spec.groupAdd : undefined,
        PortBindings: Object.fromEntries(
          spec.ports.map((p) => [
            `${p.container}/tcp`,
            [{ HostIp: p.hostIp, HostPort: String(p.host) }],
          ]),
        ),
        ExtraHosts: spec.extraHosts.length ? spec.extraHosts : undefined,
        ShmSize: spec.shmSizeBytes,
        Init: spec.init,
        RestartPolicy: { Name: spec.restart ?? "unless-stopped" },
        NetworkMode: spec.networkMode ?? first?.name,
      },
      NetworkingConfig:
        first && !spec.networkMode
          ? { EndpointsConfig: { [first.name]: { Aliases: first.aliases } } }
          : undefined,
    };
    await this.request("POST", `/containers/create?name=${encodeURIComponent(spec.name)}`, body);
    for (const n of rest) await this.connect(n.name, spec.name, n.aliases);
  }

  async start(name: string): Promise<void> {
    await this.request("POST", `/containers/${encodeURIComponent(name)}/start`);
  }

  async stop(name: string, timeoutSec = 20): Promise<void> {
    await this.request(
      "POST",
      `/containers/${encodeURIComponent(name)}/stop?t=${timeoutSec}`,
      undefined,
      {
        ok404: true,
      },
    );
  }

  async restart(name: string): Promise<void> {
    await this.request("POST", `/containers/${encodeURIComponent(name)}/restart?t=20`);
  }

  async remove(name: string): Promise<void> {
    await this.request("DELETE", `/containers/${encodeURIComponent(name)}?force=1`, undefined, {
      ok404: true,
    });
  }

  async stats(name: string): Promise<Stats | null> {
    const res = await this.request(
      "GET",
      `/containers/${encodeURIComponent(name)}/stats?stream=false`,
      undefined,
      { ok404: true },
    );
    if (res.status === 404) return null;
    const s = (await res.json()) as {
      cpu_stats?: {
        cpu_usage?: { total_usage?: number };
        system_cpu_usage?: number;
        online_cpus?: number;
      };
      precpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number };
      memory_stats?: { usage?: number; stats?: { inactive_file?: number; cache?: number } };
    };
    const cpuDelta =
      (s.cpu_stats?.cpu_usage?.total_usage ?? 0) - (s.precpu_stats?.cpu_usage?.total_usage ?? 0);
    const sysDelta = (s.cpu_stats?.system_cpu_usage ?? 0) - (s.precpu_stats?.system_cpu_usage ?? 0);
    const cpus = s.cpu_stats?.online_cpus ?? 1;
    const cache = s.memory_stats?.stats?.inactive_file ?? s.memory_stats?.stats?.cache ?? 0;
    return {
      cpu: sysDelta > 0 && cpuDelta > 0 ? (cpuDelta / sysDelta) * cpus : 0,
      memoryBytes: Math.max(0, (s.memory_stats?.usage ?? 0) - cache),
    };
  }

  async *logs(
    name: string,
    opts: { tail: number; follow?: boolean; signal?: AbortSignal },
  ): AsyncIterable<string> {
    const c = await this.inspect(name);
    if (!c) return;
    const res = await this.request(
      "GET",
      `/containers/${encodeURIComponent(name)}/logs?stdout=1&stderr=1&tail=${opts.tail}&follow=${opts.follow ? 1 : 0}`,
      undefined,
      { signal: opts.signal },
    );
    if (!res.body) return;
    const demux = new Demuxer();
    const dec = new TextDecoder();
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      const text = c.tty ? dec.decode(chunk, { stream: true }) : demux.push(chunk);
      if (text) yield text;
    }
  }

  async hasImage(ref: string): Promise<boolean> {
    const res = await this.request("GET", `/images/${encodeURIComponent(ref)}/json`, undefined, {
      ok404: true,
    });
    return res.status !== 404;
  }

  async pull(ref: string): Promise<void> {
    const at = ref.lastIndexOf("@");
    const colon = ref.lastIndexOf(":");
    const slash = ref.lastIndexOf("/");
    let image = ref;
    let tag = "latest";
    if (at > -1) {
      image = ref.slice(0, at);
      tag = ref.slice(at + 1);
    } else if (colon > slash) {
      image = ref.slice(0, colon);
      tag = ref.slice(colon + 1);
    }
    const res = await this.request(
      "POST",
      `/images/create?fromImage=${encodeURIComponent(image)}&tag=${encodeURIComponent(tag)}`,
    );
    // The body is a stream of progress lines; an error arrives as {"error": "..."}.
    const text = await res.text();
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const j = JSON.parse(line) as { error?: string };
        if (j.error) throw new DockerError(500, j.error);
      } catch (e) {
        if (e instanceof DockerError) throw e;
      }
    }
  }

  async inspectImage(ref: string): Promise<ImageInfo | null> {
    const res = await this.request("GET", `/images/${encodeURIComponent(ref)}/json`, undefined, {
      ok404: true,
    });
    if (res.status === 404) return null;
    const j = (await res.json()) as {
      Config?: {
        ExposedPorts?: Record<string, unknown>;
        Volumes?: Record<string, unknown>;
        Env?: string[];
        Cmd?: string[] | null;
        Entrypoint?: string[] | null;
        User?: string;
      };
    };
    const cfg = j.Config ?? {};
    return {
      ports: Object.keys(cfg.ExposedPorts ?? {})
        .map((p) => Number(p.split("/")[0]))
        .filter((n) => Number.isInteger(n))
        .sort((a, b) => a - b),
      volumes: Object.keys(cfg.Volumes ?? {}).sort(),
      env: Object.fromEntries(
        (cfg.Env ?? []).map((e) => {
          const i = e.indexOf("=");
          return [e.slice(0, i), e.slice(i + 1)];
        }),
      ),
      cmd: cfg.Cmd ?? null,
      entrypoint: cfg.Entrypoint ?? null,
      user: cfg.User || null,
    };
  }

  async ensureNetwork(name: string, labels: Record<string, string>): Promise<void> {
    const res = await this.request("GET", `/networks/${encodeURIComponent(name)}`, undefined, {
      ok404: true,
    });
    if (res.status !== 404) return;
    await this.request("POST", "/networks/create", {
      Name: name,
      Driver: "bridge",
      Labels: labels,
    });
  }

  async connect(network: string, container: string, aliases: string[]): Promise<void> {
    try {
      await this.request("POST", `/networks/${encodeURIComponent(network)}/connect`, {
        Container: container,
        EndpointConfig: { Aliases: aliases },
      });
    } catch (e) {
      // Already connected is fine.
      if (!(e instanceof DockerError && /already exists|already attached/i.test(e.message)))
        throw e;
    }
  }

  /** Disconnects whatever is still attached (e.g. a shared helper), then removes the network. */
  async removeNetwork(name: string): Promise<void> {
    const res = await this.request("GET", `/networks/${encodeURIComponent(name)}`, undefined, {
      ok404: true,
    });
    if (res.status === 404) return;
    const net = (await res.json()) as { Containers?: Record<string, unknown> };
    for (const id of Object.keys(net.Containers ?? {})) {
      await this.request("POST", `/networks/${encodeURIComponent(name)}/disconnect`, {
        Container: id,
        Force: true,
      });
    }
    await this.request("DELETE", `/networks/${encodeURIComponent(name)}`, undefined, {
      ok404: true,
    });
  }

  async ensureVolume(name: string, labels: Record<string, string>): Promise<void> {
    await this.request("POST", "/volumes/create", { Name: name, Labels: labels });
  }

  async removeVolume(name: string): Promise<void> {
    await this.request("DELETE", `/volumes/${encodeURIComponent(name)}`, undefined, {
      ok404: true,
    });
  }

  async listVolumes(labels: Record<string, string>): Promise<string[]> {
    const j = await this.json<{ Volumes?: { Name: string }[] }>(
      "GET",
      `/volumes?filters=${filters(labels)}`,
    );
    return (j.Volumes ?? []).map((v) => v.Name).sort();
  }

  async listNetworks(labels: Record<string, string>): Promise<string[]> {
    const j = await this.json<{ Name: string }[]>("GET", `/networks?filters=${filters(labels)}`);
    return j.map((n) => n.Name).sort();
  }

  async runOnce(spec: ContainerSpec, timeoutMs = 3_600_000): Promise<RunResult> {
    await this.create({ ...spec, restart: "no" });
    try {
      await this.start(spec.name);
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      let code = -1;
      try {
        const res = await this.request(
          "POST",
          `/containers/${encodeURIComponent(spec.name)}/wait`,
          undefined,
          { signal: ctl.signal },
        );
        code = ((await res.json()) as { StatusCode?: number }).StatusCode ?? -1;
      } catch {
        // timed out: the container is removed below
      } finally {
        clearTimeout(timer);
      }
      let output = "";
      for await (const text of this.logs(spec.name, { tail: 2000 })) output += text;
      return { code, output: output.slice(-50_000) };
    } finally {
      await this.remove(spec.name).catch(() => {});
    }
  }

  async exec(name: string, opts: ExecOptions): Promise<ExecSession> {
    const created = await this.json<{ Id: string }>(
      "POST",
      `/containers/${encodeURIComponent(name)}/exec`,
      {
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Tty: true,
        Cmd: opts.cmd,
        User: opts.user,
        WorkingDir: opts.workdir,
        Env: Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`),
        ConsoleSize: opts.rows && opts.cols ? [opts.rows, opts.cols] : undefined,
      },
    );
    return attachExec(this, this.socketPath, created.Id);
  }

  async run(name: string, opts: ExecOptions & { timeoutMs?: number }): Promise<RunResult> {
    const created = await this.json<{ Id: string }>(
      "POST",
      `/containers/${encodeURIComponent(name)}/exec`,
      {
        AttachStdin: false,
        AttachStdout: true,
        AttachStderr: true,
        Tty: true,
        Cmd: opts.cmd,
        User: opts.user,
        WorkingDir: opts.workdir,
        Env: Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`),
      },
    );
    const session = await attachExec(this, this.socketPath, created.Id);
    const chunks: Uint8Array[] = [];
    session.onData((c) => chunks.push(c));
    const timedOut = await new Promise<boolean>((resolve) => {
      const t = setTimeout(() => {
        session.close();
        resolve(true);
      }, opts.timeoutMs ?? 60_000);
      session.onExit(() => {
        clearTimeout(t);
        resolve(false);
      });
    });
    const info = await this.json<{ ExitCode: number | null }>("GET", `/exec/${created.Id}/json`);
    const output = Buffer.concat(chunks).toString("utf8").replace(/\r\n/g, "\n");
    return { code: timedOut ? -1 : (info.ExitCode ?? -1), output: output.slice(-20_000) };
  }

  async resizeExec(id: string, cols: number, rows: number): Promise<void> {
    await this.request("POST", `/exec/${id}/resize?h=${rows}&w=${cols}`, undefined, {
      ok404: true,
    });
  }
}

/**
 * Starts an exec and takes over the connection (HTTP upgrade), which fetch can't do: a raw socket
 * speaks the request, then carries the terminal in both directions.
 */
async function attachExec(
  client: DockerClient,
  socketPath: string,
  id: string,
): Promise<ExecSession> {
  const dataCbs: ((c: Uint8Array) => void)[] = [];
  const exitCbs: (() => void)[] = [];
  let upgraded = false;
  let head = new Uint8Array(0);
  let exited = false;
  const pending: Uint8Array[] = [];
  const enc = new TextEncoder();
  const exit = () => {
    if (exited) return;
    exited = true;
    for (const cb of exitCbs) cb();
  };
  const emit = (c: Uint8Array) => {
    if (dataCbs.length) for (const cb of dataCbs) cb(c);
    else pending.push(c);
  };

  let queue: Uint8Array[] = [];
  const socket = await Bun.connect({
    unix: socketPath,
    socket: {
      data(_s, chunk: Uint8Array) {
        if (upgraded) return emit(chunk);
        const b = new Uint8Array(head.length + chunk.length);
        b.set(head);
        b.set(chunk, head.length);
        head = b;
        const text = new TextDecoder().decode(head);
        const end = text.indexOf("\r\n\r\n");
        if (end < 0) return;
        const status = Number(text.slice(9, 12));
        if (status !== 101 && status !== 200) {
          emit(enc.encode(`\r\nCould not start the terminal (${status}).\r\n`));
          return exit();
        }
        upgraded = true;
        const rest = head.subarray(enc.encode(text.slice(0, end + 4)).length);
        if (rest.length) emit(rest);
      },
      drain(s) {
        while (queue.length) {
          const next = queue[0] as Uint8Array;
          const n = s.write(next);
          if (n < next.length) {
            queue[0] = next.subarray(n);
            return;
          }
          queue.shift();
        }
      },
      close: exit,
      error: exit,
      end: exit,
    },
  });
  const body = JSON.stringify({ Detach: false, Tty: true });
  socket.write(
    `POST ${API}/exec/${id}/start HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\n` +
      `Connection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
  );

  return {
    write(data) {
      const bytes = typeof data === "string" ? enc.encode(data) : data;
      if (queue.length) {
        queue.push(bytes);
        return;
      }
      const n = socket.write(bytes);
      if (n < bytes.length) queue = [bytes.subarray(n)];
    },
    resize: (cols, rows) => client.resizeExec(id, cols, rows),
    onData(cb) {
      dataCbs.push(cb);
      for (const c of pending.splice(0)) cb(c);
    },
    onExit(cb) {
      if (exited) cb();
      else exitCbs.push(cb);
    },
    close() {
      socket.end();
      exit();
    },
  };
}
