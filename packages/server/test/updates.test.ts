import { describe, expect, test } from "bun:test";
import { compareVersions, parseChangelog, type ReleaseNote } from "@agentbox/shared";
import { VERSION } from "@agentbox/shared/version";
import { openDb } from "../src/db/index.ts";
import { users } from "../src/db/schema.ts";
import { githubReleases, type LatestRelease, Updates } from "../src/updates.ts";
import { Settings } from "../src/vault.ts";
import { WhatsNew } from "../src/whats-new.ts";
import { login, makeApp } from "./helpers.ts";

const SYSTEM = { kind: "system", name: "test", via: "system" } as const;

describe("versions and the changelog", () => {
  test("compare: pre-releases before their release, numbers as numbers", () => {
    const sorted = ["1.0.0", "0.10.0", "1.0.0-rc.10", "1.0.0-rc.2", "0.9.1", "1.0.1"].sort(
      compareVersions,
    );
    expect(sorted).toEqual(["0.9.1", "0.10.0", "1.0.0-rc.2", "1.0.0-rc.10", "1.0.0", "1.0.1"]);
    expect(compareVersions("v1.2.0", "1.2.0")).toBe(0);
  });

  test("highlights per release; Unreleased is left out", () => {
    const md = `# Changelog

## [Unreleased]

### Highlights

- **Not yet:** later.

## [1.1.0] - 2026-12-20 – “Chrome Cricket”

### Highlights

- **Updates:** agentbox says when a new version is out,
  with its notes.
- **What's new** after an update.

### Added

- Something else.

## [1.0.0] - 2026-12-10

### Fixed

- A fix.

[Unreleased]: https://example.com
`;
    expect(parseChangelog(md)).toEqual([
      {
        version: "1.1.0",
        date: "2026-12-20",
        highlights: [
          { title: "Updates", text: "agentbox says when a new version is out, with its notes." },
          { title: "What's new", text: "after an update." },
        ],
      },
      { version: "1.0.0", date: "2026-12-10", highlights: [] },
    ]);
  });
});

describe("what's new", () => {
  const note = (version: string, n: number): ReleaseNote => ({
    version,
    date: null,
    codename: "x",
    url: "",
    highlights: Array.from({ length: n }, (_, i) => ({ title: `${version} ${i}`, text: "" })),
  });
  const NOTES = [note("1.2.0", 1), note("1.1.1", 0), note("1.1.0", 2), note("1.0.0", 1)];

  test("an existing installation: every release since the last seen, once", () => {
    const db = openDb(":memory:");
    const settings = new Settings(db);
    db.insert(users).values({ username: "admin", passwordHash: "x" }).run();
    const admin = db.select().from(users).get()?.id ?? 0;
    // Updated from a version before "What's new": starts at 1.0.0-rc.2.
    const w = new WhatsNew(db, settings, "1.1.0", NOTES);
    expect(w.for(admin).notes.map((n) => n.version)).toEqual(["1.1.0", "1.0.0"]);
    w.markSeen(admin);
    expect(w.for(admin).notes).toEqual([]);
    // Two versions later (1.1.1 has no highlights): only 1.2.0.
    const later = new WhatsNew(db, settings, "1.2.0", NOTES);
    expect(later.for(admin).notes.map((n) => n.version)).toEqual(["1.2.0"]);
  });

  test("a new installation shows nothing, also to users created later", () => {
    const db = openDb(":memory:");
    const settings = new Settings(db);
    const w = new WhatsNew(db, settings, "1.1.0", NOTES);
    db.insert(users).values({ username: "admin", passwordHash: "x" }).run();
    const admin = db.select().from(users).get()?.id ?? 0;
    expect(w.for(admin).notes).toEqual([]);
    expect(
      new WhatsNew(db, settings, "1.2.0", NOTES).for(admin).notes.map((n) => n.version),
    ).toEqual(["1.2.0"]);
  });

  test("API: only signed-in users; seen once", async () => {
    const { app } = await makeApp();
    const s = await login(app);
    const r = await s.call("GET", "/api/v1/whats-new");
    expect(r.data).toMatchObject({ version: VERSION });
    expect((await s.call("POST", "/api/v1/whats-new/seen")).data).toEqual({ ok: true });
    expect((await s.call("GET", "/api/v1/whats-new")).data.notes).toEqual([]);
    const releases = (await s.call("GET", "/api/v1/releases")).data;
    expect(releases.some((n: ReleaseNote) => n.highlights.length > 0)).toBe(true);
  });
});

