/**
 * Toolchain detection from a repository's files and CI workflows, used when a repository has no
 * `.agentbox.yaml` (and to fill in what the file leaves out). Ported from the MVP's detect.py.
 */

export interface RepoFiles {
  /** All file paths in the repository, relative, with "/" separators. */
  paths: string[];
  read(path: string): Promise<string | null>;
}

export interface Detection {
  toolchains: string[];
  setup: string | null;
  notes: string[];
}

const SKIP_DIRS = new Set([
  "node_modules",
  "bin",
  "obj",
  "build",
  "dist",
  "target",
  ".venv",
  "venv",
  "artifacts",
  ".gradle",
]);
const MAX_DEPTH = 5;

const vkey = (v: string) => v.split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : 0));
function newer(a: string, b: string | null): boolean {
  if (!b) return true;
  const x = vkey(a);
  const y = vkey(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return false;
}

const DEVCONTAINER_FEATURES: Record<string, string> = {
  node: "node",
  python: "python",
  go: "go",
  java: "jdk",
  dotnet: "dotnet",
  rust: "rust",
};

export async function detect(repo: RepoFiles): Promise<Detection> {
  const paths = repo.paths.filter((p) => {
    const parts = p.split("/");
    return parts.length <= MAX_DEPTH && !parts.slice(0, -1).some((d) => SKIP_DIRS.has(d));
  });
  const has = (p: string) => paths.includes(p);
  const base = (p: string) => p.split("/").pop() ?? p;
  const read = async (p: string) => (await repo.read(p)) ?? "";

  let python: string | null = null;
  let node: string | null = null;
  let jdk: number | null = null;
  let dotnet: string | null = null;
  let dotnetMajor = 0;
  let go: string | null = null;
  let android = false;
  const tools = new Set<string>();
  const setup: string[] = [];
  const notes: string[] = [];

  // .NET
  for (const p of paths.filter((p) => base(p) === "global.json")) {
    const m = /"version"\s*:\s*"(\d+\.\d+\.\d+[\w.-]*)"/.exec(await read(p));
    if (m?.[1] && newer(m[1], dotnet)) dotnet = m[1];
  }
  for (const p of paths.filter((p) => /\.(cs|fs|vb)proj$/.test(p))) {
    const txt = await read(p);
    for (const tfm of txt.matchAll(/<TargetFrameworks?>([^<]+)<\/TargetFrameworks?>/g)) {
      for (const t of (tfm[1] ?? "").split(";")) {
        const m = /net(\d+)\.\d+(?:-(\w+))?/.exec(t.trim());
        if (!m) continue;
        dotnetMajor = Math.max(dotnetMajor, Number(m[1]));
        if (m[2] === "android") android = true;
        if (m[2] === "ios" || m[2] === "maccatalyst") {
          notes.push(`${base(p)}: ${m[2]} can't be built on Linux`);
        }
      }
    }
  }
  const sln = paths.filter((p) => !p.includes("/") && /\.slnx?$/.test(p)).sort()[0];
  if (sln) setup.push(`dotnet restore ${sln}`);

  // Gradle / Android
  for (const p of paths.filter((p) => /(^|\/)build\.gradle(\.kts)?$/.test(p))) {
    if (/com\.android\.(application|library)/.test(await read(p))) {
      android = true;
      jdk ??= 17;
    }
  }

  // CI workflows: the most precise source of versions
  for (const p of paths.filter((p) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p))) {
    const txt = await read(p);
    for (const m of txt.matchAll(/java-version:\s*['"]?(\d+)/g))
      jdk = Math.max(jdk ?? 0, Number(m[1]));
    for (const m of txt.matchAll(/python-version:\s*['"]?(\d+\.\d+)/g)) {
      if (m[1] && newer(m[1], python)) python = m[1];
    }
    for (const m of txt.matchAll(/node-version:\s*['"]?(\d+)/g)) {
      if (m[1] && newer(m[1], node)) node = m[1];
    }
    for (const m of txt.matchAll(/dotnet-version:\s*['"]?(\d+\.\d+\.\d+)/g)) {
      if (m[1] && newer(m[1], dotnet)) dotnet = m[1];
    }
    for (const m of txt.matchAll(/go-version:\s*['"]?(\d+\.\d+)/g)) {
      if (m[1] && newer(m[1], go)) go = m[1];
    }
  }

  // devcontainer.json features
  for (const p of [".devcontainer/devcontainer.json", ".devcontainer.json"].filter(has)) {
    const txt = await read(p);
    for (const m of txt.matchAll(
      /"ghcr\.io\/devcontainers\/features\/([a-z]+):\d+"\s*:\s*\{[^}]*?"version"\s*:\s*"([\w.]+)"/g,
    )) {
      const tool = DEVCONTAINER_FEATURES[m[1] ?? ""];
      const version = m[2] === "latest" || m[2] === "lts" ? null : (m[2] ?? null);
      if (tool === "python" && version && newer(version, python)) python = version;
      else if (tool === "node" && version && newer(version, node)) node = version;
      else if (tool === "go" && version && newer(version, go)) go = version;
      else if (tool === "jdk" && version) jdk = Math.max(jdk ?? 0, Number.parseInt(version, 10));
      else if (tool === "dotnet" && version && newer(version, dotnet)) dotnet = version;
      else if (tool) tools.add(tool);
    }
  }

  // Python
  if (has("pyproject.toml") || has("uv.lock")) {
    tools.add("python").add("uv");
    const m = /requires-python\s*=\s*["'][^\d]*(\d+\.\d+)/.exec(await read("pyproject.toml"));
    if (m?.[1] && newer(m[1], python)) python = m[1];
    if (has("uv.lock")) setup.push("uv sync");
  }
  if (has("requirements.txt")) {
    tools.add("python").add("uv");
    setup.push("uv pip install -r requirements.txt");
  }
  if (has(".python-version")) {
    const v = (await read(".python-version")).trim();
    if (/^\d+\.\d+/.test(v) && newer(v, python)) python = v.split(".").slice(0, 2).join(".");
  }

  // Node / Bun
  if (has("package.json")) {
    tools.add("node");
    const pkg = await read("package.json");
    const engines = /"node"\s*:\s*"[^\d]*(\d+)/.exec(pkg);
    if (engines?.[1] && newer(engines[1], node)) node = engines[1];
    if (has("pnpm-lock.yaml")) {
      tools.add("pnpm");
      setup.push("pnpm install");
    } else if (has("yarn.lock")) {
      tools.add("yarn");
      setup.push("yarn install");
    } else if (has("bun.lock") || has("bun.lockb")) {
      tools.add("bun");
      tools.delete("node");
      setup.push("bun install");
    } else {
      setup.push(has("package-lock.json") ? "npm ci" : "npm install");
    }
  }
  for (const f of [".nvmrc", ".node-version"].filter(has)) {
    const v = /(\d+)/.exec(await read(f))?.[1];
    if (v && newer(v, node)) node = v;
  }

  // Rust / Go
  if (has("Cargo.toml")) {
    tools.add("rust");
    setup.push("cargo fetch");
  }
  if (has("go.mod")) {
    const v = /^go\s+(\d+\.\d+)/m.exec(await read("go.mod"))?.[1];
    if (v && newer(v, go)) go = v;
    tools.add("go");
    setup.push("go mod download");
  }
  if (has("gradlew")) tools.add("gradle");

  const out: string[] = [];
  if (dotnet || dotnetMajor) out.push(`dotnet@${dotnet ?? `${dotnetMajor}.0`}`);
  if (android) {
    out.push("android-sdk");
    jdk ??= 17;
  }
  if (jdk) out.push(`jdk@${jdk}`);
  if (python || tools.has("python")) out.push(python ? `python@${python}` : "python");
  if (tools.has("uv")) out.push("uv");
  if (node || tools.has("node")) out.push(node ? `node@${node}` : "node");
  for (const t of ["pnpm", "yarn", "bun", "gradle", "rust"]) if (tools.has(t)) out.push(t);
  if (go || tools.has("go")) out.push(go ? `go@${go}` : "go");

  return { toolchains: out, setup: setup.length ? setup.join(" && ") : null, notes };
}
