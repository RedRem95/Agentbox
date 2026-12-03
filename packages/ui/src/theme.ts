export const THEMES = ["dark", "light"] as const;
export const ACCENTS = [
  { id: "signal", label: "Signal" },
  { id: "neon", label: "Neon" },
  { id: "acid", label: "Acid" },
  { id: "uv", label: "Ultraviolet" },
] as const;
export type Theme = (typeof THEMES)[number];
export type Accent = (typeof ACCENTS)[number]["id"];

const root = () => document.documentElement;

export function currentTheme(): Theme {
  return root().dataset.theme === "light" ? "light" : "dark";
}
export function currentAccent(): Accent {
  const a = root().dataset.accent;
  return ACCENTS.some((x) => x.id === a) ? (a as Accent) : "signal";
}

/** Stored per browser (docs/BRAND.md). */
export function applyAppearance(theme: Theme, accent: Accent): void {
  root().dataset.theme = theme;
  root().dataset.accent = accent;
  syncThemeColor();
  try {
    localStorage.setItem("agentbox.theme", theme);
    localStorage.setItem("agentbox.accent", accent);
  } catch {
    // storage blocked: the choice lasts for this page only
  }
}

/** The browser bar and the app window take the colour of the top bar (--surface). */
export function syncThemeColor(): void {
  const colour = getComputedStyle(root()).getPropertyValue("--surface").trim();
  if (!colour) return;
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    document.head.append(meta);
  }
  meta.content = colour;
}
