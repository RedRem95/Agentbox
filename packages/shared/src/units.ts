/** Parses "8g", "512m", "1.5g" or a number of gigabytes. Returns null for anything else. */
export function parseMemoryGb(value: string | number): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*([mg])i?b?\s*$/i.exec(value);
  if (!m?.[1] || !m[2]) return null;
  const n = Number(m[1]);
  const gb = m[2].toLowerCase() === "g" ? n : n / 1024;
  return gb > 0 ? Math.round(gb * 1000) / 1000 : null;
}

/** 8 → "8g", 0.5 → "512m". */
export function formatMemory(gb: number): string {
  if (Number.isInteger(gb)) return `${gb}g`;
  const mb = Math.round(gb * 1024);
  return mb % 1024 === 0 ? `${mb / 1024}g` : `${mb}m`;
}

/** 8 → "8 GB", 0.5 → "512 MB". */
export function formatMemoryLabel(gb: number): string {
  if (gb >= 1) return `${Math.round(gb * 10) / 10} GB`;
  return `${Math.round(gb * 1024)} MB`;
}
