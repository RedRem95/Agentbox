/**
 * Demo projects for screenshots and local trials. The table in docs/screenshots/README.md says
 * which case each one covers; keep both in sync.
 *
 * - Mosaicast: quickstart, seven repositories, an agent per repository plus one across all
 * - Jourfold: quickstart, two repositories, one agent for both
 * - agentbox: quickstart, one repository
 * - Greenhouse: made by hand, mixed hosts and URL styles, a reference repo kept out of tasks, a
 *   helper from the user's own plugin
 *
 * The first three are modelled on real public repositories. None of them has an `.agentbox.yaml`
 * upstream; the files below are written for the demo. The local git server serves these contents
 * in place of github.com, with fixed commits. Greenhouse is made up and never cloned.
 */
import type { HelperInput, ProjectCreate, RepoInput } from "../../packages/shared/src/index.ts";
import type { RepoFiles } from "./git-http.ts";

const readme = (title: string, text: string) => `# ${title}\n\n${text}\n`;

const MOSAICAST = `# agentbox project for Mosaicast: core, plugin SDK, plugins and edge proxy
version: 1
project:
  name: Mosaicast
  description: Extensible website platform for podcasts
base_branch: master
setup: npm ci --prefix frontend
toolchains: [jdk@21, gradle, node@24]
repos:
  - url: https://github.com/mosaicast/mosaicast-plugin-sdk.git
    base_branch: master
    setup: npm ci
    toolchains: [jdk@21, gradle, node@22]
  - url: https://github.com/mosaicast/mosaicast-plugin-sample.git
    base_branch: master
    setup: npm ci --prefix frontend
    toolchains: [jdk@21, gradle, node@24]
  - url: https://github.com/mosaicast/mosaicast-plugin-stats.git
    base_branch: master
    setup: npm ci --prefix frontend
    toolchains: [jdk@21, gradle, node@24]
  - url: https://github.com/mosaicast/mosaicast-plugin-bingo.git
    base_branch: master
    setup: npm ci --prefix frontend
    toolchains: [jdk@21, gradle, node@24]
  - url: https://github.com/mosaicast/mosaicast-plugin-wiki.git
    base_branch: master
    setup: npm ci --prefix frontend
    toolchains: [jdk@21, gradle, node@24]
  - url: https://github.com/mosaicast/mosaicast-edge.git
    base_branch: main
    setup: go mod download
    toolchains: [go@1.27]
box: { cpus: 6, memory: 12g }
helpers:
  db: { plugin: postgres }
agents:
  claude: { enabled: true, start: both }
browser: true
vscode: { browser: true, remote: true }
files:
  - { path: /src/mosaicast-core/.env, from: .env.example }
tasks: { isolation: worktree, per_task_database: true }
`;

const JOURFOLD = `# agentbox project for Jourfold and the TravelRepo SDK it is built on
version: 1
project:
  name: Jourfold
  description: Trip planner on the open TravelRepo format
setup: dotnet workload restore && dotnet restore Jourfold.sln
toolchains: [dotnet@10.0.100, android-sdk, jdk@21]
repos:
  - url: https://github.com/travelrepo-org/travelrepo.git
    setup: dotnet restore TravelRepo.sln
    toolchains: [dotnet@10.0.100]
box: { cpus: 6, memory: 12g }
helpers:
  phone: { plugin: android-emulator, shared: true }
  tablet: { plugin: android-emulator }
agents:
  claude: { enabled: true, start: root }
`;

const AGENTBOX = `# agentbox project for agentbox itself
version: 1
project:
  name: agentbox
  description: Dev boxes for coding agents, run from your browser
setup: bun install
toolchains: [bun, python@3.12, uv]
agents:
  claude: { enabled: true, start: root }
  codex: { enabled: true, start: root }
browser: true
`;

/** A later commit to agentbox's file: the project shows it under "Suggested by repository". */
export const AGENTBOX_UPDATE = AGENTBOX.replace(
  "toolchains: [bun, python@3.12, uv]",
  "toolchains: [bun, python@3.12, uv, node@24]",
).replace("browser: true", "browser: true\nhelpers:\n  e2e: { plugin: playwright }");

/** A plugin of the user's own, for Greenhouse. */
export const MOSQUITTO = `name: mosquitto
description: Eclipse Mosquitto MQTT broker for sensors and Home Assistant
shareable: true
defaults: { cpus: 0.5, memory: 256m }
service:
  image: eclipse-mosquitto:2
  command: mosquitto -c /mosquitto-no-auth.conf
volumes: { data: /mosquitto/data }
capabilities:
  env: { MQTT_URL: "mqtt://{host}:1883" }
  box_packages: [mosquitto-clients]
  agent_control: true
agent_info: >-
  MQTT broker at {host}:1883 (also $MQTT_URL), no login. mosquitto_sub and mosquitto_pub are
  installed in the box.
`;

