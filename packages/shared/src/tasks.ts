import { z } from "zod";
import { actorSchema } from "./actor.ts";
import { agentIdSchema, modelIdSchema } from "./agents.ts";

/**
 * Tasks (docs/CONCEPTS.md › Tasks): a prompt for one agent in one project, in worktrees of its
 * own, ended by `task_complete` once agentbox has checked the result.
 */

export const TASK_STATES = [
  "queued",
  "starting",
  "working",
  "needs_you",
  "stalled",
  "in_review",
  "done",
  "cancelled",
  "failed",
] as const;
export const taskStateSchema = z.enum(TASK_STATES);
export type TaskState = z.infer<typeof taskStateSchema>;

/** States in which a task is over (its worktrees may still be there). */
export const TASK_FINAL: ReadonlySet<TaskState> = new Set(["done", "cancelled", "failed"]);

export const taskCreateSchema = z
  .object({
    prompt: z.string().trim().min(1).max(100_000),
    /** Default: the project's first enabled agent. */
    agent: agentIdSchema.optional(),
    /** A model the agent offers (AgentInfo.models); default: the agent settings' model. */
    model: modelIdSchema.optional(),
    /** Default: the prompt's first line. */
    title: z.string().trim().max(120).optional(),
    /** Overrides Settings › Tasks for this task. */
    runtimeMinutes: z
      .number()
      .int()
      .min(5)
      .max(24 * 60)
      .optional(),
  })
  .meta({ id: "TaskCreate" });
export type TaskCreate = z.infer<typeof taskCreateSchema>;

export const taskPullRequestSchema = z.object({
  repo: z.string(),
  url: z.string(),
  state: z.string().nullable(),
});

export const taskResultSchema = z.object({
  summary: z.string(),
  pullRequests: z.array(taskPullRequestSchema),
  /** The agent said the task needed no changes, and agentbox found none. */
  noChanges: z.boolean(),
  /** What agentbox checked. */
  checks: z.array(z.string()),
});
export type TaskResult = z.infer<typeof taskResultSchema>;

/** Watching a task's pull requests while it is in review. */
export const taskReviewSchema = z.object({
  lastCheck: z.string().nullable(),
  /** "token" (the server asks GitHub) or "box" (gh in the box). */
  via: z.enum(["token", "box"]).nullable(),
  error: z.string().nullable(),
});
export type TaskReview = z.infer<typeof taskReviewSchema>;

export const taskSchema = z
  .object({
    id: z.string(),
    project: z.string(),
    agent: agentIdSchema,
    /** The model asked for; null: the agent settings' model (the session shows the one it runs). */
    model: z.string().nullable(),
    title: z.string(),
    prompt: z.string(),
    state: taskStateSchema,
    /** Why it stalled or failed, or what it waits for. */
    detail: z.string().nullable(),
    session: z.string().nullable(),
    sessionName: z.string(),
    branch: z.string(),
    /** /src/.tasks/<id> */
    folder: z.string(),
    repos: z.array(z.string()),
    /** First of the task's ten ports inside the box ($AGENTBOX_PORT_BASE). */
    portBase: z.number().int().nullable(),
    result: taskResultSchema.nullable(),
    review: taskReviewSchema.nullable(),
    followUps: z.number().int(),
    /** The task started the box (and stops it afterwards if nobody else is active). */
    startedBox: z.boolean(),
    worktrees: z.enum(["none", "kept", "removed"]),
    createdBy: actorSchema,
    createdAt: z.string(),
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
    deadline: z.string().nullable(),
    /** The comparison this task is a variant of (one task, several agents). */
    group: z.string().nullable(),
  })
  .meta({ id: "Task" });
export type Task = z.infer<typeof taskSchema>;

