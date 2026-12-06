import { z } from "zod";
import { actorSchema } from "./actor.ts";

/**
 * Git forges next to GitHub (docs/CONCEPTS.md › Other forges): Gitea and Forgejo (one API) and
 * GitLab, each a host with a token. Boxes get git access to their repositories there, and tasks
 * get their pull or merge requests opened and watched by agentbox.
 */

export const forgeKindSchema = z.enum(["gitea", "gitlab"]);
export type ForgeKind = z.infer<typeof forgeKindSchema>;

export const FORGE_KIND_LABELS: Record<ForgeKind, string> = {
  gitea: "Gitea or Forgejo",
  gitlab: "GitLab",
};

/** Where the forge is: https://git.example.org (or http:// on a trusted network), no path. */
export const forgeUrlSchema = z
  .string()
  .trim()
  .regex(/^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?\/?$/, "An address like https://git.example.org")
  .transform((u) => u.replace(/\/$/, "").toLowerCase());

/** A repository's host and path: "git.example.org", "garden/firmware" (any URL form). */
export function repoHostPath(url: string): { host: string; path: string } | null {
  let u = url.trim().replace(/\/+$/, "");
  if (u.endsWith(".git")) u = u.slice(0, -4);
  const scp = /^[^@/]+@([^:/]+):(?!\/\/)(.+)$/.exec(u);
  if (scp) return { host: (scp[1] as string).toLowerCase(), path: scp[2] as string };
  const m = /^[a-z]+:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(u);
  if (m) return { host: (m[1] as string).toLowerCase(), path: m[2] as string };
  return null;
}

export const forgeSchema = z
  .object({
    id: z.string(),
    kind: forgeKindSchema,
    /** Its web address (the API is below it). */
    url: z.string(),
    /** Host name repositories are matched by. */
    host: z.string(),
    /** The account the token belongs to, as of the last check. */
    user: z.string().nullable(),
    checkedAt: z.string().nullable(),
    /** Why the last check failed. */
    error: z.string().nullable(),
    createdBy: actorSchema,
    createdAt: z.string(),
  })
  .meta({ id: "Forge" });
export type Forge = z.infer<typeof forgeSchema>;

export const forgeInputSchema = z
  .object({
    kind: forgeKindSchema,
    url: forgeUrlSchema,
    /** A personal or project access token with read and write access to repositories. */
    token: z.string().trim().min(8).max(500),
  })
  .meta({ id: "ForgeInput" });
export type ForgeInput = z.infer<typeof forgeInputSchema>;

export const forgePatchSchema = z
  .object({ token: z.string().trim().min(8).max(500) })
  .meta({ id: "ForgePatch" });

/** A pull request (GitHub, Gitea, Forgejo) or merge request (GitLab) from its web URL. */
export interface ChangeRequestRef {
  host: string;
  /** owner/repo, or GitLab's group/subgroup/project. */
  path: string;
  number: number;
  url: string;
  style: "github" | "gitea" | "gitlab";
}

export function parseChangeRequest(url: string): ChangeRequestRef | null {
  const m = url.match(
    /^(https?):\/\/([^/]+)\/(.+?)\/(?:(pull)|(pulls)|-\/(merge_requests))\/(\d+)/,
  );
  if (!m) return null;
  const host = (m[2] as string).toLowerCase();
  const path = m[3] as string;
  const number = Number(m[7]);
  const style = m[4] ? "github" : m[5] ? "gitea" : "gitlab";
  const tail = m[4] ? "pull" : m[5] ? "pulls" : "-/merge_requests";
  return {
    host: host.split(":")[0] as string,
    path,
    number,
    style,
    url: `${m[1]}://${host}/${path}/${tail}/${number}`,
  };
}
