import { describe, expect, test } from "bun:test";
import { login, makeApp } from "./helpers.ts";

interface Peer {
  id: string;
  alias: string;
  tags: string[];
  password?: string;
}

/** A RustDesk API server: per user a personal book (or only the old API), a shared book. */
function fakeApi(opts: { legacyOnly?: boolean } = {}) {
  const books = new Map<string, Peer[]>([
    ["1-1-0", [{ id: "999", alias: "my laptop", tags: [] }]],
    ["2-1-0", []],
    ["5-0-7", []],
  ]);
  const users: Record<string, { pw: string; personal: string }> = {
    agentbox: { pw: "pw-1", personal: "1-1-0" },
    other: { pw: "pw-2", personal: "2-1-0" },
  };
  let legacy = {
    tags: [] as string[],
    peers: [{ id: "999", alias: "my laptop", tags: [] }] as Peer[],
  };
  const tokens = new Map<string, string>();
  const calls: string[] = [];
  const handler = async (url: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push(`${method} ${u.pathname}`);
    if (u.pathname === "/api/login") {
      const user = users[body.username];
      if (!user || user.pw !== body.password)
        return Response.json({ error: "wrong" }, { status: 401 });
      const t = `tok-${body.username}`;
      tokens.set(t, body.username);
      return Response.json({
        type: "access_token",
        access_token: t,
        user: { name: body.username },
      });
    }
    const who = tokens.get(
      ((init?.headers ?? {}) as Record<string, string>).authorization?.slice(7) ?? "",
    );
    if (!who) return Response.json({ error: "unauthorized" }, { status: 401 });
    const guid = u.pathname.split("/").pop() ?? "";
    if (opts.legacyOnly) {
      if (u.pathname === "/api/ab/personal") return new Response("404", { status: 404 });
      if (u.pathname === "/api/ab" && method === "GET")
        return Response.json({ data: JSON.stringify(legacy) });
      if (u.pathname === "/api/ab" && method === "POST") {
        legacy = JSON.parse(body.data);
        return Response.json(null);
      }
    }
    if (u.pathname === "/api/ab/personal") {
      return Response.json({ guid: users[who]?.personal, name: "My address book", rule: 3 });
    }
    if (u.pathname === "/api/ab/shared/profiles") {
      return Response.json({
        total: 1,
        data: [{ guid: "5-0-7", name: "agentbox", owner: "admin", rule: 2 }],
      });
    }
    if (u.pathname === "/api/ab/peers") {
      return Response.json({ total: 0, data: books.get(u.searchParams.get("ab") ?? "") ?? [] });
    }
    if (u.pathname.startsWith("/api/ab/tag/add/")) return Response.json("");
    const list = books.get(guid);
    if (!list) return Response.json({ error: "no such book" }, { status: 404 });
    if (u.pathname.startsWith("/api/ab/peer/add/")) {
      list.push({ id: body.id, alias: body.alias, tags: body.tags, password: body.password });
      return Response.json("");
    }
    if (u.pathname.startsWith("/api/ab/peer/update/")) {
      const p = list.find((x) => x.id === body.id);
      if (p) Object.assign(p, { alias: body.alias, tags: body.tags, password: body.password });
      return Response.json("");
    }
    if (method === "DELETE" && u.pathname.startsWith("/api/ab/peer/")) {
      books.set(
        guid,
        list.filter((p) => !body.includes(p.id)),
      );
      return Response.json("");
    }
    return Response.json({ error: "not found" }, { status: 404 });
  };
  return { books, handler, calls, legacy: () => legacy };
}

async function setup(api: ReturnType<typeof fakeApi>, mode: "own" | "lan" = "own") {
  const { app } = await makeApp();
  const s = await login(app);
  app.services.rustdeskAb.fetch = api.handler;
  await s.call("PUT", "/api/v1/settings/rustdesk", {
    mode,
    idServer: mode === "own" ? "rustdesk.example.com" : "",
    relayServer: "",
    key: "",
    apiServer: "https://rustdesk.example.com",
    direct: false,
    password: "box",
  });
  for (const name of ["Mosaicast", "Jourfold"]) {
    await s.call("POST", "/api/v1/projects", { name, repos: [] });
    await s.call("PATCH", `/api/v1/projects/${name.toLowerCase()}`, {
      desktop: { enabled: true, rustdesk: true, resolution: "1600x900" },
    });
  }
  return { app, s };
}

const book = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  target: "personal",
  sharedName: "agentbox",
  accounts: [{ username: "agentbox", password: "pw-1" }],
  alias: "{name}",
  tags: ["agentbox"],
  password: true,
  lanHost: "",
  ...over,
});

