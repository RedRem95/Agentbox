/**
 * Demo projects for screenshots and local trials, modelled on real public repositories:
 *
 * - Mosaicast: one project, seven repositories, an agent per repository plus one across all
 * - Jourfold: one project, two repositories, one agent for both
 * - agentbox: one project, one repository
 *
 * None of these repositories has an `.agentbox.yaml` upstream; the files below are written for the
 * demo. The local git server serves these contents in place of github.com, with fixed commits.
 */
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
  phone: { plugin: android-emulator }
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

export const DEMO_REPOS: Record<string, RepoFiles> = {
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
