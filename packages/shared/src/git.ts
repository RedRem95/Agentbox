import { z } from "zod";

/**
 * GitHub access and commit identity (docs/CONCEPTS.md › GitHub and commits): a GitHub App (or a
 * token) the server and the boxes use, and who commits with which co-authors.
 */

export const coAuthorSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    email: z.string().trim().email().max(200),
    /** The GitHub user it was picked from, if any. */
    login: z.string().max(100).nullable(),
  })
  .meta({ id: "CoAuthor" });
export type CoAuthor = z.infer<typeof coAuthorSchema>;

/** Who commits in the boxes: leave git as it is, the GitHub App's bot, or a name and email. */
export const committerSchema = z
  .discriminatedUnion("mode", [
    z.object({ mode: z.literal("unchanged") }),
    z.object({ mode: z.literal("app") }),
    z.object({
      mode: z.literal("custom"),
      name: z.string().trim().min(1).max(100),
      email: z.string().trim().email().max(200),
    }),
  ])
  .meta({ id: "Committer" });
export type Committer = z.infer<typeof committerSchema>;

export const gitIdentitySchema = z
  .object({
    committer: committerSchema,
    coAuthors: z.array(coAuthorSchema).max(20),
  })
  .meta({ id: "GitIdentity" });
export type GitIdentity = z.infer<typeof gitIdentitySchema>;

export const DEFAULT_GIT_IDENTITY: GitIdentity = {
  committer: { mode: "unchanged" },
  coAuthors: [],
};

/** A project's changes against the defaults. */
export const projectGitSchema = z
  .object({
    /** null: the default committer. */
    committer: committerSchema.nullable(),
    coAuthors: z.object({
      mode: z.enum(["inherit", "replace", "add"]),
      list: z.array(coAuthorSchema).max(20),
    }),
  })
  .meta({ id: "ProjectGit" });
export type ProjectGit = z.infer<typeof projectGitSchema>;

export const DEFAULT_PROJECT_GIT: ProjectGit = {
  committer: null,
  coAuthors: { mode: "inherit", list: [] },
};

/** What a box ends up with. */
export const effectiveGitSchema = z.object({
  committer: z.object({ name: z.string(), email: z.string() }).nullable(),
  coAuthors: z.array(coAuthorSchema),
});
export type EffectiveGit = z.infer<typeof effectiveGitSchema>;

export const projectGitInfoSchema = z
  .object({ own: projectGitSchema, effective: effectiveGitSchema, defaults: gitIdentitySchema })
  .meta({ id: "ProjectGitInfo" });
export type ProjectGitInfo = z.infer<typeof projectGitInfoSchema>;

/** The `Co-authored-by:` trailer for a co-author. */
export const coAuthorTrailer = (c: { name: string; email: string }) =>
  `Co-authored-by: ${c.name} <${c.email}>`;

/** GitHub's noreply address of a user, which links commits to the account without the real one. */
export const noreplyEmail = (id: number, login: string, host = "github.com") =>
  `${id}+${login}@users.noreply.${host}`;

/** The project's co-authors after its inherit, replace or add. */
export function effectiveCoAuthors(defaults: CoAuthor[], own: ProjectGit["coAuthors"]): CoAuthor[] {
  if (own.mode === "replace") return own.list;
  if (own.mode === "inherit") return defaults;
  const seen = new Set(defaults.map((c) => c.email.toLowerCase()));
  return [...defaults, ...own.list.filter((c) => !seen.has(c.email.toLowerCase()))];
}

// ---------------------------------------------------------------- GitHub

export const githubInstallationSchema = z.object({
  id: z.number().int(),
  account: z.string(),
  type: z.string(),
  /** "all" repositories of the account, or "selected" ones. */
  repositories: z.string(),
  url: z.string(),
});
export type GithubInstallation = z.infer<typeof githubInstallationSchema>;

export const githubStatusSchema = z
  .object({
    host: z.string(),
    app: z
      .object({
        id: z.number().int(),
        slug: z.string(),
        name: z.string(),
        owner: z.string(),
        url: z.string(),
        installUrl: z.string(),
        bot: z.object({ name: z.string(), email: z.string() }).nullable(),
        installations: z.array(githubInstallationSchema),
        error: z.string().nullable(),
      })
      .nullable(),
    token: z.object({ login: z.string().nullable() }).nullable(),
  })
  .meta({ id: "GithubStatus" });
export type GithubStatus = z.infer<typeof githubStatusSchema>;

export const githubRepoSchema = z
  .object({
    fullName: z.string(),
    url: z.string(),
    private: z.boolean(),
    defaultBranch: z.string(),
    description: z.string(),
    pushedAt: z.string().nullable(),
    /** Has an .agentbox.yaml on its default branch (null: not looked at). */
    agentboxFile: z.boolean().nullable(),
  })
  .meta({ id: "GithubRepo" });
export type GithubRepo = z.infer<typeof githubRepoSchema>;

export const githubUserSchema = z
  .object({
    login: z.string(),
    id: z.number().int(),
    name: z.string().nullable(),
    avatarUrl: z.string(),
    /** Their noreply address on this GitHub. */
    email: z.string(),
  })
  .meta({ id: "GithubUser" });
export type GithubUser = z.infer<typeof githubUserSchema>;

/** owner/repo of a GitHub URL (https or ssh) on the given host, or null. */
export function githubRepoOf(
  url: string,
  host = "github.com",
): { owner: string; repo: string } | null {
  const h = host.replace(/\./g, "\\.");
  const m =
    url.match(new RegExp(`^https?://(?:[^@/]+@)?${h}/([^/]+)/([^/]+?)(?:\\.git)?/?$`, "i")) ??
    url.match(new RegExp(`^(?:ssh://)?git@${h}[:/]([^/]+)/([^/]+?)(?:\\.git)?/?$`, "i"));
  return m ? { owner: m[1] as string, repo: m[2] as string } : null;
}
