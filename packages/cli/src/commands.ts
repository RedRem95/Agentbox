import { hostname } from "node:os";
import {
  DEFAULT_PORT,
  formatMemoryLabel,
  type Project,
  type Question,
  REPOSITORY,
  type Session,
  toolchainLabel,
} from "@agentbox/shared";
import { codename } from "@agentbox/shared/codename";
import { LICENSES } from "@agentbox/shared/licenses";
import { VERSION } from "@agentbox/shared/version";
import { CliError, Client } from "./client.ts";
import { type CliConfig, clearConfig, loadConfig, saveConfig } from "./config.ts";
import { audit, ports, SCRIPTING_USAGE, screenshot, task, token as tokens } from "./scripting.ts";

export { VERSION };

export const USAGE = `agentbox – command line client for an agentbox server

Usage:
  agentbox login [--server URL] [--user NAME]   sign in (password from AGENTBOX_PASSWORD or a prompt)
  agentbox logout
  agentbox about [--licenses]                   version, code name, license; the CLI's open source licenses
  agentbox project ls [--json]                  list projects
  agentbox project show <id> [--json]           one project
  agentbox project export <id>                  the project as YAML (.agentbox.yaml format)
  agentbox project start|stop|recreate <id>     the project's box and helpers
  agentbox project status <id> [--json]         state of the box and its containers
  agentbox session ls [--project ID] [--json]    agent sessions
  agentbox session send <session> <text>        send a message (queued while the agent works)
  agentbox question ls [--json]                  open questions from agents
  agentbox question answer <id> <option|text>   answer by option label or number, or in words
${SCRIPTING_USAGE}

Environment:
  AGENTBOX_SERVER   server URL (default from login, else http://localhost:${DEFAULT_PORT})
  AGENTBOX_TOKEN    an API token (Settings › Tokens) instead of the stored sign-in
`;

export interface Io {
  out(s: string): void;
  err(s: string): void;
  prompt(question: string, hidden: boolean): Promise<string>;
  env: Record<string, string | undefined>;
  configPath?: string;
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) throw new CliError(`${name} needs a value`, 2);
  args.splice(i, 2);
  return v;
}

