import { z } from "zod";

/** The parts of agentbox that ship third-party code. */
export const ABOUT_PARTS = ["web UI", "server", "CLI"] as const;
export const aboutPartSchema = z.enum(ABOUT_PARTS);
export type AboutPart = z.infer<typeof aboutPartSchema>;

export const aboutPackageSchema = z.object({
  name: z.string(),
  version: z.string(),
  /** SPDX expression from the package. */
  license: z.string(),
  homepage: z.string().nullable(),
  parts: z.array(aboutPartSchema),
  /** ID of the package's license text (GET /api/v1/about/texts/{id}); null: none in the package. */
  text: z.string().nullable(),
});
export type AboutPackage = z.infer<typeof aboutPackageSchema>;

export const aboutComponentSchema = z.object({
  name: z.string(),
  license: z.string(),
  homepage: z.string(),
  /** Where it is: in an image, or fetched from its maker when needed. */
  where: z.string(),
  /** Part of agentbox's images (true) or downloaded in a box when needed (false). */
  shipped: z.boolean(),
});
export type AboutComponent = z.infer<typeof aboutComponentSchema>;

export const aboutSchema = z
  .object({
    version: z.string(),
    codename: z.string(),
    repository: z.string(),
    license: z.object({ id: z.string(), text: z.string() }),
    packages: z.array(aboutPackageSchema),
    components: z.array(aboutComponentSchema),
  })
  .meta({ id: "About" });
export type About = z.infer<typeof aboutSchema>;

export const REPOSITORY = "https://github.com/RedRem95/Agentbox";

/** What the images contain or boxes fetch besides npm packages (kept by hand). */
export const ABOUT_COMPONENTS: AboutComponent[] = [
  {
    name: "Bun",
    license: "MIT; contains JavaScriptCore (WebKit), LGPL-2.0",
    homepage: "https://bun.sh",
    where: "Runs the server, the runner and agentboxd; the CLI is built with it",
    shipped: true,
  },
  {
    name: "Debian 12",
    license: "Various free licenses, one file per package in /usr/share/doc/<package>/copyright",
    homepage: "https://www.debian.org",
    where: "Base of both images",
    shipped: true,
  },
  {
    name: "Node.js",
    license: "MIT",
    homepage: "https://nodejs.org",
    where: "Box image",
    shipped: true,
  },
  {
    name: "GitHub CLI",
    license: "MIT",
    homepage: "https://cli.github.com",
    where: "Box image",
    shipped: true,
  },
  {
    name: "herdr",
    license: "Apache-2.0",
    homepage: "https://github.com/herdrdev/herdr",
    where: "Box image",
    shipped: true,
  },
  {
    name: "restic",
    license: "BSD-2-Clause",
    homepage: "https://restic.net",
    where: "Its image takes the snapshots",
    shipped: false,
  },
  {
    name: "RustDesk",
    license: "AGPL-3.0",
    homepage: "https://rustdesk.com",
    where: "Installed in a box when its desktop uses RustDesk",
    shipped: false,
  },
  {
    name: "Agents (Claude Code, Codex, Gemini CLI, Antigravity, opencode, Cline, Qwen Code)",
    license: "Each under its maker's terms",
    homepage: "https://github.com/RedRem95/Agentbox/blob/main/docs/CONCEPTS.md",
    where: "Installed in a box when turned on",
    shipped: false,
  },
  {
    name: "Toolchains and helpers",
    license: "Each under its maker's terms",
    homepage: "https://github.com/RedRem95/Agentbox/blob/main/docs/CONCEPTS.md",
    where: "Installed in a box or started next to it as the project needs",
    shipped: false,
  },
];
