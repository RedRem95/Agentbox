#!/usr/bin/env bun
import { CliError } from "./client.ts";
import { run } from "./commands.ts";

async function prompt(question: string, hidden: boolean): Promise<string> {
  process.stdout.write(question);
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    for await (const line of console) return line;
    return "";
  }
  return new Promise((resolve) => {
    let value = "";
    stdin.setRawMode(hidden);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          stdin.off("data", onData);
          stdin.setRawMode(false);
          stdin.pause();
          process.stdout.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u0003") process.exit(130);
        if (ch === "\u007f") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

try {
  process.exitCode = await run(process.argv.slice(2), {
    out: (s) => console.log(s),
    err: (s) => console.error(s),
    prompt,
    env: process.env,
  });
} catch (e) {
  if (e instanceof CliError) {
    console.error(`agentbox: ${e.message}`);
    process.exitCode = e.exitCode;
  } else {
    throw e;
  }
}
