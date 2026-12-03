import type { BoxStatus, Project } from "@agentbox/shared";

export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

/** Talks to the server's REST API; the CLI never works around it. */
export class Client {
  constructor(
    readonly server: string,
    private token?: string,
  ) {}

  private async call(method: string, path: string, body?: unknown): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(`${this.server}${path}`, {
        method,
        headers: {
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      throw new CliError(`Can't reach ${this.server}: ${(e as Error).message}`);
    }
    if (res.status === 401 && !path.startsWith("/api/v1/auth/login")) {
      throw new CliError("Not signed in. Run: agentbox login", 3);
    }
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      throw new CliError(data?.error?.message ?? `${method} ${path} failed (${res.status})`);
    }
    return res;
  }

  async login(username: string, password: string, label: string): Promise<string> {
    const res = await this.call("POST", "/api/v1/auth/login", {
      username,
      password,
      client: "cli",
      label,
    });
    const data = (await res.json()) as { token?: string };
    if (!data.token) throw new CliError("The server did not return a token");
    return data.token;
  }

  async logout(): Promise<void> {
    await this.call("POST", "/api/v1/auth/logout");
  }

  async projects(): Promise<Project[]> {
    return (await this.call("GET", "/api/v1/projects")).json() as Promise<Project[]>;
  }

  async project(id: string): Promise<Project> {
    return (
      await this.call("GET", `/api/v1/projects/${encodeURIComponent(id)}`)
    ).json() as Promise<Project>;
  }

  async box(id: string, action?: "start" | "stop" | "recreate"): Promise<BoxStatus> {
    const path = `/api/v1/projects/${encodeURIComponent(id)}/box`;
    return (
      await this.call(action ? "POST" : "GET", action ? `${path}/${action}` : path)
    ).json() as Promise<BoxStatus>;
  }

  async get<T>(path: string): Promise<T> {
    return (await this.call("GET", path)).json() as Promise<T>;
  }

  async post<T>(path: string, body?: unknown): Promise<T> {
    return (await this.call("POST", path, body)).json() as Promise<T>;
  }

  async put<T>(path: string, body?: unknown): Promise<T> {
    return (await this.call("PUT", path, body)).json() as Promise<T>;
  }

  async del<T>(path: string): Promise<T | null> {
    const res = await this.call("DELETE", path);
    return res.status === 204 ? null : ((await res.json()) as T);
  }

  async bytes(path: string): Promise<Uint8Array> {
    return new Uint8Array(await (await this.call("GET", path)).arrayBuffer());
  }

  async exportProject(id: string): Promise<string> {
    return (await this.call("GET", `/api/v1/projects/${encodeURIComponent(id)}/export`)).text();
  }
}