export const taskSettingsSchema = z
  .object({
    /** Hard limit for a task's runtime. */
    runtimeMinutes: z
      .number()
      .int()
      .min(5)
      .max(24 * 60),
    /** How long a task waits for an answer before it counts as stalled. */
    questionMinutes: z
      .number()
      .int()
      .min(1)
      .max(7 * 24 * 60),
    /**
     * When a task is done: its pull requests are merged (until then it is in review), its branch
     * is pushed, or the agent says so.
     */
    verify: z.enum(["pull_request", "pushed", "none"]),
    /** Stop the box afterwards when the task started it and nobody else is active. */
    stopBox: z.boolean(),
    /** The most agents one comparison may run at once. */
    maxVariants: z.number().int().min(2).max(8).default(3),
  })
  .meta({ id: "TaskSettings" });
export type TaskSettings = z.infer<typeof taskSettingsSchema>;

export const DEFAULT_TASK_SETTINGS: TaskSettings = {
  runtimeMinutes: 120,
  questionMinutes: 60,
  verify: "pull_request",
  stopBox: true,
  maxVariants: 3,
};

/** One task for several agents at once, to compare their results and keep one. */
export const taskGroupCreateSchema = z
  .object({
    prompt: z.string().trim().min(1).max(100_000),
    /**
     * Two or more variants (up to Settings › Tasks › max variants), each a task of its own: an
     * agent, or an agent with a model – the same agent can run twice with different models.
     */
    agents: z
      .array(
        z.union([
          agentIdSchema,
          z.object({ agent: agentIdSchema, model: modelIdSchema.nullable().optional() }),
        ]),
      )
      .min(2)
      .max(8),
    title: z.string().trim().max(120).optional(),
    runtimeMinutes: z
      .number()
      .int()
      .min(5)
      .max(24 * 60)
      .optional(),
  })
  .meta({ id: "TaskGroupCreate" });
export type TaskGroupCreate = z.infer<typeof taskGroupCreateSchema>;

export const taskGroupSchema = z
  .object({
    id: z.string(),
    project: z.string(),
    title: z.string(),
    prompt: z.string(),
    /** The variant that was kept; the others are cancelled and cleaned up. */
    picked: z.string().nullable(),
    createdBy: actorSchema,
    createdAt: z.string(),
    /** One task per agent. */
    tasks: z.array(taskSchema),
  })
  .meta({ id: "TaskGroup" });
export type TaskGroup = z.infer<typeof taskGroupSchema>;

export const taskGroupPickSchema = z
  .object({
    task: z.string(),
    /** Also delete the other variants' pushed branches on the remote. */
    deleteBranches: z.boolean().optional(),
  })
  .meta({ id: "TaskGroupPick" });
export type TaskGroupPick = z.infer<typeof taskGroupPickSchema>;

/** task_complete from the agent (agentbox MCP server in the box). */
export const taskCompleteSchema = z.object({
  summary: z.string().trim().min(1).max(20_000),
  /** URLs of the pull requests the agent opened; agentbox also finds them by branch. */
  pullRequests: z.array(z.string().max(500)).max(20).optional(),
  /** Nothing had to change (e.g. a question or a check); agentbox verifies there are no changes. */
  noChanges: z.boolean().optional(),
});
export type TaskComplete = z.infer<typeof taskCompleteSchema>;

// ---------------------------------------------------------------- permission profile

export type TaskDecision = "allow" | "ask" | "reject";

export interface TaskContext {
  /** task/<id> */
  branch: string;
  /** /src/.tasks/<id> */
  folder: string;
}

const NEVER_PUSH_FLAGS =
  /^(-f|--force|--force-with-lease.*|--force-if-includes|--mirror|--delete|-d|--all|--tags|--prune|--no-verify)$/;

