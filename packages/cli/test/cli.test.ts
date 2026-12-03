import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeDocker } from "@agentbox/runner";
import { createApp } from "../../server/src/app.ts";
import { Auth } from "../../server/src/auth.ts";
import { openDb } from "../../server/src/db/index.ts";
import { CliError } from "../src/client.ts";
import { run } from "../src/commands.ts";

const dir = mkdtempSync(join(tmpdir(), "agentbox-cli-"));
const configPath = join(dir, "cli.json");
let server: ReturnType<typeof Bun.serve>;
let url = "";
let services: ReturnType<typeof createApp>["services"];

beforeAll(async () => {
  const db = openDb(":memory:");
  const auth = new Auth(db);
  await auth.bootstrap({ username: "admin", password: "correct-horse-battery" });
  const app = createApp({
    db,
    auth,
    runner: { docker: new FakeDocker(), image: "agentbox-box:test" },
  });
  services = app.services;
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
  url = `http://127.0.0.1:${server.port}`;
});
afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function cli(args: string[], env: Record<string, string> = {}) {
  const out: string[] = [];
  const code = await run(args, {
    out: (s) => out.push(s),
    err: (s) => out.push(s),
    prompt: async () => "",
    env,
    configPath,
  });
  return { code, out: out.join("\n") };
}

describe("cli", () => {
  test("about: version, code name, license, the CLI's packages", async () => {
    const short = await cli(["about"]);
    expect(short.code).toBe(0);
    expect(short.out).toMatch(/^agentbox \S+ “\w+ \w+”/);
    expect(short.out).toContain("MIT License");
    expect(short.out).toMatch(/zod \S+ \(MIT\)/);
    const full = await cli(["about", "--licenses"]);
    expect(full.out).toContain("Permission is hereby granted");
    expect(full.out).toContain("---- yaml");
  });

  test("needs a sign-in", async () => {
    await expect(cli(["project", "ls", "--server", url])).rejects.toThrow(CliError);
  });

  test("login stores a token readable only by the user, then lists projects", async () => {
    const r = await cli(["login", "--server", url, "--user", "admin"], {
      AGENTBOX_PASSWORD: "correct-horse-battery",
    });
    expect(r.code).toBe(0);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);

    expect((await cli(["project", "ls"])).out).toContain("No projects yet");

    await fetch(`${url}/api/v1/projects`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${(await Bun.file(configPath).json()).token}`,
      },
      body: JSON.stringify({
        name: "Demo",
        repos: [{ url: "https://github.com/your-org/demo.git", toolchains: ["node@22"] }],
      }),
    });
    const ls = await cli(["project", "ls"]);
    expect(ls.out).toMatch(/ID\s+NAME\s+STATUS\s+REPOS\ndemo\s+Demo\s+stopped\s+demo/);
    expect((await cli(["project", "show", "demo"])).out).toContain("Node 22");
    expect(JSON.parse((await cli(["project", "show", "demo", "--json"])).out).id).toBe("demo");
    expect((await cli(["project", "export", "demo"])).out).toContain("version: 1");

    expect((await cli(["project", "start", "demo"])).out).toBe("demo: running");
    const status = await cli(["project", "status", "demo"]);
    expect(status.out).toMatch(/CONTAINER\s+STATUS\s+CPU\s+MEMORY\nagentbox-demo\s+running/);
    expect((await cli(["project", "stop", "demo"])).out).toBe("demo: stopped");

    // Sessions and questions
    const s = services.sessions.create(
      "demo",
      { agent: "claude", cwd: "/src", name: "demo" },
      null,
    );
    expect((await cli(["session", "ls"])).out).toMatch(
      /[a-z0-9]+\s+demo\s+demo\s+claude\s+stopped/,
    );
    services.questions.ask("demo", {
      session: s.id,
      kind: "ask",
      blocking: false,
      text: "Which database?",
      options: [
        { id: "1", label: "Postgres", kind: null },
        { id: "2", label: "SQLite", kind: null },
      ],
      allowText: true,
    });
    const qs = await cli(["question", "ls"]);
    expect(qs.out).toContain("demo/demo: Which database?");
    expect(qs.out).toContain("2) SQLite");
    const id = qs.out.match(/#(\d+)/)?.[1] as string;
    expect((await cli(["question", "answer", id, "sqlite"])).out).toBe(`#${id} answered`);
    expect(services.questions.get(Number(id)).answer).toEqual({ option: "2", text: null });
    expect(services.questions.get(Number(id)).answeredBy).toMatchObject({
      name: "admin",
      via: "cli",
    });
    expect((await cli(["question", "ls"])).out).toBe("No open questions.");

    expect((await cli(["logout"])).code).toBe(0);
    await expect(cli(["project", "ls", "--server", url])).rejects.toThrow("Not signed in");
  });

  test("scripting: tokens, tasks with a token, ports, audit", async () => {
    await cli(["login", "--server", url, "--user", "admin"], {
      AGENTBOX_PASSWORD: "correct-horse-battery",
    });
    const secret = (
      await cli([
        "token",
        "new",
        "ci",
        "--rights",
        "read,tasks",
        "--projects",
        "demo",
        "--days",
        "30",
      ])
    ).out.trim();
    expect(secret).toStartWith("abx_");
    expect((await cli(["token", "ls"])).out).toMatch(/\d+\s+ci\s+read,tasks\s+none\s+demo\s+never/);

    // a script with the token: it may create a task, not change the project
    const withToken = { AGENTBOX_TOKEN: secret };
    const created = await cli(["task", "new", "demo", "Look", "around", "--json"], withToken);
    const t = JSON.parse(created.out) as { id: string; createdBy: { name: string } };
    expect(t.createdBy.name).toBe("ci");
    expect((await cli(["task", "ls", "--project", "demo"], withToken)).out).toContain(t.id);
    expect((await cli(["task", "show", t.id], withToken)).out).toContain(`branch task/${t.id}`);
    expect((await cli(["task", "cancel", t.id], withToken)).out).toBe(`${t.id} cancelled`);
    await expect(cli(["token", "ls"], withToken)).rejects.toThrow("signed-in user");

    expect((await cli(["ports", "demo"])).out).toContain("The box is not running.");
    const audit = await cli(["audit", "--who", "ci"]);
    expect(audit.out).toMatch(/ci\s+cli\s+task\.create\s+demo|ci\s+api\s+task\.create\s+demo/);
    expect((await cli(["token", "revoke", "ci"])).out).toBe("ci revoked");
    await expect(cli(["task", "ls"], withToken)).rejects.toThrow();
  });

  test("wrong password and unknown commands", async () => {
    await expect(
      cli(["login", "--server", url, "--user", "admin"], { AGENTBOX_PASSWORD: "nope" }),
    ).rejects.toThrow("Wrong user name or password");
    await expect(cli(["frobnicate"])).rejects.toThrow("Unknown command");
    expect((await cli(["--help"])).code).toBe(0);
  });
});
