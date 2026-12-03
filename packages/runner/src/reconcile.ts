import type { ContainerSpec, ContainerState, DockerApi } from "./docker.ts";
import { LABEL } from "./layout.ts";

export interface DesiredContainer {
  spec: ContainerSpec;
  /** Should it run? Stopped containers are kept, with their volumes. */
  run: boolean;
  /** Recreate even when the spec is unchanged (the user asked for it). */
  recreate?: boolean;
  /** Recreate a running container when its spec changed (helpers nobody holds a lease on). */
  applyChanges?: boolean;
  /** Networks may change while it runs (shared helpers): connect without recreating. */
  dynamicNetworks?: boolean;
}

export interface ReconcileResult {
  /** What was done, for the log. */
  actions: string[];
  errors: { container: string; message: string }[];
  /** Running containers whose saved spec differs: they need a recreate. */
  pending: string[];
}

const ACTIVE = new Set(["running", "restarting"]);

/**
 * Brings Docker in line with the desired state. Creates what is missing, starts what should run,
 * stops what shouldn't, recreates changed containers that are not running (or when asked), and
 * removes containers of this server that are no longer wanted. Never touches anything without
 * this server's label. Volumes are only removed explicitly (see `purgeVolumes`).
 */
export async function reconcile(
  docker: DockerApi,
  serverId: string,
  desired: DesiredContainer[],
  /** Told what is happening to a container (e.g. "Pulling postgres:17"); null when done. */
  progress: (container: string, what: string | null) => void = () => {},
): Promise<ReconcileResult> {
  const result: ReconcileResult = { actions: [], errors: [], pending: [] };
  const existing = new Map<string, ContainerState>();
  for (const c of await docker.list({ [LABEL.server]: serverId })) existing.set(c.name, c);
  const wanted = new Set(desired.map((d) => d.spec.name));

  const ensureResources = async (spec: ContainerSpec) => {
    const labels = { [LABEL.server]: serverId };
    for (const n of spec.networks) await docker.ensureNetwork(n.name, labels);
    for (const m of spec.mounts) {
      await docker.ensureVolume(m.source, {
        ...labels,
        ...(spec.labels[LABEL.project] && !m.shared
          ? { [LABEL.project]: spec.labels[LABEL.project] }
          : {}),
      });
    }
    if (!(await docker.hasImage(spec.image))) {
      progress(spec.name, `Pulling ${spec.image}`);
      result.actions.push(`pull ${spec.image}`);
      try {
        await docker.pull(spec.image);
      } finally {
        progress(spec.name, null);
      }
    }
  };

  const createAndStart = async (spec: ContainerSpec) => {
    await ensureResources(spec);
    await docker.create(spec);
    await docker.start(spec.name);
  };

  // Helpers first, so the box finds them when it starts.
  const order = [...desired].sort(
    (a, b) =>
      Number(a.spec.labels[LABEL.kind] === "box") - Number(b.spec.labels[LABEL.kind] === "box"),
  );
  for (const d of order) {
    const { spec } = d;
    const cur = existing.get(spec.name);
    try {
      if (!d.run) {
        if (cur && ACTIVE.has(cur.status)) {
          await docker.stop(spec.name);
          result.actions.push(`stop ${spec.name}`);
        }
        continue;
      }
      if (!cur) {
        await createAndStart(spec);
        result.actions.push(`create ${spec.name}`);
        continue;
      }
      const upToDate = cur.labels[LABEL.spec] === spec.labels[LABEL.spec];
      if (d.recreate || (!upToDate && (!ACTIVE.has(cur.status) || d.applyChanges))) {
        await ensureResources(spec);
        await docker.remove(spec.name);
        await docker.create(spec);
        await docker.start(spec.name);
        result.actions.push(`recreate ${spec.name}`);
        continue;
      }
      if (!upToDate) result.pending.push(spec.name);
      if (!ACTIVE.has(cur.status)) {
        await docker.start(spec.name);
        result.actions.push(`start ${spec.name}`);
      }
      if (d.dynamicNetworks) {
        for (const n of spec.networks) {
          await docker.ensureNetwork(n.name, { [LABEL.server]: serverId });
          await docker.connect(n.name, spec.name, n.aliases);
        }
      }
    } catch (e) {
      result.errors.push({ container: spec.name, message: (e as Error).message });
    }
  }

  for (const [name, c] of existing) {
    if (wanted.has(name)) continue;
    // short-lived containers the server starts and removes itself (screenshots, snapshots)
    if (c.labels[LABEL.kind] === "preview" || c.labels[LABEL.kind] === "job") continue;
    try {
      await docker.remove(name);
      result.actions.push(`remove ${name}`);
    } catch (e) {
      result.errors.push({ container: name, message: (e as Error).message });
    }
  }
  return result;
}

/** Removes a project's volumes and network after its containers are gone. */
export async function purgeProject(
  docker: DockerApi,
  serverId: string,
  project: string,
  network: string,
): Promise<void> {
  for (const v of await docker.listVolumes({
    [LABEL.server]: serverId,
    [LABEL.project]: project,
  })) {
    await docker.removeVolume(v);
  }
  await docker.removeNetwork(network);
}
