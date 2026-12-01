import {
  type AgentboxFile,
  AgentboxFileError,
  DEFAULT_BASE_BRANCH,
  DEFAULT_BOX,
  type Decision,
  type Draft,
  formatMemoryLabel,
  parseAgentboxFile,
  parseMemoryGb,
  QUICKSTART_FILE,
  type RepoInput,
  repoKey,
  repoNameFromUrl,
} from "@agentbox/shared";
import { badRequest } from "../errors.ts";
import { type Detection, detect } from "./detect.ts";
import { type GitOptions, openRepo } from "./git.ts";

interface ReadRepo {
  url: string;
  commit: string;
  defaultBranch: string | null;
  fileText: string | null;
  file: AgentboxFile | null;
  fileError: string | null;
  warnings: string[];
  detection: Detection;
}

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
    return {
      url,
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

function keptSections(file: AgentboxFile): Draft["kept"] {
  const kept: Draft["kept"] = [];
  if (file.helpers && Object.keys(file.helpers).length) {
    kept.push({
      section: "Helpers",
      items: Object.entries(file.helpers).map(
        ([name, h]) => `${name} (${h.plugin}${h.shared ? ", shared" : ""})`,
      ),
    });
  }
  if (file.agents && Object.keys(file.agents).length) {
    kept.push({
      section: "Agents",
      items: Object.entries(file.agents).map(
        ([name, a]) => `${name}${a.enabled === false ? " (off)" : ""}`,
      ),
    });
  }
  if (file.browser !== undefined) {
    kept.push({ section: "Browser for agents", items: [file.browser ? "on" : "off"] });
  }
  if (file.instructions) kept.push({ section: "Instructions", items: [file.instructions] });
  if (file.files?.length) kept.push({ section: "Files", items: file.files.map((f) => f.path) });
  if (file.secrets?.length) {
    kept.push({ section: "Secrets", items: file.secrets.map((s) => s.name) });
  }
  if (file.tasks) kept.push({ section: "Tasks", items: Object.keys(file.tasks) });
  return kept;
}

function boxDecision(
  file: AgentboxFile,
  notes: string[],
): { box: typeof DEFAULT_BOX; decision?: Decision } {
  const cpus = file.box?.cpus ?? DEFAULT_BOX.cpus;
  const mem =
    file.box?.memory !== undefined ? parseMemoryGb(file.box.memory) : DEFAULT_BOX.memoryGb;
  if (mem === null) {
    notes.push(
      `box.memory "${file.box?.memory}" is not a size like 8g or 512m; using the default.`,
    );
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
      detail: `More than the default of ${DEFAULT_BOX.cpus} CPUs and ${formatMemoryLabel(DEFAULT_BOX.memoryGb)}.`,
      apply: { box: requested },
    },
  };
}

/**
 * Builds the pre-filled project form from a parsed file. `primary` is the repository the file
 * came from (absent for a pasted export); `others` are the further repositories it lists, as far as
 * they could be read.
 */
export function fileToDraft(
  file: AgentboxFile,
  opts: { primary?: ReadRepo; others?: Map<string, ReadRepo>; notes?: string[] },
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
  return {
    project: { name, description: file.project?.description ?? "", box, repos },
    decisions: decision ? [decision] : [],
    kept: keptSections(file),
    notes,
  };
}

/** Draft from a repository URL: its `.agentbox.yaml` if there is one, detection otherwise. */
export async function draftFromRepo(url: string, git: GitOptions): Promise<Draft> {
  const primary = await readRepo(url, git);
  const readAt = new Date().toISOString();
  const source = { repo: url, commit: primary.commit, file: primary.fileText, readAt };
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
        notes.push(
          `${repoNameFromUrl(r.url)} could not be read; its settings come only from this file.`,
        );
      }
    }),
  );
  return {
    ...fileToDraft(primary.file, { primary, others, notes }),
    source,
    origin: "file",
  };
}

/** Draft from pasted or uploaded YAML (an export or an `.agentbox.yaml`). */
export function draftFromYaml(text: string): Draft {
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
    notes.push(
      `${topLevel.join(", ")} describe the repository the file lives in and are ignored here. Create the project from the repository URL to use them.`,
    );
  }
  return { ...fileToDraft(file, { notes }), source: null, origin: "yaml" };
}
