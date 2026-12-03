import { writeFileSync } from "node:fs";
import {
  ANSWER_RIGHTS,
  type AuditEvent,
  type ProjectPorts,
  TASK_FINAL,
  type Task,
  TOKEN_RIGHTS,
  type Token,
  type TokenCreated,
} from "@agentbox/shared";
import { CliError, type Client } from "./client.ts";

/** Commands for scripts: tasks, ports and screenshots, tokens, the audit log. */

export const SCRIPTING_USAGE = `  agentbox task ls [--project ID] [--state S] [--json]
  agentbox task new <project> <prompt…> [--agent A] [--wait] [--json]
                                                 start a task; --wait until it is over
  agentbox task show <id> [--json]
  agentbox task cancel <id>
  agentbox task say <id> <text…>                 a message to the task's agent
  agentbox ports <project> [--json]              app ports and what listens in the box
  agentbox screenshot <project> <port> [--phone] [-o FILE]
                                                 PNG of http://localhost:<port>/ in the box
  agentbox token ls [--json]
  agentbox token new <name> --rights R[,R] [--answers none|options|any]
                    [--projects P[,P]] [--days N]   prints the token once
  agentbox token revoke <id|name>
  agentbox audit [--project ID] [--who NAME] [--action A] [--limit N] [--json]`;

export interface Out {
  out(s: string): void;
}

function take(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) throw new CliError(`${name} needs a value`, 2);
  args.splice(i, 2);
  return v;
}

function has(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i === -1) return false;
  args.splice(i, 1);
  return true;
}