describe("RustDesk address book", () => {
  test("an entry per box in one account's book; other entries stay", async () => {
    const api = fakeApi();
    const { app, s } = await setup(api);
    // the boxes told their IDs
    app.services.links.onRustdeskId("mosaicast", "123456789");
    app.services.links.onRustdeskId("jourfold", "222333444");
    const put = await s.call("PUT", "/api/v1/settings/rustdesk/address-book", book());
    expect(put.status).toBe(200);
    expect(put.data.accounts).toEqual([{ username: "agentbox", passwordSet: true }]);
    expect(JSON.stringify(put.data)).not.toContain("pw-1");
    const synced = (await s.call("POST", "/api/v1/settings/rustdesk/address-book/sync")).data;
    expect(synced.status[0]).toMatchObject({ username: "agentbox", ok: true, entries: 2 });
    const pw = app.services.agents.rustdeskPassword("mosaicast");
    expect(api.books.get("1-1-0")).toEqual([
      { id: "999", alias: "my laptop", tags: [] },
      {
        id: "222333444",
        alias: "Jourfold",
        tags: ["agentbox"],
        password: app.services.agents.rustdeskPassword("jourfold"),
      },
      { id: "123456789", alias: "Mosaicast", tags: ["agentbox"], password: pw },
    ]);

    // a project leaves the book, the alias template changes
    await s.call("PUT", "/api/v1/projects/jourfold/rustdesk/address-book", { off: true });
    await s.call("PUT", "/api/v1/settings/rustdesk/address-book", {
      ...book({ alias: "{name} ({server})", password: false }),
      accounts: [{ username: "agentbox" }],
    });
    await app.services.rustdeskAb.sync();
    const after = api.books.get("1-1-0") ?? [];
    expect(after.map((p) => [p.id, p.alias])).toEqual([
      ["999", "my laptop"],
      ["123456789", "Mosaicast (test-host)"],
    ]);

    // turned off: agentbox's entries go, the user's stay
    await s.call("PUT", "/api/v1/settings/rustdesk/address-book", {
      ...book({ enabled: false }),
      accounts: [{ username: "agentbox" }],
    });
    await app.services.rustdeskAb.sync();
    expect(api.books.get("1-1-0")).toEqual([{ id: "999", alias: "my laptop", tags: [] }]);
  });

  test("a shared book, several accounts, LAN entries, the old API", async () => {
    const api = fakeApi();
    const { app, s } = await setup(api, "lan");
    await s.call(
      "PUT",
      "/api/v1/settings/rustdesk/address-book",
      book({
        target: "shared",
        lanHost: "nas.tailnet.example",
      }),
    );
    await app.services.rustdeskAb.sync();
    expect((api.books.get("5-0-7") ?? []).map((p) => [p.id, p.alias])).toEqual([
      ["nas.tailnet.example:21200", "Jourfold"],
      ["nas.tailnet.example:21201", "Mosaicast"],
    ]);

    // personal books of two accounts
    const both = await s.call(
      "PUT",
      "/api/v1/settings/rustdesk/address-book",
      book({
        accounts: [
          { username: "agentbox", password: "pw-1" },
          { username: "other", password: "pw-2" },
        ],
      }),
    );
    expect(both.status).toBe(200);
    await app.services.rustdeskAb.sync();
    expect(api.books.get("2-1-0")).toHaveLength(2);
    expect(api.books.get("1-1-0")).toHaveLength(3);
    // a wrong password shows in the status, the other account still syncs
    const status = (await s.call("GET", "/api/v1/settings/rustdesk/address-book")).data.status;
    expect(status.map((x: { ok: boolean }) => x.ok)).toEqual([true, true]);

    // a server with only the old API: the whole book is read and written back
    const old = fakeApi({ legacyOnly: true });
    const second = await setup(old, "lan");
    await second.s.call("PUT", "/api/v1/settings/rustdesk/address-book", book());
    await second.app.services.rustdeskAb.sync();
    expect(old.legacy().peers.map((p) => p.id)).toEqual([
      "999",
      "test-host:21200",
      "test-host:21201",
    ]);
    expect(old.legacy().tags).toEqual(["agentbox"]);
  });

  test("accounts and passwords: needed, never shown, only for users", async () => {
    const api = fakeApi();
    const { app, s } = await setup(api);
    const missing = await s.call("PUT", "/api/v1/settings/rustdesk/address-book", {
      ...book(),
      accounts: [{ username: "agentbox" }],
    });
    expect(missing.status).toBe(400);
    const wrong = await s.call(
      "PUT",
      "/api/v1/settings/rustdesk/address-book",
      book({
        accounts: [{ username: "agentbox", password: "nope" }],
      }),
    );
    expect(wrong.status).toBe(200);
    await app.services.rustdeskAb.sync();
    const st = (await s.call("GET", "/api/v1/settings/rustdesk/address-book")).data.status[0];
    expect(st).toMatchObject({ ok: false, error: "signing in as agentbox: wrong" });
    const t = await s.call("POST", "/api/v1/tokens", {
      name: "ci",
      rights: ["manage"],
      answers: "none",
      projects: null,
      expiresInDays: null,
    });
    const r = await app.request("/api/v1/settings/rustdesk/address-book", {
      headers: { authorization: `Bearer ${t.data.secret}` },
    });
    expect(r.status).toBe(403);
  });
});
