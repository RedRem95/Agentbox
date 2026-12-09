#!/usr/bin/env bun
/**
 * Regenerates docs/screenshots/ (conventions in docs/screenshots/README.md): builds the web UI,
 * starts a server on a temporary database with demo data, then takes the screenshots with
 * Playwright.
 *
 *   bun run screenshots                 # all, into docs/screenshots
 *   bun run screenshots --out /tmp/x    # somewhere else (CI uses this as a UI smoke test)
 *   SHOTS_ONLY='^project-' SHOTS_FULL=1 bun run screenshots --out /tmp/x
 *                                       # only matching names, whole pages (for trying layouts)
 */
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { applyDecisions } from "../packages/shared/src/index.ts";
import {
  AGENTBOX_UPDATE,
  AGENTBOX_URL,
  DEMO_PORTS,
  DEMO_REPOS,
  DEMO_SSH_KEY,
  demoAppHtml,
  demoGithub,
  GITHUB,
  GREENHOUSE,
  JOURFOLD_URL,
  MOSAICAST_URL,
  MOSQUITTO,
} from "./lib/demo.ts";
import { writeDemoSrc } from "./lib/demo-src.ts";
import { serveRepos } from "./lib/git-http.ts";

const ROOT = resolve(import.meta.dir, "..");
const outArg = process.argv.indexOf("--out");
const OUT = outArg > -1 ? resolve(process.argv[outArg + 1] ?? "") : join(ROOT, "docs/screenshots");
const PASSWORD = "demo-password-123";
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const ONLY = process.env.SHOTS_ONLY ? new RegExp(process.env.SHOTS_ONLY) : null;
const FULL = process.env.SHOTS_FULL === "1";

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
  const previews = join(data, "previews");
  mkdirSync(previews);
  writeFileSync(join(previews, "ports.json"), JSON.stringify(DEMO_PORTS));
  const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs1", format: "pem" })
    .toString();
  writeFileSync(join(previews, "github.json"), JSON.stringify(demoGithub(pem)));
  // the repositories Project › Changes reads (Mosaicast's checkouts and task worktrees)
  const demoSrc = join(data, "src");
  writeDemoSrc(demoSrc, ["t000001", "t000002", "t000003", "t000005", "t000006"]);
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
        // Made-up containers: boxes "run" without Docker, the same on every machine.
        AGENTBOX_RUNNER: "demo",
        AGENTBOX_PUBLIC_URL: "https://agentbox.example.com",
        AGENTBOX_DEMO_PREVIEWS: previews,
        AGENTBOX_DEMO_SRC: demoSrc,
        AGENTBOX_DEMO_GITHUB: join(previews, "github.json"),
        // A newer release appears later (seedUpdate); "What's new" as after an update from 0.3.1.
        AGENTBOX_DEMO_LATEST_RELEASE: join(previews, "latest-release.json"),
        AGENTBOX_DEMO_SEEN: "0.3.1",
        // Greenhouse's box never finishes setting up (the last screenshots)
        AGENTBOX_DEMO_SETUP: "greenhouse",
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
    await api("PUT", "/api/v1/plugins/mosquitto", { yaml: MOSQUITTO });
    await createByHand(api, GREENHOUSE);
    await api("PUT", "/api/v1/settings/ssh-keys", { keys: DEMO_SSH_KEY });
    browser = await chromium.launch();
    // What the demo boxes' apps look like (their port previews).
    for (const [project, list] of Object.entries(DEMO_PORTS)) {
      for (const p of list.filter((x) => x.http)) {
        const html = demoAppHtml(
          "Mosaicast",
          p.port === 8100 ? "preview build" : "weather plugin · dev server",
        );
        for (const [device, viewport] of [
          ["desktop", { width: 1280, height: 800 }],
          ["phone", { width: 390, height: 844 }],
        ] as const) {
          const page = await browser.newPage({ viewport });
          await page.setContent(html);
          await page.screenshot({ path: join(previews, `${project}-${p.port}-${device}.png`) });
          await page.close();
        }
      }
    }

    const shoot = async (
      name: string,
      opts: {
        phone?: boolean;
        theme?: "dark" | "light";
        signedIn?: boolean;
        /** As the installed app: its own window, without the browser's bars. */
        app?: boolean;
      },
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
      if (opts.app) {
        await ctx.addInitScript(() => {
          const real = window.matchMedia.bind(window);
          const app = (media: string) =>
            ({
              matches: true,
              media,
              onchange: null,
              addEventListener: () => {},
              removeEventListener: () => {},
              addListener: () => {},
              removeListener: () => {},
              dispatchEvent: () => false,
            }) as MediaQueryList;
          window.matchMedia = (q: string) =>
            q.includes("display-mode: standalone") ? app(q) : real(q);
        });
      }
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
      if (ONLY && !ONLY.test(name)) {
        await ctx.close();
        return;
      }
      await go(page);
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(150);
      const file = `${name}-${theme}-${opts.app ? "app" : opts.phone ? "phone" : "desktop"}.png`;
      await page.screenshot({ path: join(OUT, file), fullPage: FULL });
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
    // The first sign-in after an update; then it is seen and stays away.
    await shoot("whats-new", {}, open("/projects", "Got it"));
    await shoot("whats-new", { phone: true }, open("/projects", "Got it"));
    await api("POST", "/api/v1/whats-new/seen");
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
    await seedSettings(api);
    for (const p of ["mosaicast", "jourfold", "agentbox"]) {
      await api("POST", `/api/v1/projects/${p}/box/start`);
    }
    await api("POST", "/api/v1/leases", {
      project: "jourfold",
      helper: "phone",
      holder: "claude@jourfold",
      purpose: "UI tests on the phone",
      minutes: 45,
    });
    // agentbox's file changes upstream: the overview suggests the changes.
    git.update("RedRem95/Agentbox", { ".agentbox.yaml": AGENTBOX_UPDATE });
    await api("POST", "/api/v1/projects/agentbox/follow/check");
    await seedAgents(api);
    await seedTasks(api);
    await seedAccess(api);
    await seedGit(api);
    await seedPlugins(api);
    await seedRunners(api);
    await seedKnowledge(api);

    await shoot("projects-list", {}, open("/projects", "Jourfold"));
    await shoot("projects-list", { theme: "light" }, open("/projects", "Jourfold"));
    await shoot("projects-list", { phone: true }, open("/projects", "Jourfold"));
    await shoot("project-overview", {}, open("/projects/mosaicast", "Origin"));
    await shoot("project-overview", { phone: true }, open("/projects/mosaicast", "Origin"));
    // Connect with VS Code over Remote-SSH, the other ways opened
    const connect = async (page: Page) => {
      await open("/projects/mosaicast", "Origin")(page);
      const more = page.getByText("More ways to connect").filter({ visible: true });
      await more.click();
      await page.getByRole("heading", { name: "Connect" }).evaluate((el) => {
        window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 70);
      });
    };
    await shoot("project-connect", {}, connect);
    await shoot("project-connect", { phone: true }, connect);
    // Project › General › VS Code: in the browser (with its engine) and over Remote-SSH
    const vscodeCard = async (page: Page) => {
      await open("/projects/mosaicast?tab=general", "Copy or remove")(page);
      await page.getByRole("heading", { name: "VS Code" }).evaluate((el) => {
        window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 70);
      });
    };
    await shoot("project-vscode", {}, vscodeCard);
    await shoot("project-repos", {}, open("/projects/mosaicast?tab=repos", "Base branch"));
    await shoot(
      "project-repos",
      { phone: true },
      open("/projects/mosaicast?tab=repos", "Base branch"),
    );
    await shoot("project-overview-one-agent", {}, open("/projects/jourfold", "Origin"));
    await shoot(
      "project-overview-one-repo",
      {},
      open("/projects/agentbox", "Suggested by repository"),
    );
    await shoot(
      "project-overview-one-repo",
      { phone: true },
      open("/projects/agentbox", "Suggested by repository"),
    );
    await shoot("project-overview-manual", {}, open("/projects/greenhouse", "Origin"));
    await shoot("project-repos-manual", {}, open("/projects/greenhouse?tab=repos", "Base branch"));
    await shoot("project-helpers", {}, open("/projects/jourfold?tab=helpers", "Leased by"));
    await shoot(
      "project-helpers",
      { phone: true },
      open("/projects/jourfold?tab=helpers", "Leased by"),
    );
    const terminal = async (page: Page) => {
      await open("/projects/mosaicast?tab=terminal", "dev@mosaicast")(page);
      await page.locator(".term").click();
      await page.keyboard.type("ls\r");
      await page.keyboard.type("agentbox-box helpers\r");
      await page.getByText("HELPER").first().waitFor();
    };
    await shoot("project-terminal", {}, terminal);
    await shoot("project-tasks", {}, open("/projects/mosaicast?tab=tasks", "New task"));
    await shoot(
      "project-tasks",
      { phone: true },
      open("/projects/mosaicast?tab=tasks", "New task"),
    );
    await shoot("project-task", {}, async (page: Page) => {
      await open("/projects/mosaicast?tab=tasks", "New task")(page);
      await page.getByRole("button", { name: /Check that the README/ }).click();
      await page.getByText("Checked:").waitFor();
    });
    await shoot("settings-tasks", {}, open("/settings?tab=tasks", "Permission profile"));
    // comparing agents: one task, a column per agent
    const compare = async (page: Page) => {
      await open("/projects/mosaicast?tab=tasks", "New task")(page);
      await page.getByRole("button", { name: /Add a short contributing guide/ }).click();
      await page.getByText("Keep this one").first().waitFor();
      await page
        .getByText(/\d+ files? \+/)
        .first()
        .waitFor();
    };
    await shoot("project-compare", {}, compare);
    await shoot("project-compare", { phone: true }, compare);
    await shoot("project-tasks-compare", {}, async (page: Page) => {
      await open("/projects/mosaicast?tab=tasks", "New task")(page);
      await page
        .getByPlaceholder("Add a dark mode toggle")
        .fill("Make the tile previews load lazily and keep the page fast on phones.");
      await page.getByRole("switch", { name: "Compare agents" }).click();
      // one agent with two models, and a second agent
      await page.getByRole("button", { name: "+ Claude Code", exact: true }).click();
      await page.getByRole("button", { name: "+ Claude Code", exact: true }).click();
      await page.getByRole("button", { name: "+ Codex", exact: true }).click();
      await page.locator(".variant-row select").nth(0).selectOption("opus");
      await page.locator(".variant-row select").nth(1).selectOption("sonnet");
    });
    // Project › Changes: the checkouts with a diff open and a review comment
    const changes = async (page: Page) => {
      await open("/projects/mosaicast?tab=changes", "mosaicast-core")(page);
      await page
        .getByRole("button", { name: /TileCache\.java/ })
        .first()
        .click();
      await page.getByRole("button", { name: "Comment on line 22", exact: true }).first().click();
      await page
        .getByPlaceholder("Your comment for the agent")
        .fill("Log a warning when a preview is skipped, so we notice in production.");
      await page.getByRole("button", { name: "Add comment" }).click();
      await page.getByText("1 comment ready to send").waitFor();
      await page
        .getByText("Log a warning when")
        .evaluate((el) => el.scrollIntoView({ block: "center" }));
    };
    await shoot("project-changes", {}, changes);
    await shoot("project-changes", { phone: true }, changes);
    await shoot("project-changes-task", {}, async (page: Page) => {
      await open("/projects/mosaicast?tab=changes&task=t000002", "mosaicast-plugin-sample")(page);
      await page.getByRole("button", { name: /settings\.ts/ }).click();
      await page.getByText("windUnit: WindUnit;").waitFor();
    });
    const scrollTo =
      (path: string, heading: string, offset = 24) =>
      async (page: Page) => {
        await open(path, heading)(page);
        await page
          .getByRole("heading", { name: heading })
          .first()
          .evaluate((el, off) => {
            window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - off);
          }, offset);
      };
    await shoot(
      "project-general-template",
      {},
      scrollTo("/projects/mosaicast?tab=general", "Save as template"),
    );
    await shoot("settings-runners", {}, open("/settings?tab=runners", "laptop.tailnet.example"));
    await shoot(
      "settings-runners",
      { phone: true },
      open("/settings?tab=runners", "laptop.tailnet.example"),
    );
    await shoot(
      "project-runner",
      {},
      scrollTo("/projects/greenhouse?tab=general", "Runner and snapshots"),
    );
    await shoot(
      "project-runner",
      { phone: true },
      scrollTo("/projects/greenhouse?tab=general", "Runner and snapshots", 90),
    );
    await shoot("monitor-runner", {}, open("/monitor?tab=system&runner=laptop", "Host laptop"));
    await shoot("settings-agent-plugins", {}, scrollTo("/settings?tab=agents", "Plugin sources"));
    await shoot(
      "project-agent-plugins",
      {},
      scrollTo("/projects/mosaicast?tab=agents", "Agent plugins"),
    );
    await shoot("settings-rustdesk-ab", {}, async (page: Page) => {
      await open("/settings", "Appearance")(page);
      await page
        .getByText("Address book")
        .first()
        .evaluate((el) => {
          window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 24);
        });
      await page.getByText("entries, synced").waitFor();
    });
    await shoot("settings-git", {}, open("/settings?tab=git", "Installed on"));
    await shoot("settings-git", { phone: true }, open("/settings?tab=git", "Installed on"));
    await shoot(
      "settings-git-forges",
      {},
      scrollTo("/settings?tab=git", "GitLab, Gitea and Forgejo"),
    );
    const fromGithub = async (page: Page) => {
      await page.goto(`${base}/projects/new`);
      await page.getByPlaceholder("Search your repositories").waitFor();
      await page.getByText("mosaicast/mosaicast-core").click();
      await page.getByText("mosaicast/mosaicast-plugin-weather").click();
      await page.getByText("travelrepo-org/jourfold").click();
      await page.getByText("Project settings from").waitFor();
    };
    await shoot("projects-new-github", {}, fromGithub);
    await shoot("projects-new-github", { phone: true }, fromGithub);
    // templates: a saved one (Mosaicast's setup) next to the built-in starters
    await api("POST", "/api/v1/templates", {
      name: "Mosaicast plugin",
      description: "JDK, Gradle and Node, Postgres for the tile cache, Claude Code in /src.",
      project: "mosaicast",
    });
    const fromTemplate = async (page: Page) => {
      await page.goto(`${base}/projects/new`);
      await page.getByRole("button", { name: "From template" }).click();
      await page.getByText("Python with uv").waitFor();
    };
    await shoot("projects-new-template", {}, fromTemplate);
    await shoot("projects-new-template", { phone: true }, fromTemplate);
    await shoot("projects-new-template-draft", {}, async (page: Page) => {
      await fromTemplate(page);
      await page.getByRole("button", { name: /Node\.js web app with Postgres/ }).click();
      await page.getByLabel("Name", { exact: true }).fill("Shop");
      await page
        .getByPlaceholder("git@github.com:you/repo.git")
        .fill("https://github.com/your-org/shop.git");
      await page.getByPlaceholder("git@github.com:you/repo.git").press("Enter");
      await page.getByText("your-org/shop").first().waitFor();
    });
    await shoot("settings-templates", {}, open("/settings?tab=templates", "Import a template"));
    // search and commands: Ctrl+K on a project, then a search that finds chat messages
    await shoot("palette", {}, async (page: Page) => {
      await open("/projects/mosaicast", "Sessions")(page);
      await page.keyboard.press("Control+k");
      await page.getByText("New task in Mosaicast").waitFor();
    });
    const paletteSearch = async (page: Page) => {
      await open("/projects", "Mosaicast")(page);
      await page.keyboard.press("Control+k");
      await page.getByRole("combobox").fill("thumbnails");
      await page.getByText("In chats").waitFor();
    };
    await shoot("palette-search", {}, paletteSearch);
    await shoot("palette-search", { phone: true }, async (page: Page) => {
      await open("/projects", "Mosaicast")(page);
      await page.getByRole("button", { name: "Search" }).click();
      await page.getByRole("combobox").fill("thumbnails");
      await page.getByText("In chats").waitFor();
    });
    const portPreview = async (page: Page) => {
      await open("/projects/mosaicast", "Mosaicast, preview build")(page);
      await page.getByRole("button", { name: "Preview of port 8100" }).click();
      await page.getByRole("img", { name: "Port 8100" }).waitFor();
    };
    const portsCard = async (page: Page) => {
      await open("/projects/mosaicast", "Mosaicast, preview build")(page);
      await page.getByRole("heading", { name: "Ports" }).evaluate((el) => {
        window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 24);
      });
      await page.waitForFunction(() =>
        [...document.querySelectorAll<HTMLImageElement>(".port-thumb img")].every(
          (i) => i.complete && i.naturalWidth > 0,
        ),
      );
    };
    await shoot("project-ports", {}, portsCard);
    await shoot("project-ports", { phone: true }, portsCard);
    await shoot("project-port-preview", {}, portPreview);
    await shoot("project-port-preview", { phone: true }, portPreview);
    await shoot("project-general", {}, open("/projects/jourfold?tab=general", "Copy or remove"));
    await shoot("monitor-containers", {}, open("/monitor", "Recent logs"));
    await shoot("monitor-containers", { phone: true }, open("/monitor", "agentbox-shared-phone"));
    await shoot("monitor-system", {}, open("/monitor?tab=system", "Checks"));
    await shoot("sessions-list", {}, open("/sessions", "Needs you"));
    await shoot("sessions-list", { phone: true }, open("/sessions", "Needs you"));
    const chat = (name: string, text: string) => async (page: Page) => {
      const list = await api("GET", "/api/v1/sessions?project=mosaicast");
      const s = list.find(
        (x: { name: string; agent: string }) => x.name === name && x.agent === "claude",
      );
      await open(`/sessions/${s.id}`, text)(page);
    };
    await shoot("session-chat", {}, chat(CORE_SESSION, "all green"));
    await shoot("session-chat", { phone: true }, chat(CORE_SESSION, "all green"));
    await shoot("session-chat", { theme: "light" }, chat(CORE_SESSION, "all green"));
    await shoot("session-question", {}, chat("mosaicast", "Always allow"));
    await shoot("session-question", { phone: true }, chat("mosaicast", "Always allow"));
    // The installed app on a phone: a back button in the top bar, Tasks in the tab bar.
    for (const theme of ["dark", "light"] as const) {
      await shoot(
        "session-question",
        { phone: true, app: true, theme },
        chat("mosaicast", "Always allow"),
      );
    }
    await shoot("tasks", {}, open("/tasks", "Finished"));
    await shoot("tasks", { phone: true, app: true }, open("/tasks", "Finished"));
    await shoot("project-agents", {}, open("/projects/mosaicast?tab=agents", "Browser for agents"));
    // the knowledge net: Mosaicast's vault with a note, its links and backlinks
    const knowledge = (page: Page) =>
      open(
        `/projects/mosaicast?tab=knowledge&vault=project-mosaicast&note=${encodeURIComponent("knowledge/Tile cache.md")}`,
        "Linked from",
      )(page);
    await shoot("project-knowledge", {}, knowledge);
    await shoot("project-knowledge", { phone: true }, knowledge);
    await shoot(
      "project-knowledge-graph",
      {},
      open(
        "/projects/mosaicast?tab=knowledge&vault=project-mosaicast&note=%2Bgraph",
        "links. Bright",
      ),
    );
    const [proposal] = (await api("GET", "/api/v1/knowledge/proposals?state=open")) as {
      id: number;
    }[];
    await shoot(
      "project-knowledge-proposal",
      {},
      open(
        `/projects/mosaicast?tab=knowledge&vault=project-mosaicast&note=${encodeURIComponent(`+proposal:${proposal?.id}`)}`,
        "Approve",
      ),
    );
    await shoot("knowledge", {}, open("/knowledge", "New global vault"));
    await shoot(
      "knowledge-vault",
      {},
      open("/knowledge?vault=coding-standards", "Who may do what"),
    );
    await shoot(
      "knowledge-obsidian",
      {},
      scrollTo("/knowledge?vault=project-mosaicast", "Open in Obsidian"),
    );
    await shoot(
      "project-instructions",
      {},
      open("/projects/mosaicast?tab=instructions", "Project instructions"),
    );
    await shoot("monitor-agents", {}, open("/monitor?tab=agents", "Agent processes"));
    await shoot("settings-agents", {}, open("/settings?tab=agents", "What every agent gets"));
    await shoot("settings-agent-antigravity", {}, async (page) => {
      await open("/settings?tab=agents", "What every agent gets")(page);
      await page.getByRole("button", { name: /^Antigravity/ }).click();
      await page.getByText("agy acp --login").waitFor();
    });
    await shoot(
      "settings-instructions",
      {},
      open("/settings?tab=instructions", "Placed into every box"),
    );
    await seedDevices(base);
    await shoot("settings-general", {}, open("/settings", "Appearance"));
    await shoot("settings-embeddings", {}, async (page: Page) => {
      await scrollTo("/settings", "Embeddings")(page);
      await page.getByPlaceholder("https://api.openai.com/v1").fill("http://ollama.lan:11434/v1");
      await page.getByPlaceholder("text-embedding-3-small").fill("nomic-embed-text");
    });
    await shoot("settings-general", { theme: "light" }, open("/settings", "Appearance"));
    const notifications = async (page: Page) => {
      await open("/settings", "Other devices")(page);
      await page.getByRole("button", { name: "Change" }).first().click();
      await page.getByRole("heading", { name: "Notifications" }).evaluate((el) => {
        window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 70);
      });
    };
    await shoot("settings-notifications", { phone: true, app: true }, notifications);
    const rustdesk = async (page: Page) => {
      await open("/settings", "Appearance")(page);
      await page.getByRole("heading", { name: "RustDesk" }).evaluate((el) => {
        window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 24);
      });
    };
    await shoot("settings-rustdesk", {}, rustdesk);
    await shoot("settings-rustdesk-lan", {}, async (page) => {
      await rustdesk(page);
      await page.getByRole("button", { name: "LAN only" }).click();
    });
    await shoot(
      "settings-plugins",
      {},
      open("/settings?tab=plugins&plugin=mosquitto", "What agents are told"),
    );
    await shoot("settings-tokens", {}, open("/settings?tab=tokens", "home-assistant"));
    await shoot("settings-tokens", { phone: true }, open("/settings?tab=tokens", "home-assistant"));
    await shoot("settings-webhooks", {}, open("/settings?tab=webhooks", "assistant"));
    await shoot("settings-api", {}, open("/settings?tab=api", "MCP server"));
    const about = async (page: Page) => {
      await open("/settings?tab=about", "Thank you")(page);
      await page.locator(".about-row").first().click();
      await page.locator(".about-pre").filter({ visible: true }).first().waitFor();
      await page.evaluate(() => window.scrollTo(0, 0));
    };
    await shoot("settings-about", {}, about);
    await shoot("settings-about", { phone: true }, open("/settings?tab=about", "Thank you"));
    await shoot("monitor-audit", {}, open("/monitor?tab=audit", "token.create"));
    await shoot("monitor-audit", { phone: true }, open("/monitor?tab=audit", "token.create"));

    // A newer release is out: the notice on every page and Settings › About › Updates.
    writeFileSync(
      join(previews, "latest-release.json"),
      JSON.stringify({
        version: "1.0.0",
        url: "https://github.com/RedRem95/Agentbox/releases/tag/v1.0.0",
        publishedAt: "2026-12-20T10:00:00Z",
      }),
    );
    await api("POST", "/api/v1/updates/check");
    await shoot("update-notice", {}, open("/projects", "is out"));
    await shoot("update-notice", { phone: true }, open("/projects", "is out"));
    await shoot("settings-about-updates", {}, open("/settings?tab=about", "Check now"));
    await shoot("settings-about-updates", { phone: true }, async (page: Page) => {
      await open("/settings?tab=about", "Check now")(page);
      await page.getByRole("heading", { name: "Updates" }).evaluate((el) => {
        window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 70);
      });
    });
    // Skipped again, so the last screenshots don't show the notice.
    await api("POST", "/api/v1/updates/skip", { version: "1.0.0" });

    // A box setting up: its steps, opened. Last, as Greenhouse stays like this.
    await api("POST", "/api/v1/projects/greenhouse/box/start");
    const setup = async (page: Page) => {
      await open("/projects/greenhouse", "Setting up the box")(page);
      await page.locator(".setup summary").filter({ visible: true }).first().click();
      await page.getByText("Box log").filter({ visible: true }).first().waitFor();
    };
    await shoot("project-setup", {}, setup);
    await shoot("project-setup", { phone: true }, setup);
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

