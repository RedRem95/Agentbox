import { type Actor, compareVersions, REPOSITORY, type UpdateStatus } from "@agentbox/shared";
import { codename } from "@agentbox/shared/codename";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import type { Settings } from "./vault.ts";

/** A published release. */
export interface LatestRelease {
  version: string;
  url: string;
  publishedAt: string | null;
}

/** Where new versions are looked up; GitHub releases today, a container registry later. */
export interface UpdateSource {
  name: string;
  /** The newest release; pre-releases only when asked (the running version is one). */
  latest(includePre: boolean): Promise<LatestRelease | null>;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Releases of a GitHub repository ("owner/name"), asked anonymously with only agentbox's version. */
export function githubReleases(
  repo: string,
  version: string,
  fetchFn: Fetch = fetch,
): UpdateSource {
  const get = async (path: string) => {
    const res = await fetchFn(`https://api.github.com/repos/${repo}${path}`, {
      headers: { accept: "application/vnd.github+json", "user-agent": `agentbox/${version}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    return res.json();
  };
  type Rel = { tag_name: string; html_url: string; published_at: string | null; draft?: boolean };
  const view = (r: Rel): LatestRelease => ({
    version: r.tag_name.replace(/^v/, ""),
    url: r.html_url,
    publishedAt: r.published_at,
  });
  return {
    name: `GitHub releases of ${repo}`,
    async latest(includePre) {
      if (!includePre) {
        const r = (await get("/releases/latest")) as Rel | null;
        return r ? view(r) : null;
      }
      const list = ((await get("/releases?per_page=20")) as Rel[] | null) ?? [];
      const all = list.filter((r) => !r.draft).map(view);
      all.sort((a, b) => compareVersions(b.version, a.version));
      return all[0] ?? null;
    },
  };
}

interface Stored {
  enabled?: boolean;
  skipped?: string | null;
  checkedAt?: string | null;
  latest?: LatestRelease | null;
  error?: string | null;
}

const KEY = "updates";
const DAY_MS = 86_400_000;

/**
 * Looks for a newer agentbox once a day (Settings › About › Updates). Sends nothing but agentbox's
 * version; downloads and installs nothing. Off with AGENTBOX_UPDATE_CHECK=off.
 */
export class Updates {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;

  constructor(
    private db: Db,
    private settings: Settings,
    private o: {
      current: string;
      source: UpdateSource;
      lockedOff?: boolean;
      now?: () => number;
    },
  ) {}

  private stored(): Stored {
    return this.settings.get<Stored>(KEY) ?? {};
  }

  private save(patch: Stored): void {
    this.settings.set(KEY, { ...this.stored(), ...patch });
  }

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  enabled(): boolean {
    return !this.o.lockedOff && this.stored().enabled !== false;
  }

  status(): UpdateStatus {
    const s = this.stored();
    const latest = s.latest ?? null;
    const newer = latest !== null && compareVersions(latest.version, this.o.current) > 0;
    return {
      enabled: this.enabled(),
      lockedOff: Boolean(this.o.lockedOff),
      source: this.o.source.name,
      current: this.o.current,
      latest: latest ? { ...latest, codename: codename(latest.version) } : null,
      available: this.enabled() && newer && s.skipped !== latest?.version,
      skipped: s.skipped ?? null,
      checkedAt: s.checkedAt ?? null,
      error: s.error ?? null,
    };
  }

  setEnabled(enabled: boolean, actor: Actor): UpdateStatus {
    this.save({ enabled });
    record(this.db, actor, "updates.settings", null, { enabled });
    if (enabled) void this.checkIfDue();
    return this.status();
  }

  /** Stops telling about this version; a later one is told about again. */
  skip(version: string, actor: Actor): UpdateStatus {
    this.save({ skipped: version });
    record(this.db, actor, "updates.skip", null, { version });
    return this.status();
  }

  /** Asks the source now (also when looking is off, because someone asked). */
  async check(): Promise<UpdateStatus> {
    if (this.o.lockedOff) return this.status();
    this.running ??= (async () => {
      try {
        const latest = await this.o.source.latest(this.o.current.includes("-"));
        this.save({ latest, checkedAt: new Date(this.now()).toISOString(), error: null });
      } catch (e) {
        this.save({ checkedAt: new Date(this.now()).toISOString(), error: (e as Error).message });
      }
    })().finally(() => {
      this.running = null;
    });
    await this.running;
    return this.status();
  }

  /** A day after the last answer (or never asked), when looking is on. */
  due(): boolean {
    if (!this.enabled()) return false;
    const at = Date.parse(this.stored().checkedAt ?? "");
    return !(at <= this.now() && this.now() - at < DAY_MS);
  }

  async checkIfDue(): Promise<void> {
    if (this.due()) await this.check();
  }

  start(): void {
    if (this.timer) return;
    void this.checkIfDue();
    this.timer = setInterval(() => void this.checkIfDue(), 60 * 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

export const DEFAULT_UPDATE_REPO = REPOSITORY.replace("https://github.com/", "");
