const LABELS: Record<string, string> = {
  python: "Python",
  uv: "uv",
  node: "Node",
  pnpm: "pnpm",
  yarn: "Yarn",
  bun: "Bun",
  dotnet: ".NET",
  jdk: "JDK",
  "android-sdk": "Android SDK",
  go: "Go",
  rust: "Rust",
  gradle: "Gradle",
};

/** "python@3.12" → "Python 3.12", "pnpm" → "pnpm". Unknown names are shown as written. */
export function toolchainLabel(id: string): string {
  const [name = id, version] = id.split("@");
  const label = LABELS[name] ?? name;
  return version ? `${label} ${version}` : label;
}
