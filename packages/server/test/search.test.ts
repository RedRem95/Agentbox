import { describe, expect, test } from "bun:test";
import { MATCH_END, MATCH_START } from "@agentbox/shared";
import { login, makeApp } from "./helpers.ts";

describe("search", () => {
  test("projects, sessions, tasks and chat messages, only what the caller sees", async () => {
    const { app } = await makeApp();
    const s = await login(app);
    for (const name of ["Shop", "Weather"]) {
      await s.call("POST", "/api/v1/projects", { name, description: `The ${name} app` });
    }
    const sessions = app.services.sessions;
    const shop = (
      await s.call("POST", "/api/v1/projects/shop/sessions", {
        agent: "claude",
        cwd: "/src",
        name: "checkout",
      })
    ).data.id as string;
    const weather = (
      await s.call("POST", "/api/v1/projects/weather/sessions", {
        agent: "claude",
        cwd: "/src",
        name: "wind",
      })
    ).data.id as string;
    sessions.add(shop, "user", { text: "Why is the Grünkohl price rounded twice?" });
    sessions.chunk(shop, "agent", "The price is rounded in ");
    sessions.chunk(shop, "agent", "PriceFormatter and again in the cart.");
    sessions.add(weather, "agent", { text: "Wind speed is shown in km/h now." });
    sessions.add(weather, "tool", { title: "rounded tool output", toolCallId: "x" });

    const find = async (q: string, extra = "") =>
      (await s.call("GET", `/api/v1/search?q=${encodeURIComponent(q)}${extra}`)).data.results as {
        kind: string;
        project: string;
        title: string;
        snippet: string | null;
        session: string | null;
      }[];

    // streamed agent text is indexed as one message; tool events are not
    const rounded = await find("rounded");
    expect(rounded.map((r) => [r.kind, r.project])).toEqual([
      ["message", "shop"],
      ["message", "shop"],
    ]);
    expect(rounded[1]?.snippet).toContain(`${MATCH_START}rounded${MATCH_END}`);
    expect((await find("PriceFormatter cart"))[0]).toMatchObject({
      kind: "message",
      session: shop,
      title: "checkout",
    });
    // umlauts and parts of words
    expect((await find("rünk")).length).toBe(1);
    // names and titles
    expect((await find("weath")).map((r) => r.kind)).toEqual(["project"]);
    expect((await find("wind")).map((r) => r.kind)).toEqual(["session", "message"]);
    expect((await find("wind", "&kinds=session")).map((r) => r.kind)).toEqual(["session"]);
    // operators in the input mean nothing
    expect(await find('"NEAR( OR *')).toEqual([]);

    // a token limited to one project finds only that one
    const token = await s.call("POST", "/api/v1/tokens", {
      name: "ha",
      rights: ["read"],
      answers: "none",
      projects: ["weather"],
      expiresInDays: null,
    });
    const limited = await app.request("/api/v1/search?q=rounded", {
      headers: { authorization: `Bearer ${token.data.secret}` },
    });
    expect(((await limited.json()) as { results: unknown[] }).results).toEqual([]);

    // removing a session removes its messages from the index
    await s.call("DELETE", `/api/v1/sessions/${shop}`);
    expect(await find("PriceFormatter")).toEqual([]);
  });
});
