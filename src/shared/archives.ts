// Finding the archives in a finished torrent, multi-part sets included, and how unpacking reads
// in the list. Pure: used by the main process (what to unpack) and the window (how it looks).

export type UnpackState = "waiting" | "unpacking" | "done" | "password" | "failed" | "missing" | "skipped";

/** one archive (all its parts) inside a torrent, and how unpacking it went */
export interface UnpackSet {
  /** the first part's path inside the torrent, lower case: stable id of the set */
  key: string;
  /** the folder it unpacks into (next to the archive) */
  name: string;
  /** the part to open (path as the torrent lists it) */
  first: string;
  parts: string[];
  size: number;
  state: UnpackState;
  percent: number;
  /** the folder it was unpacked into */
  target?: string;
  error?: string;
  /** the password given last time was wrong */
  wrongPassword?: boolean;
  /** the archive parts went to the Recycle Bin after seeding stopped (or were used up unpacking in place) */
  trashed?: boolean;
  at?: number;
  /** unpacked (or being unpacked) in place: the zip is used up as its files come out */
  inPlace?: boolean;
  /** it failed for want of room: how much it needed and what was free */
  noRoom?: { need: number; free: number };
}

/** a set that can be unpacked in place: one .zip file */
export function canUnpackInPlace(s: { parts: string[]; first: string }): boolean {
  return s.parts.length === 1 && /\.zip$/i.test(s.first);
}

export interface FileLike {
  path: string;
  size: number;
  done?: number;
  prio?: number;
}

export interface FoundSet {
  key: string;
  name: string;
  first: string;
  parts: string[];
  size: number;
  /** every part is in the torrent and downloaded */
  ready: boolean;
  /** why it can't be unpacked (parts left out or not in the torrent) */
  missing?: string;
}

type Family = "rarpart" | "rar" | "split" | "zip" | "7z";

interface Volume {
  file: FileLike;
  family: Family;
  /** dir + stem, lower case */
  group: string;
  /** folder name for the unpacked files */
  stem: string;
  /** 0 = the file that opens the set, then 1, 2, … */
  num: number;
}

const ARCHIVE_EXT = /\.(zip|7z|rar|tar|gz|tgz|bz2|xz)$/i;

function splitPath(p: string): { dir: string; base: string } {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i < 0 ? { dir: "", base: p } : { dir: p.slice(0, i + 1), base: p.slice(i + 1) };
}

function volumeOf(file: FileLike): Volume | null {
  const { dir, base } = splitPath(file.path);
  const v = (family: Family, stem: string, num: number, groupBy = stem): Volume => ({
    file,
    family,
    group: `${family}:${(dir + groupBy).toLowerCase()}`,
    stem,
    num,
  });
  let m: RegExpMatchArray | null;
  // name.part1.rar, name.part01.rar, …: part 1 opens the set
  if ((m = base.match(/^(.+)\.part(\d{1,4})\.rar$/i))) return v("rarpart", m[1], Number(m[2]) - 1);
  // name.rar + name.r00, name.r01, …
  if ((m = base.match(/^(.+)\.rar$/i))) return v("rar", m[1], 0);
  if ((m = base.match(/^(.+)\.r(\d{2,3})$/i))) return v("rar", m[1], Number(m[2]) + 1);
  // name.7z.001, name.zip.001, name.mkv.001 (a file cut in pieces)
  if ((m = base.match(/^(.+)\.(\d{3})$/i)) && Number(m[2]) > 0) {
    const inner = m[1];
    const stem = ARCHIVE_EXT.test(inner) ? inner.replace(ARCHIVE_EXT, "") : inner.replace(/\.[^.]{1,5}$/, "");
    return v("split", stem || inner, Number(m[2]) - 1, inner);
  }
  // name.zip + name.z01, name.z02, … (a split ZIP)
  if ((m = base.match(/^(.+)\.zip$/i))) return v("zip", m[1], 0);
  if ((m = base.match(/^(.+)\.z(\d{2})$/i))) return v("zip", m[1], Number(m[2]));
  if ((m = base.match(/^(.+)\.7z$/i))) return v("7z", m[1], 0);
  return null;
}

