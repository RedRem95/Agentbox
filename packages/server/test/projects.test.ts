import { describe, expect, test } from "bun:test";
import { readSource } from "../src/projects.ts";
import { login, makeApp } from "./helpers.ts";

describe("projects", () => {
  test("create, read, change, clone, delete – and every step is in the audit log", async () => {
    const { app } = await makeApp();
    const s = await login(app);

    const created = await s.call("POST", "/api/v1/projects", {
      name: "Mosaicast",
      repos: [
        {
          url: "https://github.com/your-org/mosaicast-core.git",
          toolchains: ["python@3.12", "uv"],
        },
        { url: "git@github.com:your-org/mosaicast-web.git", baseBranch: "develop" },
      ],
    });
    expect(created.status).toBe(201);
    expect(created.data).toMatchObject({
      id: "mosaicast",
      status: "stopped",
      source: { kind: "manual" },
      box: { cpus: 4, memoryGb: 8 },
      repos: [
        {
          name: "mosaicast-core",
          baseBranch: "main",
          toolchains: ["python@3.12", "uv"],
          inTasks: true,
        },
        { name: "mosaicast-web", baseBranch: "develop" },
      ],
    });

    // Same name again gets a free ID
    expect((await s.call("POST", "/api/v1/projects", { name: "Mosaicast" })).data.id).toBe(
      "mosaicast-2",
    );
    // IDs that would clash with routes are never handed out
    expect((await s.call("POST", "/api/v1/projects", { name: "new" })).data.id).toBe("new-2");

    const patched = await s.call("PATCH", "/api/v1/projects/mosaicast", {
      description: "Tiles",
      box: { cpus: 6, memoryGb: 12 },
    });
    expect(patched.data).toMatchObject({ description: "Tiles", box: { cpus: 6, memoryGb: 12 } });
    // VS Code: off by default, on with a patch (only the fields given), kept by a clone
    expect(created.data.vscode).toEqual({ browser: false, engine: "openvscode", remote: false });
    const vscode = await s.call("PATCH", "/api/v1/projects/mosaicast", {
      vscode: { remote: true },
    });
    expect(vscode.data.vscode).toEqual({ browser: false, engine: "openvscode", remote: true });
    const web = await s.call("PATCH", "/api/v1/projects/mosaicast", {
      vscode: { browser: true },
    });
    expect(web.data.vscode).toEqual({ browser: true, engine: "openvscode", remote: true });

    const clone = await s.call("POST", "/api/v1/projects/mosaicast/clone", { name: "Mosaicast B" });
    expect(clone.status).toBe(201);
    expect(clone.data.id).toBe("mosaicast-b");
    expect(clone.data.vscode).toEqual({ browser: true, engine: "openvscode", remote: true });
    expect(clone.data.repos.map((r: { name: string }) => r.name)).toEqual([
      "mosaicast-core",
      "mosaicast-web",
    ]);

    expect((await s.call("DELETE", "/api/v1/projects/mosaicast-b")).status).toBe(204);
    expect((await s.call("GET", "/api/v1/projects/mosaicast-b")).status).toBe(404);

    const audit = await s.call("GET", "/api/v1/audit?limit=10");
    expect(audit.data.map((e: { action: string }) => e.action)).toEqual([
      "project.delete",
      "project.clone",
      "project.create",
      "project.update",
      "project.update",
      "project.update",
      "project.create",
      "project.create",
      "project.create",
    ]);
    expect(audit.data[0].actor).toEqual({ kind: "user", name: "admin", via: "cli" });
  });

  test("validates input", async () => {
    const { app } = await makeApp();
    const s = await login(app);
    const bad = await s.call("POST", "/api/v1/projects", {
      name: "x",
      repos: [{ url: "file:///etc" }],
    });
    expect(bad.status).toBe(400);
    expect(bad.data.error.message).toContain("repos.0.url");

    const twice = await s.call("POST", "/api/v1/projects", {
      name: "x",
      repos: [{ url: "https://github.com/a/b.git" }, { url: "git@github.com:a/b" }],
    });
    expect(twice.status).toBe(400);
    expect((await s.call("POST", "/api/v1/projects", { name: "y", id: "Bad ID" })).status).toBe(
      400,
    );
  });

  test("repositories can be added, changed and removed", async () => {
    const { app } = await makeApp();
    const s = await login(app);
    await s.call("POST", "/api/v1/projects", { name: "p" });
    const added = await s.call("POST", "/api/v1/projects/p/repos", {
      url: "https://github.com/your-org/app.git",
    });
    expect(added.status).toBe(201);
    const repo = added.data.project.repos[0];
    expect(repo.name).toBe("app");

    const dup = await s.call("POST", "/api/v1/projects/p/repos", {
      url: "git@github.com:your-org/app.git",
    });
    expect(dup.status).toBe(409);

    const changed = await s.call("PATCH", `/api/v1/projects/p/repos/${repo.id}`, {
      baseBranch: "develop",
      inTasks: false,
      setup: "",
    });
    expect(changed.data.repos[0]).toMatchObject({
      baseBranch: "develop",
      inTasks: false,
      setup: null,
    });

    const removed = await s.call("DELETE", `/api/v1/projects/p/repos/${repo.id}`);
    expect(removed.data.repos).toEqual([]);
  });

  test("export and import round-trip", async () => {
    const { app } = await makeApp();
    const s = await login(app);
    await s.call("POST", "/api/v1/projects", {
      name: "travelrepo",
      description: "Travel app",
      box: { cpus: 2, memoryGb: 6 },
      vscode: { remote: true },
      repos: [
        {
          url: "https://github.com/your-org/travel-app.git",
          toolchains: ["dotnet@9.0.100", "android-sdk"],
          setup: "dotnet restore",
          inTasks: false,
        },
      ],
    });
    const exported = await s.call("GET", "/api/v1/projects/travelrepo/export");
    expect(exported.status).toBe(200);
    expect(exported.headers.get("content-type")).toContain("yaml");
    expect(exported.data).toContain("version: 1");
    expect(exported.data).toContain("memory: 6g");
    expect(exported.data).toContain("remote: true");

    const draft = await s.call("POST", "/api/v1/drafts", { yaml: exported.data });
    expect(draft.status).toBe(200);
    expect(draft.data.origin).toBe("yaml");
    expect(draft.data.decisions).toEqual([]);
    expect(draft.data.project).toMatchObject({
      id: "travelrepo-2",
      name: "travelrepo",
      vscode: { remote: true },
      description: "Travel app",
      box: { cpus: 2, memoryGb: 6 },
      repos: [
        {
          url: "https://github.com/your-org/travel-app.git",
          name: "travel-app",
          baseBranch: "main",
          toolchains: ["dotnet@9.0.100", "android-sdk"],
          setup: "dotnet restore",
          inTasks: false,
        },
      ],
    });
    expect(draft.data.source).toMatchObject({ kind: "yaml", file: exported.data });
    const created = await s.call("POST", "/api/v1/projects", {
      ...draft.data.project,
      source: draft.data.source,
    });
    expect(created.status).toBe(201);
    expect(created.data.source).toMatchObject({ kind: "yaml", file: exported.data });
    const audit = await s.call("GET", "/api/v1/audit?limit=1");
    expect(audit.data[0].detail).toMatchObject({ origin: "yaml" });
  });

  test("projects stored before sources had a kind still read", () => {
    expect(readSource(null)).toEqual({ kind: "manual" });
    const old = {
      repo: "https://x.example/a.git",
      commit: "abc",
      file: null,
      readAt: "2026-01-01",
    };
    expect(readSource(old)).toEqual({ kind: "repo", ...old });
    expect(readSource({ kind: "yaml", file: "version: 1\n", readAt: "2026-01-01" }).kind).toBe(
      "yaml",
    );
  });

  test("broken YAML gives a readable error", async () => {
    const { app } = await makeApp();
    const s = await login(app);
    const r = await s.call("POST", "/api/v1/drafts", { yaml: "version: 2\n" });
    expect(r.status).toBe(400);
    expect(r.data.error.message).toContain("version");
    const r2 = await s.call("POST", "/api/v1/drafts", { yaml: "a: [" });
    expect(r2.data.error.message).toContain("Not valid YAML");
  });

  test("serves an OpenAPI document", async () => {
    const { app } = await makeApp();
    const doc = (await (await app.request("/openapi.json")).json()) as {
      paths: Record<string, unknown>;
    };
    expect(Object.keys(doc.paths)).toContain("/api/v1/projects/{id}");
    expect(Object.keys(doc.paths)).toContain("/api/v1/drafts");
  });
});
