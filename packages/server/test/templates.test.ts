import { describe, expect, test } from "bun:test";
import { parseAgentboxFile } from "@agentbox/shared";
import { login, makeApp } from "./helpers.ts";

describe("project templates", () => {
  test("built-in starters draft a project with defaults for the repositories added", async () => {
    const { app } = await makeApp();
    const s = await login(app);
    const list = (await s.call("GET", "/api/v1/templates")).data as {
      id: string;
      builtin: boolean;
      summary: { toolchains: string[]; helpers: string[] };
    }[];
    expect(list.filter((t) => t.builtin).map((t) => t.id)).toEqual([
      "starter-node-postgres",
      "starter-python-uv",
      "starter-android",
      "starter-desktop-browser",
    ]);
    expect(list[0]?.summary).toMatchObject({ toolchains: ["node@24"], helpers: ["postgres"] });
    for (const t of list) {
      const d = await s.call("POST", "/api/v1/drafts", { template: t.id });
      expect(d.status).toBe(200);
      expect(d.data.project.repos).toEqual([]);
    }
    const d = await s.call("POST", "/api/v1/drafts", { template: "starter-node-postgres" });
    expect(d.data.repoDefaults).toEqual({ toolchains: ["node@24"], setup: "npm ci" });
    expect(d.data.project.name).toBe("");
    expect(d.data.project.helpers.map((h: { name: string }) => h.name)).toEqual(["db"]);
    expect(d.data.notes.join(" ")).not.toContain("Ignored");
    expect((await s.call("POST", "/api/v1/drafts", { template: "nope" })).status).toBe(404);
  });

  test("save a project as a template, export, import, hide built-ins", async () => {
    const { app } = await makeApp();
    const s = await login(app);
    await s.call("POST", "/api/v1/projects", {
      name: "Shop",
      description: "The shop",
      repos: [
        { url: "https://github.com/your-org/web.git", toolchains: ["node@24"], setup: "npm ci" },
        { url: "https://github.com/your-org/api.git", toolchains: ["go@1.27", "node@22"] },
      ],
      instructions: "Be nice.",
    });
    const saved = await s.call("POST", "/api/v1/templates", {
      name: "Shop setup",
      project: "shop",
    });
    expect(saved.status).toBe(201);
    const file = parseAgentboxFile(saved.data.yaml).file;
    expect(file.repos).toBeUndefined();
    expect(file.toolchains).toEqual(["node@24", "go@1.27"]);
    expect(file.setup).toBeUndefined();
    expect(file.instructions).toBe("Be nice.");
    expect(file.project).toEqual({ name: "Shop setup", description: "The shop" });

    const exported = await app.request(`/api/v1/templates/${saved.data.id}/export`, {
      headers: { cookie: `agentbox_session=${s.token}` },
    });
    expect(await exported.text()).toBe(saved.data.yaml);

    const imported = await s.call("POST", "/api/v1/templates", {
      name: "Imported",
      yaml: "version: 1\nrepos:\n  - url: https://github.com/x/y.git\ntoolchains: [rust]\n",
    });
    expect(imported.status).toBe(201);
    expect(imported.data.yaml).not.toContain("github.com/x/y");
    expect(imported.data.summary.toolchains).toEqual(["rust"]);
    expect(
      (await s.call("POST", "/api/v1/templates", { name: "Bad", yaml: "version: 2\n" })).status,
    ).toBe(400);

    const renamed = await s.call("PATCH", `/api/v1/templates/${imported.data.id}`, {
      name: "Rust",
    });
    expect(renamed.data.name).toBe("Rust");
    expect((await s.call("PATCH", "/api/v1/templates/starter-android", { name: "x" })).status).toBe(
      409,
    );
    const hidden = await s.call("PATCH", "/api/v1/templates/starter-android", { hidden: true });
    expect(hidden.data.hidden).toBe(true);
    expect((await s.call("DELETE", "/api/v1/templates/starter-android")).status).toBe(409);
    expect((await s.call("DELETE", `/api/v1/templates/${imported.data.id}`)).status).toBe(200);

    const list = (await s.call("GET", "/api/v1/templates")).data as { id: string }[];
    expect(list[0]?.id).toBe(saved.data.id);
    expect(list.some((t) => t.id === imported.data.id)).toBe(false);
    const audit = (await s.call("GET", "/api/v1/audit?action=template")).data;
    expect(audit.map((e: { action: string }) => e.action)).toEqual([
      "template.delete",
      "template.hide",
      "template.update",
      "template.create",
      "template.create",
    ]);
  });
});
