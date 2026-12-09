// Tracker boost: a public list of trackers that answer right now (ngosang/trackerslist, checked
// daily by its maintainers) is added to PUBLIC torrents, so they find more peers sooner. Private
// torrents never get it: their tracker must be the only one they talk to.
import { net } from "electron";
import { data } from "./store";
import { log } from "./log";

const LIST_URL = "https://raw.githubusercontent.com/ngosang/trackerslist/master/trackers_best.txt";
const DAY = 24 * 3600_000;

/** a few long-running public trackers, used until the first list arrives */
export const FALLBACK = [
  "udp://tracker.opentrackr.org:1337/announce",
  "udp://open.demonii.com:1337/announce",
  "udp://open.stealth.si:80/announce",
  "udp://tracker.torrent.eu.org:451/announce",
  "udp://exodus.desync.com:6969/announce",
  "udp://explodie.org:6969/announce",
  "udp://tracker.dler.org:6969/announce",
];

/** tracker URLs from the list's text: one per line, blank lines between */
export function parseList(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!/^(udp|https?|wss?):\/\/[^\s]+$/i.test(line)) continue;
    if (line.length > 300) continue;
    if (!out.includes(line)) out.push(line);
  }
  return out.slice(0, 40);
}

export function boostList(): string[] {
  const b = data.value.boost;
  return b && b.list.length ? b.list : FALLBACK;
}

let busy = false;

/** fetches the list when the saved one is over a day old; true when it changed */
export async function refreshBoost(force = false): Promise<boolean> {
  const b = data.value.boost;
  if (busy || (!force && b && Date.now() - b.at < DAY)) return false;
  busy = true;
  try {
    const res = await net.fetch(LIST_URL, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list = parseList(await res.text());
    if (list.length < 3) throw new Error("list too short");
    const changed = JSON.stringify(list) !== JSON.stringify(b?.list ?? []);
    data.set({ boost: { list, at: Date.now() } });
    return changed;
  } catch (e) {
    log(`tracker list: ${(e as Error).message}`);
    return false;
  } finally {
    busy = false;
  }
}
