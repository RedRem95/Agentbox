import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type BoxPlugin, type PluginStatus, pluginCommands } from "@agentbox/shared";

/**
 * Agent plugins in the box: installs what the configuration lists, updates what changed, removes
 * what agentbox installed and no longer lists. Everything agentbox installed is recorded in
 * ~/.config/agentbox/plugins.json; plugins installed by hand are never touched.
 */

interface Installed {
  sig: string;
  plugin: BoxPlugin;
}

export type Runner = (cmd: string[]) => Promise<{ code: number; output: string }>;

const stateFile = (home: string) => join(home, ".config", "agentbox", "plugins.json");
const sig = (p: BoxPlugin) => JSON.stringify([p.kind, p.url, p.marketplace, p.plugin, p.version]);

function readState(home: string): Record<string, Installed> {
  try {
    return JSON.parse(readFileSync(stateFile(home), "utf8")) as Record<string, Installed>;
  } catch {
    return {};
  }
}

function writeState(home: string, state: Record<string, Installed>): void {
  mkdirSync(dirname(stateFile(home)), { recursive: true });
  writeFileSync(stateFile(home), `${JSON.stringify(state, null, 2)}\n`);
}

export const defaultRunner: Runner = async (cmd) => {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const timer = setTimeout(() => p.kill(), 5 * 60_000);
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  clearTimeout(timer);
  return { code, output: `${out}\n${err}`.trim() };
};

async function runAll(cmds: string[][], run: Runner): Promise<string | null> {
  for (const c of cmds) {
    const r = await run(c);
    if (r.code !== 0) {
      return `${c.slice(0, 3).join(" ")}: ${r.output.split("\n").filter(Boolean).slice(-3).join(" ") || `exit ${r.code}`}`;
    }
  }
  return null;
}

// ---- opencode: plugins live in its config file

const OPENCODE = join(".config", "opencode", "opencode.json");
const opencodeSpec = (p: BoxPlugin) => (p.version ? `${p.plugin}@${p.version}` : p.plugin);

function opencodeConfig(home: string, add: BoxPlugin[], remove: BoxPlugin[]): void {
  const file = join(home, OPENCODE);
  let cfg: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      cfg = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    } catch {
      cfg = {};
    }
  }
  const key = Array.isArray(cfg.plugins) && !Array.isArray(cfg.plugin) ? "plugins" : "plugin";
  const ours = new Set([...add, ...remove].map((p) => p.plugin));
  const kept = ((cfg[key] as string[] | undefined) ?? []).filter(
    (s) => !ours.has(s.replace(/@[^@/]+$/, "")),
  );
  cfg[key] = [...kept, ...add.map(opencodeSpec)];
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`);
}

/**
 * Brings the agents' plugins in line with the list. `update` also updates the unchanged ones
 * without a pinned version (once per daemon start). Returns a status per listed plugin.
 */
export async function syncPlugins(
  home: string,
  plugins: BoxPlugin[],
  opts: { run?: Runner; update?: boolean; has?: (cmd: string) => boolean } = {},
): Promise<PluginStatus[]> {
  const run = opts.run ?? defaultRunner;
  const has = opts.has ?? ((cmd: string) => Bun.which(cmd) !== null);
  const state = readState(home);
  const now = () => new Date().toISOString();
  const out: PluginStatus[] = [];
  const wanted = new Map(plugins.map((p) => [p.key, p]));

  // what agentbox installed and no longer lists
  const gone = Object.entries(state).filter(([k]) => !wanted.has(k));
  const opencodeGone: BoxPlugin[] = [];
  for (const [k, i] of gone) {
    if (i.plugin.agent === "opencode") opencodeGone.push(i.plugin);
    else {
      const cmds = pluginCommands(i.plugin);
      if (cmds && has(cmds.remove[0]?.[0] ?? "")) await runAll(cmds.remove, run);
    }
    delete state[k];
  }

  const opencodeAdd: BoxPlugin[] = [];
  for (const p of plugins) {
    const before = state[p.key];
    if (p.agent === "opencode") {
      opencodeAdd.push(p);
      state[p.key] = { sig: sig(p), plugin: p };
      out.push({ key: p.key, state: "installed", error: null, at: now() });
      continue;
    }
    const cmds = pluginCommands(p);
    if (!cmds) {
      out.push({
        key: p.key,
        state: "failed",
        error: `${p.agent} can't install this kind of plugin`,
        at: now(),
      });
      continue;
    }
    const tool = cmds.install[0]?.[0] ?? "";
    if (!has(tool)) {
      out.push({
        key: p.key,
        state: "waiting",
        error: `${tool} is not installed in this box yet`,
        at: now(),
      });
      continue;
    }
    let err: string | null = null;
    if (!before) {
      err = await runAll(cmds.install, run);
    } else if (before.sig !== sig(p)) {
      await runAll(pluginCommands(before.plugin)?.remove ?? [], run);
      err = await runAll(cmds.install, run);
    } else if (opts.update && !p.version) {
      err = await runAll(cmds.update, run);
    }
    if (err) {
      if (!before) delete state[p.key];
      out.push({ key: p.key, state: "failed", error: err, at: now() });
    } else {
      state[p.key] = { sig: sig(p), plugin: p };
      out.push({ key: p.key, state: "installed", error: null, at: now() });
    }
  }
  if (opencodeAdd.length || opencodeGone.length) opencodeConfig(home, opencodeAdd, opencodeGone);
  writeState(home, state);
  return out;
}
