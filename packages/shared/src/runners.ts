import { z } from "zod";

/**
 * Runners: the machines that run boxes and helpers (docs/ARCHITECTURE.md › Multi-system). The
 * server has a built-in one ("local") when it can reach Docker; others run the image's `runner`
 * role, dial out to the server and join with a one-time token.
 */

export const LOCAL_RUNNER = "local";

export const portRangeSchema = z.object({
  bind: z.string(),
  from: z.number().int().min(1).max(65535),
  to: z.number().int().min(1).max(65535),
});
export type PortRangeInfo = z.infer<typeof portRangeSchema>;

/** What a runner tells the server when it connects. */
export const runnerHelloSchema = z.object({
  version: z.string().max(50),
  /** How people reach this machine: SSH, RustDesk and app ports are shown with it. */
  hostName: z.string().min(1).max(253),
  arch: z.string().max(20),
  kvm: z.boolean(),
  kvmGid: z.number().int().nullable(),
  gpu: z.boolean(),
  ssh: portRangeSchema,
  rustdesk: portRangeSchema,
  apps: portRangeSchema,
  /** How boxes on this machine reach the server (through the runner). */
  boxServerUrl: z.string().url(),
});
export type RunnerHello = z.infer<typeof runnerHelloSchema>;

export const runnerSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    /** The server's built-in runner. */
    local: z.boolean(),
    online: z.boolean(),
    lastSeenAt: z.string().nullable(),
    /** Takes no new boxes; the ones there stay until they are moved. */
    draining: z.boolean(),
    version: z.string().nullable(),
    hostName: z.string().nullable(),
    arch: z.string().nullable(),
    cpus: z.number().nullable(),
    memoryGb: z.number().nullable(),
    dockerVersion: z.string().nullable(),
    kvm: z.boolean(),
    gpu: z.boolean(),
    /** Projects whose data is on this machine. */
    projects: z.array(z.string()),
    /** Memory the running boxes and helpers here are limited to. */
    memoryAllocatedGb: z.number(),
    error: z.string().nullable(),
  })
  .meta({ id: "Runner" });
export type Runner = z.infer<typeof runnerSchema>;

export const runnerPatchSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  draining: z.boolean().optional(),
});

export const runnerJoinRequestSchema = z.object({
  name: z.string().trim().min(1).max(60),
});

export const runnerJoinTokenSchema = z
  .object({
    name: z.string(),
    /** For AGENTBOX_JOIN_TOKEN; shown once. */
    token: z.string(),
    expiresAt: z.string(),
    /** The server URL the runner dials (AGENTBOX_SERVER_URL). */
    serverUrl: z.string(),
    /** A compose file for the runner's machine. */
    compose: z.string(),
  })
  .meta({ id: "RunnerJoinToken" });
export type RunnerJoinToken = z.infer<typeof runnerJoinTokenSchema>;

/** The runner's first call: the join token, its public key (Ed25519, SPKI DER, base64). */
export const runnerJoinSchema = z.object({
  token: z.string().max(200),
  publicKey: z.string().max(200),
  name: z.string().trim().min(1).max(60),
  hello: runnerHelloSchema,
});

export const snapshotReasonSchema = z.enum(["stop", "manual", "move"]);

export const snapshotSchema = z
  .object({
    id: z.number().int(),
    project: z.string(),
    at: z.string(),
    /** The runner the data came from. */
    runner: z.string(),
    reason: snapshotReasonSchema,
    /** Size of the data, and what this snapshot added to the stored ones. */
    bytes: z.number(),
    addedBytes: z.number(),
    /** What went in: home, src, the SSH host keys, helper data (name/volume). */
    parts: z.array(z.string()),
  })
  .meta({ id: "Snapshot" });
export type Snapshot = z.infer<typeof snapshotSchema>;

export const snapshotSettingsSchema = z
  .object({
    /** A snapshot each time a box stops. */
    onStop: z.boolean(),
    /** Snapshots kept per project. */
    keep: z.number().int().min(1).max(100),
  })
  .meta({ id: "SnapshotSettings" });
export type SnapshotSettings = z.infer<typeof snapshotSettingsSchema>;
export const DEFAULT_SNAPSHOT_SETTINGS: SnapshotSettings = { onStop: true, keep: 5 };

export const movePhaseSchema = z.enum(["stopping", "snapshot", "restoring", "starting", "failed"]);

export const moveStateSchema = z.object({
  to: z.string(),
  phase: movePhaseSchema,
  error: z.string().nullable(),
  at: z.string(),
});
export type MoveState = z.infer<typeof moveStateSchema>;

export const placementSchema = z
  .object({
    /** The runner the project is pinned to; null: agentbox picks one. */
    runner: z.string().nullable(),
    /** Where the project's data is now; null: nowhere yet. */
    location: z.string().nullable(),
    /** Whether snapshots are taken; off keeps the project on its machine ("local only"). */
    snapshots: z.boolean(),
    /** A snapshot or restore that runs now. */
    busy: z.string().nullable(),
    move: moveStateSchema.nullable(),
    runners: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        online: z.boolean(),
        /** Why the project can't run there (KVM, GPU, draining, offline), or null. */
        unfit: z.string().nullable(),
      }),
    ),
    /** What the project needs from a machine. */
    needs: z.array(z.enum(["kvm", "gpu"])),
  })
  .meta({ id: "Placement" });
export type Placement = z.infer<typeof placementSchema>;

export const placementSetSchema = z.object({
  runner: z.string().nullable().optional(),
  snapshots: z.boolean().optional(),
});

export const moveRequestSchema = z.object({
  to: z.string(),
  /**
   * The project's machine is offline: restore the last snapshot anyway (what changed after it is
   * lost).
   */
  fromSnapshot: z.boolean().optional(),
});
