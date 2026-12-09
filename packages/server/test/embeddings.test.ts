import { beforeAll, describe, expect, test } from "bun:test";
import { sections } from "../src/embeddings.ts";
import { login, makeApp } from "./helpers.ts";

let ctx: Awaited<ReturnType<typeof setup>>;

/** A stand-in embedding API: one dimension per idea, so "caching" is near "cached". */
function fakeApi() {
  const calls: { url: string; auth: string | null; input: string[] }[] = [];
  let failing = false;
  const vector = (t: string) => {
    const s = t.toLowerCase();
    return [
      (s.match(/cach/g) ?? []).length,
      (s.match(/port|listen/g) ?? []).length,
      (s.match(/build|compil/g) ?? []).length,
      0.1,
    ];
  };
  const fetch = async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { input: string[]; model: string };
    calls.push({
      url,
      auth: new Headers(init?.headers).get("authorization"),
      input: body.input,
    });
    if (failing) return Response.json({ error: { message: "quota exceeded" } }, { status: 429 });
    return Response.json({
      data: body.input.map((t, index) => ({ index, embedding: vector(t) })),
    });
  };
  return {
    fetch,
    calls,
    fail: (v: boolean) => {
      failing = v;
    },
  };
}

async function setup() {
  const { app } = await makeApp();
  const s = await login(app);
  await s.call("POST", "/api/v1/projects", { name: "Demo" });
  const put = (path: string, content: string) =>
    s.call("PUT", `/api/v1/knowledge/vaults/project-demo/note?path=${encodeURIComponent(path)}`, {
      content,
    });
  await put("knowledge/Tiles.md", "# Tiles\n\nTiles are cached by zoom level for a week.\n");
  await put("knowledge/Ports.md", "# Ports\n\nThe dev server listens on 5173.\n");
  await put("knowledge/Build.md", "# Build\n\nCompile with gradle.\n");
  const api = fakeApi();
  app.services.embeddings.fetch = api.fetch as typeof fetch;
  return { app, s, api, put };
}

beforeAll(async () => {
  ctx = await setup();
});

const search = async (q: string) =>
  (await ctx.s.call("GET", `/api/v1/knowledge/search?q=${encodeURIComponent(q)}`)).data as {
    path: string;
    match: string;
    snippet: string;
  }[];

describe("embeddings", () => {
  test("notes are cut into sections with their title", () => {
    expect(sections("T", "one\n\ntwo")).toEqual(["T\n\none\n\ntwo"]);
    const long = sections("T", `${"a".repeat(1000)}\n\n${"b".repeat(1000)}`);
    expect(long).toHaveLength(2);
    expect(long.every((x) => x.startsWith("T\n\n"))).toBe(true);
  });

  test("off by default: full-text search only, no calls", async () => {
    const view = (await ctx.s.call("GET", "/api/v1/settings/embeddings")).data;
    expect(view).toMatchObject({ baseUrl: null, model: null, hasKey: false });
    expect(view.status.sections).toBe(3);
    expect(view.status.embedded).toBe(0);
    expect(await search("caching")).toEqual([]);
    expect((await search("cached")).map((h) => h.match)).toEqual(["text"]);
    expect(ctx.api.calls).toHaveLength(0);
  });

  test("set up: sections are embedded, search finds by meaning and merges with text", async () => {
    const { s, app, api } = ctx;
    const set = await s.call("PUT", "/api/v1/settings/embeddings", {
      baseUrl: "http://embeddings.test/v1/",
      model: "fake-1",
      apiKey: "sk-test-key",
    });
    expect(set.status).toBe(200);
    expect(set.data).toMatchObject({ baseUrl: "http://embeddings.test/v1", hasKey: true });
    expect(JSON.stringify(set.data)).not.toContain("sk-test-key");
    await app.services.embeddings.idle();
    expect(api.calls[0]).toMatchObject({
      url: "http://embeddings.test/v1/embeddings",
      auth: "Bearer sk-test-key",
    });
    const view = (await s.call("GET", "/api/v1/settings/embeddings")).data;
    expect(view.status).toMatchObject({ sections: 3, embedded: 3, error: null });

    // "caching" doesn't occur in any note: found by meaning
    const hits = await search("caching");
    expect(hits[0]).toMatchObject({ path: "knowledge/Tiles.md", match: "meaning" });
    expect(hits[0]?.snippet).toContain("Tiles are cached");
    // a word that is there: both
    expect((await search("cached"))[0]).toMatchObject({
      path: "knowledge/Tiles.md",
      match: "both",
    });

    const t = await s.call("POST", "/api/v1/settings/embeddings/test");
    expect(t.data).toEqual({ ok: true, dimensions: 4, error: null });
  });

  test("a changed note is embedded again, only its changed sections", async () => {
    const { app, api, put } = ctx;
    const before = api.calls.length;
    await put(
      "knowledge/Ports.md",
      "# Ports\n\nThe dev server listens on 5173 and the cache on 6379.\n",
    );
    await app.services.embeddings.idle();
    const sent = api.calls.slice(before).flatMap((c) => c.input);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("6379");
  });

  test("when the API fails, search falls back to text and the error shows", async () => {
    const { s, api } = ctx;
    api.fail(true);
    expect((await search("listens")).map((h) => h.match)).toEqual(["text"]);
    const view = (await s.call("GET", "/api/v1/settings/embeddings")).data;
    expect(view.status.error).toContain("quota exceeded");
    api.fail(false);
  });

  test("switched off: back to full text, the key can be removed", async () => {
    const { s } = ctx;
    const off = await s.call("PUT", "/api/v1/settings/embeddings", {
      baseUrl: null,
      model: null,
      apiKey: null,
    });
    expect(off.data).toMatchObject({ baseUrl: null, hasKey: false });
    expect(await search("caching")).toEqual([]);
  });
});
