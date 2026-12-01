/**
 * Repository URLs agentbox accepts: https://, http:// (e.g. a Gitea on the LAN), ssh:// and the
 * scp-like form git@host:path. Never local paths or other git transports.
 */
const HTTP_RE = /^https?:\/\/[A-Za-z0-9.-]+(:\d+)?\/[^\s?#]+$/;
const SSH_RE = /^ssh:\/\/([A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+(:\d+)?\/[^\s?#]+$/;
const SCP_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:(?!\/\/)[^\s?#]+$/;

export function isRepoUrl(url: string): boolean {
  if (url.startsWith("-")) return false;
  return HTTP_RE.test(url) || SSH_RE.test(url) || SCP_RE.test(url);
}

/** Folder name for a repository: last path segment without `.git`. */
export function repoNameFromUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");
  const last = trimmed.split(/[/:]/).pop() ?? "repo";
  const name = last.endsWith(".git") ? last.slice(0, -4) : last;
  return name.replace(/[^A-Za-z0-9._-]/g, "-") || "repo";
}

/** Key to compare two URLs of the same repository (https vs. ssh, with or without .git). */
export function repoKey(url: string): string {
  let u = url.trim().toLowerCase().replace(/\/+$/, "");
  if (u.endsWith(".git")) u = u.slice(0, -4);
  const scp = /^[^@/]+@([^:/]+):(.+)$/.exec(u);
  if (scp) return `${scp[1]}/${scp[2]}`;
  const m = /^[a-z]+:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/.exec(u);
  if (m) return `${m[1]}/${m[2]}`;
  return u;
}

/** Turns a free-form name into a project ID. */
export function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return s || "project";
}
