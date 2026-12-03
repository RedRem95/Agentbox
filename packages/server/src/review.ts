/**
 * Watching a task's pull requests on GitHub: state, reviews, comments and failed checks. The
 * same REST calls go either straight to GitHub with a token from Settings › Tasks, or through
 * `gh api` in the box.
 */

export interface PrRef {
  host: string;
  owner: string;
  repo: string;
  number: number;
  url: string;
}

export interface Feedback {
  /** Stable, to pass each piece on once. */
  id: string;
  kind: "review" | "inline" | "comment" | "check";
  author: string;
  text: string;
  /** file:line for inline comments. */
  where: string | null;
  at: string | null;
}

export interface PrStatus {
  state: "open" | "merged" | "closed";
  feedback: Feedback[];
}

/** GET a GitHub REST path (e.g. /repos/o/r/pulls/1) for a pull request's host. */
export type GithubGet = (host: string, path: string) => Promise<unknown>;

/** Comments the agent writes carry this, so they don't come back to it as feedback. */
export const AGENT_MARK = "<!-- agentbox -->";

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

/** GitHub with a token: only to GitHub, never anywhere else. */
export function tokenGet(token: string, fetchFn: typeof fetch = fetch): GithubGet {
  return async (host, path) => {
    const res = await fetchFn(`${apiBase(host)}${path}`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "user-agent": "agentbox",
        "x-github-api-version": "2022-11-28",
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${path}`);
    return res.json();
  };
}

interface User {
  login?: string;
}
const who = (u: User | null | undefined) => u?.login ?? "someone";
const mine = (body: string | null | undefined) => (body ?? "").includes(AGENT_MARK);

export async function prStatus(get: GithubGet, pr: PrRef): Promise<PrStatus> {
  const base = `/repos/${pr.owner}/${pr.repo}`;
  const p = (await get(pr.host, `${base}/pulls/${pr.number}`)) as {
    state: string;
    merged: boolean;
    head: { sha: string };
  };
  const state = p.merged ? "merged" : p.state === "closed" ? "closed" : "open";
  if (state !== "open") return { state, feedback: [] };
  const [reviews, inline, comments, checks] = (await Promise.all([
    get(pr.host, `${base}/pulls/${pr.number}/reviews?per_page=100`),
    get(pr.host, `${base}/pulls/${pr.number}/comments?per_page=100`),
    get(pr.host, `${base}/issues/${pr.number}/comments?per_page=100`),
    get(pr.host, `${base}/commits/${p.head.sha}/check-runs?per_page=100`).catch(() => ({
      check_runs: [],
    })),
  ])) as [
    { id: number; user: User; state: string; body: string; submitted_at: string }[],
    {
      id: number;
      user: User;
      body: string;
      path: string;
      line: number | null;
      original_line: number | null;
      created_at: string;
    }[],
    { id: number; user: User; body: string; created_at: string }[],
    { check_runs: { name: string; status: string; conclusion: string | null }[] },
  ];
  const feedback: Feedback[] = [];
  for (const r of reviews) {
    if (mine(r.body)) continue;
    if (r.state === "CHANGES_REQUESTED" || (r.state === "COMMENTED" && r.body?.trim())) {
      feedback.push({
        id: `review:${r.id}`,
        kind: "review",
        author: who(r.user),
        text: `${r.state === "CHANGES_REQUESTED" ? "requested changes" : "commented"}${r.body?.trim() ? `: ${r.body.trim()}` : ""}`,
        where: null,
        at: r.submitted_at,
      });
    }
  }
  for (const c of inline) {
    if (mine(c.body)) continue;
    feedback.push({
      id: `inline:${c.id}`,
      kind: "inline",
      author: who(c.user),
      text: c.body.trim(),
      where: `${c.path}${(c.line ?? c.original_line) ? `:${c.line ?? c.original_line}` : ""}`,
      at: c.created_at,
    });
  }
  for (const c of comments) {
    if (mine(c.body)) continue;
    feedback.push({
      id: `comment:${c.id}`,
      kind: "comment",
      author: who(c.user),
      text: c.body.trim(),
      where: null,
      at: c.created_at,
    });
  }
  for (const run of checks.check_runs ?? []) {
    if (run.status !== "completed") continue;
    if (run.conclusion !== "failure" && run.conclusion !== "timed_out") continue;
    feedback.push({
      id: `check:${p.head.sha}:${run.name}`,
      kind: "check",
      author: "CI",
      text: `${run.name} ${run.conclusion === "timed_out" ? "timed out" : "failed"}`,
      where: null,
      at: null,
    });
  }
  return { state, feedback };
}

/** The message the agent gets for new feedback. */
export function feedbackMessage(task: string, items: { pr: PrRef; f: Feedback }[]): string {
  const lines = items.map(({ pr, f }) => {
    const repo = items.some((x) => x.pr.url !== pr.url) ? `[${pr.repo}#${pr.number}] ` : "";
    if (f.kind === "check") return `- ${repo}Check ${f.text}.`;
    const where = f.where ? ` on ${f.where}` : "";
    const text = f.text.length > 4000 ? `${f.text.slice(0, 4000)}…` : f.text;
    return `- ${repo}@${f.author}${where}${f.kind === "review" ? ` ${text}` : `: ${text}`}`;
  });
  const urls = [...new Set(items.map((x) => x.pr.url))].join(", ");
  return [
    `New review feedback on ${urls}:`,
    "",
    ...lines,
    "",
    `Address it on task/${task} and push. If you reply on the pull request, put ${AGENT_MARK} in the comment. Ask with ask_user where you need a decision. Then call task_complete again.`,
  ].join("\n");
}
