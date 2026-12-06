/**
 * The demo boxes' /src for Project › Changes (AGENTBOX_DEMO_SRC): Mosaicast's checkouts and the
 * worktrees of its demo tasks as real git repositories, with uncommitted work in the checkouts and
 * a task branch with commits. Fixed dates, so the same data gives the same commits on every run.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const REPOS: [name: string, base: string][] = [
  ["mosaicast-core", "master"],
  ["mosaicast-plugin-sdk", "master"],
  ["mosaicast-plugin-sample", "master"],
  ["mosaicast-plugin-stats", "master"],
  ["mosaicast-plugin-bingo", "master"],
  ["mosaicast-plugin-wiki", "master"],
  ["mosaicast-edge", "main"],
];

function git(cwd: string, args: string[], date = "2026-11-30T10:00:00Z") {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "agentbox demo",
      GIT_AUTHOR_EMAIL: "demo@example.com",
      GIT_COMMITTER_NAME: "agentbox demo",
      GIT_COMMITTER_EMAIL: "demo@example.com",
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
}

function write(dir: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

const TILE_CACHE = `package app.mosaicast.core.tiles;

import java.time.Duration;
import java.util.Optional;

/** Rendered tile previews, kept in the postgres helper (table tile_cache). */
public final class TileCache {
  private static final Duration TTL = Duration.ofHours(6);

  private final TileStore store;

  public TileCache(TileStore store) {
    this.store = store;
  }

  public Optional<byte[]> get(String episode, int size) {
    return store.find(key(episode, size));
  }

  public void put(String episode, int size, byte[] png) {
    store.save(key(episode, size), png, TTL);
  }

  private static String key(String episode, int size) {
    return episode + ":" + size;
  }
}
`;

const TILE_CACHE_NEW = TILE_CACHE.replace(
  "  private static final Duration TTL = Duration.ofHours(6);\n",
  "  private static final Duration TTL = Duration.ofDays(2);\n  private static final int MAX_BYTES = 512 * 1024;\n",
).replace(
  "  public void put(String episode, int size, byte[] png) {\n    store.save(key(episode, size), png, TTL);\n",
  "  public void put(String episode, int size, byte[] png) {\n    if (png.length > MAX_BYTES) {\n      return;\n    }\n    store.save(key(episode, size), png, TTL);\n",
);

const TILE_TEST = `package app.mosaicast.core.tiles;

import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

class TileCacheTest {
  @Test
  void skipsHugePreviews() {
    var store = new MemoryTileStore();
    new TileCache(store).put("ep-12", 512, new byte[600 * 1024]);
    assertTrue(store.isEmpty());
  }
}
`;

const SETTINGS = `export interface WeatherSettings {
  city: string;
  showForecast: boolean;
}

export const defaults: WeatherSettings = {
  city: "Berlin",
  showForecast: true,
};
`;

const SETTINGS_NEW = `export type WindUnit = "kmh" | "mph";

export interface WeatherSettings {
  city: string;
  showForecast: boolean;
  windUnit: WindUnit;
}

export const defaults: WeatherSettings = {
  city: "Berlin",
  showForecast: true,
  windUnit: "kmh",
};
`;

const WIND = `import type { WindUnit } from "./settings";

/** Wind speed from the API (m/s) in the unit the listener picked. */
export function formatWind(metersPerSecond: number, unit: WindUnit): string {
  const value = unit === "mph" ? metersPerSecond * 2.23694 : metersPerSecond * 3.6;
  return \`\${Math.round(value)} \${unit === "mph" ? "mph" : "km/h"}\`;
}
`;

const WIND_TEST = `import { expect, test } from "vitest";
import { formatWind } from "../src/wind";

test("km/h and mph", () => {
  expect(formatWind(10, "kmh")).toBe("36 km/h");
  expect(formatWind(10, "mph")).toBe("22 mph");
});
`;

/** A repository at `dir` on its base branch, with origin/<base> pointing at the first commit. */
function initRepo(dir: string, name: string, base: string, files: Record<string, string>) {
  mkdirSync(dir, { recursive: true });
  write(dir, { "README.md": `# ${name}\n`, ...files });
  git(dir, ["init", "-q", "-b", base]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "Initial commit"]);
  git(dir, ["update-ref", `refs/remotes/origin/${base}`, "HEAD"]);
}

/** Writes the demo /src of every project into `root/<project>`. */
export function writeDemoSrc(root: string, tasks: string[]): void {
  rmSync(root, { recursive: true, force: true });
  const src = join(root, "mosaicast");
  const base: Record<string, Record<string, string>> = {
    "mosaicast-core": { "src/main/java/app/mosaicast/core/tiles/TileCache.java": TILE_CACHE },
    "mosaicast-plugin-sample": { "frontend/src/settings.ts": SETTINGS },
  };
  for (const [name, branch] of REPOS) {
    initRepo(join(src, name), name, branch, base[name] ?? {});
    for (const t of tasks) {
      initRepo(join(src, ".tasks", t, name), name, branch, base[name] ?? {});
      git(join(src, ".tasks", t, name), ["checkout", "-q", "-b", `task/${t}`]);
    }
  }

  // the checkouts: work in progress on a branch in core, a note in the wiki plugin
  const core = join(src, "mosaicast-core");
  git(core, ["checkout", "-q", "-b", "tile-cache-limits"]);
  write(core, {
    "src/main/java/app/mosaicast/core/tiles/TileCache.java": TILE_CACHE_NEW,
    "src/test/java/app/mosaicast/core/tiles/TileCacheTest.java": TILE_TEST,
  });
  write(join(src, "mosaicast-plugin-wiki"), {
    "README.md": "# mosaicast-plugin-wiki\n\nPages are Markdown files in the episode's folder.\n",
  });

  // the comparison (two variants): different takes on the same README change in the plugin SDK
  const takes: [string | undefined, string][] = [
    [
      tasks[3],
      "\n## Contributing\n\nOpen an issue first for bigger changes. Run `./gradlew check` before you push;\npull requests need a passing build and one review.\n",
    ],
    [
      tasks[4],
      "\n## Contributing\n\n1. Fork and branch from `master`.\n2. Keep changes small and add tests (`./gradlew test`).\n3. Describe the change and how you tested it in the pull request.\n4. Plugins that use new SDK APIs need a version bump in `gradle.properties`.\n\nQuestions: open a discussion.\n",
    ],
  ];
  for (const [id, text] of takes) {
    if (!id) continue;
    const sdk = join(src, ".tasks", id, "mosaicast-plugin-sdk");
    write(sdk, { "README.md": `# mosaicast-plugin-sdk\n${text}` });
    git(sdk, ["commit", "-q", "-am", "Add a contributing guide"], "2026-11-30T12:00:00Z");
  }

  // the second task (wind speed): committed on its branch in the sample plugin
  const t = tasks[1];
  if (t) {
    const sample = join(src, ".tasks", t, "mosaicast-plugin-sample");
    write(sample, {
      "frontend/src/settings.ts": SETTINGS_NEW,
      "frontend/src/wind.ts": WIND,
      "frontend/test/wind.test.ts": WIND_TEST,
    });
    git(sample, ["add", "-A"]);
    git(sample, ["commit", "-q", "-m", "Show wind speed in km/h or mph"], "2026-11-30T11:00:00Z");
  }
}
