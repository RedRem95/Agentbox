// Applies the stored theme before the first paint (no flash). Kept in sync with src/theme.ts.
(() => {
  try {
    const t = localStorage.getItem("agentbox.theme");
    const a = localStorage.getItem("agentbox.accent");
    if (t === "dark" || t === "light") document.documentElement.dataset.theme = t;
    if (["signal", "neon", "acid", "uv"].includes(a)) document.documentElement.dataset.accent = a;
  } catch {
    // storage blocked: defaults from the HTML
  }
})();
