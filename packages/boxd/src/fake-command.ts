import { fileURLToPath } from "node:url";

/** How to start the fake agent: the compiled binary itself, or main.ts under Bun in development. */
export function fakeAgentCommand(): string[] {
  if (import.meta.url.includes("$bunfs")) return [process.execPath, "fake-agent"];
  const bun = Bun.which("bun") ?? process.execPath;
  return [bun, "run", fileURLToPath(new URL("./main.ts", import.meta.url)), "fake-agent"];
}
