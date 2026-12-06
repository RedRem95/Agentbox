import {
  AGENT_IDS,
  type AgentboxFile,
  AgentboxFileError,
  type AgentId,
  type AgentOverrides,
  agentOverrideSchema,
  DEFAULT_BASE_BRANCH,
  DEFAULT_BOX,
  DEFAULT_DESKTOP,
  DEFAULT_VSCODE,
  type Decision,
  type Draft,
  type FileEntry,
  fileEntrySchema,
  formatMemoryLabel,
  type HelperInput,
  type HelperPlugin,
  isInstructionsPath,
  type ProjectCreate,
  parseAgentboxFile,
  parseHelperPlugin,
  parseMemoryGb,
  pendingSections,
  QUICKSTART_FILE,
  type RepoInput,
  repoKey,
  repoNameFromUrl,
  secretDeclSchema,
} from "@agentbox/shared";
import { badRequest } from "../errors.ts";
import type { Plugins } from "../plugins.ts";
import { type Detection, detect } from "./detect.ts";
import { type GitOptions, openRepo } from "./git.ts";

/** Helper plugins a repository brings in `.agentbox/plugins/<name>.yaml`. */
const PLUGIN_DIR = ".agentbox/plugins/";

interface RepoPlugin {
  yaml: string;
  plugin: HelperPlugin | null;
  error: string | null;
}

interface ReadRepo {
  url: string;
  plugins: Map<string, RepoPlugin>;
  commit: string;
  defaultBranch: string | null;
  fileText: string | null;
  file: AgentboxFile | null;
  fileError: string | null;
  warnings: string[];
  detection: Detection;
  /** Files the `.agentbox.yaml` points to (instructions, files[].from). */
  referenced: Map<string, string>;
}

const MAX_REFERENCED = 20;
const MAX_REFERENCED_CHARS = 100_000;

