#!/usr/bin/env bun
/**
 * Regenerates docs/screenshots/ (conventions in docs/screenshots/README.md): builds the web UI,
 * starts a server on a temporary database with demo data, then takes the screenshots with
 * Playwright.
 *
 *   bun run screenshots                 # all, into docs/screenshots
 *   bun run screenshots --out /tmp/x    # somewhere else (CI uses this as a UI smoke test)
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import {
  AGENTBOX_URL,
  DEMO_REPOS,
  GITHUB,
  GREENHOUSE,
  JOURFOLD_URL,
  MOSAICAST_URL,
} from "./lib/demo.ts";
import { serveRepos } from "./lib/git-http.ts";

const ROOT = resolve(import.meta.dir, "..");
const outArg = process.argv.indexOf("--out");
const OUT = outArg > -1 ? resolve(process.argv[outArg + 1] ?? "") : join(ROOT, "docs/screenshots");
const PASSWORD = "demo-password-123";
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

async function waitFor(url: string) {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not up yet
    }
    await Bun.sleep(100);
  }
  throw new Error(`server did not start: ${url}`);
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  // Always from the current source: a stale packages/ui/dist would give stale screenshots.
  const build = Bun.spawnSync(["bun", "run", "--cwd", join(ROOT, "packages/ui"), "build"], {
    stdout: "ignore",
    stderr: "inherit",
  });
  if (build.exitCode !== 0) throw new Error("building the web UI failed");
  const git = serveRepos(DEMO_REPOS);
  const data = mkdtempSync(join(tmpdir(), "agentbox-shots-"));
  const port = 18000 + Math.floor(Math.random() * 1000);
  const base = `http://127.0.0.1:${port}`;
  const server = Bun.spawn(
    ["bun", join(ROOT, "packages/server/src/main.ts"), "server", "--data", data],
    {
      env: {
        ...process.env,
        AGENTBOX_PORT: String(port),
        AGENTBOX_HOST: "127.0.0.1",
        AGENTBOX_ADMIN_USER: "admin",
        AGENTBOX_HOST_NAME: "nas-01",
        AGENTBOX_ADMIN_PASSWORD: PASSWORD,
        AGENTBOX_GIT_INSTEAD_OF: `${GITHUB}=${git.url}`,
      },
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  let browser: Browser | undefined;
  const errors: string[] = [];
  try {
    await waitFor(`${base}/api/v1/health`);
    const api = await apiClient(base);
    await createFromRepo(api, JOURFOLD_URL);
    await createFromRepo(api, AGENTBOX_URL);
    await createByHand(api, GREENHOUSE);
    browser = await chromium.launch();

    const shoot = async (
      name: string,
      opts: { phone?: boolean; theme?: "dark" | "light"; signedIn?: boolean },
      go: (page: Page) => Promise<void>,
    ) => {
      const theme = opts.theme ?? "dark";
      if (!browser) throw new Error("no browser");
      const ctx = await browser.newContext({
        viewport: opts.phone ? PHONE : DESKTOP,
        deviceScaleFactor: opts.phone ? 2 : 1,
        isMobile: opts.phone,
        hasTouch: opts.phone,
        reducedMotion: "reduce",
      });
      await ctx.addInitScript(
        ([t]) => {
          localStorage.setItem("agentbox.theme", t as string);
          localStorage.setItem("agentbox.accent", "signal");
        },
        [theme],
      );
      if (opts.signedIn !== false) {
        const res = await ctx.request.post(`${base}/api/v1/auth/login`, {
          data: { username: "admin", password: PASSWORD },
          headers: { origin: base },
        });
        if (!res.ok()) throw new Error(`login failed: ${res.status()}`);
      }
      const page = await ctx.newPage();
      page.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(`${name}: ${m.text()}`);
      });
      await go(page);
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(150);
      const file = `${name}-${theme}-${opts.phone ? "phone" : "desktop"}.png`;
      await page.screenshot({ path: join(OUT, file) });
      console.log(`  ${file}`);
      await ctx.close();
    };

    const open = (path: string, text: string) => async (page: Page) => {
      await page.goto(`${base}${path}`);
      await page.getByText(text).filter({ visible: true }).first().waitFor();
    };
    const quickstart = async (page: Page) => {
      await page.goto(`${base}/projects/new?repo=${encodeURIComponent(MOSAICAST_URL)}`);
      await page.getByText("Needs your decision").waitFor();
    };

    console.log(`screenshots → ${OUT}`);
    await shoot("signin", { signedIn: false }, open("/", "Sign in"));
    await shoot("signin", { signedIn: false, phone: true }, open("/", "Sign in"));
    await shoot("projects-new-quickstart", {}, quickstart);
    await shoot("projects-new-quickstart", { phone: true }, quickstart);
    const decisions = async (page: Page) => {
      await quickstart(page);
      await page.getByText("Needs your decision").scrollIntoViewIfNeeded();
      await page.locator(".sheet-body").evaluate((el) => el.scrollBy(0, el.scrollHeight));
    };
    await shoot("projects-new-quickstart-decisions", {}, decisions);
    await shoot("projects-new-quickstart-decisions", { phone: true }, decisions);

    // The quickstart above shows Mosaicast as a new project; now create it like a user would.
    await createFromRepo(api, MOSAICAST_URL);
    await shoot("projects-list", {}, open("/projects", "Jourfold"));
    await shoot("projects-list", { theme: "light" }, open("/projects", "Jourfold"));
    await shoot("projects-list", { phone: true }, open("/projects", "Jourfold"));
    await shoot("project-overview", {}, open("/projects/mosaicast", "Origin"));
    await shoot("project-overview", { phone: true }, open("/projects/mosaicast", "Origin"));
    await shoot("project-repos", {}, open("/projects/mosaicast?tab=repos", "Base branch"));
    await shoot(
      "project-repos",
      { phone: true },
      open("/projects/mosaicast?tab=repos", "Base branch"),
    );
    await shoot("project-overview-one-agent", {}, open("/projects/jourfold", "Origin"));
    await shoot("project-overview-one-repo", {}, open("/projects/agentbox", "Origin"));
    await shoot("project-overview-manual", {}, open("/projects/greenhouse", "Origin"));
    await shoot("project-repos-manual", {}, open("/projects/greenhouse?tab=repos", "Base branch"));
    await shoot("project-general", {}, open("/projects/jourfold?tab=general", "Copy or remove"));
    await shoot("settings-general", {}, open("/settings", "Appearance"));
    await shoot("settings-general", { theme: "light" }, open("/settings", "Appearance"));
  } finally {
    await browser?.close();
    server.kill();
    await server.exited;
    git.stop();
    rmSync(data, { recursive: true, force: true });
  }
  if (errors.length) {
    console.error(`browser errors:\n${errors.join("\n")}`);
    process.exit(1);
  }
}

// biome-ignore lint/suspicious/noExplicitAny: demo seeding reads loosely typed JSON
type Call = (method: string, path: string, body?: unknown) => Promise<any>;

async function apiClient(base: string): Promise<Call> {
  const login = await fetch(`${base}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: PASSWORD, client: "cli", label: "demo" }),
  });
  const { token } = (await login.json()) as { token: string };
  return async (method, path, body) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
    return r.json();
  };
}

/** Quickstart through the API, accepting every decision. */
async function createFromRepo(call: Call, repoUrl: string) {
  const draft = await call("POST", "/api/v1/drafts", { repoUrl });
  const accepted = Object.assign({}, ...draft.decisions.map((d: { apply: object }) => d.apply));
  await call("POST", "/api/v1/projects", { ...draft.project, ...accepted, source: draft.source });
}

/** The way the UI does it: an empty project, then one repository at a time. */
async function createByHand(call: Call, demo: typeof GREENHOUSE) {
  const { id } = await call("POST", "/api/v1/projects", demo.project);
  for (const repo of demo.repos) await call("POST", `/api/v1/projects/${id}/repos`, repo);
}

await main();
