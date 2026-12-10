// Unpacking a .zip "in place", for when the disk has no room for the zip and its files at once.
// Files come out a batch at a time from the end of the zip, and the zip is cut short behind each
// batch, so the disk only ever needs room for one batch. Between batches the zip is a proper zip
// of what is still in it. Its full table of contents is kept in a small file beside it until the
// end, so a stop (quitting, a crash, a power cut) carries on where it was.
//
// How a batch goes: the zip's table of contents is rewritten to list only the batch, 7-Zip
// unpacks that, the table is written again listing what is left, and the file is cut there.
// No Electron here, so the tests drive it with the real 7z.exe.
import { existsSync } from "node:fs";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bytes } from "@shared/format";

const EOCD = 0x06054b50;
const EOCD64 = 0x06064b50;
const LOCATOR64 = 0x07064b50;
const CENTRAL = 0x02014b50;
const MAX16 = 0xffff;
const MAX32 = 0xffffffff;

export interface ZipItem {
  /** where its local header starts */
  offset: number;
  csize: number;
  usize: number;
  folder: boolean;
  name: string;
  /** its central directory record as the zip has it */
  record: Buffer;
  /** its path as 7-Zip shows it */
  path7?: string;
}

export interface ZipIndex {
  /** sorted by where they sit in the file */
  items: ZipItem[];
  /** where the central directory starts (the end of the last item) */
  cdOffset: number;
}

/** reads a zip's table of contents (zip64 too). Throws on what can't be unpacked in place. */
export async function readZipIndex(path: string): Promise<ZipIndex> {
  const fh = await open(path, "r");
  try {
    const size = (await fh.stat()).size;
    const tailLen = Math.min(size, 22 + MAX16 + 20);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    let e = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD && i + 22 + tail.readUInt16LE(i + 20) <= tailLen) {
        e = i;
        break;
      }
    }
    if (e < 0) throw new Error("It isn't a complete zip (its table of contents is missing).");
    const eocdPos = size - tailLen + e;
    let count = tail.readUInt16LE(e + 10);
    let cdSize = tail.readUInt32LE(e + 12);
    let cdOffset = tail.readUInt32LE(e + 16);
    let multiDisk = tail.readUInt16LE(e + 4) !== 0 || tail.readUInt16LE(e + 6) !== 0;
    let cdEnd = eocdPos;
    if (e >= 20 && tail.readUInt32LE(e - 20) === LOCATOR64) {
      const at = Number(tail.readBigUInt64LE(e - 20 + 8));
      const z = Buffer.alloc(56);
      await fh.read(z, 0, 56, at);
      if (z.readUInt32LE(0) !== EOCD64) throw new Error("Its zip64 table of contents is broken.");
      multiDisk = z.readUInt32LE(16) !== 0 || z.readUInt32LE(20) !== 0;
      count = Number(z.readBigUInt64LE(32));
      cdSize = Number(z.readBigUInt64LE(40));
      cdOffset = Number(z.readBigUInt64LE(48));
      cdEnd = at;
    }
    if (multiDisk) throw new Error("Zips split over several files can't be unpacked in place.");
    if (cdOffset + cdSize !== cdEnd) throw new Error("This zip has something stuck in front of it, so it can't be unpacked in place.");
    const buf = Buffer.alloc(cdSize);
    await fh.read(buf, 0, cdSize, cdOffset);
    const items: ZipItem[] = [];
    let p = 0;
    for (let n = 0; n < count; n++) {
      if (p + 46 > buf.length || buf.readUInt32LE(p) !== CENTRAL) throw new Error("Its table of contents is damaged.");
      const flags = buf.readUInt16LE(p + 8);
      let csize = buf.readUInt32LE(p + 20);
      let usize = buf.readUInt32LE(p + 24);
      const nlen = buf.readUInt16LE(p + 28);
      const xlen = buf.readUInt16LE(p + 30);
      const clen = buf.readUInt16LE(p + 32);
      const disk = buf.readUInt16LE(p + 34);
      const attr = buf.readUInt32LE(p + 38);
      let offset = buf.readUInt32LE(p + 42);
      const nameBuf = buf.subarray(p + 46, p + 46 + nlen);
      const name = flags & 0x800 ? nameBuf.toString("utf8") : nameBuf.toString("latin1");
      for (let x = p + 46 + nlen; x + 4 <= p + 46 + nlen + xlen; ) {
        const id = buf.readUInt16LE(x);
        const len = buf.readUInt16LE(x + 2);
        if (id === 0x0001) {
          let q = x + 4;
          if (usize === MAX32) (usize = Number(buf.readBigUInt64LE(q))), (q += 8);
          if (csize === MAX32) (csize = Number(buf.readBigUInt64LE(q))), (q += 8);
          if (offset === MAX32) offset = Number(buf.readBigUInt64LE(q));
        }
        x += 4 + len;
      }
      if (disk !== 0 && disk !== MAX16) throw new Error("Zips split over several files can't be unpacked in place.");
      const len = 46 + nlen + xlen + clen;
      items.push({
        offset,
        csize,
        usize,
        folder: /[\\/]$/.test(name) || (attr & 0x10) !== 0,
        name,
        record: Buffer.from(buf.subarray(p, p + len)),
      });
      p += len;
    }
    items.sort((a, b) => a.offset - b.offset);
    for (let i = 0; i < items.length; i++) {
      const end = i + 1 < items.length ? items[i + 1].offset : cdOffset;
      if (items[i].offset >= end) throw new Error("Its table of contents points at the same place twice.");
    }
    return { items, cdOffset };
  } finally {
    await fh.close();
  }
}

