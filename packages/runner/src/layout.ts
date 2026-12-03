import { createHash } from "node:crypto";
import { fillTemplate, type HelperPlugin, parseMemoryGb } from "@agentbox/shared";
import type { ContainerSpec, PortBinding } from "./docker.ts";

/**
 * How a project maps onto Docker: container, network and volume names, labels and the container
 * specs of the box and its helpers. Pure functions; the reconciler applies the result.
 *
 * Every project has its own network. The box and the project's helpers join it; a shared helper
 * joins the network of every running project that uses it, so projects can't reach each other.
 */

export const LABEL = {
  server: "agentbox.server",
  kind: "agentbox.kind",
  project: "agentbox.project",
  helper: "agentbox.helper",
  plugin: "agentbox.plugin",
  spec: "agentbox.spec",
} as const;

export type ContainerKind = "box" | "helper" | "shared-helper";

export class Names {
  constructor(readonly prefix = "agentbox") {}
  box(project: string) {
    return `${this.prefix}-${project}`;
  }
  network(project: string) {
    return `${this.prefix}-${project}`;
  }
  helper(project: string, name: string) {
    return `${this.prefix}-${project}-${name}`;
  }
  sharedHelper(name: string) {
    return `${this.prefix}-shared-${name}`;
  }
  boxVolume(project: string, part: "home" | "src" | "tools" | "sshd") {
    return `${this.prefix}-${project}-${part}`;
  }
  /** Agent logins, shared by all boxes of this server. */
  loginsVolume() {
    return `${this.prefix}-logins`;
  }
  helperVolume(container: string, key: string) {
    return `${container}-${key}`;
  }
}

export interface HelperRun {
  /** Instance name; also the host name the box uses. */
  name: string;
  shared: boolean;
  plugin: HelperPlugin;
  pluginRevision: number;
  cpus: number;
  memoryGb: number;
  env: Record<string, string>;
  secrets: Record<string, string>;
  /** A shared helper with a space per project: the project's own secrets on it. */
  projectSecrets?: Record<string, string>;
}

export interface BoxRun {
  project: string;
  image: string;
  cpus: number;
  memoryGb: number;
  env: Record<string, string>;
  ssh: { port: number; bind: string } | null;
  /** More published ports (e.g. RustDesk's direct access). */
  ports?: PortBinding[];
}

export const GB = 1024 ** 3;

/** Short, stable hash of a spec; stored as a label to tell whether a container is up to date. */
export function specHash(spec: ContainerSpec, opts: { ignoreNetworks?: boolean } = {}): string {
  const { labels, networks, ...rest } = spec;
  const { [LABEL.spec]: _ignored, ...otherLabels } = labels;
  const canonical = JSON.stringify(
    sortKeys({ ...rest, labels: otherLabels, networks: opts.ignoreNetworks ? [] : networks }),
  );
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([, x]) => x !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => [k, sortKeys(x)]),
    );
  }
  return v;
}

const asCommand = (c: string | string[] | undefined, fill: (s: string) => string) =>
  c === undefined ? undefined : typeof c === "string" ? ["/bin/sh", "-c", fill(c)] : c.map(fill);

export function boxSpec(names: Names, serverId: string, box: BoxRun): ContainerSpec {
  const p = box.project;
  const spec: ContainerSpec = {
    name: names.box(p),
    image: box.image,
    hostname: p,
    env: box.env,
    labels: { [LABEL.server]: serverId, [LABEL.kind]: "box", [LABEL.project]: p },
    mounts: [
      { source: names.boxVolume(p, "home"), target: "/home/dev" },
      { source: names.boxVolume(p, "src"), target: "/src" },
      { source: names.boxVolume(p, "tools"), target: "/opt/tools" },
      { source: names.boxVolume(p, "sshd"), target: "/persist" },
      { source: names.loginsVolume(), target: "/persist/logins", shared: true },
    ],
    networks: [{ name: names.network(p), aliases: ["box"] }],
    cpus: box.cpus,
    memoryBytes: Math.round(box.memoryGb * GB),
    devices: [],
    groupAdd: [],
    ports: [
      ...(box.ssh ? [{ container: 22, host: box.ssh.port, hostIp: box.ssh.bind }] : []),
      ...(box.ports ?? []),
    ],
    extraHosts: ["host.docker.internal:host-gateway"],
  };
  spec.labels[LABEL.spec] = specHash(spec);
  return spec;
}