/** Public key shown in Settings › SSH keys. */
export const DEMO_SSH_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGRlbW8ta2V5LWZvci1zY3JlZW5zaG90cy1vbmx5 you@laptop";

export const DEMO_REPOS: Record<string, RepoFiles> = {
  "mosaicast/agent-plugins": {
    ".claude-plugin/marketplace.json": JSON.stringify({
      name: "mosaicast",
      plugins: [
        {
          name: "tile-review",
          description: "Reviews tile plugins against the SDK rules",
          version: "1.4.0",
        },
        {
          name: "release-notes",
          description: "Writes release notes from merged pull requests",
          version: "0.9.2",
        },
        {
          name: "flyway-guard",
          description: "Checks database migrations before they are committed",
        },
      ],
    }),
  },
  "mosaicast/mosaicast-core": {
    ".branch": "master",
    ".agentbox.yaml": MOSAICAST,
    "README.md": readme(
      "mosaicast-core",
      "The host: Spring Boot backend + React/Vite shell. Loads plugins, unifies feeds, manages auth/branding/theming.",
    ),
    ".env.example": "POSTGRES_DB=mosaicast\nPOSTGRES_USER=mosaicast\nPOSTGRES_PASSWORD=change-me\n",
  },
  "mosaicast/mosaicast-plugin-sdk": {
    ".branch": "master",
    "README.md": readme("mosaicast-plugin-sdk", "Versioned plugin contract SDK plus a test kit."),
  },
  "mosaicast/mosaicast-plugin-sample": {
    ".branch": "master",
    "README.md": readme("mosaicast-plugin-sample", "Reference plugin and copy template."),
  },
  "mosaicast/mosaicast-plugin-stats": {
    ".branch": "master",
    "README.md": readme(
      "mosaicast-plugin-stats",
      "Speaking time, pauses and names for your podcast.",
    ),
  },
  "mosaicast/mosaicast-plugin-bingo": {
    ".branch": "master",
    "README.md": readme("mosaicast-plugin-bingo", "Podcast bingo."),
  },
  "mosaicast/mosaicast-plugin-wiki": {
    ".branch": "master",
    "README.md": readme("mosaicast-plugin-wiki", "A wiki for your podcast."),
  },
  "mosaicast/mosaicast-edge": {
    "README.md": readme("mosaicast-edge", "The reverse proxy in front of Mosaicast core."),
  },
  "travelrepo-org/jourfold": {
    ".agentbox.yaml": JOURFOLD,
    "README.md": readme(
      "Jourfold",
      "A travel planner for Windows, macOS, Linux and Android, built with Avalonia on the open TravelRepo format.",
    ),
  },
  "travelrepo-org/travelrepo": {
    "README.md": readme("TravelRepo", "An open Git-native trip format and .NET 10 SDK."),
  },
  "RedRem95/Agentbox": {
    ".agentbox.yaml": AGENTBOX,
    "README.md": readme("agentbox", "Dev boxes for coding agents, run from your browser."),
  },
};

export const GITHUB = "https://github.com/";
export const MOSAICAST_URL = `${GITHUB}mosaicast/mosaicast-core.git`;
export const JOURFOLD_URL = `${GITHUB}travelrepo-org/jourfold.git`;
export const AGENTBOX_URL = `${GITHUB}RedRem95/Agentbox.git`;

/** Made by hand in the UI: project first, then one repository at a time. */
export const GREENHOUSE: { project: ProjectCreate; repos: RepoInput[]; helpers: HelperInput[] } = {
  project: {
    name: "Greenhouse",
    description: "Sensors, watering and a dashboard for the garden greenhouse",
    box: { cpus: 2, memoryGb: 4 },
  },
  helpers: [{ name: "mqtt", plugin: "mosquitto" }],
  repos: [
    {
      url: "https://git.example.org/garden/greenhouse-firmware.git",
      name: "firmware",
      setup: "uv tool install esphome && esphome config greenhouse.yaml",
      toolchains: ["python@3.13", "uv"],
    },
    {
      url: "git@git.example.org:garden/greenhouse-dashboard.git",
      name: "dashboard",
      setup: "pnpm install",
      toolchains: ["node@22", "pnpm"],
    },
    {
      url: "ssh://git@git.example.org:2222/garden/home-assistant-config.git",
      name: "home-assistant",
      baseBranch: "production",
      setup: "uv run --with homeassistant hass --script check_config -c .",
      toolchains: ["python@3.13", "uv"],
    },
    {
      url: "https://github.com/esphome/esphome.git",
      baseBranch: "dev",
      inTasks: false,
    },
  ],
};

