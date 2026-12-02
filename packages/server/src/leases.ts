import type { Actor, Lease } from "@agentbox/shared";
import { eq, lt } from "drizzle-orm";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { leases } from "./db/schema.ts";
import { HttpError, notFound } from "./errors.ts";

/**
 * Leases: who holds a helper right now (e.g. an agent running UI tests on the shared emulator).
 * One lease per container; it ends when released or when its time is up.
 */
export class Leases {
  constructor(private db: Db) {}

  private expire(): void {
    this.db.delete(leases).where(lt(leases.expiresAt, new Date().toISOString())).run();
  }

  list(): Lease[] {
    this.expire();
    return this.db.select().from(leases).all();
  }

  of(container: string): Lease | null {
    this.expire();
    return this.db.select().from(leases).where(eq(leases.container, container)).get() ?? null;
  }

  /** Takes the lease, or extends it for the same holder. Busy → 409 with the current holder. */
  acquire(
    input: {
      container: string;
      helper: string;
      holder: string;
      purpose: string;
      minutes: number;
      project: string | null;
    },
    actor: Actor,
  ): Lease {
    const cur = this.of(input.container);
    if (cur && cur.holder !== input.holder) {
      throw new HttpError(
        409,
        "leased",
        `${input.helper} is leased by ${cur.holder} until ${cur.expiresAt}${cur.purpose ? ` (${cur.purpose})` : ""}`,
      );
    }
    const expiresAt = new Date(Date.now() + input.minutes * 60_000).toISOString();
    if (cur) {
      this.db
        .update(leases)
        .set({ expiresAt, purpose: input.purpose || cur.purpose })
        .where(eq(leases.id, cur.id))
        .run();
    } else {
      this.db
        .insert(leases)
        .values({
          container: input.container,
          helper: input.helper,
          holder: input.holder,
          purpose: input.purpose,
          project: input.project,
          expiresAt,
        })
        .run();
    }
    record(this.db, actor, cur ? "lease.extend" : "lease.acquire", input.project, {
      helper: input.helper,
      holder: input.holder,
      minutes: input.minutes,
    });
    return this.of(input.container) as Lease;
  }

  /** Releases a lease. With a holder, only that holder's lease. */
  release(container: string, actor: Actor, holder?: string): void {
    const cur = this.of(container);
    if (!cur) throw notFound("Lease");
    if (holder && cur.holder !== holder) {
      throw new HttpError(409, "leased", `The lease belongs to ${cur.holder}`);
    }
    this.db.delete(leases).where(eq(leases.id, cur.id)).run();
    record(this.db, actor, "lease.release", cur.project, {
      helper: cur.helper,
      holder: cur.holder,
    });
  }

  releaseById(id: number, actor: Actor): void {
    const cur = this.db.select().from(leases).where(eq(leases.id, id)).get();
    if (!cur) throw notFound("Lease");
    this.release(cur.container, actor);
  }
}
