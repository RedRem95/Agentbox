import type { Actor, AuditEvent } from "@agentbox/shared";
import { desc } from "drizzle-orm";
import type { Db } from "./db/index.ts";
import { auditEvents } from "./db/schema.ts";

export const SYSTEM: Actor = { kind: "system", name: "agentbox", via: "system" };

export function record(
  db: Db,
  actor: Actor,
  action: string,
  target: string | null,
  detail?: Record<string, unknown>,
): void {
  db.insert(auditEvents)
    .values({
      actorKind: actor.kind,
      actorName: actor.name,
      via: actor.via,
      action,
      target,
      detail: detail ?? null,
    })
    .run();
}

export function listAudit(db: Db, limit: number): AuditEvent[] {
  return db
    .select()
    .from(auditEvents)
    .orderBy(desc(auditEvents.id))
    .limit(limit)
    .all()
    .map((e) => ({
      id: e.id,
      at: e.at,
      actor: { kind: e.actorKind, name: e.actorName, via: e.via },
      action: e.action,
      target: e.target,
      detail: (e.detail as Record<string, unknown> | null) ?? null,
    }));
}
