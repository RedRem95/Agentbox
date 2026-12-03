/**
 * Watching whether a task's pull requests are merged. The same REST call goes either to GitHub
 * with agentbox's own access (Settings › Git), or through `gh api` in the box. Review comments are
 * not passed on: the user brings them into the task's chat when they want.
 */

export interface PrRef {
  host: string;
  owner: string;
  repo: string;
  number: number;
  url: string;
}

export type PrState = "open" | "merged" | "closed";

/** GET a GitHub REST path (e.g. /repos/o/r/pulls/1) for a pull request's host. */
export type GithubGet = (host: string, path: string) => Promise<unknown>;

export function parsePr(url: string): PrRef | null {
  const m = url.match(/^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
  if (!m) return null;
  return {
    host: m[1] as string,
    owner: m[2] as string,
    repo: m[3] as string,
    number: Number(m[4]),
    url: `https://${m[1]}/${m[2]}/${m[3]}/pull/${m[4]}`,
  };
}

export const apiBase = (host: string) =>
  host === "github.com" ? "https://api.github.com" : `https://${host}/api/v3`;

/** Whether a pull request is open, merged or closed. */
export async function prState(get: GithubGet, pr: PrRef): Promise<PrState> {
  const p = (await get(pr.host, `/repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`)) as {
    state: string;
    merged: boolean;
  };
  return p.merged ? "merged" : p.state === "closed" ? "closed" : "open";
}
