import { randomBytes } from "node:crypto";
import {
  type Actor,
  type AgentboxFile,
  AgentboxFileError,
  type Helper,
  type Project,
  parseAgentboxFile,
  projectToFile,
  stringifyAgentboxFile,
  type Template,
  type TemplateCreate,
  type TemplatePatch,
  type TemplateSummary,
} from "@agentbox/shared";
import { eq } from "drizzle-orm";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { templates } from "./db/schema.ts";
import { badRequest, conflict, notFound } from "./errors.ts";
import type { Settings } from "./vault.ts";

/**
 * Project templates (docs/CONCEPTS.md › Templates): built-in starters plus the ones users saved
 * from a project or imported. A template is project YAML without repositories; a new project
 * starts from it as a draft, like an imported file.
 */

const AGENTS = { claude: { enabled: true, start: "root" } };

/** Built-in starters: plain YAML, the same format users export. */
export const STARTERS: { id: string; yaml: string }[] = [
  {
    id: "starter-node-postgres",
    yaml: `version: 1
project:
  name: Node.js web app with Postgres
  description: A Node.js app with a Postgres database for development and tests, and a browser for the agents.
toolchains: [node@24]
setup: npm ci
box: { cpus: 4, memory: 8g }
helpers:
  db: { plugin: postgres }
agents: ${JSON.stringify(AGENTS)}
browser: true
instructions: |
  The database is in the helper "db"; $DATABASE_URL points at it.
  Run the tests with npm test before you finish.
`,
  },
  {
    id: "starter-python-uv",
    yaml: `version: 1
project:
  name: Python with uv
  description: A Python project managed with uv.
toolchains: [python@3.13, uv]
setup: uv sync
box: { cpus: 2, memory: 4g }
agents: ${JSON.stringify(AGENTS)}
instructions: |
  Dependencies are managed with uv: uv add, uv run, uv sync.
  Run the tests with uv run pytest before you finish.
`,
  },
  {
    id: "starter-android",
    yaml: `version: 1
project:
  name: Android app
  description: An Android app built with Gradle, with the Android SDK and a desktop for the emulator.
toolchains: [jdk@21, gradle, android-sdk]
box: { cpus: 6, memory: 12g }
agents: ${JSON.stringify(AGENTS)}
desktop: { enabled: true }
instructions: |
  Build with ./gradlew assembleDebug and run the unit tests with ./gradlew test.
`,
  },
  {
    id: "starter-desktop-browser",
    yaml: `version: 1
project:
  name: Web app with browser testing
  description: A desktop in the box and a browser for the agents, to try the app as a user would.
toolchains: [node@24]
setup: npm ci
box: { cpus: 4, memory: 8g }
agents: ${JSON.stringify(AGENTS)}
browser: true
desktop: { enabled: true }
instructions: |
  Start the app on one of the box's app ports and check it in the browser before you finish.
`,
  },
];

const HIDDEN_KEY = "templates.hidden";

function summarize(file: AgentboxFile): TemplateSummary {
  return {
    toolchains: file.toolchains ?? [],
    helpers: Object.values(file.helpers ?? {}).map((h) => h.plugin),
    agents: Object.entries(file.agents ?? {})
      .filter(([, a]) => a.enabled !== false)
      .map(([id]) => id),
    browser: file.browser === true,
    desktop: file.desktop?.enabled === true,
  };
}

/** Parses template YAML; repositories and their per-repository keys are left out. */
export function templateFile(yaml: string): AgentboxFile {
  let file: AgentboxFile;
  try {
    file = parseAgentboxFile(yaml).file;
  } catch (e) {
    if (e instanceof AgentboxFileError) throw badRequest(e.message);
    throw e;
  }
  const { repos: _repos, ...rest } = file;
  return rest;
}

/** A project as a template: its configuration, the toolchains of all its repositories, no repos. */
export function projectTemplateFile(
  p: Project,
  helpers: Helper[],
  name: string,
  description: string,
): AgentboxFile {
  const { repos: _repos, ...file } = projectToFile(p, helpers);
  const seen = new Set<string>();
  const toolchains: string[] = [];
  for (const r of p.repos) {
    for (const t of r.toolchains) {
      const key = t.split("@")[0] as string;
      if (seen.has(key)) continue;
      seen.add(key);
      toolchains.push(t);
    }
  }
  const setups = [...new Set(p.repos.map((r) => r.setup).filter(Boolean))];
  return {
    ...file,
    project: { name, ...(description ? { description } : {}) },
    ...(toolchains.length ? { toolchains } : {}),
    // one setup command for all repositories only when they all share it
    ...(setups.length === 1 && p.repos.every((r) => r.setup === setups[0])
      ? { setup: setups[0] as string }
      : {}),
  };
}

