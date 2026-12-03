import { describe, expect, test } from "bun:test";
import { codename } from "@agentbox/shared/codename";
import { VERSION } from "@agentbox/shared/version";
import { login, makeApp } from "./helpers.ts";

describe("about", () => {
  test("version, code name, license and the packages agentbox ships", async () => {
    const { app } = await makeApp();
    const s = await login(app);
    const a = (await s.call("GET", "/api/v1/about")).data;
    expect(a).toMatchObject({ version: VERSION, codename: codename(VERSION) });
    expect(a.license.id).toBe("MIT");
    expect(a.license.text).toContain("Permission is hereby granted");
    const react = a.packages.find((p: { name: string }) => p.name === "react");
    expect(react).toMatchObject({ license: "MIT", parts: ["web UI"] });
    expect(a.packages.some((p: { name: string }) => p.name.startsWith("@agentbox/"))).toBe(false);
    expect(a.packages.some((p: { name: string }) => p.name.startsWith("@types/"))).toBe(false);
    const text = (await s.call("GET", `/api/v1/about/texts/${react.text}`)).data.text;
    expect(text).toContain("MIT License");
    expect((await s.call("GET", "/api/v1/about/texts/000000000000")).status).toBe(404);
    expect(a.components.some((c: { name: string }) => c.name === "Bun")).toBe(true);
  });
});