/** the archives in a torrent's file list, parts grouped into sets */
export function findArchiveSets(files: FileLike[]): FoundSet[] {
  const groups = new Map<string, Volume[]>();
  for (const f of files) {
    const vol = volumeOf(f);
    if (!vol) continue;
    const list = groups.get(vol.group) ?? [];
    list.push(vol);
    groups.set(vol.group, list);
  }
  const out: FoundSet[] = [];
  for (const vols of groups.values()) {
    vols.sort((a, b) => a.num - b.num);
    const head = vols.find((x) => x.num === 0);
    const parts = vols.map((x) => x.file.path);
    const size = vols.reduce((n, x) => n + x.file.size, 0);
    const stem = (head ?? vols[0]).stem;
    let missing: string | undefined;
    if (!head) missing = "The first part isn't in this torrent.";
    else if (vols.some((x, i) => x.num !== i)) missing = "Some parts aren't in this torrent.";
    else if (vols.some((x) => x.file.prio === 0)) missing = "Some parts weren't chosen for download.";
    const ready = !missing && vols.every((x) => x.file.prio !== 0 && (x.file.done ?? 0) >= x.file.size);
    const first = (head ?? vols[0]).file.path;
    out.push({ key: first.toLowerCase().replaceAll("\\", "/"), name: stem, first, parts, size, ready, missing });
  }
  return out.sort((a, b) => a.first.localeCompare(b.first));
}

/** an entry that would land outside the folder it is unpacked into */
export function unsafeEntry(path: string): boolean {
  const p = path.replaceAll("\\", "/");
  if (p.startsWith("/") || /^[a-zA-Z]:/.test(p) || p.startsWith("//")) return true;
  return p.split("/").some((seg) => seg === "..");
}

export interface UnpackSummary {
  label: string;
  tone: "holo" | "good" | "warn" | "bad" | "muted";
  /** 0..1 while unpacking */
  percent?: number;
  detail: string;
  /** what a click on it does */
  action?: "password" | "open" | "details";
}

/** one line for a torrent's row, from all its archive sets */
export function unpackSummary(sets: UnpackSet[] | undefined): UnpackSummary | null {
  if (!sets?.length) return null;
  const by = (s: UnpackState) => sets.filter((x) => x.state === s);
  const live = by("unpacking")[0];
  if (live) {
    const total = sets.filter((x) => x.state !== "skipped").length;
    const nth = sets.filter((x) => x.state === "done").length + 1;
    return {
      label: live.inPlace ? "Unpacking in place" : "Unpacking",
      tone: "holo",
      percent: live.percent / 100,
      detail: `${live.name}${total > 1 ? ` (${nth} of ${total})` : ""} · ${Math.floor(live.percent)}%`,
    };
  }
  const pw = by("password")[0];
  if (pw) return { label: "Needs a password", tone: "warn", detail: pw.wrongPassword ? `${pw.name}: that password didn't work` : pw.name, action: "password" };
  if (by("waiting").length) return { label: "Waiting to unpack", tone: "muted", detail: by("waiting")[0].name };
  const failed = by("failed")[0];
  if (failed?.noRoom) return { label: "No room to unpack", tone: "warn", detail: failed.error || failed.name, action: "details" };
  if (failed) return { label: "Couldn't unpack", tone: "bad", detail: failed.error || failed.name, action: "details" };
  const missing = by("missing")[0];
  if (missing) return { label: "Parts missing", tone: "warn", detail: missing.error || missing.name, action: "details" };
  const done = by("done");
  if (done.length) {
    return { label: "Unpacked", tone: "good", detail: done.length === 1 ? done[0].name : `${done.length} archives`, action: "open" };
  }
  return null;
}