const CORE_SESSION = "mosaicast-core";

/** Agent settings, instructions and a secret: before the boxes start, so nothing is pending. */
async function seedSettings(api: Call) {
  await api("PUT", "/api/v1/settings/instructions", {
    instructions: DEMO_INSTRUCTIONS,
    files: [{ path: "/home/dev/.npmrc", content: "fund=false\naudit=false\n" }],
  });
  await api("PUT", "/api/v1/settings/rustdesk", {
    mode: "own",
    idServer: "rustdesk.example.com",
    relayServer: "",
    key: "OeVuKk5nlHiXp+APNn0Y3pC1Iwpwn44JGqrQCsWqmBw=",
    apiServer: "https://rustdesk.example.com",
    direct: true,
    password: "shared",
  });
  await api("PUT", "/api/v1/projects/mosaicast/agents", {
    agents: { claude: { enabled: true, start: "both" }, codex: { enabled: true } },
    browser: null,
  });
  await api("PATCH", "/api/v1/projects/mosaicast", { instructions: MOSAICAST_INSTRUCTIONS });
  // Jourfold's box has a desktop with RustDesk (an entry in the address book)
  await api("PATCH", "/api/v1/projects/jourfold", {
    desktop: { enabled: true, rustdesk: true, resolution: "1600x900" },
  });
  await api("PUT", "/api/v1/projects/mosaicast/secrets", [
    { name: "tile-api-key", description: "API key of the tile provider", env: "TILE_API_KEY" },
  ]);
  await api("PUT", "/api/v1/projects/mosaicast/secrets/tile-api-key", { value: "demo-key" });
}

