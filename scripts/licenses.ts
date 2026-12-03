#!/usr/bin/env bun
/**
 * Lists the open source packages agentbox ships – in the web UI, the server (with boxd and the
 * runner) and the CLI – with their licenses and license texts, for Settings › About. Only
 * `dependencies` count, not dev tools. Writes packages/shared/src/licenses.json,
 * with agentbox's own license from LICENSE:
 *
 *   bun scripts/licenses.ts           # write it
 *   bun scripts/licenses.ts --check   # fail when it is out of date or has a license not allowed
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const OUT = join(ROOT, "packages/shared/src/licenses.json");

/** What each part of agentbox is built from. */
const PARTS = {
  "web UI": ["ui"],
  server: ["server", "boxd", "runner"],
  CLI: ["cli"],
} as const;
type Part = keyof typeof PARTS;

/** Licenses that may ship. Anything else stops the check until someone looks at it. */
const ALLOWED = new Set([
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Apache-2.0",
  "0BSD",
  "BlueOak-1.0.0",
  "OFL-1.1",
  "MPL-2.0",
  "CC0-1.0",
  "Unlicense",
  "Python-2.0",
  "CC-BY-4.0",
]);

interface Pkg {
  name: string;
  version: string;
  license: string;
  homepage: string | null;
  parts: Part[];
  /** Key into `texts`: many packages share the same text. */
  text: string | null;
}

const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));

/** Node's lookup: node_modules folders from the package upwards (works with Bun's isolated store). */
function resolveDep(fromDir: string, dep: string): string | null {
  for (let d = fromDir; d !== dirname(d); d = dirname(d)) {
    const c = join(d, "node_modules", dep);
    if (existsSync(join(c, "package.json"))) return realpathSync(c);
  }
  return null;
}

function licenseOf(pkg: Record<string, unknown>): string {
  const l = pkg.license ?? pkg.licenses;
  if (typeof l === "string") return l;
  if (l && typeof l === "object" && !Array.isArray(l) && "type" in l) return String(l.type);
  if (Array.isArray(l)) {
    return l.map((x) => (typeof x === "string" ? x : String(x.type))).join(" OR ");
  }
  return "UNKNOWN";
}

function homepageOf(pkg: Record<string, unknown>): string | null {
  const repo = pkg.repository;
  const url =
    typeof pkg.homepage === "string"
      ? pkg.homepage
      : typeof repo === "string"
        ? repo
        : repo && typeof repo === "object" && "url" in repo
          ? String(repo.url)
          : null;
  if (!url) return null;
  return url
    .replace(/^git\+/, "")
    .replace(/^git:\/\//, "https://")
    .replace(/^github:/, "https://github.com/")
    .replace(/\.git(#.*)?$/, "")
    .replace(/^([\w-]+\/[\w.-]+)$/, "https://github.com/$1");
}

const LICENSE_FILE = /^(licen[cs]e|copying|notice)(\.(md|txt|markdown))?$/i;

function licenseText(dir: string): string | null {
  const files = readdirSync(dir)
    .filter((f) => LICENSE_FILE.test(f))
    .sort();
  if (!files.length) return null;
  return files
    .map((f) => readFileSync(join(dir, f), "utf8").replace(/\r\n/g, "\n").trim())
    .join("\n\n");
}

/** A license expression is allowed when every alternative of an OR has allowed parts. */
function allowed(expr: string): boolean {
  const e = expr.replace(/[()]/g, "");
  return e
    .split(/\s+OR\s+/)
    .some((alt) => alt.split(/\s+AND\s+/).every((id) => ALLOWED.has(id.trim())));
}

function collect() {
  const pkgs = new Map<string, Pkg>();
  const texts = new Map<string, string>();
  for (const [part, workspaces] of Object.entries(PARTS) as [Part, readonly string[]][]) {
    const seen = new Set<string>();
    const walk = (dir: string) => {
      if (seen.has(dir)) return;
      seen.add(dir);
      const pkg = readJson(join(dir, "package.json"));
      const own = typeof pkg.name === "string" && pkg.name.startsWith("@agentbox/");
      if (!own) {
        const key = `${pkg.name}@${pkg.version}`;
        let entry = pkgs.get(key);
        if (!entry) {
          const t = licenseText(dir);
          const hash = t ? createHash("sha256").update(t).digest("hex").slice(0, 12) : null;
          if (t && hash) texts.set(hash, t);
          entry = {
            name: pkg.name,
            version: pkg.version,
            license: licenseOf(pkg),
            homepage: homepageOf(pkg),
            parts: [],
            text: hash,
          };
          pkgs.set(key, entry);
        }
        if (!entry.parts.includes(part)) entry.parts.push(part);
      }
      // Peer dependencies are someone's own dependencies already; types never ship.
      const deps = { ...(pkg.dependencies ?? {}), ...(pkg.optionalDependencies ?? {}) };
      for (const dep of Object.keys(deps)) {
        if (dep.startsWith("@types/") || dep === "bun-types") continue;
        const d = resolveDep(dir, dep);
        if (d) walk(d);
        else if (!pkg.optionalDependencies?.[dep]) {
          throw new Error(`${pkg.name}: dependency ${dep} not installed (bun install first)`);
        }
      }
    };
    for (const w of workspaces) walk(join(ROOT, "packages", w));
  }
  const packages = [...pkgs.values()].sort((a, b) =>
    a.name === b.name ? a.version.localeCompare(b.version) : a.name.localeCompare(b.name),
  );
  return {
    license: { id: "MIT", text: readFileSync(join(ROOT, "LICENSE"), "utf8").trim() },
    packages,
    texts: Object.fromEntries([...texts.entries()].sort(([a], [b]) => a.localeCompare(b))),
  };
}

const data = collect();
const json = `${JSON.stringify(data, null, 1)}\n`;
const bad = data.packages.filter((p) => !allowed(p.license));
if (bad.length) {
  console.error(
    `Licenses not on the list in scripts/licenses.ts:\n${bad.map((p) => `  ${p.name}@${p.version}: ${p.license}`).join("\n")}`,
  );
  process.exit(1);
}
if (process.argv.includes("--check")) {
  if (!existsSync(OUT) || readFileSync(OUT, "utf8") !== json) {
    console.error("packages/shared/src/licenses.json is out of date: run bun scripts/licenses.ts");
    process.exit(1);
  }
  console.log(`${data.packages.length} packages, licenses up to date`);
} else {
  writeFileSync(OUT, json);
  const noText = data.packages.filter((p) => !p.text).length;
  console.log(
    `${data.packages.length} packages, ${Object.keys(data.texts).length} license texts (${noText} without a text of their own) → ${OUT}`,
  );
}
