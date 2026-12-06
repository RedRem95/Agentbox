import { z } from "zod";

/**
 * The changes in a box's repositories (Project › Changes): the user's checkouts in /src or a
 * task's worktrees, as git sees them in the box. Read with the box running.
 */

/**
 * What the changes are compared with: `working` is what isn't committed yet (against HEAD),
 * `base` everything since the branch left its base branch, uncommitted work included.
 */
export const changesAgainstSchema = z.enum(["working", "base"]);
export type ChangesAgainst = z.infer<typeof changesAgainstSchema>;

export const changeStatusSchema = z.enum(["added", "modified", "deleted", "renamed", "untracked"]);
export type ChangeStatus = z.infer<typeof changeStatusSchema>;

export const fileChangeSchema = z
  .object({
    path: z.string(),
    /** The path before a rename. */
    oldPath: z.string().nullable(),
    status: changeStatusSchema,
    /** Lines added and removed; null for binary files. */
    additions: z.number().int().nullable(),
    deletions: z.number().int().nullable(),
    binary: z.boolean(),
  })
  .meta({ id: "FileChange" });
export type FileChange = z.infer<typeof fileChangeSchema>;

export const repoChangesSchema = z
  .object({
    repo: z.string(),
    /** The checked-out branch; null when HEAD is detached. */
    branch: z.string().nullable(),
    /** The base branch the repository is compared with (origin/<base> when fetched). */
    base: z.string(),
    /** Commits on HEAD that the base doesn't have, and the other way round. */
    ahead: z.number().int().nullable(),
    behind: z.number().int().nullable(),
    /** The branch's upstream (e.g. origin/feature), if it has one. */
    upstream: z.string().nullable(),
    /** Commits not pushed to the upstream yet; null without an upstream. */
    unpushed: z.number().int().nullable(),
    /** Files with uncommitted changes (tracked or new). */
    uncommitted: z.number().int(),
    files: z.array(fileChangeSchema),
    /** More files changed than are listed. */
    truncated: z.boolean(),
    /** Why the repository couldn't be read (missing, not a git repository, …). */
    error: z.string().nullable(),
  })
  .meta({ id: "RepoChanges" });
export type RepoChanges = z.infer<typeof repoChangesSchema>;

export const projectChangesSchema = z
  .object({
    project: z.string(),
    /** The task whose worktrees these are; null for the checkouts in /src. */
    task: z.string().nullable(),
    against: changesAgainstSchema,
    repos: z.array(repoChangesSchema),
  })
  .meta({ id: "Changes" });
export type ProjectChanges = z.infer<typeof projectChangesSchema>;

export const fileDiffSchema = z
  .object({
    repo: z.string(),
    path: z.string(),
    against: changesAgainstSchema,
    /** Unified diff (git diff), empty when nothing changed. */
    diff: z.string(),
    binary: z.boolean(),
    /** The diff was longer than the limit and is cut off. */
    truncated: z.boolean(),
  })
  .meta({ id: "FileDiff" });
export type FileDiff = z.infer<typeof fileDiffSchema>;

/** A path inside a repository: relative, no `..`. */
export const repoPathSchema = z
  .string()
  .min(1)
  .max(1000)
  .refine(
    (p) => !p.startsWith("/") && !p.split("/").includes(".."),
    "Not a path in the repository",
  );

export const reviewCommentSchema = z
  .object({
    repo: z.string().min(1).max(200),
    path: repoPathSchema,
    /** The line in the new version (or in the old one for removed lines); null: the whole file. */
    line: z.number().int().min(1).nullable(),
    side: z.enum(["new", "old"]).default("new"),
    /** The commented code, quoted in the message. */
    code: z.string().max(4000).default(""),
    text: z.string().trim().min(1).max(4000),
  })
  .meta({ id: "ReviewComment" });
export type ReviewComment = z.infer<typeof reviewCommentSchema>;

export const changesCommentsSchema = z
  .object({
    /** The task the comments are about: they go to its agent. */
    task: z.string().optional(),
    /** For the checkouts: the session that gets the comments. */
    session: z.string().optional(),
    comments: z.array(reviewCommentSchema).max(200),
    /** A note above the comments. */
    note: z.string().trim().max(4000).optional(),
  })
  .refine((b) => b.comments.length > 0 || !!b.note, "Nothing to send")
  .meta({ id: "ChangesComments" });
export type ChangesComments = z.input<typeof changesCommentsSchema>;

export const changesCommitSchema = z
  .object({
    repo: z.string().min(1).max(200),
    message: z.string().trim().min(1).max(10_000),
    /** Only these files; all changes when left out. */
    paths: z.array(repoPathSchema).max(2000).optional(),
    /** Push the branch afterwards. */
    push: z.boolean().optional(),
  })
  .meta({ id: "ChangesCommit" });
export type ChangesCommit = z.infer<typeof changesCommitSchema>;

export const changesDiscardSchema = z
  .object({
    repo: z.string().min(1).max(200),
    paths: z.array(repoPathSchema).min(1).max(2000),
  })
  .meta({ id: "ChangesDiscard" });
export type ChangesDiscard = z.infer<typeof changesDiscardSchema>;

export const changesPushSchema = z
  .object({ repo: z.string().min(1).max(200) })
  .meta({ id: "ChangesPush" });

export const changesResultSchema = z
  .object({
    /** The new commit, for a commit. */
    commit: z.string().nullable(),
    /** What git said. */
    output: z.string(),
  })
  .meta({ id: "ChangesResult" });
export type ChangesResult = z.infer<typeof changesResultSchema>;

/** The chat message review comments become: plain text, so every agent understands it. */
export function reviewMessage(comments: ReviewComment[], note?: string): string {
  const parts: string[] = [];
  parts.push(
    comments.length
      ? `Review comments on your changes (${comments.length}). Please address them:`
      : "About your changes:",
  );
  if (note) parts.push(note);
  for (const c of comments) {
    const where =
      c.line === null
        ? `${c.repo}/${c.path}`
        : `${c.repo}/${c.path}:${c.line}${c.side === "old" ? " (removed line)" : ""}`;
    const quoted = c.code
      .split("\n")
      .slice(0, 20)
      .map((l) => `> ${l}`)
      .join("\n");
    parts.push([where, c.code ? quoted : null, c.text].filter(Boolean).join("\n"));
  }
  return parts.join("\n\n");
}
