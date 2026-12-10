// Will the downloads fit? Files are written as they arrive (sparse), so what a drive still has to
// take is what each unfinished download hasn't got yet, plus, when archives get unpacked, about
// as much again as the archives. Said early, so a download never stops at 99% with a full disk.
import { bytes } from "./format";
import type { Torrent } from "./types";

/** kept free on top of what downloads need: Windows and partly written pieces want some room */
export const SPACE_MARGIN = 512 * 1024 * 1024;

export interface SpaceProblem {
  /** download: the files themselves won't fit. unpack: they fit, unpacking them afterwards won't */
  kind: "download" | "unpack";
  /** "D:" or the network share */
  drive: string;
  /** bytes to free up */
  short: number;
  free: number;
  /** what the unfinished downloads on that drive still need, all together */
  left: number;
  /** what unpacking them is expected to need, all together */
  unpack: number;
  /** how many unfinished downloads share the drive */
  count: number;
  /** unpack: its archives are one .zip each, so it can be unpacked in place instead */
  zip?: boolean;
}

/** "D:" for D:\anything, \\server\share for a network path */
export function driveOf(path: string): string {
  const letter = /^([a-zA-Z]):/.exec(path);
  if (letter) return `${letter[1].toUpperCase()}:`;
  const unc = /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.exec(path);
  if (unc) return unc[0].replace(/\//g, "\\");
  return path.startsWith("/") ? "/" : path;
}

/** a download that still writes to its drive */
export function unfinished(t: Torrent): boolean {
  return !t.complete && t.hasMeta && t.state !== "pending" && t.size > 0;
}

/** the error libtorrent gives when the disk is full */
export function diskFull(t: Torrent): boolean {
  return t.state === "error" && /space on the disk|disk is full|not enough space|no space left|ENOSPC/i.test(t.error);
}

/**
 * Which downloads won't fit on their drive. `free` is bytes free per drive (null: unknown, so
 * nothing is said); `unpackOf` is what unpacking a download should need (0: nothing to unpack).
 */
export function spaceProblems(
  torrents: Torrent[],
  free: Record<string, number | null | undefined>,
  unpackOf: (t: Torrent) => number,
): Record<string, SpaceProblem> {
  const byDrive = new Map<string, Torrent[]>();
  for (const t of torrents) {
    if (!unfinished(t)) continue;
    const d = driveOf(t.path);
    byDrive.set(d, [...(byDrive.get(d) ?? []), t]);
  }
  const out: Record<string, SpaceProblem> = {};
  for (const [drive, list] of byDrive) {
    const f = free[drive];
    if (f === null || f === undefined) continue;
    const left = list.reduce((n, t) => n + Math.max(0, t.size - t.done), 0);
    const unpack = list.reduce((n, t) => n + Math.max(0, unpackOf(t)), 0);
    const base = { drive, free: f, left, unpack, count: list.length };
    if (left + SPACE_MARGIN > f) {
      for (const t of list) out[t.id] = { ...base, kind: "download", short: left + SPACE_MARGIN - f };
    } else if (left + unpack + SPACE_MARGIN > f) {
      for (const t of list) if (unpackOf(t) > 0) out[t.id] = { ...base, kind: "unpack", short: left + unpack + SPACE_MARGIN - f };
    }
  }
  return out;
}

/** the same problem said in words: a short label, a title and a sentence or two */
export function spaceWords(p: SpaceProblem, name: string): { label: string; title: string; body: string } {
  const what = p.count > 1 ? `your ${p.count} downloads on ${p.drive}` : "this download";
  if (p.kind === "download") {
    return {
      label: "Short of space",
      title: `${p.drive} is short of space`,
      body: `Finishing ${what} needs ${bytes(p.left)} and ${p.drive} has ${bytes(p.free)} free. Free up at least ${bytes(p.short)}, or ${p.count > 1 ? "they stop" : `${name} stops`} with a full disk. Once there's room it carries on by itself.`,
    };
  }
  return {
    label: "No room to unpack",
    title: `No room to unpack it on ${p.drive}`,
    body: `Downloading carries on. Unpacking it afterwards needs about ${bytes(p.unpack)} more (the archives' size; more if they're compressed). Free up about ${bytes(p.short)} on ${p.drive} before it finishes${p.zip ? ", or unpack it in place" : ""}.`,
  };
}
