// Why a download gets nothing: every one of its sources turned it away (or can't be reached), in
// plain words. The engine reports the facts (src: engine/vt_engine.py `_trouble`), this decides
// when to say so and how.
import type { Torrent } from "./types";

export interface TroubleSource {
  /** the tracker's or web link's site; never the rest of its address (it can hold a passkey) */
  host: string;
  /** trackers: refused (it said no) or unreachable; web links: failed */
  state: "refused" | "unreachable" | "failed" | "trying" | "working";
  /** what it said: the tracker's own reason, or a web link's answer like "410 Gone" */
  reason: string;
  /** a tracker that answered with an HTTP error */
  http?: number;
}

export interface Trouble {
  /** unix seconds since every source has been failing */
  since: number;
  trackers: TroubleSource[];
  web: TroubleSource[];
}

/** a private torrent can only get peers from its own tracker and links, so it is said soon; a
 * public one may still find people through the DHT, so it gets a few minutes first */
export const PRIVATE_WAIT = 10;
export const PUBLIC_WAIT = 300;

export interface CantStart {
  title: string;
  /** one line for each source and what it said */
  lines: string[];
  body: string;
  /** a fresh .torrent would help (the site turned it away), rather than waiting */
  fresh: boolean;
}

function httpWords(code: number, said: string): string {
  if (code === 410) return "the link has expired (410 Gone)";
  if (code === 401 || code === 403) return `it's refused (${code}${said ? ` ${said}` : ""})`;
  if (code === 404) return "it doesn't know this torrent (404 Not Found)";
  if (code >= 500) return `the site is having trouble (${code}${said ? ` ${said}` : ""})`;
  return `it answered ${code}${said ? ` ${said}` : ""}`;
}

/** "410 Gone" → 410 */
function leadingCode(reason: string): number {
  const m = /^(\d{3})\b/.exec(reason.trim());
  return m ? Number(m[1]) : 0;
}

export function sourceLine(s: TroubleSource, kind: "tracker" | "web"): string {
  const what = kind === "tracker" ? "tracker" : "web link";
  if (kind === "tracker") {
    if (s.state === "unreachable") return `${s.host} (${what}) can't be reached`;
    if (s.http) return `${s.host} (${what}): ${httpWords(s.http, s.reason)}`;
    return `${s.host} (${what}) says “${s.reason}”`;
  }
  const code = leadingCode(s.reason);
  if (code) return `${s.host} (${what}): ${httpWords(code, s.reason.replace(/^\d{3}\s*/, ""))}`;
  return `${s.host} (${what}) failed: ${s.reason}`;
}

/** a web link that answered "gone", "refused" or "not found": it won't come back by itself */
const DEAD = new Set([401, 403, 404, 410]);

/** an unfinished download still getting data from people, whose web link stopped working (a
 * site's direct link is often the fast one): what it answered, and that a fresh file helps */
export function deadLinks(t: Torrent, now = Date.now() / 1000): { title: string; lines: string[]; body: string } | null {
  if (t.complete || !t.webFailed?.length || cantStart(t, now)) return null;
  const dead = t.webFailed.filter((s) => DEAD.has(leadingCode(s.reason)));
  if (!dead.length) return null;
  return {
    title: dead.length === 1 ? "Its web link doesn't work any more" : "Its web links don't work any more",
    lines: dead.map((s) => sourceLine(s, "web")),
    body: "It carries on with what other people share, which can be much slower. A fresh .torrent from where you got this one brings a working link: add it and this download takes it, keeping what it has.",
  };
}

/** the download can't start: every source turned it away or can't be reached, for a while */
export function cantStart(t: Torrent, now = Date.now() / 1000): CantStart | null {
  const tr = t.trouble;
  if (!tr || (t.state !== "downloading" && t.state !== "metadata") || t.seeds + t.peers > 0 || t.down > 0) return null;
  if (!tr.trackers.length && !tr.web.length) return null;
  if (now - tr.since < (t.private ? PRIVATE_WAIT : PUBLIC_WAIT)) return null;
  const lines = [...tr.trackers.map((s) => sourceLine(s, "tracker")), ...tr.web.map((s) => sourceLine(s, "web"))];
  const turnedAway = tr.trackers.some((s) => s.state === "refused") || tr.web.length > 0;
  const fresh = turnedAway;
  const dht = t.private ? "" : " Nobody turned up any other way (DHT) either.";
  if (turnedAway) {
    return {
      title: "It can't start: its sources turn it away",
      lines,
      body:
        `Nothing can come in until one of them lets it.${dht} Sites often give their .torrent files a passkey or links that run out, so get a fresh .torrent from where you got this one and add it: this download takes the new links and carries on with what it has.`,
      fresh,
    };
  }
  return {
    title: "It can't start: its tracker can't be reached",
    lines,
    body: `The site may be down, or something on this PC or network blocks it. It keeps trying by itself.${dht}`,
    fresh,
  };
}
