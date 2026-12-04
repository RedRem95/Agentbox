import { describe, expect, test } from "bun:test";
import { codename } from "@agentbox/shared/codename";
import words from "../../shared/src/codenames.json" with { type: "json" };

describe("code names", () => {
  test("alliterative, fixed per major.minor, another adjective per patch", () => {
    const base = codename("0.4.0");
    const [adjective, animal] = base.split(" ");
    expect(adjective?.[0]).toBe(animal?.[0]);
    expect(codename("v0.4.0")).toBe(base);
    expect(codename("0.4.0-rc.1")).toBe(base);
    const patches = [1, 2, 3].map((p) => codename(`0.4.${p}`));
    for (const p of patches) expect(p.endsWith(` ${animal}`)).toBe(true);
    expect(new Set([base, ...patches]).size).toBe(4);
    expect(codename("0.5.0")).not.toBe(base);
  });

  test("every word starts with its letter", () => {
    for (const [letter, w] of Object.entries(words)) {
      for (const word of [...w.adjectives, ...w.animals, ...w.patchAdjectives]) {
        expect(`${letter}:${word[0]?.toLowerCase()}`).toBe(`${letter}:${letter}`);
      }
    }
  });
});
