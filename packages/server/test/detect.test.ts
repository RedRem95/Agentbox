import { describe, expect, test } from "bun:test";
import { detect } from "../src/quickstart/detect.ts";

const repo = (files: Record<string, string>) => ({
  paths: Object.keys(files),
  read: async (p: string) => files[p] ?? null,
});

describe("detect", () => {
  test(".NET with Android", async () => {
    const d = await detect(
      repo({
        "global.json": '{ "sdk": { "version": "9.0.100" } }',
        "App.sln": "",
        "src/App/App.csproj":
          "<Project><PropertyGroup><TargetFrameworks>net9.0-android;net9.0-ios</TargetFrameworks></PropertyGroup></Project>",
        ".github/workflows/ci.yml": "java-version: '21'",
      }),
    );
    expect(d.toolchains).toEqual(["dotnet@9.0.100", "android-sdk", "jdk@21"]);
    expect(d.setup).toBe("dotnet restore App.sln");
    expect(d.notes).toEqual(["App.csproj: ios can't be built on Linux"]);
  });

  test("Python with uv, versions from CI win when newer", async () => {
    const d = await detect(
      repo({
        "pyproject.toml": 'requires-python = ">=3.11"',
        "uv.lock": "",
        ".github/workflows/test.yml": 'python-version: "3.13"',
      }),
    );
    expect(d.toolchains).toEqual(["python@3.13", "uv"]);
    expect(d.setup).toBe("uv sync");
  });

  test("devcontainer features and skipped folders", async () => {
    const d = await detect(
      repo({
        ".devcontainer/devcontainer.json":
          '{ "features": { "ghcr.io/devcontainers/features/node:1": { "version": "20" }, "ghcr.io/devcontainers/features/rust:1": {} } }',
        "node_modules/x/package.json": "{}",
      }),
    );
    expect(d.toolchains).toEqual(["node@20"]);
  });

  test("nothing to find", async () => {
    expect(await detect(repo({ "README.md": "hi" }))).toEqual({
      toolchains: [],
      setup: null,
      notes: [],
    });
  });
});