/** Greenhouse lives on the second runner ("Laptop") and has a snapshot from its last stop. */
async function seedRunners(api: Call) {
  await api("PUT", "/api/v1/projects/greenhouse/placement", { runner: "laptop" });
  await api("POST", "/api/v1/projects/greenhouse/box/start");
  await api("POST", "/api/v1/projects/greenhouse/box/stop");
  for (let i = 0; i < 100; i++) {
    const snaps = await api("GET", "/api/v1/projects/greenhouse/snapshots");
    if (snaps.length) break;
    await Bun.sleep(100);
  }
}

/** Agent plugins from a demo marketplace and npm; the RustDesk address book. */
async function seedPlugins(api: Call) {
  await api("PUT", "/api/v1/settings/agent-plugins", {
    sources: [
      {
        id: "mosaicast",
        kind: "marketplace",
        url: "https://github.com/mosaicast/agent-plugins.git",
        marketplace: "mosaicast",
        ref: null,
        description: "The team's plugins",
      },
      {
        id: "opencode-npm",
        kind: "npm",
        url: "opencode-*",
        marketplace: null,
        ref: null,
        description: "",
      },
    ],
    plugins: [
      { agent: "claude", source: "mosaicast", plugin: "tile-review", version: null },
      { agent: "claude", source: "mosaicast", plugin: "release-notes", version: null },
      { agent: "opencode", source: "opencode-npm", plugin: "opencode-wakatime", version: "1.2.0" },
    ],
  });
  await api("PUT", "/api/v1/projects/mosaicast/agent-plugins", {
    add: [{ agent: "claude", source: "mosaicast", plugin: "flyway-guard", version: null }],
    off: ["claude:mosaicast:release-notes"],
  });
  await api("PUT", "/api/v1/settings/rustdesk/address-book", {
    enabled: true,
    target: "personal",
    sharedName: "",
    accounts: [{ username: "nas-boxes", password: "demo-password" }],
    alias: "{name} ({server})",
    tags: ["agentbox", "nas-01"],
    password: true,
    lanHost: "",
  });
  await api("POST", "/api/v1/settings/rustdesk/address-book/sync");
}