describe("updates", () => {
  const source = (latest: LatestRelease | null, calls: boolean[] = []) => ({
    name: "test",
    latest: async (pre: boolean) => {
      calls.push(pre);
      return latest;
    },
  });
  const rel = (version: string): LatestRelease => ({
    version,
    url: `https://github.com/RedRem95/Agentbox/releases/tag/v${version}`,
    publishedAt: null,
  });

  test("once a day; a newer version is offered until skipped", async () => {
    const db = openDb(":memory:");
    let now = Date.parse("2026-12-04T10:00:00Z");
    const calls: boolean[] = [];
    let latest = rel("1.0.1");
    const u = new Updates(db, new Settings(db), {
      current: "1.0.0",
      source: {
        name: "test",
        latest: async (pre) => {
          calls.push(pre);
          return latest;
        },
      },
      now: () => now,
    });
    expect(u.due()).toBe(true);
    await u.checkIfDue();
    expect(calls).toEqual([false]);
    expect(u.status()).toMatchObject({ available: true, latest: { version: "1.0.1" } });
    expect(u.status().latest?.codename).toMatch(/^\w+ Zebra$/);
    now += 3_600_000;
    await u.checkIfDue();
    expect(calls).toHaveLength(1);
    now += 86_400_000;
    expect(u.due()).toBe(true);
    u.skip("1.0.1", SYSTEM);
    expect(u.status().available).toBe(false);
    latest = rel("1.0.2");
    await u.check();
    expect(u.status()).toMatchObject({ available: true, skipped: "1.0.1" });
    u.setEnabled(false, SYSTEM);
    expect(u.status()).toMatchObject({ enabled: false, available: false });
    expect(u.due()).toBe(false);
  });

  test("a pre-release looks at pre-releases too; errors are kept, not thrown", async () => {
    const db = openDb(":memory:");
    const calls: boolean[] = [];
    const u = new Updates(db, new Settings(db), {
      current: "1.0.0-rc.2",
      source: source(rel("1.0.0-rc.3"), calls),
    });
    await u.check();
    expect(calls).toEqual([true]);
    expect(u.status().available).toBe(true);
    const broken = new Updates(db, new Settings(db), {
      current: "1.0.0",
      source: {
        name: "x",
        latest: async () => {
          throw new Error("GitHub answered 503");
        },
      },
    });
    expect((await broken.check()).error).toBe("GitHub answered 503");
  });

  test("off for good with AGENTBOX_UPDATE_CHECK=off", async () => {
    const db = openDb(":memory:");
    const calls: boolean[] = [];
    const u = new Updates(db, new Settings(db), {
      current: "1.0.0",
      source: source(rel("2.0.0"), calls),
      lockedOff: true,
    });
    await u.check();
    expect(calls).toEqual([]);
    expect(u.status()).toMatchObject({ enabled: false, lockedOff: true, available: false });
  });

  test("GitHub: latest full release, or the newest of all while on a pre-release", async () => {
    const asked: string[] = [];
    const gh = githubReleases("RedRem95/Agentbox", "1.0.0", async (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      asked.push(`${url} ${headers["user-agent"]}`);
      return url.endsWith("/latest")
        ? Response.json({ tag_name: "v1.0.1", html_url: "https://x/1", published_at: null })
        : Response.json([
            { tag_name: "v1.1.0-rc.1", html_url: "https://x/2", published_at: null, draft: true },
            { tag_name: "v1.0.1", html_url: "https://x/1", published_at: null },
            { tag_name: "v1.1.0-rc.2", html_url: "https://x/3", published_at: null },
          ]);
    });
    expect((await gh.latest(false))?.version).toBe("1.0.1");
    expect((await gh.latest(true))?.version).toBe("1.1.0-rc.2");
    expect(asked[0]).toBe(
      "https://api.github.com/repos/RedRem95/Agentbox/releases/latest agentbox/1.0.0",
    );
  });

  test("API: status, check now, skip, turn off", async () => {
    const { app } = await makeApp({ updates: { source: source(rel("9.9.9")) } });
    const s = await login(app);
    expect((await s.call("GET", "/api/v1/updates")).data).toMatchObject({ available: false });
    const checked = (await s.call("POST", "/api/v1/updates/check")).data;
    expect(checked).toMatchObject({ available: true, latest: { version: "9.9.9" } });
    expect(
      (await s.call("POST", "/api/v1/updates/skip", { version: "9.9.9" })).data.available,
    ).toBe(false);
    expect((await s.call("PUT", "/api/v1/settings/updates", { enabled: false })).data.enabled).toBe(
      false,
    );
  });
});