export class Templates {
  constructor(
    private db: Db,
    private settings: Settings,
  ) {}

  private hidden(): Set<string> {
    return new Set(this.settings.get<string[]>(HIDDEN_KEY) ?? []);
  }

  private builtin(id: string, yaml: string, hidden: Set<string>): Template {
    const file = templateFile(yaml);
    return {
      id,
      name: file.project?.name ?? id,
      description: file.project?.description ?? "",
      builtin: true,
      hidden: hidden.has(id),
      yaml,
      summary: summarize(file),
      createdBy: null,
      createdAt: null,
      updatedAt: null,
    };
  }

  private view(r: typeof templates.$inferSelect): Template {
    let summary: TemplateSummary;
    try {
      summary = summarize(templateFile(r.yaml));
    } catch {
      summary = { toolchains: [], helpers: [], agents: [], browser: false, desktop: false };
    }
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      builtin: false,
      hidden: false,
      yaml: r.yaml,
      summary,
      createdBy: r.createdBy as Actor,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  /** Saved templates first (newest first), then the built-ins. */
  list(): Template[] {
    const hidden = this.hidden();
    const own = this.db
      .select()
      .from(templates)
      .all()
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => this.view(r));
    return [...own, ...STARTERS.map((s) => this.builtin(s.id, s.yaml, hidden))];
  }

  get(id: string): Template {
    const s = STARTERS.find((x) => x.id === id);
    if (s) return this.builtin(s.id, s.yaml, this.hidden());
    const r = this.db.select().from(templates).where(eq(templates.id, id)).get();
    if (!r) throw notFound(`Template ${id}`);
    return this.view(r);
  }

  /** The YAML a project starts from: the template, named and described as stored. */
  yamlFor(id: string): string {
    return this.get(id).yaml;
  }

  create(
    input: TemplateCreate,
    actor: Actor,
    fromProject?: (id: string) => { p: Project; helpers: Helper[] },
  ): Template {
    const description = input.description ?? "";
    let file: AgentboxFile;
    if ("project" in input) {
      if (!fromProject) throw badRequest("Can't read the project");
      const { p, helpers } = fromProject(input.project);
      file = projectTemplateFile(p, helpers, input.name, description || p.description);
    } else {
      file = templateFile(input.yaml);
      file.project = { name: input.name, ...(description ? { description } : {}) };
    }
    const id = `tpl-${randomBytes(4).toString("hex")}`;
    const yaml = stringifyAgentboxFile(file);
    this.db
      .insert(templates)
      .values({
        id,
        name: input.name,
        description: file.project?.description ?? "",
        yaml,
        createdBy: actor,
      })
      .run();
    record(this.db, actor, "template.create", null, {
      template: id,
      name: input.name,
      ...("project" in input ? { from: input.project } : {}),
    });
    return this.get(id);
  }

  update(id: string, patch: TemplatePatch, actor: Actor): Template {
    const t = this.get(id);
    if (t.builtin) {
      const keys = Object.keys(patch).filter((k) => k !== "hidden");
      if (keys.length) throw conflict("Built-in templates can only be hidden or shown");
      if (patch.hidden !== undefined) {
        const hidden = this.hidden();
        if (patch.hidden) hidden.add(id);
        else hidden.delete(id);
        this.settings.set(HIDDEN_KEY, [...hidden]);
        record(this.db, actor, patch.hidden ? "template.hide" : "template.show", null, {
          template: id,
        });
      }
      return this.get(id);
    }
    if (patch.hidden !== undefined) throw badRequest("Only built-in templates are hidden");
    const name = patch.name ?? t.name;
    const description = patch.description ?? t.description;
    const file = templateFile(patch.yaml ?? t.yaml);
    file.project = { name, ...(description ? { description } : {}) };
    this.db
      .update(templates)
      .set({
        name,
        description,
        yaml: stringifyAgentboxFile(file),
        updatedAt: new Date().toISOString(),
      })
      .where(eq(templates.id, id))
      .run();
    record(this.db, actor, "template.update", null, { template: id });
    return this.get(id);
  }

  remove(id: string, actor: Actor): void {
    const t = this.get(id);
    if (t.builtin) throw conflict("Built-in templates can't be deleted; hide them instead");
    this.db.delete(templates).where(eq(templates.id, id)).run();
    record(this.db, actor, "template.delete", null, { template: id, name: t.name });
  }
}