/** What listens in the demo boxes (the port list and its previews). */
export const DEMO_PORTS: Record<
  string,
  {
    port: number;
    origin: "agent" | "terminal" | "other";
    session: string | null;
    command: string;
    cwd: string;
    http: boolean;
    label: string | null;
  }[]
> = {
  mosaicast: [
    {
      port: 8100,
      origin: "agent",
      session: "mosaicast-core",
      command: "node .output/server/index.mjs",
      cwd: "/src/mosaicast-core",
      http: true,
      label: "Mosaicast, preview build",
    },
    {
      port: 5173,
      origin: "agent",
      session: "mosaicast",
      command: "node node_modules/.bin/vite --host 0.0.0.0",
      cwd: "/src/mosaicast-plugin-weather",
      http: true,
      label: null,
    },
    {
      port: 9229,
      origin: "terminal",
      session: null,
      command: "node --inspect=0.0.0.0:9229 scripts/tiles.mjs",
      cwd: "/src/mosaicast-core",
      http: false,
      label: null,
    },
  ],
};

/** A made-up app page for the demo previews. */
export function demoAppHtml(title: string, subtitle: string): string {
  const tiles = Array.from(
    { length: 12 },
    (_, i) =>
      `<div class="t" style="background:hsl(${(i * 47) % 360} 55% ${i % 3 ? 62 : 48}%)"><b>${["Weather", "Calendar", "Photos", "Transit", "News", "Clock", "Tasks", "Energy", "Music", "Garden", "Inbox", "Notes"][i]}</b></div>`,
  ).join("");
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>
body{margin:0;font:15px system-ui,sans-serif;background:#f4f1ea;color:#1d2420}
header{display:flex;justify-content:space-between;align-items:center;padding:18px 28px;background:#1d2420;color:#f4f1ea}
header h1{margin:0;font-size:20px;letter-spacing:.02em}header span{opacity:.7;font-size:13px}
main{padding:24px 28px}.g{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:14px}
.t{height:120px;border-radius:10px;display:flex;align-items:flex-end;padding:12px;color:#fff;box-shadow:0 1px 3px rgba(0,0,0,.15)}
.t b{font-size:15px;text-shadow:0 1px 2px rgba(0,0,0,.3)}p{color:#56605a}
</style></head><body><header><h1>${title}</h1><span>${subtitle}</span></header><main><p>Twelve tiles on the living-room screen, refreshed every minute.</p><div class="g">${tiles}</div></main></body></html>`;
}

/** The demo's GitHub (AGENTBOX_DEMO_GITHUB): an app on two organisations, repositories, users. */
export function demoGithub(pem: string) {
  const repo = (full: string, description: string, days: number, priv = true) => ({
    full_name: full,
    clone_url: `https://github.com/${full}.git`,
    private: priv,
    default_branch: full.includes("mosaicast-edge") ? "main" : "master",
    description,
    pushed_at: new Date(Date.UTC(2026, 10, 30 - days)).toISOString(),
  });
  const install = (id: number, login: string) => ({
    id,
    account: { login, type: "Organization" },
    repository_selection: "selected",
    html_url: `https://github.com/organizations/${login}/settings/installations/${id}`,
  });
  return {
    routes: {
      "/app-manifests/demo/conversions": {
        id: 1001,
        slug: "agentbox-nas-01",
        name: "agentbox-nas-01",
        pem,
        html_url: "https://github.com/apps/agentbox-nas-01",
        owner: { login: "mosaicast" },
      },
      "/users/agentbox-nas-01%5Bbot%5D": { id: 2001 },
      "/app/installations": [install(11, "mosaicast"), install(12, "travelrepo-org")],
      "/app/installations/11/access_tokens": {
        token: "ghs_demo",
        expires_at: "2099-01-01T00:00:00Z",
      },
      "/app/installations/12/access_tokens": {
        token: "ghs_demo",
        expires_at: "2099-01-01T00:00:00Z",
      },
      "/installation/repositories": {
        repositories: [
          repo("mosaicast/mosaicast-core", "The screen and its tile engine", 0),
          repo("mosaicast/mosaicast-plugin-weather", "Weather tile", 1),
          repo("mosaicast/mosaicast-edge", "Edge proxy for remote screens", 2),
          repo("mosaicast/mosaicast-plugin-sdk", "SDK for tile plugins", 4, false),
          repo("travelrepo-org/jourfold", "Travel journal app", 3),
          repo("travelrepo-org/travelrepo", "Shared trip data", 6),
        ],
      },
      "/search/users": { items: [{ login: "mara-lind", id: 5001, avatar_url: "" }] },
      "/users/mara-lind": { name: "Mara Lind" },
    },
    agentboxFiles: ["mosaicast/mosaicast-core", "travelrepo-org/jourfold"],
  };
}
