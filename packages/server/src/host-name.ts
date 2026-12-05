import { hostname } from "node:os";
import type { DockerApi } from "@agentbox/runner";

/**
 * The name shown for this machine and used to reach its boxes: AGENTBOX_HOST_NAME, else, inside a
 * container, the Docker host's name (a container's own hostname is its ID), else the hostname.
 */
export async function hostName(
  docker: DockerApi | null,
  inContainer: boolean,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  if (env.AGENTBOX_HOST_NAME) return env.AGENTBOX_HOST_NAME;
  if (inContainer && docker) {
    try {
      const { name } = await docker.facts();
      if (name) return name;
    } catch {
      // Docker isn't reachable (yet): fall back to the container's hostname
    }
  }
  return hostname();
}
