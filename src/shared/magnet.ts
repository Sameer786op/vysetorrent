// Recognising what people paste or drop: magnet links, bare info-hashes, .torrent paths.

const MAGNET = /magnet:\?[^\s"'<>]+/i;
const HEX40 = /^[0-9a-f]{40}$/i;
const B32 = /^[a-z2-7]{32}$/i;

/** the first magnet link in some text, a bare 40-hex/32-base32 hash made into one, else null */
export function findMagnet(text: string): string | null {
  const t = text.trim();
  const m = MAGNET.exec(t);
  if (m) return m[0];
  if (HEX40.test(t) || B32.test(t)) return `magnet:?xt=urn:btih:${t}`;
  return null;
}

export function isTorrentPath(p: string): boolean {
  return /\.torrent$/i.test(p.trim());
}

/** an argument Windows hands us (a magnet link or a .torrent file), else null */
export function sourceFromArg(arg: string): string | null {
  if (/^magnet:\?/i.test(arg)) return arg;
  if (isTorrentPath(arg)) return arg;
  return null;
}

/** the display name inside a magnet link ("dn"), or "" */
export function magnetName(uri: string): string {
  const q = uri.indexOf("?");
  if (q < 0) return "";
  for (const part of uri.slice(q + 1).split("&")) {
    const [k, v = ""] = part.split("=");
    if (k === "dn") {
      try {
        return decodeURIComponent(v.replace(/\+/g, " "));
      } catch {
        return v;
      }
    }
  }
  return "";
}

/** the 40-hex info-hash of a magnet link (base32 converted), lower case, or "" */
export function magnetHash(uri: string): string {
  const m = /xt=urn:btih:([0-9a-z]+)/i.exec(uri);
  if (!m) return "";
  const h = m[1];
  if (HEX40.test(h)) return h.toLowerCase();
  if (B32.test(h)) return base32ToHex(h);
  return "";
}

function base32ToHex(s: string): string {
  const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of s.toUpperCase()) bits += alpha.indexOf(c).toString(2).padStart(5, "0");
  let hex = "";
  for (let i = 0; i + 4 <= bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex.slice(0, 40);
}
