import {
  forgeInputSchema,
  forgePatchSchema,
  forgeSchema,
  githubRepoOf,
  githubRepoSchema,
  githubStatusSchema,
  githubUserSchema,
  gitIdentitySchema,
  projectGitInfoSchema,
  projectGitSchema,
  repoHostPath,
} from "@agentbox/shared";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { HttpError } from "./errors.ts";
import type { Forges } from "./forges.ts";
import type { GitHub } from "./github.ts";
import { body, type Env, errors, idParam, json } from "./http.ts";
import type { Identity } from "./identity.ts";
import type { Projects } from "./projects.ts";
import { siteOf } from "./routes-access.ts";

export function gitRoutes(
  app: OpenAPIHono<Env>,
  s: { github: GitHub; forges: Forges; identity: Identity; projects: Projects },
) {
  const { github, forges, identity, projects } = s;

  // ---- other forges (Gitea, Forgejo, GitLab)
  const forgeParam = z.object({
    fid: z
      .string()
      .regex(/^f[0-9a-f]{8}$/)
      .openapi({ param: { name: "fid", in: "path" } }),
  });
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/forges",
      tags: ["Git"],
      summary: "Other forges agentbox has a token for (Gitea, Forgejo, GitLab)",
      responses: { 200: json(z.array(forgeSchema), "Forges"), ...errors },
    }),
    (c) => c.json(forges.list(), 200),
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/forges",
      tags: ["Git"],
      summary: "Add a forge: its address and an access token (checked right away)",
      request: body(forgeInputSchema),
      responses: { 201: json(forgeSchema, "Forge"), ...errors },
    }),
    async (c) => c.json(await forges.add(c.req.valid("json"), c.get("actor")), 201),
  );
  app.openapi(
    createRoute({
      method: "patch",
      path: "/api/v1/forges/{fid}",
      tags: ["Git"],
      summary: "Replace a forge's token",
      request: { params: forgeParam, ...body(forgePatchSchema) },
      responses: { 200: json(forgeSchema, "Forge"), ...errors },
    }),
    async (c) =>
      c.json(
        await forges.setToken(c.req.valid("param").fid, c.req.valid("json").token, c.get("actor")),
        200,
      ),
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/forges/{fid}/check",
      tags: ["Git"],
      summary: "Try a forge's token again",
      request: { params: forgeParam },
      responses: { 200: json(forgeSchema, "Forge"), ...errors },
    }),
    async (c) => c.json(await forges.check(c.req.valid("param").fid), 200),
  );
  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/forges/{fid}",
      tags: ["Git"],
      summary: "Remove a forge and its token",
      request: { params: forgeParam },
      responses: { 200: json(z.object({ ok: z.boolean() }), "Removed"), ...errors },
    }),
    (c) => {
      forges.remove(c.req.valid("param").fid, c.get("actor"));
      return c.json({ ok: true }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/github",
      tags: ["Git"],
      summary: "The GitHub App or token agentbox uses, and the app's installations",
      responses: { 200: json(githubStatusSchema, "GitHub"), ...errors },
    }),
    async (c) => c.json(await github.status(), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/github/app/manifest",
      tags: ["Git"],
      summary:
        "Start creating the GitHub App: returns the URL and manifest the browser posts to GitHub",
      request: {
        ...body(
          z.object({
            org: z
              .string()
              .regex(/^[A-Za-z0-9-]{1,39}$/)
              .nullable(),
            host: z
              .string()
              .regex(/^[a-z0-9.-]+$/)
              .default("github.com"),
          }),
        ),
      },
      responses: {
        200: json(
          z.object({ url: z.string(), manifest: z.record(z.string(), z.unknown()) }),
          "Manifest",
        ),
        ...errors,
      },
    }),
    (c) => {
      const { org, host } = c.req.valid("json");
      return c.json(github.manifest(siteOf(c).origin, org, host), 200);
    },
  );

  // GitHub sends the browser here after the app was created (a plain redirect, signed in).
  app.get("/api/v1/github/app/callback", async (c) => {
    const code = c.req.query("code");
    const state = c.req.query("state");
    if (!code || !state) {
      throw new HttpError(400, "bad_request", "GitHub's answer is incomplete");
    }
    try {
      await github.finishManifest(code, state, c.get("actor"));
      return c.redirect("/settings?tab=git&github=created");
    } catch (e) {
      return c.redirect(`/settings?tab=git&github=${encodeURIComponent((e as Error).message)}`);
    }
  });

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/github/app",
      tags: ["Git"],
      summary: "Forget the GitHub App (delete it on GitHub as well)",
      responses: { 204: { description: "Removed" }, ...errors },
    }),
    (c) => {
      github.removeApp(c.get("actor"));
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/github/token",
      tags: ["Git"],
      summary:
        "A personal access token instead of (or besides) the app; it acts as you in every box. null removes it.",
      request: body(
        z.object({
          value: z.string().trim().min(10).max(500).nullable(),
          host: z
            .string()
            .regex(/^[a-z0-9.-]+$/)
            .default("github.com"),
        }),
      ),
      responses: { 200: json(githubStatusSchema, "GitHub"), ...errors },
    }),
    async (c) => {
      const { value, host } = c.req.valid("json");
      await github.setToken(value, host, c.get("actor"));
      return c.json(await github.status(), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/github/repos",
      tags: ["Git"],
      summary: "Repositories the app or token can see, for a new project",
      request: { query: z.object({ q: z.string().max(100).default("") }) },
      responses: { 200: json(z.array(githubRepoSchema), "Repositories"), ...errors },
    }),
    async (c) => c.json(await github.repos(c.req.valid("query").q), 200),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/github/users",
      tags: ["Git"],
      summary: "GitHub users for co-authors, with their noreply address",
      request: { query: z.object({ q: z.string().trim().min(1).max(100) }) },
      responses: { 200: json(z.array(githubUserSchema), "Users"), ...errors },
    }),
    async (c) => c.json(await github.users(c.req.valid("query").q), 200),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/settings/git",
      tags: ["Git"],
      summary: "Who commits in the boxes and the default co-authors",
      responses: { 200: json(gitIdentitySchema, "Identity"), ...errors },
    }),
    (c) => c.json(identity.defaults(), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/settings/git",
      tags: ["Git"],
      summary: "Change who commits and the default co-authors",
      request: body(gitIdentitySchema),
      responses: { 200: json(gitIdentitySchema, "Identity"), ...errors },
    }),
    (c) => c.json(identity.setDefaults(c.req.valid("json"), c.get("actor")), 200),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/projects/{id}/git",
      tags: ["Git"],
      summary: "The project's committer and co-authors, and what its box ends up with",
      request: { params: idParam },
      responses: { 200: json(projectGitInfoSchema, "Git"), ...errors },
    }),
    (c) => c.json(identity.project(c.req.valid("param").id), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/projects/{id}/git",
      tags: ["Git"],
      summary: "Change the project's committer and co-authors (inherit, replace or add)",
      request: { params: idParam, ...body(projectGitSchema) },
      responses: { 200: json(projectGitInfoSchema, "Git"), ...errors },
    }),
    (c) =>
      c.json(
        identity.setProject(c.req.valid("param").id, c.req.valid("json"), c.get("actor")),
        200,
      ),
  );

  // ---- from the box: git's credential helper (agentboxd git-credential)
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/box/git/credential",
      tags: ["Box"],
      summary:
        "git credentials for one of this project's repositories on GitHub (a short-lived token) or on another forge agentbox has a token for (only its own repositories)",
      request: {
        query: z.object({
          host: z.string().max(200),
          path: z.string().max(400).default(""),
        }),
      },
      responses: {
        200: json(
          z.object({
            username: z.string(),
            password: z.string(),
            expiresAt: z.string().nullable(),
          }),
          "Credential",
        ),
        ...errors,
      },
    }),
    async (c) => {
      const project = projects.get(c.get("boxProject") as string);
      const { host, path } = c.req.valid("query");
      const forge = host !== github.host() ? forges.forHost(host) : null;
      if (forge) {
        // only repositories of this project on that forge
        const own = project.repos
          .map((r) => repoHostPath(r.url))
          .filter((r) => r !== null && r.host === forge.host);
        const asked = path.replace(/\.git$/, "").toLowerCase();
        if (!own.length) throw new HttpError(404, "not_found", "No repositories on this host");
        if (asked && !own.some((r) => r?.path.toLowerCase() === asked)) {
          throw new HttpError(403, "forbidden", `${path} is not a repository of this project`);
        }
        return c.json({ ...forges.credential(forge), expiresAt: null }, 200);
      }
      if (host !== github.host()) throw new HttpError(404, "not_found", "No access for this host");
      const own = project.repos
        .map((r) => githubRepoOf(r.url, host))
        .filter((r): r is { owner: string; repo: string } => r !== null);
      // git asks with the repository's path (credential.useHttpPath); gh-like callers without it
      // get the token of the project's first owner.
      const asked = path ? githubRepoOf(`https://${host}/${path}`, host) : null;
      const owner = asked?.owner ?? own[0]?.owner;
      if (!owner) throw new HttpError(404, "not_found", "This project has no GitHub repositories");
      if (
        asked &&
        !own.some(
          (r) =>
            r.owner.toLowerCase() === asked.owner.toLowerCase() &&
            r.repo.toLowerCase() === asked.repo.toLowerCase(),
        )
      ) {
        throw new HttpError(
          403,
          "forbidden",
          `${asked.owner}/${asked.repo} is not a repository of this project`,
        );
      }
      const repos = own
        .filter((r) => r.owner.toLowerCase() === owner.toLowerCase())
        .map((r) => r.repo);
      const cred = await github.tokenFor(owner, repos);
      if (!cred) throw new HttpError(404, "not_found", "No GitHub access for these repositories");
      return c.json(
        { username: "x-access-token", password: cred.token, expiresAt: cred.expiresAt },
        200,
      );
    },
  );
}