/** `git push` within the profile: only to the task's own branch, never forced. */
function pushDecision(args: string[], ctx: TaskContext): TaskDecision {
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (NEVER_PUSH_FLAGS.test(a)) return "reject";
    if (a === "-o" || a === "--push-option" || a === "--repo") {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    positional.push(a);
  }
  const refspecs = positional.slice(1);
  for (const spec of refspecs) {
    if (spec.startsWith("+")) return "reject";
    const dst = (spec.includes(":") ? spec.split(":")[1] : spec)?.replace(/^refs\/heads\//, "");
    if (dst === "HEAD" || dst === ctx.branch) continue;
    return "reject";
  }
  return "allow";
}

/** The command of a permission request: what's in backticks, or the text itself. */
export function commandOf(text: string): string {
  return (text.match(/`([^`]+)`/)?.[1] ?? text).trim();
}

/**
 * The fixed permission profile of tasks: allowed (tests, builds, commits, pushing task/*, opening
 * pull requests), always asking (installing packages, restarting helpers, sudo, network access
 * beyond localhost), never (pushing other branches, force pushes, merging, skipping git hooks,
 * files outside the task folder).
 */
export function taskPermission(
  text: string,
  detail: string | null,
  ctx: TaskContext,
): TaskDecision {
  const title = text.trim();
  const cmd = commandOf(title);
  // Files: edits outside the task folder are refused.
  const file = title.match(/^(?:Edit|Write|Create|Delete|Move|Rename)\s+`?(\/[^`\s]+)`?/i)?.[1];
  if (file) return file === ctx.folder || file.startsWith(`${ctx.folder}/`) ? "allow" : "reject";

  // A command line may chain several commands; the strictest part wins.
  const parts = cmd.split(/\s*(?:&&|\|\||;|\|)\s*/).filter(Boolean);
  let decision: TaskDecision = "allow";
  for (const part of parts) {
    const words = part.split(/\s+/);
    const d = commandDecision(words, part, ctx);
    if (d === "reject") return "reject";
    if (d === "ask") decision = "ask";
  }
  if (decision === "allow" && detail && /\b(sudo|apt-get|apt)\b/.test(detail)) decision = "ask";
  return decision;
}

function commandDecision(words: string[], part: string, ctx: TaskContext): TaskDecision {
  let w = words;
  while (w[0] && /^[A-Z_][A-Z0-9_]*=/.test(w[0])) w = w.slice(1);
  const [head, sub, ...rest] = w;
  if (!head) return "allow";
  if (head === "sudo" || head === "su" || head === "doas") return "ask";
  if (head === "git") {
    if (sub === "push") return pushDecision(rest, ctx);
    // the commit-msg hook adds the co-authors; skipping hooks is refused
    if (
      (sub === "commit" || sub === "merge" || sub === "am") &&
      rest.some((a) => a === "--no-verify" || a === "-n")
    ) {
      return "reject";
    }
    if (sub === "merge" || sub === "rebase") return "allow";
    if (sub === "branch" && rest.some((a) => a === "-D" || a === "-d")) return "ask";
    if (sub === "reset" && rest.includes("--hard")) return "allow";
    return "allow";
  }
  if (head === "gh") {
    if (sub === "pr" && (rest[0] === "merge" || rest[0] === "close")) return "reject";
    if (sub === "repo" && (rest[0] === "delete" || rest[0] === "edit")) return "reject";
    if (sub === "api" && /-X\s*(DELETE|PUT|PATCH)|--method\s+(DELETE|PUT|PATCH)/.test(part)) {
      return "ask";
    }
    return "allow";
  }
  if (/^(apt|apt-get|dpkg|snap|brew|yum|dnf|apk)$/.test(head)) return "ask";
  if ((head === "npm" || head === "pnpm" || head === "yarn") && /\s(-g|--global)\b/.test(part)) {
    return "ask";
  }
  if ((head === "pip" || head === "pip3") && sub === "install" && !rest.includes("-r")) {
    return "ask";
  }
  if (head === "agentbox-box" && (sub === "restart" || sub === "lease")) return "ask";
  if (head === "docker" || head === "podman") return "ask";
  if ((head === "curl" || head === "wget") && !/(localhost|127\.0\.0\.1|\[::1\])/.test(part)) {
    return "ask";
  }
  if (
    head === "rm" &&
    /\s\/(?!src\/\.tasks\/)/.test(` ${rest.join(" ")}`) &&
    !part.includes(ctx.folder)
  ) {
    return "ask";
  }
  return "allow";
}