/** GitHub connected through the demo app; commits as its bot, with a co-author. */
async function seedGit(api: Call) {
  // Greenhouse's self-hosted forge (a Gitea in the demo)
  await api("POST", "/api/v1/forges", {
    kind: "gitea",
    url: "https://git.example.org",
    token: "demo-gitea-token",
  });
  const m = await api("POST", "/api/v1/github/app/manifest", { org: "mosaicast" });
  const state = new URL(m.url).searchParams.get("state");
  await api("GET", `/api/v1/github/app/callback?code=demo&state=${state}`).catch(() => {});
  await api("PUT", "/api/v1/settings/git", {
    committer: { mode: "app" },
    coAuthors: [
      { name: "Mara Lind", email: "5001+mara-lind@users.noreply.github.com", login: "mara-lind" },
    ],
  });
}

/** Three tasks in Mosaicast: one done, one stalled, one waiting for an answer. */
async function seedTasks(api: Call) {
  for (const prompt of [
    "Check that the README matches the plugin API and finish.",
    "Let the weather plugin show wind speed in km/h or mph, with a setting and tests.",
    "Thumbnails are slow: install the system libraries for sharp and use it for the tile previews.",
  ]) {
    await api("POST", "/api/v1/projects/mosaicast/tasks", { prompt, agent: "claude" });
  }
  // a comparison: the same task for Claude Code and Codex (task IDs t000005 and t000006)
  await api("POST", "/api/v1/projects/mosaicast/task-groups", {
    prompt: "Add a short contributing guide to the plugin SDK's README and finish.",
    agents: ["claude", "codex"],
  });
  const want = ["done", "stalled", "needs_you", "done", "done"];
  for (let i = 0; i < 200; i++) {
    const list = (await api("GET", "/api/v1/tasks?project=mosaicast")) as {
      state: string;
      group: string | null;
    }[];
    const states = [
      ...list
        .filter((t) => !t.group)
        .map((t) => t.state)
        .reverse(),
      ...list.filter((t) => t.group).map((t) => t.state),
    ];
    if (JSON.stringify(states) === JSON.stringify(want)) return;
    await Bun.sleep(100);
  }
  throw new Error("the demo tasks did not settle");
}

