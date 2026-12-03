#!/usr/bin/env bun
/**
 * Renders the app icons in packages/ui/public/icons/ from the logo (docs/BRAND.md): the logo on
 * the dark Signal background, a maskable one with the logo inside the safe zone, the Apple touch
 * icon and a white badge for Android's status bar. Run it again after the logo changes:
 *
 *   bun scripts/app-icons.ts
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";

const ROOT = resolve(import.meta.dir, "..");
const PUBLIC = join(ROOT, "packages/ui/public");
const OUT = join(PUBLIC, "icons");
const logo = readFileSync(join(PUBLIC, "favicon.svg"), "utf8");
// The dark Signal theme's --bg (packages/ui/src/styles/tokens.css).
const BG = readFileSync(join(ROOT, "packages/ui/src/styles/tokens.css"), "utf8").match(
  /:root\[data-theme="dark"\]\[data-accent="signal"\] \{[^}]*--bg: (#[0-9a-f]{6})/i,
)?.[1];
if (!BG) throw new Error("no --bg in the dark theme tokens");

/** The logo's strokes, all in one colour (for the badge). */
const mono = (svg: string, colour: string) =>
  svg.replace(/stroke="#[0-9A-Fa-f]{6}"/g, `stroke="${colour}"`).replace(/ opacity="[^"]*"/g, "");

interface Icon {
  file: string;
  size: number;
  /** Share of the edge the logo takes. */
  logo: number;
  background: string | null;
  svg?: string;
}

const ICONS: Icon[] = [
  { file: "icon-192.png", size: 192, logo: 0.72, background: BG },
  { file: "icon-512.png", size: 512, logo: 0.72, background: BG },
  // Maskable: launchers cut it to a circle or squircle; the safe zone is the inner 80 %.
  { file: "icon-maskable-512.png", size: 512, logo: 0.56, background: BG },
  { file: "apple-touch-icon.png", size: 180, logo: 0.66, background: BG },
  // Android tints the badge itself; only its shape counts.
  { file: "badge-96.png", size: 96, logo: 0.86, background: null, svg: mono(logo, "#FFFFFF") },
];

mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage();
for (const i of ICONS) {
  const inner = Math.round(i.size * i.logo);
  await page.setViewportSize({ width: i.size, height: i.size });
  await page.setContent(
    `<html><body style="margin:0;width:${i.size}px;height:${i.size}px;display:grid;place-items:center;background:${i.background ?? "transparent"}">
      <div style="width:${inner}px;height:${inner}px">${(i.svg ?? logo).replace("<svg ", '<svg width="100%" height="100%" ')}</div>
    </body></html>`,
  );
  await page.screenshot({ path: join(OUT, i.file), omitBackground: i.background === null });
  console.log(`${i.file} (${i.size}px)`);
}
await browser.close();