async function readRepo(url: string, git: GitOptions): Promise<ReadRepo> {
  const repo = await openRepo(url, git);
  try {
    const fileText = await repo.read(QUICKSTART_FILE);
    let file: AgentboxFile | null = null;
    let fileError: string | null = null;
    let warnings: string[] = [];
    if (fileText !== null) {
      try {
        ({ file, warnings } = parseAgentboxFile(fileText));
      } catch (e) {
        if (!(e instanceof AgentboxFileError)) throw e;
        fileError = e.message;
      }
    }
    const plugins = new Map<string, RepoPlugin>();
    const files = repo.paths
      .filter(
        (p) => p.startsWith(PLUGIN_DIR) && /^[a-z0-9-]+\.ya?ml$/.test(p.slice(PLUGIN_DIR.length)),
      )
      .slice(0, 20);
    for (const path of files) {
      const yaml = await repo.read(path);
      if (yaml === null) continue;
      const name = path.slice(PLUGIN_DIR.length).replace(/\.ya?ml$/, "");
      try {
        plugins.set(name, { yaml, plugin: parseHelperPlugin(yaml), error: null });
      } catch (e) {
        plugins.set(name, { yaml, plugin: null, error: (e as Error).message });
      }
    }
    const referenced = new Map<string, string>();
    const wanted = [
      ...(file?.instructions && isInstructionsPath(file.instructions) ? [file.instructions] : []),
      ...(file?.files ?? []).flatMap((f) => (f.from ? [f.from] : [])),
    ]
      .map((x) => x.replace(/^\.\//, ""))
      .filter((x) => !x.split("/").includes(".."))
      .slice(0, MAX_REFERENCED);
    for (const path of wanted) {
      const text = await repo.read(path);
      if (text !== null && text.length <= MAX_REFERENCED_CHARS) referenced.set(path, text);
    }
    return {
      url,
      plugins,
      referenced,
      commit: repo.commit,
      defaultBranch: repo.defaultBranch,
      fileText,
      file,
      fileError,
      warnings,
      detection: await detect(repo),
    };
  } finally {
    await repo.close();
  }
}

/** What a repository's own file says about the repository itself. */
function ownSettings(r: ReadRepo | undefined): Partial<RepoInput> {
  if (!r) return {};
  const f = r.file;
  return {
    baseBranch: f?.base_branch ?? r.defaultBranch ?? undefined,
    setup: f?.setup ?? r.detection.setup,
    toolchains:
      f?.toolchains ?? (r.detection.toolchains.length ? r.detection.toolchains : undefined),
    ...(f?.in_tasks !== undefined ? { inTasks: f.in_tasks } : {}),
  };
}

const defined = <T extends object>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

function boxDecision(
  file: AgentboxFile,
  notes: string[],
): { box: typeof DEFAULT_BOX; decision?: Decision } {
  const cpus = file.box?.cpus ?? DEFAULT_BOX.cpus;
  const mem =
    file.box?.memory !== undefined ? parseMemoryGb(file.box.memory) : DEFAULT_BOX.memoryGb;
  if (mem === null) {
    notes.push(`Invalid box.memory "${file.box?.memory}", using the default.`);
  }
  const requested = { cpus, memoryGb: mem ?? DEFAULT_BOX.memoryGb };
  const safe = {
    cpus: Math.min(requested.cpus, DEFAULT_BOX.cpus),
    memoryGb: Math.min(requested.memoryGb, DEFAULT_BOX.memoryGb),
  };
  if (safe.cpus === requested.cpus && safe.memoryGb === requested.memoryGb)
    return { box: requested };
  return {
    box: safe,
    decision: {
      key: "box",
      title: `Box with ${requested.cpus} CPUs and ${formatMemoryLabel(requested.memoryGb)}`,
      detail: `Default: ${DEFAULT_BOX.cpus} CPUs, ${formatMemoryLabel(DEFAULT_BOX.memoryGb)}`,
      apply: { box: requested },
    },
  };
}

/**
 * Helpers the file asks for. Each one is added unless its plugin is unknown here or the host
 * can't run it; sharing a helper and installing a plugin from the repository need a tick.
 */
function helpersOf(
  file: AgentboxFile,
  plugins: Plugins | undefined,
  repoPlugins: Map<string, RepoPlugin>,
  notes: string[],
): { helpers: HelperInput[]; decisions: Decision[] } {
  const helpers: HelperInput[] = [];
  const decisions: Decision[] = [];
  for (const [name, h] of Object.entries(file.helpers ?? {})) {
    if (!/^[a-z0-9][a-z0-9-]{0,29}$/.test(name)) {
      notes.push(`Helper "${name}" left out: use lower-case letters, digits and dashes.`);
      continue;
    }
    const known = plugins?.get(h.plugin)?.plugin ?? null;
    const fromRepo = known ? null : (repoPlugins.get(h.plugin) ?? null);
    const plugin = known ?? fromRepo?.plugin ?? null;
    if (!plugin) {
      notes.push(
        fromRepo?.error
          ? `Helper ${name} left out: ${PLUGIN_DIR}${h.plugin}.yaml is not valid (${fromRepo.error}).`
          : `Helper ${name} left out: there is no plugin "${h.plugin}" here. Add it in Settings › Plugins.`,
      );
      continue;
    }
    const reason = plugins?.unavailable(plugin);
    if (reason) {
      notes.push(`Helper ${name} left out: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}.`);
      continue;
    }
    const memoryGb = h.memory !== undefined ? parseMemoryGb(h.memory) : null;
    const input: HelperInput = {
      name,
      plugin: h.plugin,
      ...(h.cpus ? { cpus: h.cpus } : {}),
      ...(memoryGb ? { memoryGb } : {}),
      ...(h.env ? { env: h.env } : {}),
    };
    if (fromRepo) {
      decisions.push({
        key: `plugin:${h.plugin}`,
        title: `Install the helper plugin ${h.plugin} from the repository`,
        detail: `Runs the image ${plugin.service.image}${plugin.service.devices.length ? ` with ${plugin.service.devices.join(", ")}` : ""}. Without it, the helper ${name} is left out.`,
        apply: { plugins: [{ yaml: fromRepo.yaml }], helpers: [input] },
      });
    } else {
      helpers.push(input);
    }
    if (h.shared && plugin.shareable) {
      decisions.push({
        key: `shared:${name}`,
        title: `Share the helper ${name} with other projects`,
        detail:
          "One container for every project with a shared helper of this name. Unticked: one only for this project.",
        apply: { helpers: [{ ...input, shared: true }] },
      });
    } else if (h.shared) {
      notes.push(
        `Helper ${name}: the plugin ${h.plugin} can't be shared, so it is only for this project.`,
      );
    }
  }
  return { helpers, decisions };
}

/** Agents, browser, instructions, files, secrets and desktop from the file. */
function agentPart(
  file: AgentboxFile,
  primary: ReadRepo | undefined,
  notes: string[],
): Partial<ProjectCreate> {
  const out: Partial<ProjectCreate> = {};
  const fromRepo = (path: string): string | null => {
    const key = path.replace(/^\.\//, "");
    if (!primary) {
      notes.push(`${path} can only be read from a repository; left out.`);
      return null;
    }
    const text = primary.referenced.get(key);
    if (text === undefined) notes.push(`${path} was not found in the repository; left out.`);
    return text ?? null;
  };
  if (file.agents) {
    const agents: AgentOverrides = {};
    for (const [name, a] of Object.entries(file.agents)) {
      if (!(AGENT_IDS as readonly string[]).includes(name)) {
        notes.push(`Unknown agent "${name}" ignored.`);
        continue;
      }
      const parsed = agentOverrideSchema.safeParse({
        enabled: a.enabled,
        start: a.start,
        resume: a.resume,
        prefix: a.prefix,
        suffix: a.suffix,
      });
      if (!parsed.success) {
        notes.push(`Agent ${name}: ${parsed.error.issues[0]?.message ?? "invalid"}; left out.`);
        continue;
      }
      agents[name as AgentId] = Object.fromEntries(
        Object.entries(parsed.data).filter(([, v]) => v !== undefined),
      );
    }
    if (Object.keys(agents).length) out.agents = agents;
  }
  if (file.browser !== undefined) out.browser = file.browser;
  if (file.instructions) {
    const text = isInstructionsPath(file.instructions)
      ? fromRepo(file.instructions)
      : file.instructions;
    if (text) out.instructions = text.slice(0, 50_000);
  }
  const secrets = [];
  for (const sec of file.secrets ?? []) {
    const parsed = secretDeclSchema.safeParse({
      name: sec.name,
      description: sec.description ?? "",
      env: sec.env ?? null,
    });
    if (parsed.success) secrets.push(parsed.data);
    else
      notes.push(`Secret ${sec.name}: ${parsed.error.issues[0]?.message ?? "invalid"}; left out.`);
  }
  if (secrets.length) out.secrets = secrets;
  const files: FileEntry[] = [];
  for (const f of file.files ?? []) {
    const content = f.from ? fromRepo(f.from) : f.content;
    if (f.from && content === null) continue;
    if (f.secret && !secrets.some((x) => x.name === f.secret)) {
      notes.push(`${f.path} uses the undeclared secret ${f.secret}; left out.`);
      continue;
    }
    const parsed = fileEntrySchema.safeParse(
      f.secret ? { path: f.path, secret: f.secret } : { path: f.path, content: content ?? "" },
    );
    if (parsed.success) files.push(parsed.data);
    else notes.push(`${f.path}: ${parsed.error.issues[0]?.message ?? "invalid"}; left out.`);
  }
  if (files.length) out.files = files;
  if (file.desktop) {
    const d = { ...DEFAULT_DESKTOP, ...file.desktop };
    if (/^\d{3,4}x\d{3,4}$/.test(d.resolution)) out.desktop = d;
    else notes.push(`Desktop resolution "${d.resolution}" is not a size like 1600x900; left out.`);
  }
  if (file.vscode?.remote || file.vscode?.browser)
    out.vscode = { ...DEFAULT_VSCODE, ...file.vscode };
  return out;
}

/**
 * Builds the pre-filled project form from a parsed file. `primary` is the repository the file
 * came from (absent for a pasted export); `others` are the further repositories it lists, as far as
 * they could be read.
 */
export function fileToDraft(
  file: AgentboxFile,
  opts: {
    primary?: ReadRepo;
    others?: Map<string, ReadRepo>;
    notes?: string[];
    plugins?: Plugins;
  },
): Pick<Draft, "project" | "decisions" | "kept" | "notes"> {
  const notes = [...(opts.notes ?? [])];
  const repos: RepoInput[] = [];
  const seen = new Set<string>();
  const primary = opts.primary;
  if (primary) {
    seen.add(repoKey(primary.url));
    repos.push({
      url: primary.url,
      ...defined(ownSettings(primary)),
      baseBranch: file.base_branch ?? primary.defaultBranch ?? DEFAULT_BASE_BRANCH,
    });
  }
  for (const r of file.repos ?? []) {
    const key = repoKey(r.url);
    if (seen.has(key)) continue;
    seen.add(key);
    const other = opts.others?.get(key);
    const own = ownSettings(other);
    if (
      other?.file &&
      r.base_branch &&
      other.file.base_branch &&
      r.base_branch !== other.file.base_branch
    ) {
      notes.push(
        `${repoNameFromUrl(r.url)}: base branch "${r.base_branch}" here, "${other.file.base_branch}" in its own file. Using "${r.base_branch}".`,
      );
    }
    repos.push({
      url: r.url,
      ...defined(own),
      ...defined({
        name: r.name,
        baseBranch: r.base_branch,
        setup: r.setup,
        toolchains: r.toolchains,
        inTasks: r.in_tasks,
      }),
    });
  }
  const { box, decision } = boxDecision(file, notes);
  const name = file.project?.name ?? (primary ? repoNameFromUrl(primary.url) : "New project");
  const helpers = helpersOf(file, opts.plugins, primary?.plugins ?? new Map(), notes);
  const agentSettings = agentPart(file, primary, notes);
  return {
    project: {
      name,
      description: file.project?.description ?? "",
      box,
      repos,
      ...(helpers.helpers.length ? { helpers: helpers.helpers } : {}),
      ...agentSettings,
    },
    decisions: [...(decision ? [decision] : []), ...helpers.decisions],
    kept: pendingSections(file),
    notes,
  };
}

/** Draft from a repository URL: its `.agentbox.yaml` if there is one, detection otherwise. */
export async function draftFromRepo(
  url: string,
  git: GitOptions,
  plugins?: Plugins,
): Promise<Draft> {
  const primary = await readRepo(url, git);
  const readAt = new Date().toISOString();
  const source = {
    kind: "repo" as const,
    repo: url,
    commit: primary.commit,
    file: primary.fileText,
    readAt,
  };
  const notes = [...primary.warnings];
  if (primary.fileError) {
    notes.unshift(`${QUICKSTART_FILE} was ignored: ${primary.fileError}`);
  }
  notes.push(...primary.detection.notes);

  if (!primary.file) {
    return {
      project: {
        name: repoNameFromUrl(url),
        description: "",
        box: DEFAULT_BOX,
        repos: [
          {
            url,
            ...defined(ownSettings(primary)),
            baseBranch: primary.defaultBranch ?? DEFAULT_BASE_BRANCH,
          },
        ],
      },
      source: { ...source, file: null },
      origin: "detection",
      decisions: [],
      kept: [],
      notes,
    };
  }

  const others = new Map<string, ReadRepo>();
  const listed = (primary.file.repos ?? []).filter((r) => repoKey(r.url) !== repoKey(url));
  await Promise.all(
    listed.map(async (r) => {
      try {
        others.set(repoKey(r.url), await readRepo(r.url, git));
      } catch {
        notes.push(`${repoNameFromUrl(r.url)} could not be read.`);
      }
    }),
  );
  return {
    ...fileToDraft(primary.file, { primary, others, notes, plugins }),
    source,
    origin: "file",
  };
}

/**
 * Draft from several repositories (picked from GitHub). One repository's `.agentbox.yaml`
 * describes the project (`file`, default the first's), or none (`file: null`, detection only);
 * every other repository is added with what detection finds.
 */
export async function draftFromRepos(
  urls: string[],
  name: string | undefined,
  file: string | null | undefined,
  git: GitOptions,
  plugins?: Plugins,
): Promise<Draft> {
  const [first] = urls;
  if (!first) throw badRequest("Pick at least one repository");
  const lead = file === undefined ? first : file;
  if (lead !== null && !urls.some((u) => repoKey(u) === repoKey(lead))) {
    throw badRequest("The .agentbox.yaml must come from one of the picked repositories");
  }
  const detected = async (url: string, notes: string[]) => {
    try {
      const r = await readRepo(url, git);
      notes.push(...r.warnings, ...r.detection.notes);
      return {
        repo: {
          url,
          ...defined(ownSettings(r)),
          baseBranch: r.defaultBranch ?? DEFAULT_BASE_BRANCH,
        },
        commit: r.commit,
        hadFile: Boolean(r.file),
      };
    } catch (e) {
      notes.push(`${repoNameFromUrl(url)} could not be read: ${(e as Error).message}`);
      return { repo: { url, baseBranch: DEFAULT_BASE_BRANCH }, commit: null, hadFile: false };
    }
  };
  let draft: Draft;
  if (lead === null) {
    const notes: string[] = [];
    const all = await Promise.all(urls.map((u) => detected(u, notes)));
    const ignored = all.filter((x) => x.hadFile).map((x) => repoNameFromUrl(x.repo.url));
    if (ignored.length) notes.unshift(`${QUICKSTART_FILE} not used (${ignored.join(", ")}).`);
    draft = {
      project: {
        name: repoNameFromUrl(first),
        description: "",
        box: DEFAULT_BOX,
        repos: all.map((x) => x.repo),
      },
      source: {
        kind: "repo",
        repo: first,
        commit: all[0]?.commit ?? "",
        file: null,
        readAt: new Date().toISOString(),
      },
      origin: "detection",
      decisions: [],
      kept: [],
      notes,
    };
  } else {
    draft = await draftFromRepo(lead, git, plugins);
    const repos = draft.project.repos ?? [];
    const have = new Set(repos.map((r) => repoKey(r.url)));
    const extra = await Promise.all(
      urls.filter((u) => !have.has(repoKey(u))).map((u) => detected(u, draft.notes)),
    );
    draft.project.repos = [...repos, ...extra.map((x) => x.repo)];
  }
  if (name?.trim()) draft.project.name = name.trim();
  return draft;
}

/** Draft from pasted or uploaded YAML (an export or an `.agentbox.yaml`). */
export function draftFromYaml(text: string, plugins?: Plugins): Draft {
  let parsed: ReturnType<typeof parseAgentboxFile>;
  try {
    parsed = parseAgentboxFile(text);
  } catch (e) {
    if (e instanceof AgentboxFileError) throw badRequest(e.message);
    throw e;
  }
  const { file, warnings } = parsed;
  const topLevel = ["base_branch", "setup", "toolchains", "in_tasks"].filter((k) => k in file);
  const notes = [...warnings];
  if (topLevel.length) {
    notes.push(`Ignored without a repository: ${topLevel.join(", ")}.`);
  }
  return {
    ...fileToDraft(file, { notes, plugins }),
    source: { kind: "yaml", file: text, readAt: new Date().toISOString() },
    origin: "yaml",
  };
}

/**
 * Draft from a project template: its configuration, no repositories. The template's top-level
 * toolchains, setup and base branch are what repositories added in the draft start with.
 */
export function draftFromTemplate(text: string, plugins?: Plugins): Draft {
  let parsed: ReturnType<typeof parseAgentboxFile>;
  try {
    parsed = parseAgentboxFile(text);
  } catch (e) {
    if (e instanceof AgentboxFileError) throw badRequest(e.message);
    throw e;
  }
  const { repos: _repos, ...file } = parsed.file;
  const repoDefaults = {
    ...(file.toolchains?.length ? { toolchains: file.toolchains } : {}),
    ...(file.setup ? { setup: file.setup } : {}),
    ...(file.base_branch ? { baseBranch: file.base_branch } : {}),
  };
  const draft = fileToDraft(file, { notes: [...parsed.warnings], plugins });
  // the new project gets a name of its own; the template's describes the template
  draft.project.name = "";
  draft.project.description = "";
  return {
    ...draft,
    source: { kind: "yaml", file: text, readAt: new Date().toISOString() },
    origin: "yaml",
    ...(Object.keys(repoDefaults).length ? { repoDefaults } : {}),
  };
}