/** API tokens (one narrowed in Jourfold) and a webhook for task events. */
/** Notes in Mosaicast's vault: settled knowledge with links, and an agent's notebook page. */
async function seedKnowledge(api: Call) {
  const put = (path: string, content: string) =>
    api("PUT", `/api/v1/knowledge/vaults/project-mosaicast/note?path=${encodeURIComponent(path)}`, {
      content,
    });
  await put(
    "knowledge/Build and run.md",
    "---\ntags: [build]\nrepos: [mosaicast-core, mosaicast-edge]\n---\n# Build and run\n\n- `./gradlew build` in mosaicast-core; the plugins build against the SDK in mosaicast-plugin-sdk.\n- The edge proxy needs the core on port 8080; start the core first.\n- Tiles are cached, see [[Tile cache]].\n",
  );
  await put(
    "knowledge/Tile cache.md",
    "---\ntags: [performance]\nrepos: [mosaicast-core]\n---\n# Tile cache\n\nTiles are cached in `TileCache` by zoom, x and y. Since the fix in t000002 the key includes the zoom level; before, every tile from zoom 14 on missed the cache.\n\n- Size: 2 GB by default, `MOSAICAST_TILE_CACHE_MB`.\n- Evicted least recently used first.\n- Thumbnails for plugins go through [[Plugin SDK|the SDK]] and the same cache.\n\n> Clear it with `DELETE /admin/cache` after changing the tile format.\n",
  );
  await put(
    "knowledge/Plugin SDK.md",
    "---\ntags: [plugins]\nrepos: [mosaicast-plugin-sdk, mosaicast-plugin-sample]\n---\n# Plugin SDK\n\nPlugins declare their slots in `plugin.json`; the core loads them at start. A plugin that renders tiles reads them through the [[Tile cache]].\n",
  );
  await put(
    "notebook/Wind speed setting.md",
    "# Wind speed setting\n\nThe weather plugin stores units in its own config; a global setting would need [[Plugin SDK]] support. Open question for the user: km/h by default?\n",
  );
  // a global vault every project reads; Mosaicast's Claude may also keep notes there
  await api("POST", "/api/v1/knowledge/vaults", {
    id: "coding-standards",
    name: "Coding standards",
    description: "Conventions for every project",
  });
  await api(
    "PUT",
    `/api/v1/knowledge/vaults/coding-standards/note?path=${encodeURIComponent("knowledge/Java.md")}`,
    {
      content:
        "---\nalways: true\ntags: [java]\n---\n# Java\n\n- Records for value types, no Lombok.\n- Every public SDK method has a test.\n",
    },
  );
  await api(
    "PUT",
    `/api/v1/knowledge/vaults/coding-standards/note?path=${encodeURIComponent("knowledge/Commits.md")}`,
    { content: "# Commits\n\nImperative subject, at most 72 characters; the why in the body.\n" },
  );
  await api("PUT", "/api/v1/knowledge/vaults/coding-standards/rules", {
    rules: [
      { project: "*", agent: "*", level: "read" },
      { project: "mosaicast", agent: "claude", level: "notebook" },
      { project: "greenhouse", agent: "*", level: "none" },
    ],
  });
  // an agent proposes a change to knowledge/ (the fake agent does on "remember")
  const sessions = (await api("GET", "/api/v1/sessions?project=mosaicast")) as {
    id: string;
    name: string;
  }[];
  const edge = sessions.find((x) => x.name === "mosaicast-edge");
  if (!edge) throw new Error("no session mosaicast-edge");
  await api("POST", `/api/v1/sessions/${edge.id}/prompt`, {
    text: "Remember what you found out about the tile cache.",
  });
  for (let i = 0; i < 100; i++) {
    const open = (await api("GET", "/api/v1/knowledge/proposals?state=open")) as unknown[];
    if (open.length) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("no knowledge proposal");
}

async function seedAccess(api: Call) {
  await api("POST", "/api/v1/tokens", {
    name: "home-assistant",
    rights: ["read", "tasks", "sessions"],
    answers: "options",
    projects: null,
    expiresInDays: null,
  });
  await api("POST", "/api/v1/tokens", {
    name: "ci",
    rights: ["read", "boxes", "tasks"],
    answers: "none",
    projects: ["mosaicast", "agentbox"],
    expiresInDays: 90,
  });
  const ha = (await api("GET", "/api/v1/tokens")).find(
    (t: { name: string }) => t.name === "home-assistant",
  );
  await api("PUT", `/api/v1/projects/jourfold/tokens/${ha.id}`, { answers: "none" });
  await api("POST", "/api/v1/webhooks", {
    name: "assistant",
    url: "https://hooks.example/agentbox",
    events: ["task.needs_you", "task.stalled", "task.done"],
    projects: null,
    enabled: true,
  });
}

/** A few sessions with history and open questions. */
async function seedAgents(api: Call) {
  const find = async (project: string, name: string, agent = "claude") => {
    for (let i = 0; i < 100; i++) {
      const list = await api("GET", `/api/v1/sessions?project=${project}`);
      const s = list.find(
        (x: { name: string; agent: string }) => x.name === name && x.agent === agent,
      );
      if (s) return s.id as string;
      await Bun.sleep(100);
    }
    throw new Error(`no session ${name} in ${project}`);
  };
  const idle = async (id: string) => {
    for (let i = 0; i < 200; i++) {
      const s = await api("GET", `/api/v1/sessions/${id}`);
      if (s.state === "idle") return;
      await Bun.sleep(50);
    }
    throw new Error(`session ${id} did not finish`);
  };
  const waitQuestion = async (session: string) => {
    for (let i = 0; i < 200; i++) {
      const q = await api("GET", `/api/v1/questions?state=open&session=${session}`);
      if (q.length) return;
      await Bun.sleep(50);
    }
    throw new Error(`no question from ${session}`);
  };
  const core = await find("mosaicast", CORE_SESSION);
  await api("POST", `/api/v1/sessions/${core}/prompt`, {
    text: "Tiles from zoom 14 on miss the cache every time. Find out why and fix it.",
  });
  await idle(core);
  const journal = await find("jourfold", "jourfold");
  await api("POST", `/api/v1/sessions/${journal}/prompt`, {
    text: "Offline maps: resume a download that broke off instead of starting over.",
  });
  await idle(journal);
  const root = await find("mosaicast", "mosaicast");
  await api("POST", `/api/v1/sessions/${root}/prompt`, {
    text: "Thumbnails are slow. Install libvips and use it for the tile previews.",
  });
  await waitQuestion(root);
  const codex = await find("agentbox", "agentbox", "codex");
  await api("POST", `/api/v1/sessions/${codex}/prompt`, {
    text: "Write tests for the session queue. Ask me which database they should use.",
  });
  await waitQuestion(codex);
}

const DEMO_INSTRUCTIONS = `Write commit messages, code comments and docs in English.
Run the tests before you push, and open pull requests against the base branch.`;

const MOSAICAST_INSTRUCTIONS = `Tiles are cached in the postgres helper (table tile_cache).
Never truncate it in tests: create a database of your own and drop it when you are done.`;

// biome-ignore lint/suspicious/noExplicitAny: demo seeding reads loosely typed JSON
type Call = (method: string, path: string, body?: unknown) => Promise<any>;

/** Two devices with notifications: a phone with everything, a laptop without text. */
async function seedDevices(base: string) {
  const login = await fetch(`${base}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: PASSWORD, client: "cli", label: "demo" }),
  });
  const { token } = (await login.json()) as { token: string };
  const devices = [
    {
      ua: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36",
      patch: { events: ["question", "permission", "task_review", "box_failed"] },
    },
    {
      ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
      patch: { private: true },
    },
  ];
  for (const [i, d] of devices.entries()) {
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "user-agent": d.ua,
    };
    // .invalid never resolves: nothing leaves the machine if an event fires.
    const r = await fetch(`${base}/api/v1/push/subscriptions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        endpoint: `https://push.invalid/demo-${i}`,
        keys: { p256dh: "demo", auth: "demo" },
      }),
    });
    const { id } = (await r.json()) as { id: string };
    await fetch(`${base}/api/v1/push/devices/${id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify(d.patch),
    });
  }
}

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
  await call(
    "POST",
    "/api/v1/projects",
    applyDecisions(
      { ...draft.project, source: draft.source },
      draft.decisions.map((d: { apply: object }) => d.apply),
    ),
  );
}

/** The way the UI does it: an empty project, then one repository at a time. */
async function createByHand(call: Call, demo: typeof GREENHOUSE) {
  const { id } = await call("POST", "/api/v1/projects", demo.project);
  for (const repo of demo.repos) await call("POST", `/api/v1/projects/${id}/repos`, repo);
  for (const helper of demo.helpers) await call("POST", `/api/v1/projects/${id}/helpers`, helper);
}

await main();
