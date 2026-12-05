import { z } from "zod";

/** Compares versions like 1.0.0, 1.0.0-rc.2 and 0.10.0 (a pre-release comes before its release). */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [core = "", pre = ""] = v.replace(/^v/, "").split("+")[0]?.split(/-(.*)/s) ?? [];
    return { core: core.split(".").map((n) => Number(n) || 0), pre };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.core[i] ?? 0) - (y.core[i] ?? 0);
    if (d) return Math.sign(d);
  }
  if (!x.pre || !y.pre) return x.pre === y.pre ? 0 : x.pre ? -1 : 1;
  const xs = x.pre.split(".");
  const ys = y.pre.split(".");
  for (let i = 0; i < Math.max(xs.length, ys.length); i++) {
    const p = xs[i];
    const q = ys[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn && Number(p) !== Number(q)) return Math.sign(Number(p) - Number(q));
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

export const releaseHighlightSchema = z.object({ title: z.string(), text: z.string() });
export type ReleaseHighlight = z.infer<typeof releaseHighlightSchema>;

export const releaseNoteSchema = z
  .object({
    version: z.string(),
    date: z.string().nullable(),
    codename: z.string(),
    /** From the release's "### Highlights" in CHANGELOG.md; `**bold**`, `code` and links. */
    highlights: z.array(releaseHighlightSchema),
    url: z.string(),
  })
  .meta({ id: "ReleaseNote" });
export type ReleaseNote = z.infer<typeof releaseNoteSchema>;

export const whatsNewSchema = z
  .object({
    version: z.string(),
    codename: z.string(),
    /** Releases since the version the user saw last, newest first; empty: nothing to show. */
    notes: z.array(releaseNoteSchema),
  })
  .meta({ id: "WhatsNew" });
export type WhatsNew = z.infer<typeof whatsNewSchema>;

export const updateStatusSchema = z
  .object({
    /** Looks for new versions once a day. */
    enabled: z.boolean(),
    /** AGENTBOX_UPDATE_CHECK=off on the server: looking is off and can't be turned on here. */
    lockedOff: z.boolean(),
    /** Where it looks, e.g. "GitHub releases of RedRem95/Agentbox". */
    source: z.string(),
    current: z.string(),
    latest: z
      .object({
        version: z.string(),
        codename: z.string(),
        url: z.string(),
        publishedAt: z.string().nullable(),
      })
      .nullable(),
    /** A newer version is out and not skipped. */
    available: z.boolean(),
    skipped: z.string().nullable(),
    checkedAt: z.string().nullable(),
    error: z.string().nullable(),
  })
  .meta({ id: "UpdateStatus" });
export type UpdateStatus = z.infer<typeof updateStatusSchema>;

export const updateSettingsSchema = z.object({ enabled: z.boolean() });

/**
 * The released versions in CHANGELOG.md, newest first, with the bullets of their "### Highlights"
 * (`- **Title:** text`, continued on indented lines). "Unreleased" is left out.
 */
export function parseChangelog(
  md: string,
): { version: string; date: string | null; highlights: ReleaseHighlight[] }[] {
  const out: { version: string; date: string | null; highlights: ReleaseHighlight[] }[] = [];
  let current: (typeof out)[number] | null = null;
  let inHighlights = false;
  let bullet: string | null = null;
  const flush = () => {
    if (current && bullet !== null) {
      const m = bullet.match(/^\*\*(.+?)\*\*:?\s*(.*)$/s);
      current.highlights.push(
        m
          ? { title: (m[1] ?? "").replace(/:$/, ""), text: (m[2] ?? "").trim() }
          : { title: "", text: bullet },
      );
    }
    bullet = null;
  };
  for (const line of md.split("\n")) {
    const head = line.match(/^## \[([^\]]+)\](?:\s*-\s*(\d{4}-\d{2}-\d{2}))?/);
    if (head) {
      flush();
      inHighlights = false;
      current = null;
      if (head[1] !== "Unreleased") {
        current = { version: head[1] ?? "", date: head[2] ?? null, highlights: [] };
        out.push(current);
      }
      continue;
    }
    if (/^#{1,3} /.test(line) || /^\[[^\]]+\]: /.test(line)) {
      flush();
      inHighlights = /^### Highlights\s*$/.test(line);
      continue;
    }
    if (!inHighlights || !current) continue;
    if (line.startsWith("- ")) {
      flush();
      bullet = line.slice(2).trim();
    } else if (bullet !== null && /^\s+\S/.test(line)) {
      bullet += ` ${line.trim()}`;
    } else if (!line.trim()) {
      flush();
    }
  }
  flush();
  return out.sort((a, b) => compareVersions(b.version, a.version));
}