function bool(args: string[], name: string): boolean {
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

function describe(p: Project): string {
  const lines = [
    `${p.name} (${p.id}) – ${p.status}`,
    ...(p.description ? [p.description] : []),
    `box: ${p.box.cpus} CPUs, ${formatMemoryLabel(p.box.memoryGb)}`,
    "repositories:",
    ...p.repos.map(
      (r) =>
        `  ${r.name}  ${r.url}  base ${r.baseBranch}${r.inTasks ? "" : "  (not in tasks)"}` +
        (r.toolchains.length ? `\n    ${r.toolchains.map(toolchainLabel).join(", ")}` : ""),
    ),
  ];
  if (p.source.kind === "repo") {
    lines.push(`from: ${p.source.repo} @ ${p.source.commit?.slice(0, 7) ?? "?"}`);
  } else {
    lines.push(`from: ${p.source.kind === "yaml" ? "imported YAML" : "made by hand"}`);
  }
  return lines.join("\n");
}

export async function run(argv: string[], io: Io): Promise<number> {
  const args = [...argv];
  const cfg: CliConfig = loadConfig(io.configPath);
  const server = (
    flag(args, "--server") ??
    io.env.AGENTBOX_SERVER ??
    cfg.server ??
    `http://localhost:${DEFAULT_PORT}`
  ).replace(/\/+$/, "");
  const token = io.env.AGENTBOX_TOKEN ?? cfg.token;
  const [cmd, sub, ...rest] = args;

  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      io.out(USAGE);
      return cmd === undefined ? 2 : 0;
    case "version":
    case "--version":
      io.out(VERSION);
      return 0;
    case "about": {
      const own = LICENSES.packages.filter((p) => p.parts.includes("CLI"));
      io.out(`agentbox ${VERSION} “${codename(VERSION)}”`);
      io.out(`${REPOSITORY} · ${LICENSES.license.id} License`);
      io.out("");
      io.out("Open source packages in this CLI:");
      for (const p of own) io.out(`  ${p.name} ${p.version} (${p.license})`);
      if (rest.includes("--licenses") || sub === "--licenses") {
        io.out(`\n${LICENSES.license.text}`);
        for (const p of own) {
          io.out(`\n---- ${p.name} ${p.version}\n`);
          io.out(p.text ? (LICENSES.texts[p.text] ?? p.license) : p.license);
        }
      } else {
        io.out("\nagentbox about --licenses prints the license texts.");
      }
      return 0;
    }
    case "login": {
      const loginArgs = [sub, ...rest].filter((a): a is string => a !== undefined);
      const user =
        flag(loginArgs, "--user") ?? io.env.AGENTBOX_USER ?? (await io.prompt("User: ", false));
      const password = io.env.AGENTBOX_PASSWORD ?? (await io.prompt("Password: ", true));
      const t = await new Client(server).login(user, password, `cli on ${hostname()}`);
      saveConfig({ server, token: t, user }, io.configPath);
      io.out(`Signed in to ${server} as ${user}.`);
      return 0;
    }
    case "logout":
      if (token) await new Client(server, token).logout().catch(() => {});
      clearConfig(io.configPath);
      io.out("Signed out.");
      return 0;
    case "project":
    case "projects": {
      const c = new Client(server, token);
      const pargs = rest;
      const json = bool(pargs, "--json");
      if (sub === "ls" || sub === "list" || (sub === undefined && cmd === "projects")) {
        const ps = await c.projects();
        if (json) io.out(JSON.stringify(ps, null, 2));
        else if (!ps.length) io.out("No projects yet.");
        else
          io.out(
            table([
              ["ID", "NAME", "STATUS", "REPOS"],
              ...ps.map((p) => [p.id, p.name, p.status, p.repos.map((r) => r.name).join(", ")]),
            ]),
          );
        return 0;
      }
      const id = pargs[0];
      const needsId = ["show", "export", "start", "stop", "recreate", "status"];
      if (sub && needsId.includes(sub) && !id)
        throw new CliError(`agentbox project ${sub} <id>`, 2);
      if (id && (sub === "start" || sub === "stop" || sub === "recreate" || sub === "status")) {
        const st = await c.box(id, sub === "status" ? undefined : sub);
        if (json) {
          io.out(JSON.stringify(st, null, 2));
          return 0;
        }
        io.out(`${id}: ${st.state}${st.detail ? ` – ${st.detail}` : ""}`);
        if (st.pending.length)
          io.out(`Saved changes to ${st.pending.join(", ")}: recreate to use them.`);
        if (sub === "status") {
          io.out(
            table([
              ["CONTAINER", "STATUS", "CPU", "MEMORY"],
              ...st.containers.map((x) => [
                x.name,
                x.status,
                x.cpu === null ? "-" : `${x.cpu}/${x.limits.cpus}`,
                x.memoryGb === null ? "-" : `${x.memoryGb}/${x.limits.memoryGb} GB`,
              ]),
            ]),
          );
        }
        return 0;
      }
      if (sub === "show" && id) {
        const p = await c.project(id);
        io.out(json ? JSON.stringify(p, null, 2) : describe(p));
        return 0;
      }
      if (sub === "export" && id) {
        io.out((await c.exportProject(id)).trimEnd());
        return 0;
      }
      throw new CliError(`Unknown command: project ${sub ?? ""}\n\n${USAGE}`, 2);
    }
    case "session":
    case "sessions": {
      const c = new Client(server, token);
      const json = bool(rest, "--json");
      const project = flag(rest, "--project");
      if (sub === "ls" || sub === "list" || (sub === undefined && cmd === "sessions")) {
        const list = await c.get<Session[]>(
          `/api/v1/sessions${project ? `?project=${encodeURIComponent(project)}` : ""}`,
        );
        if (json) io.out(JSON.stringify(list, null, 2));
        else if (!list.length) io.out("No sessions yet.");
        else
          io.out(
            table([
              ["ID", "PROJECT", "NAME", "AGENT", "STATE"],
              ...list.map((x) => [
                x.id,
                x.project,
                x.name,
                x.agent,
                x.openQuestions ? "needs you" : x.state,
              ]),
            ]),
          );
        return 0;
      }
      if (sub === "send") {
        const [id, ...words] = rest.filter((a) => !a.startsWith("--"));
        if (!id || !words.length) throw new CliError("agentbox session send <session> <text>", 2);
        const x = await c.post<Session>(`/api/v1/sessions/${encodeURIComponent(id)}/prompt`, {
          text: words.join(" "),
        });
        io.out(`${x.name}: ${x.queued ? "queued" : "sent"}`);
        return 0;
      }
      throw new CliError(`Unknown command: session ${sub ?? ""}\n\n${USAGE}`, 2);
    }
    case "question":
    case "questions": {
      const c = new Client(server, token);
      if (sub === "ls" || sub === "list" || (sub === undefined && cmd === "questions")) {
        const list = await c.get<Question[]>("/api/v1/questions?state=open");
        if (bool(rest, "--json")) io.out(JSON.stringify(list, null, 2));
        else if (!list.length) io.out("No open questions.");
        else
          for (const q of list) {
            io.out(`#${q.id} ${q.project}${q.sessionName ? `/${q.sessionName}` : ""}: ${q.text}`);
            q.options.forEach((o, i) => {
              io.out(`    ${i + 1}) ${o.label}`);
            });
          }
        return 0;
      }
      if (sub === "answer") {
        const [id, ...words] = rest;
        const text = words.join(" ").trim();
        if (!id || !text) throw new CliError("agentbox question answer <id> <option|text>", 2);
        const q = (await c.get<Question[]>("/api/v1/questions?state=open")).find(
          (x) => String(x.id) === id.replace(/^#/, ""),
        );
        if (!q) throw new CliError(`No open question #${id}`, 1);
        const n = Number(text);
        const opt =
          q.options.find((o) => o.label.toLowerCase() === text.toLowerCase()) ??
          (Number.isInteger(n) ? q.options[n - 1] : undefined);
        const a = await c.post<Question>(
          `/api/v1/questions/${q.id}/answer`,
          opt ? { option: opt.id } : { text },
        );
        io.out(`#${a.id} answered`);
        return 0;
      }
      throw new CliError(`Unknown command: question ${sub ?? ""}\n\n${USAGE}`, 2);
    }
    case "task":
    case "tasks":
      return task(new Client(server, token), sub, rest, io);
    case "ports":
      return ports(
        new Client(server, token),
        [sub, ...rest].filter((a): a is string => !!a),
        io,
      );
    case "screenshot":
      return screenshot(
        new Client(server, token),
        [sub, ...rest].filter((a): a is string => !!a),
        io,
      );
    case "token":
    case "tokens":
      return tokens(new Client(server, token), sub, rest, io);
    case "audit":
      return audit(
        new Client(server, token),
        [sub, ...rest].filter((a): a is string => !!a),
        io,
      );
    default:
      throw new CliError(`Unknown command: ${cmd}\n\n${USAGE}`, 2);
  }
}
