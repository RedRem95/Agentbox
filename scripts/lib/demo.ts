/**
 * Demo data for screenshots and local trials: no real repositories, tokens or hosts
 * (docs/screenshots/README.md). Repositories live under https://github.com/your-org/, which the
 * server is told to fetch from a local git server instead.
 */
import type { RepoFiles } from "./git-http.ts";

export const DEMO_REPOS: Record<string, RepoFiles> = {
  "your-org/mosaicast-core": {
    ".agentbox.yaml": `# Read by agentbox when you create a project from this repository
version: 1
project:
  name: Mosaicast
  description: Tile server with export and tile plugins
repos:
  - url: https://github.com/your-org/mosaicast-plugin-tiles.git
  - url: https://github.com/your-org/mosaicast-web.git
    base_branch: develop
setup: uv sync
toolchains: [python@3.12, uv]
box: { cpus: 6, memory: 12g }
helpers:
  db: { plugin: postgres }
  phone: { plugin: android-emulator, shared: true }
agents:
  claude: { enabled: true, start: each-repo }
  codex: { enabled: true, start: root }
browser: true
instructions: .agentbox/instructions.md
secrets:
  - { name: tile-api-key, description: API key for the tile provider, env: TILE_API_KEY }
`,
    "pyproject.toml": '[project]\nname = "mosaicast-core"\nrequires-python = ">=3.12"\n',
    "uv.lock": "version = 1\n",
    "README.md": "# mosaicast-core\n",
  },
  "your-org/mosaicast-plugin-tiles": {
    "pyproject.toml": '[project]\nname = "mosaicast-plugin-tiles"\nrequires-python = ">=3.12"\n',
    "uv.lock": "version = 1\n",
  },
  "your-org/mosaicast-web": {
    ".branch": "develop",
    "package.json": '{ "name": "mosaicast-web", "engines": { "node": ">=22" } }',
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  },
  "your-org/travel-app": {
    "global.json": '{ "sdk": { "version": "9.0.100" } }',
    "TravelApp.sln": "",
    "src/TravelApp/TravelApp.csproj":
      "<Project><PropertyGroup><TargetFrameworks>net9.0-android</TargetFrameworks><UseMaui>true</UseMaui></PropertyGroup></Project>",
    ".github/workflows/ci.yml":
      "jobs:\n  build:\n    steps:\n      - uses: actions/setup-java@v4\n        with: { java-version: '17' }\n",
  },
  "your-org/travel-backend": {
    "global.json": '{ "sdk": { "version": "9.0.100" } }',
    "TravelBackend.sln": "",
  },
  "your-org/homelab-scripts": {
    "pyproject.toml": '[project]\nname = "homelab"\nrequires-python = ">=3.12"\n',
    "requirements.txt": "requests\n",
  },
};

export const GITHUB = "https://github.com/your-org/";