function table(rows: string[][]): string {
  const widths = rows[0]?.map((_, c) => Math.max(...rows.map((r) => (r[c] ?? "").length))) ?? [];
  return rows
    .map((r) =>
      r
        .map((cell, c) => (c === r.length - 1 ? cell : cell.padEnd(widths[c] ?? 0)))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

const enc = encodeURIComponent;

function describeTask(t: Task): string {
  const lines = [
    `${t.title} (${t.id}) – ${t.state}${t.detail ? `: ${t.detail}` : ""}`,
    `project ${t.project}, ${t.agent}, by ${t.createdBy.name}`,
    `branch ${t.branch} in ${t.folder}${t.portBase !== null ? `, ports ${t.portBase}-${t.portBase + 9}` : ""}`,
  ];
  if (t.result) {
    lines.push("", t.result.summary, ...t.result.pullRequests.map((p) => `  ${p.url}`));
    lines.push(`checked: ${t.result.checks.join("; ")}`);
  }
  return lines.join("\n");
}

export async function task(c: Client, sub: string | undefined, args: string[], io: Out) {
  const json = has(args, "--json");
  const print = (v: unknown, text: string) => io.out(json ? JSON.stringify(v, null, 2) : text);
  if (sub === "ls" || sub === "list" || sub === undefined) {
    const qs = new URLSearchParams();
    const project = take(args, "--project");
    const state = take(args, "--state");
    if (project) qs.set("project", project);
    if (state) qs.set("state", state);
    const list = await c.get<Task[]>(`/api/v1/tasks${qs.size ? `?${qs}` : ""}`);
    print(
      list,
      list.length
        ? table([
            ["ID", "PROJECT", "STATE", "TITLE"],
            ...list.map((t) => [t.id, t.project, t.state, t.title.slice(0, 60)]),
          ])
        : "No tasks.",
    );
    return 0;
  }
  if (sub === "new") {
    const agent = take(args, "--agent");
    const wait = has(args, "--wait");
    const [project, ...words] = args;
    if (!project || !words.length) throw new CliError("agentbox task new <project> <prompt…>", 2);
    let t = await c.post<Task>(`/api/v1/projects/${enc(project)}/tasks`, {
      prompt: words.join(" "),
      ...(agent ? { agent } : {}),
    });
    if (wait) {
      while (!TASK_FINAL.has(t.state) && t.state !== "stalled") {
        await Bun.sleep(3000);
        t = await c.get<Task>(`/api/v1/tasks/${t.id}`);
      }
      print(t, describeTask(t));
      return t.state === "done" ? 0 : 1;
    }
    print(t, `${t.id} ${t.state}`);
    return 0;
  }
  const id = args[0];
  if (!id) throw new CliError(`agentbox task ${sub} <id>`, 2);
  if (sub === "show") {
    const t = await c.get<Task>(`/api/v1/tasks/${enc(id)}`);
    print(t, describeTask(t));
    return 0;
  }
  if (sub === "cancel") {
    const t = await c.post<Task>(`/api/v1/tasks/${enc(id)}/cancel`);
    io.out(`${t.id} ${t.state}`);
    return 0;
  }
  if (sub === "say") {
    const text = args.slice(1).join(" ");
    if (!text) throw new CliError("agentbox task say <id> <text…>", 2);
    const t = await c.post<Task>(`/api/v1/tasks/${enc(id)}/follow-up`, { text });
    io.out(`${t.id} ${t.state}`);
    return 0;
  }
  throw new CliError(`Unknown command: task ${sub}`, 2);
}

export async function ports(c: Client, args: string[], io: Out) {
  const json = has(args, "--json");
  const project = args[0];
  if (!project) throw new CliError("agentbox ports <project>", 2);
  const p = await c.get<ProjectPorts>(`/api/v1/projects/${enc(project)}/ports`);
  if (json) {
    io.out(JSON.stringify(p, null, 2));
    return 0;
  }
  io.out(
    `published: ${p.published.join(", ") || "none"}${p.pending ? " (recreate to apply changes)" : ""}`,
  );
  if (!p.running) {
    io.out("The box is not running.");
    return 0;
  }
  if (!p.listening.length) {
    io.out("Nothing listens in the box.");
    return 0;
  }
  io.out(
    table([
      ["PORT", "HTTP", "FROM", "WHAT"],
      ...p.listening.map((x) => [
        String(x.port),
        x.http ? "yes" : "no",
        x.session ?? x.origin,
        x.label ?? x.command ?? "",
      ]),
    ]),
  );
  return 0;
}

export async function screenshot(c: Client, args: string[], io: Out) {
  const phone = has(args, "--phone");
  const file = take(args, "-o") ?? take(args, "--out");
  const [project, port] = args;
  if (!project || !port) throw new CliError("agentbox screenshot <project> <port> [-o FILE]", 2);
  const png = await c.bytes(
    `/api/v1/projects/${enc(project)}/ports/${enc(port)}/screenshot?device=${phone ? "phone" : "desktop"}`,
  );
  const target = file ?? `${project}-${port}.png`;
  writeFileSync(target, png);
  io.out(target);
  return 0;
}

export async function token(c: Client, sub: string | undefined, args: string[], io: Out) {
  const json = has(args, "--json");
  if (sub === "ls" || sub === "list" || sub === undefined) {
    const list = await c.get<Token[]>("/api/v1/tokens");
    if (json) io.out(JSON.stringify(list, null, 2));
    else if (!list.length) io.out("No tokens.");
    else
      io.out(
        table([
          ["ID", "NAME", "RIGHTS", "ANSWERS", "PROJECTS", "LAST USED"],
          ...list.map((t) => [
            String(t.id),
            t.name,
            t.rights.join(","),
            t.answers,
            t.projects?.join(",") ?? "all",
            t.lastUsedAt ?? "never",
          ]),
        ]),
      );
    return 0;
  }
  if (sub === "new") {
    const rights = (take(args, "--rights") ?? "").split(",").filter(Boolean);
    const answers = take(args, "--answers") ?? "none";
    const projects = take(args, "--projects");
    const days = take(args, "--days");
    const name = args[0];
    if (!name || !rights.length) {
      throw new CliError(
        `agentbox token new <name> --rights ${TOKEN_RIGHTS.join(",")} [--answers ${ANSWER_RIGHTS.join("|")}]`,
        2,
      );
    }
    const t = await c.post<TokenCreated>("/api/v1/tokens", {
      name,
      rights,
      answers,
      projects: projects ? projects.split(",").filter(Boolean) : null,
      expiresInDays: days ? Number(days) : null,
    });
    io.out(json ? JSON.stringify(t, null, 2) : t.secret);
    return 0;
  }
  if (sub === "revoke") {
    const which = args[0];
    if (!which) throw new CliError("agentbox token revoke <id|name>", 2);
    const t = (await c.get<Token[]>("/api/v1/tokens")).find(
      (x) => String(x.id) === which || x.name === which,
    );
    if (!t) throw new CliError(`No token ${which}`, 1);
    await c.del(`/api/v1/tokens/${t.id}`);
    io.out(`${t.name} revoked`);
    return 0;
  }
  throw new CliError(`Unknown command: token ${sub}`, 2);
}

export async function audit(c: Client, args: string[], io: Out) {
  const json = has(args, "--json");
  const qs = new URLSearchParams({ limit: take(args, "--limit") ?? "50" });
  const project = take(args, "--project");
  const who = take(args, "--who");
  const action = take(args, "--action");
  if (project) qs.set("target", project);
  if (who) qs.set("actor", who);
  if (action) qs.set("action", action);
  const list = await c.get<AuditEvent[]>(`/api/v1/audit?${qs}`);
  if (json) {
    io.out(JSON.stringify(list, null, 2));
    return 0;
  }
  io.out(
    table([
      ["AT", "WHO", "VIA", "ACTION", "TARGET"],
      ...list.map((e) => [
        e.at.replace("T", " ").slice(0, 19),
        e.actor.name,
        e.actor.via,
        e.action,
        e.target ?? "",
      ]),
    ]),
  );
  return 0;
}