/** The values a helper's templates see. */
export function helperTemplateValues(h: HelperRun, project: string, kvmGid: number | null) {
  return {
    host: h.name,
    project: h.shared ? "shared" : project,
    instance: h.name,
    cpus: h.cpus,
    secrets: h.secrets,
    kvmGid,
  };
}

export function helperSpec(
  names: Names,
  serverId: string,
  project: string,
  h: HelperRun,
  opts: { kvmGid: number | null; networks: string[] },
): ContainerSpec {
  const container = h.shared ? names.sharedHelper(h.name) : names.helper(project, h.name);
  const values = helperTemplateValues(h, project, opts.kvmGid);
  const fill = (s: string) => fillTemplate(s, values);
  const svc = h.plugin.service;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(svc.environment)) env[k] = fill(String(v));
  for (const [k, v] of Object.entries(h.env)) env[k] = fill(v);
  const devices = [...svc.devices];
  if (h.plugin.requires.includes("kvm") && !devices.includes("/dev/kvm")) devices.push("/dev/kvm");
  const shm = svc.shm_size !== undefined ? parseMemoryGb(svc.shm_size) : null;
  const spec: ContainerSpec = {
    name: container,
    image: svc.image,
    hostname: h.name,
    env,
    labels: {
      [LABEL.server]: serverId,
      [LABEL.kind]: h.shared ? "shared-helper" : "helper",
      [LABEL.helper]: h.name,
      [LABEL.plugin]: `${h.plugin.name}@${h.pluginRevision}`,
      ...(h.shared ? {} : { [LABEL.project]: project }),
    },
    cmd: asCommand(svc.command, fill),
    entrypoint: asCommand(svc.entrypoint, fill),
    user: svc.user ? fill(svc.user) : undefined,
    mounts: Object.entries(h.plugin.volumes).map(([key, target]) => ({
      source: names.helperVolume(container, key),
      target,
    })),
    networks: opts.networks.map((n) => ({ name: n, aliases: [h.name] })),
    cpus: h.cpus,
    memoryBytes: Math.round(h.memoryGb * GB),
    devices,
    groupAdd: devices.includes("/dev/kvm") && opts.kvmGid != null ? [String(opts.kvmGid)] : [],
    ports: [],
    extraHosts: [],
    shmSizeBytes: shm ? Math.round(shm * GB) : undefined,
  };
  spec.labels[LABEL.spec] = specHash(spec, { ignoreNetworks: h.shared });
  return spec;
}

/** What the box is told about a helper: host, environment, MCP server, what to tell agents. */
export function helperForBox(h: HelperRun, project: string, kvmGid: number | null) {
  const caps = h.plugin.capabilities;
  // A shared helper with a space per project: the box gets that space, not the whole helper.
  const space = h.shared && h.projectSecrets ? caps.per_project : undefined;
  const values = space
    ? { ...helperTemplateValues(h, project, kvmGid), project, projectSecrets: h.projectSecrets }
    : helperTemplateValues(h, project, kvmGid);
  const fill = (s: string) => fillTemplate(s, values);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(space?.env ?? caps.env)) env[k] = fill(v);
  const mcp = caps.mcp
    ? {
        name: caps.mcp.name,
        ...(caps.mcp.url ? { url: fill(caps.mcp.url) } : {}),
        ...(caps.mcp.command ? { command: caps.mcp.command.map(fill) } : {}),
        ...(caps.mcp.env
          ? {
              env: Object.fromEntries(
                Object.entries(caps.mcp.env).map(([k, v]) => [
                  k,
                  fillTemplate(fill(v), { ...values, env }),
                ]),
              ),
            }
          : {}),
      }
    : null;
  return {
    name: h.name,
    plugin: h.plugin.name,
    shared: h.shared,
    host: h.name,
    env,
    mcp,
    adb: caps.adb ? `${h.name}:${caps.adb}` : null,
    packages: caps.box_packages,
    agentControl: caps.agent_control,
    info: fill(space?.agent_info ?? h.plugin.agent_info).trim(),
    /** Shared without a space per project: every project using it has full access. */
    sharedFullAccess: h.shared && !space,
  };
}
export type BoxHelperInfo = ReturnType<typeof helperForBox>;
