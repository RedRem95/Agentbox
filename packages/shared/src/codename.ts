// Release code names, cyberpunk: an alliterative adjective and object, like "Chrome Cartridge". The letter and
// the object come from major.minor; each patch release takes another of the letter's adjectives.
// Pre-releases share the name of their release. Uses node:crypto, so it is not part of the
// browser bundle: the web UI gets the name from /api/v1/meta.
import { createHash } from "node:crypto";
import words from "./codenames.json" with { type: "json" };

interface Letter {
  adjectives: string[];
  objects: string[];
  patchAdjectives: string[];
}

const sha = (s: string) => createHash("sha256").update(s).digest();

export function codename(version: string): string {
  const parts = (version.replace(/^v/, "").split("+")[0] ?? "").split("-")[0]?.split(".") ?? [];
  const feature = parts.slice(0, 2).join(".");
  const digest = sha(`agentbox:${feature}`);
  const pick = (offset: number, count: number) => digest.readUInt32BE(offset) % count;
  const table = words as Record<string, Letter>;
  const keys = Object.keys(table).sort();
  const letter = table[keys[pick(0, keys.length)] as string] as Letter;
  let adjective = letter.adjectives[pick(4, letter.adjectives.length)] as string;
  const object = letter.objects[pick(8, letter.objects.length)] as string;
  const patch = /^\d+$/.test(parts[2] ?? "") ? Number(parts[2]) : 0;
  if (patch > 0) {
    const others = [...new Set([...letter.adjectives, ...letter.patchAdjectives])]
      .filter((a) => a !== adjective)
      .sort((x, y) => {
        const hx = sha(`agentbox:${feature}:${x}`).toString("hex");
        const hy = sha(`agentbox:${feature}:${y}`).toString("hex");
        return hx < hy ? -1 : hx > hy ? 1 : 0;
      });
    adjective = others[(patch - 1) % others.length] as string;
  }
  return `${adjective} ${object}`;
}

if (import.meta.main) {
  // bun packages/shared/src/codename.ts [version ...]   (default: the version in package.json)
  const { VERSION } = await import("./version.ts");
  const args = process.argv.slice(2);
  for (const v of args.length ? args : [VERSION]) {
    console.log(args.length > 1 ? `${v}  ${codename(v)}` : codename(v));
  }
}
