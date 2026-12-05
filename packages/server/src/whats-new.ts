/// <reference path="./types/text.d.ts" />
import {
  compareVersions,
  parseChangelog,
  REPOSITORY,
  type ReleaseNote,
  type WhatsNew as WhatsNewView,
} from "@agentbox/shared";
import { codename } from "@agentbox/shared/codename";
import { eq } from "drizzle-orm";
import changelog from "../../../CHANGELOG.md" with { type: "text" };
import type { Db } from "./db/index.ts";
import { users } from "./db/schema.ts";
import type { Settings } from "./vault.ts";

/** The last release before "What's new" existed: an installation from then starts there. */
const BEFORE = "1.0.0-rc.2";

/** Every release in CHANGELOG.md (bundled with the server), newest first. */
export const RELEASE_NOTES: ReleaseNote[] = parseChangelog(changelog).map((r) => ({
  ...r,
  codename: codename(r.version),
  url: `${REPOSITORY}/releases/tag/v${r.version}`,
}));

/**
 * "What's new" once per version after an update, per user: the highlights of every release since
 * the one they saw last, so skipped versions are included. A new installation shows nothing.
 */
export class WhatsNew {
  constructor(
    private db: Db,
    private settings: Settings,
    private current: string,
    private notes: ReleaseNote[] = RELEASE_NOTES,
    before = BEFORE,
  ) {
    // The first start of a version with "What's new": users from before start at BEFORE, users
    // created later at the version they started with.
    if (!this.settings.get("whatsNew.baseline")) {
      const existing = this.db.select({ id: users.id }).from(users).limit(1).get();
      this.settings.set("whatsNew.baseline", {
        version: existing ? before : current,
        at: new Date().toISOString(),
      });
    }
  }

  private seen(userId: number): string {
    const own = this.settings.get<string>(`whatsNew.seen.${userId}`);
    if (own) return own;
    const base = this.settings.get<{ version: string; at: string }>("whatsNew.baseline");
    const user = this.db.select().from(users).where(eq(users.id, userId)).get();
    // created_at is "YYYY-MM-DDTHH:MM:SS.sssZ" like the baseline's time
    const seen = !base || !user || user.createdAt > base.at ? this.current : base.version;
    // Kept from now on, so the next update compares with the version they started on.
    this.settings.set(`whatsNew.seen.${userId}`, seen);
    return seen;
  }

  for(userId: number): WhatsNewView {
    const seen = this.seen(userId);
    const notes = this.notes.filter(
      (n) =>
        n.highlights.length > 0 &&
        compareVersions(n.version, seen) > 0 &&
        compareVersions(n.version, this.current) <= 0,
    );
    return { version: this.current, codename: codename(this.current), notes };
  }

  markSeen(userId: number): void {
    this.settings.set(`whatsNew.seen.${userId}`, this.current);
  }
}
