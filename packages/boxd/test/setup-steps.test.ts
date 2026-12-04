import { describe, expect, test } from "bun:test";
import type { SetupStep } from "@agentbox/shared";
import { runSteps } from "../src/setup-steps.ts";

describe("setup steps", () => {
  test("one after another, each change reported, failures with their last log line", async () => {
    const reports: string[] = [];
    const logged: string[] = [];
    const show = (list: SetupStep[]) => list.map((s) => s.state[0]).join("");
    const result = await runSteps(
      [
        { label: "Install Claude Code", run: async () => true },
        {
          label: "Install Codex",
          run: async (log) => {
            log("installing Codex");
            log("npm install failed (1): E404");
            return false;
          },
        },
        {
          label: "Install agent plugins",
          run: async () => {
            throw new Error("no network");
          },
        },
      ],
      (list) => reports.push(show(list)),
      (m) => logged.push(m),
    );
    // p(ending), r(unning), d(one), f(ailed)
    expect(reports).toEqual(["ppp", "rpp", "dpp", "drp", "dfp", "dfr", "dff"]);
    expect(result).toEqual([
      { label: "Install Claude Code", state: "done", detail: null },
      { label: "Install Codex", state: "failed", detail: "npm install failed (1): E404" },
      {
        label: "Install agent plugins",
        state: "failed",
        detail: "Install agent plugins: no network",
      },
    ]);
    expect(logged).toContain("installing Codex");
  });

  test("nothing to do: an empty list", async () => {
    const reports: SetupStep[][] = [];
    expect(
      await runSteps(
        [],
        (l) => reports.push(l),
        () => {},
      ),
    ).toEqual([]);
    expect(reports).toEqual([[]]);
  });
});