/** a table of contents (with its end records) for these items, to be written at `at` */
export function directory(items: ZipItem[], at: number): Buffer {
  const records = Buffer.concat(items.map((i) => i.record));
  const count = items.length;
  const size = records.length;
  const parts: Buffer[] = [records];
  if (count >= MAX16 || size >= MAX32 || at >= MAX32) {
    const z = Buffer.alloc(56);
    z.writeUInt32LE(EOCD64, 0);
    z.writeBigUInt64LE(44n, 4);
    z.writeUInt16LE(45, 12);
    z.writeUInt16LE(45, 14);
    z.writeBigUInt64LE(BigInt(count), 24);
    z.writeBigUInt64LE(BigInt(count), 32);
    z.writeBigUInt64LE(BigInt(size), 40);
    z.writeBigUInt64LE(BigInt(at), 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(LOCATOR64, 0);
    loc.writeBigUInt64LE(BigInt(at + size), 8);
    loc.writeUInt32LE(1, 16);
    parts.push(z, loc);
  }
  const e = Buffer.alloc(22);
  e.writeUInt32LE(EOCD, 0);
  e.writeUInt16LE(Math.min(count, MAX16), 8);
  e.writeUInt16LE(Math.min(count, MAX16), 10);
  e.writeUInt32LE(Math.min(size, MAX32), 12);
  e.writeUInt32LE(Math.min(at, MAX32), 16);
  parts.push(e);
  return Buffer.concat(parts);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** writes `buf` at `at` and ends the file right after it. A file still held by the torrent
 * (Windows won't shorten a file another handle has mapped) is tried again for a while. */
export async function writeTail(path: string, at: number, buf: Buffer, waitMs = 30_000): Promise<void> {
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      const fh = await open(path, "r+");
      try {
        await fh.write(buf, 0, buf.length, at);
        await fh.truncate(at + buf.length);
        await fh.sync();
      } finally {
        await fh.close();
      }
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (Date.now() > until || !(code === "EBUSY" || code === "EPERM" || code === "EACCES" || code === "UNKNOWN")) throw e;
      await sleep(500);
    }
  }
}

interface Saved {
  v: 1;
  cdOffset: number;
  /** how many items (from the start of the file) are still in the zip */
  remaining: number;
  items: Array<Omit<ZipItem, "record"> & { record: string }>;
}

async function save(sidecar: string, idx: ZipIndex, remaining: number): Promise<void> {
  const s: Saved = { v: 1, cdOffset: idx.cdOffset, remaining, items: idx.items.map((i) => ({ ...i, record: i.record.toString("base64") })) };
  await writeFile(`${sidecar}.tmp`, JSON.stringify(s));
  await rename(`${sidecar}.tmp`, sidecar);
}

async function load(sidecar: string): Promise<{ idx: ZipIndex; remaining: number }> {
  const s = JSON.parse(await readFile(sidecar, "utf8")) as Saved;
  if (s.v !== 1) throw new Error("unknown in-place state");
  return { idx: { cdOffset: s.cdOffset, items: s.items.map((i) => ({ ...i, record: Buffer.from(i.record, "base64") })) }, remaining: s.remaining };
}

export interface InPlaceOptions {
  zip: string;
  /** the hidden folder the files go into */
  out: string;
  /** where the table of contents is kept meanwhile */
  sidecar: string;
  /** each item's path as 7-Zip names it, by where the item starts in the zip */
  names(zip: string): Promise<Map<number, string>>;
  /** unpacks the files named in `list` (a UTF-8 file, one 7-Zip path a line) into `out`, overwriting */
  extract(zip: string, out: string, list: string, onPercent: (p: number) => void, signal: AbortSignal): Promise<{ ok: boolean; aborted?: boolean; error?: string }>;
  free(): Promise<number | null>;
  /** room to leave on the disk */
  margin: number;
  /** most unpacked bytes in one batch (a stop redoes at most one) */
  maxBatch: number;
  progress(fraction: number): void;
  /** once, right before the zip is changed for the first time */
  beforeFirstCut(): Promise<void>;
  signal: AbortSignal;
  log(msg: string): void;
}

export type InPlaceResult =
  | { state: "done"; files: number }
  | { state: "stopped" }
  | { state: "failed"; error: string; noRoom?: { need: number; free: number } };

/** true when an in-place unpack of this zip has started cutting it and should carry on */
export function inPlaceStarted(sidecar: string): boolean {
  return existsSync(sidecar);
}

/**
 * How a batch goes: 7-Zip unpacks the files at the end of the zip, named one by one (a zip whose
 * table lists fewer files isn't enough: 7-Zip also finds the ones before them), then the zip's
 * table is written again without them, where they began, and the file is cut there.
 */
export async function unpackInPlace(o: InPlaceOptions): Promise<InPlaceResult> {
  let idx: ZipIndex;
  let remaining: number;
  let cutYet = false;
  if (existsSync(o.sidecar)) {
    ({ idx, remaining } = await load(o.sidecar));
    cutYet = true;
    if (remaining > 0) {
      // a stop may have come between noting a batch as done and cutting the zip
      const at = cutAt(idx, remaining);
      await writeTail(o.zip, at, directory(idx.items.slice(0, remaining), at));
    }
  } else {
    // nothing is kept beside it until the zip is about to change: a zip that was only looked at
    // stays exactly as the torrent has it
    idx = await readZipIndex(o.zip);
    remaining = idx.items.length;
    const names = await o.names(o.zip);
    for (const it of idx.items) {
      const n = names.get(it.offset);
      if (n === undefined) return { state: "failed", error: "7-Zip reads this zip's list of files differently, so it was left packed." };
      it.path7 = n;
    }
  }
  // will it fit? Every batch takes its files' full size and gives back what they took in the zip,
  // so a zip that compresses well needs more room as it goes. Nothing is touched when it won't.
  const free0 = await o.free();
  const need = roomNeeded(idx, remaining);
  if (free0 !== null && need + o.margin > free0) {
    return {
      state: "failed",
      error: `Not enough free space even to unpack it in place: it needs about ${bytes(need + o.margin)} free, ${bytes(free0)} is free.`,
      noRoom: { need: need + o.margin, free: free0 },
    };
  }
  const total = idx.items.reduce((n, i) => n + i.usize, 0) || 1;
  const doneBytes = () => idx.items.slice(remaining).reduce((n, i) => n + i.usize, 0);
  const list = `${o.sidecar}.list`;

  while (remaining > 0) {
    if (o.signal.aborted) return { state: "stopped" };
    const free = await o.free();
    const budget = free === null ? Infinity : free - o.margin;
    let k = remaining;
    let batch = 0;
    while (k > 0) {
      const u = idx.items[k - 1].usize;
      if (k < remaining && (batch + u > budget || batch + u > o.maxBatch)) break;
      if (k === remaining && u > budget) {
        return {
          state: "failed",
          error: `Not enough free space to carry on unpacking in place: the next file needs ${bytes(u + o.margin)}, ${bytes(free ?? 0)} is free.`,
          noRoom: { need: u + o.margin, free: free ?? 0 },
        };
      }
      batch += u;
      k--;
    }
    const part = idx.items.slice(k, remaining);
    // folders are made here (naming one to 7-Zip would unpack everything in it)
    for (const it of part) {
      // an empty folder with a name Windows can't have is left out (7-Zip makes the ones files need)
      if (it.folder) await mkdir(join(o.out, it.path7!), { recursive: true }).catch(() => undefined);
    }
    const files = part.filter((it) => !it.folder);
    if (files.length) {
      await writeFile(list, files.map((it) => it.path7).join("\r\n") + "\r\n", "utf8");
      const before = doneBytes();
      const x = await o.extract(o.zip, o.out, list, (p) => o.progress(Math.min(1, (before + (batch * p) / 100) / total)), o.signal);
      if (!x.ok) {
        await rm(list, { force: true });
        if (x.aborted) return { state: "stopped" };
        return { state: "failed", error: x.error || "7-Zip couldn't unpack it." };
      }
    }
    // it's out: the zip ends where the batch began
    if (!cutYet) {
      await o.beforeFirstCut();
      cutYet = true;
    }
    remaining = k;
    await save(o.sidecar, idx, remaining);
    if (remaining > 0) {
      const cut = cutAt(idx, remaining);
      await writeTail(o.zip, cut, directory(idx.items.slice(0, remaining), cut));
    } else {
      await rm(o.zip, { force: true, maxRetries: 10, retryDelay: 500 });
    }
    o.progress(doneBytes() / total);
    o.log(`in place: ${idx.items.length - remaining}/${idx.items.length} out, ${bytes(doneBytes())} of ${bytes(total)}`);
  }
  if (existsSync(o.zip)) await rm(o.zip, { force: true, maxRetries: 10, retryDelay: 500 });
  await rm(list, { force: true });
  await rm(o.sidecar, { force: true });
  return { state: "done", files: idx.items.length };
}

/** the most room unpacking the first `remaining` items in place takes at any moment, going one
 * file at a time from the end */
export function roomNeeded(idx: ZipIndex, remaining = idx.items.length): number {
  let grown = 0;
  let worst = 0;
  for (let j = remaining - 1; j >= 0; j--) {
    const it = idx.items[j];
    worst = Math.max(worst, grown + it.usize);
    grown += it.usize - (cutAt(idx, j + 1) - it.offset);
  }
  return Math.max(0, worst);
}

/** where the zip is cut when the first `remaining` items are left in it */
function cutAt(idx: ZipIndex, remaining: number): number {
  return remaining < idx.items.length ? idx.items[remaining].offset : idx.cdOffset;
}
