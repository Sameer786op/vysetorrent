// Numbers as people read them.

const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];

/** 1536 -> "1.5 KB"; binary steps (1024), short decimals */
export function bytes(n: number, digits = 1): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  let i = 0;
  let v = n;
  while (v >= 1024 && i < UNITS.length - 1) {
    v /= 1024;
    i++;
  }
  if (i === 0) return `${Math.round(v)} B`;
  const d = v >= 100 ? 0 : digits;
  return `${v.toFixed(d).replace(/\.0+$/, "")} ${UNITS[i]}`;
}

/** bytes/s -> "4.2 MB/s"; nothing moving -> "0 B/s" */
export function speed(n: number): string {
  return `${bytes(n)}/s`;
}

/** bytes/s as megabits, how internet plans are sold: "100 Mbps" */
export function mbps(n: number): string {
  const v = (n * 8) / 1e6;
  return `${v >= 100 ? Math.round(v) : v >= 10 ? v.toFixed(0) : v.toFixed(1)} Mbps`;
}

/** seconds left -> "2h 5m", "4m 10s", "12s"; unknown -> "" */
export function duration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** time left at the current speed; "" when it can't be told (stalled, nothing to do) */
export function eta(left: number, rate: number): string {
  if (left <= 0) return "";
  if (rate < 64) return "";
  const s = left / rate;
  if (s > 60 * 60 * 24 * 100) return "";
  return duration(s);
}

export function percent(p: number): string {
  if (p >= 1) return "100%";
  // never round up to 100% before it is
  const v = Math.floor(p * 1000) / 10;
  return v >= 10 ? `${Math.floor(v)}%` : `${v.toFixed(1)}%`;
}

export function ratio(up: number, down: number): string {
  if (down <= 0) return up > 0 ? "∞" : "0.00";
  return (up / down).toFixed(2);
}

/** parse "4.5 MB/s", "500 KB", "2 GB" or a plain number of KB into bytes(/s); null if unreadable */
export function parseBytes(text: string): number | null {
  const m = /^\s*([\d.]+)\s*([kmgt]?)i?b?(?:\/s)?\s*$/i.exec(text);
  if (!m) return null;
  const v = parseFloat(m[1]);
  if (!Number.isFinite(v)) return null;
  const pow = { "": 1, k: 1, m: 2, g: 3, t: 4 }[m[2].toLowerCase() as "" | "k" | "m" | "g" | "t"];
  // a bare number means KB/s (how speed limits are usually typed)
  const unit = m[2] ? 1024 ** pow : 1024;
  return Math.round(v * unit);
}
