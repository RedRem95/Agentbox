import { describe, expect, test } from "bun:test";
import { parseChangeRequest, repoHostPath } from "@agentbox/shared";
import { login, makeApp } from "./helpers.ts";

describe("other forges", () => {
  test("URLs: repositories and pull or merge requests on any forge", () => {
    expect(repoHostPath("git@git.example.org:garden/firmware.git")).toEqual({
      host: "git.example.org",
      path: "garden/firmware",
    });
    expect(repoHostPath("ssh://git@git.example.org:2222/garden/ha.git")?.path).toBe("garden/ha");
    expect(repoHostPath("https://gitlab.com/a/b/c")?.path).toBe("a/b/c");
    expect(parseChangeRequest("https://git.example.org/garden/firmware/pulls/3")).toMatchObject({
      style: "gitea",
      path: "garden/firmware",
      number: 3,
    });
    expect(parseChangeRequest("https://gitlab.com/a/b/c/-/merge_requests/9")).toMatchObject({
      style: "gitlab",
      path: "a/b/c",
      number: 9,
    });
    expect(parseChangeRequest("http://10.0.0.5:3000/x/y/pulls/1")?.url).toBe(
      "http://10.0.0.5:3000/x/y/pulls/1",
    );
  });

  test("tokens are checked, kept in the vault and handed to boxes for their own repositories", async () => {
    const { app } = await makeApp();
    const s = await login(app);
    const forges = app.services.forges;
    const asked: string[] = [];
    forges.fetch = (async (url: string, init?: RequestInit) => {
      const h = (init?.headers ?? {}) as Record<string, string>;
      asked.push(`${url} ${h.authorization ?? h["private-token"]}`);
      if (h.authorization === "token wrong-token-1") return new Response("no", { status: 401 });
      return Response.json(
        url.endsWith("/api/v4/user") ? { username: "lab-bot" } : { login: "gitea-bot" },
      );
    }) as typeof forges.fetch;

    const bad = await s.call("POST", "/api/v1/forges", {
      kind: "gitea",
      url: "https://git.example.org",
      token: "wrong-token-1",
    });
    expect(bad.status).toBe(400);
    const gitea = await s.call("POST", "/api/v1/forges", {
      kind: "gitea",
      url: "https://git.example.org/",
      token: "gitea-token-1",
    });
    expect(gitea.status).toBe(201);
    expect(gitea.data).toMatchObject({ kind: "gitea", host: "git.example.org", user: "gitea-bot" });
    expect(JSON.stringify(gitea.data)).not.toContain("gitea-token-1");
    const lab = await s.call("POST", "/api/v1/forges", {
      kind: "gitlab",
      url: "https://gitlab.com",
      token: "glpat-token-1",
    });
    expect(lab.data.user).toBe("lab-bot");
    expect(asked).toContain("https://gitlab.com/api/v4/user glpat-token-1");
    expect(
      (
        await s.call("POST", "/api/v1/forges", {
          kind: "gitea",
          url: "https://git.example.org",
          token: "gitea-token-2",
        })
      ).status,
    ).toBe(409);

    // API tokens can't see or change them
    const token = await s.call("POST", "/api/v1/tokens", {
      name: "ci",
      rights: ["manage"],
      answers: "none",
      projects: null,
      expiresInDays: null,
    });
    const asToken = await app.request("/api/v1/forges", {
      headers: { authorization: `Bearer ${token.data.secret}` },
    });
    expect(asToken.status).toBe(403);

    await s.call("POST", "/api/v1/projects", {
      name: "Greenhouse",
      repos: [
        { url: "git@git.example.org:garden/firmware.git" },
        { url: "https://github.com/esphome/esphome.git" },
      ],
    });
    expect(app.services.agents.boxConfig("greenhouse").git.forges).toEqual(["git.example.org"]);
    await s.call("POST", "/api/v1/projects/greenhouse/box/start");
    const box = `greenhouse.${app.services.vault.get("box:greenhouse", "token")}`;
    const cred = (path: string, host = "git.example.org") =>
      app.request(`/api/v1/box/git/credential?host=${host}&path=${path}`, {
        headers: { authorization: `Bearer ${box}` },
      });
    const ok = await cred("garden/firmware");
    expect(await ok.json()).toEqual({
      username: "gitea-bot",
      password: "gitea-token-1",
      expiresAt: null,
    });
    expect((await cred("garden/other")).status).toBe(403);
    expect((await cred("a/b", "gitlab.com")).status).toBe(404);

    expect((await s.call("DELETE", `/api/v1/forges/${gitea.data.id}`)).status).toBe(200);
    expect((await cred("garden/firmware")).status).toBe(404);
    const audit = (await s.call("GET", "/api/v1/audit?action=forge")).data;
    expect(audit.map((e: { action: string }) => e.action)).toEqual([
      "forge.remove",
      "forge.add",
      "forge.add",
    ]);
  });

  test("pull and merge requests: find, open, watch", async () => {
    const { app } = await makeApp();
    const s = await login(app);
    const forges = app.services.forges;
    const calls: string[] = [];
    const replies: Record<string, unknown> = {
      "GET https://git.example.org/api/v1/user": { login: "bot" },
      "GET https://gitlab.com/api/v4/user": { username: "bot" },
      "GET https://git.example.org/api/v1/repos/garden/firmware/pulls?state=all&limit=50": [
        {
          html_url: "https://git.example.org/garden/firmware/pulls/1",
          state: "closed",
          merged: true,
          head: { ref: "old" },
        },
      ],
      "POST https://git.example.org/api/v1/repos/garden/firmware/pulls": {
        html_url: "https://git.example.org/garden/firmware/pulls/2",
      },
      "GET https://git.example.org/api/v1/repos/garden/firmware/pulls/2": {
        state: "closed",
        merged: true,
      },
      "GET https://gitlab.com/api/v4/projects/a%2Fb%2Fc/merge_requests?source_branch=task%2Ft1&state=all&order_by=created_at":
        [{ web_url: "https://gitlab.com/a/b/c/-/merge_requests/9", state: "opened" }],
      "GET https://gitlab.com/api/v4/projects/a%2Fb%2Fc/merge_requests/9": { state: "closed" },
    };
    forges.fetch = (async (url: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${url}`;
      calls.push(`${key} ${init?.body ?? ""}`.trim());
      return key in replies ? Response.json(replies[key]) : new Response("{}", { status: 404 });
    }) as typeof forges.fetch;
    for (const [kind, url] of [
      ["gitea", "https://git.example.org"],
      ["gitlab", "https://gitlab.com"],
    ]) {
      await s.call("POST", "/api/v1/forges", { kind, url, token: "token-123456" });
    }
    const gitea = forges.forHost("git.example.org");
    const lab = forges.forHost("gitlab.com");
    if (!gitea || !lab) throw new Error("forges missing");
    expect(await forges.findChangeRequest(gitea, "garden/firmware", "task/t1")).toBeNull();
    const opened = await forges.openChangeRequest(gitea, "garden/firmware", {
      branch: "task/t1",
      base: "main",
      title: "Fix it",
      body: "Fixed",
    });
    expect(opened.url).toBe("https://git.example.org/garden/firmware/pulls/2");
    expect(calls).toContain(
      'POST https://git.example.org/api/v1/repos/garden/firmware/pulls {"head":"task/t1","base":"main","title":"Fix it","body":"Fixed"}',
    );
    expect(await forges.stateOf(opened.url)).toBe("merged");
    expect(await forges.findChangeRequest(lab, "a/b/c", "task/t1")).toEqual({
      url: "https://gitlab.com/a/b/c/-/merge_requests/9",
      state: "OPEN",
    });
    expect(await forges.stateOf("https://gitlab.com/a/b/c/-/merge_requests/9")).toBe("closed");
    // GitHub's and unknown hosts' pull requests are not the forges' business
    expect(forges.stateOf("https://github.com/a/b/pull/1")).toBeNull();
    expect(forges.stateOf("https://other.example/a/b/pulls/1")).toBeNull();
  });
});
