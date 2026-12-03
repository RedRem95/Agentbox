import type { Actor, AuditEvent } from "@agentbox/shared";
import { and, desc, eq, like, lt, type SQL } from "drizzle-orm";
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

export interface AuditFilter {
  limit: number;
  /** Only events older than this ID (paging). */
  before?: number;
  /** Target, usually a project ID. */
  target?: string;
  actor?: string;
  /** Action or its prefix: "box" matches box.start, box.stop, … */
  action?: string;
}

export function listAudit(db: Db, f: AuditFilter): AuditEvent[] {
  const where: SQL[] = [];
  if (f.before) where.push(lt(auditEvents.id, f.before));
  if (f.target) where.push(eq(auditEvents.target, f.target));
  if (f.actor) where.push(eq(auditEvents.actorName, f.actor));
  if (f.action) where.push(like(auditEvents.action, `${f.action.replace(/[%_]/g, "")}%`));
  return db
    .select()
    .from(auditEvents)
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(auditEvents.id))
    .limit(f.limit)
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

/** Who has done something, for the filter in the UI. */
export function auditActors(db: Db): string[] {
  return db
    .selectDistinct({ n: auditEvents.actorName })
    .from(auditEvents)
    .all()
    .map((r) => r.n)
    .sort();
}
