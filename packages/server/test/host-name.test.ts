import { describe, expect, test } from "bun:test";
import { hostname } from "node:os";
import { FakeDocker } from "@agentbox/runner";
import { hostName } from "../src/host-name.ts";
import { login, makeApp } from "./helpers.ts";

class UnreachableDocker extends FakeDocker {
  override async facts(): Promise<never> {
    throw new Error("connect ENOENT /var/run/docker.sock");
  }
}

describe("host name", () => {
  test("AGENTBOX_HOST_NAME wins", async () => {
    expect(await hostName(new FakeDocker(), true, { AGENTBOX_HOST_NAME: "nas.lan" })).toBe(
      "nas.lan",
    );
  });

  test("in a container: the Docker host's name, not the container ID", async () => {
    expect(await hostName(new FakeDocker(), true, {})).toBe("docker-host");
  });

  test("outside a container or without Docker: this machine's hostname", async () => {
    expect(await hostName(new FakeDocker(), false, {})).toBe(hostname());
    expect(await hostName(null, true, {})).toBe(hostname());
    expect(await hostName(new UnreachableDocker(), true, {})).toBe(hostname());
  });

  test("the server reports the built-in runner's host name", async () => {
    const { app } = await makeApp();
    const s = await login(app);
    expect((await s.call("GET", "/api/v1/meta")).data.host.name).toBe("test-host");
  });
});
