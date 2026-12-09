// The unpacker against the real 7z.exe (resources/7zip, `npm run 7zip`) and Windows' tar.exe, on
// archives made here. Nothing outside a temp folder is touched.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { crc32 } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FileLike, UnpackSet } from "@shared/archives";
import { failKind, lastPercent, parseSlt } from "./sevenzip";
import { Unpacker, type UnpackMap } from "./unpack";

const SEVEN = resolve("resources/7zip/7z.exe");
const TAR = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
const have7z = existsSync(SEVEN);

let root = "";

function files(dir: string): FileLike[] {
  const out: FileLike[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      if (e.name.startsWith(".")) continue;
      if (e.isDirectory()) walk(full);
      else {
        const size = statSync(full).size;
        out.push({ path: relative(dir, full), size, done: size, prio: 4 });
      }
    }
  };
  walk(dir);
  return out;
}

/** a torrent folder of its own, with an unpacker looking at it */
function rig(opts: { seven?: string | null; free?: number; filesOf?: (dir: string) => FileLike[] } = {}) {
  const dir = mkdtempSync(join(root, "t-"));
  let saved: UnpackMap = {};
  const unpacker = new Unpacker({
    sevenZip: () => (opts.seven === undefined ? SEVEN : opts.seven),
    tar: () => (existsSync(TAR) ? TAR : null),
    torrent: async () => ({ path: dir, files: (opts.filesOf ?? files)(dir) }),
    load: () => ({}),
    save: (all) => (saved = structuredClone(all)),
    changed: () => undefined,
    log: () => undefined,
    freeBytes: opts.free === undefined ? undefined : async () => opts.free!,
  });
  const settledOf = async (id = "t1", ms = 30_000): Promise<UnpackSet[]> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const sets = unpacker.sets(id);
      if (sets.length && !sets.some((s) => s.state === "waiting" || s.state === "unpacking")) return sets;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`not settled: ${JSON.stringify(unpacker.sets(id))}`);
  };
  return { dir, unpacker, settledOf, saved: () => saved };
}

const z = (cwd: string, ...args: string[]) => execFileSync(SEVEN, args, { cwd, stdio: "pipe" });

function put(path: string, data: Buffer | string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

/** a stored (uncompressed) ZIP built by hand, so it can hold names 7-Zip would never write */
function rawZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const crc = crc32(e.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt32LE(crc >>> 0, 14);
    lh.writeUInt32LE(e.data.length, 18);
    lh.writeUInt32LE(e.data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt32LE(crc >>> 0, 16);
    ch.writeUInt32LE(e.data.length, 20);
    ch.writeUInt32LE(e.data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, name, e.data);
    centrals.push(ch, name);
    offset += 30 + name.length + e.data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "vt-unpack-"));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("7-Zip output", () => {
  it("parseSlt reads entries, folders and encryption", () => {
    const text = "Path = a/b.txt\r\nFolder = -\r\nSize = 12\r\nEncrypted = +\r\n\r\nPath = a\r\nFolder = +\r\nSize = 0\r\nEncrypted = -\r\n";
    expect(parseSlt(text)).toEqual([
      { path: "a/b.txt", size: 12, folder: false, encrypted: true },
      { path: "a", size: 0, folder: true, encrypted: false },
    ]);
  });
  it("lastPercent takes the newest number", () => {
    expect(lastPercent("  3% 1 - a\b\b\b\b  47% 2 - b")).toBe(47);
    expect(lastPercent("nothing")).toBeNull();
  });
  it("failKind sorts 7-Zip's complaints", () => {
    expect(failKind("ERROR: Wrong password : x.mkv")).toBe("password");
    expect(failKind("Can not open encrypted archive. Wrong password?")).toBe("password");
    expect(failKind("ERROR: Missing volume : x.7z.003")).toBe("missing");
    expect(failKind("ERROR: x.zip\nCan not open the file as archive")).toBe("notArchive");
    expect(failKind("There is not enough space on the disk")).toBe("space");
    expect(failKind("something odd")).toBe("other");
  });
});

describe.skipIf(!have7z)("unpacking with 7-Zip", () => {
  it("a ZIP with one top folder named like it: no folder in a folder", async () => {
    const r = rig();
    const src = join(r.dir, "src");
    const movie = randomBytes(300_000);
    put(join(src, "Movie", "movie.mkv"), movie);
    put(join(src, "Movie", "subs", "en.srt"), "hello");
    z(src, "a", "-tzip", join(r.dir, "Pack", "Movie.zip"), "Movie");
    rmSync(src, { recursive: true });
    expect(await r.unpacker.check("t1")).toBe(1);
    const [s] = await r.settledOf();
    expect(s.state).toBe("done");
    expect(s.target).toBe(join(r.dir, "Pack", "Movie"));
    expect(readFileSync(join(r.dir, "Pack", "Movie", "movie.mkv")).equals(movie)).toBe(true);
    expect(readFileSync(join(r.dir, "Pack", "Movie", "subs", "en.srt"), "utf8")).toBe("hello");
    // no hidden working folder left behind
    expect(readdirSync(join(r.dir, "Pack")).sort()).toEqual(["Movie", "Movie.zip"]);
    expect(r.saved().t1[0].state).toBe("done");
  });

  it("a 7z in three parts (.7z.001 …) and a second run into a fresh folder", async () => {
    const r = rig();
    const data = randomBytes(700_000);
    put(join(r.dir, "src", "big.bin"), data);
    z(join(r.dir, "src"), "a", "-mx0", "-v256k", join(r.dir, "Big.7z"), "big.bin");
    rmSync(join(r.dir, "src"), { recursive: true });
    expect(readdirSync(r.dir).filter((n) => n.startsWith("Big.7z.")).length).toBe(3);
    await r.unpacker.check("t1");
    let [s] = await r.settledOf();
    expect(s.state).toBe("done");
    expect(readFileSync(join(r.dir, "Big", "big.bin")).equals(data)).toBe(true);
    // checking again changes nothing; "Unpack again" goes into "Big (2)"
    await r.unpacker.check("t1");
    expect(r.unpacker.sets("t1")[0].state).toBe("done");
    r.unpacker.again("t1", s.key);
    [s] = await r.settledOf();
    expect(s.target).toBe(join(r.dir, "Big (2)"));
  });

  it("a locked 7z (names hidden too): asks, a wrong password asks again, the right one unpacks", async () => {
    const r = rig();
    put(join(r.dir, "src", "secret.txt"), "the plans");
    z(join(r.dir, "src"), "a", "-pS3cret!", "-mhe=on", join(r.dir, "Locked.7z"), "secret.txt");
    rmSync(join(r.dir, "src"), { recursive: true });
    await r.unpacker.check("t1");
    let [s] = await r.settledOf();
    expect(s.state).toBe("password");
    expect(s.wrongPassword).toBe(false);
    r.unpacker.password("t1", s.key, "nope");
    [s] = await r.settledOf();
    expect(s.state).toBe("password");
    expect(s.wrongPassword).toBe(true);
    r.unpacker.password("t1", s.key, "S3cret!");
    [s] = await r.settledOf();
    expect(s.state).toBe("done");
    expect(readFileSync(join(r.dir, "Locked", "secret.txt"), "utf8")).toBe("the plans");
    // the password is never written down
    expect(JSON.stringify(r.saved())).not.toContain("S3cret!");
  });

  it("a ZIP with locked files (names readable) asks for the password before unpacking", async () => {
    const r = rig();
    put(join(r.dir, "src", "a.txt"), "aaa");
    z(join(r.dir, "src"), "a", "-tzip", "-ppw", join(r.dir, "Docs.zip"), "a.txt");
    rmSync(join(r.dir, "src"), { recursive: true });
    await r.unpacker.check("t1");
    const [s] = await r.settledOf();
    expect(s.state).toBe("password");
    expect(existsSync(join(r.dir, "Docs"))).toBe(false);
  });

  it("an archive with ../ names is left packed, and nothing lands outside", async () => {
    const r = rig();
    put(join(r.dir, "inner", "Evil.zip"), rawZip([
      { name: "ok.txt", data: Buffer.from("fine") },
      { name: "../../escaped.txt", data: Buffer.from("bad") },
    ]));
    await r.unpacker.check("t1");
    const [s] = await r.settledOf();
    expect(existsSync(join(r.dir, "escaped.txt"))).toBe(false);
    expect(existsSync(join(root, "escaped.txt"))).toBe(false);
    expect(s.state).toBe("failed");
    expect(s.error).toMatch(/outside its own folder/);
  });

  it("a part that isn't in the torrent, and a set whose last part is missing on disk", async () => {
    const r = rig();
    const data = randomBytes(700_000);
    put(join(r.dir, "src", "x.bin"), data);
    z(join(r.dir, "src"), "a", "-mx0", "-v256k", join(r.dir, "Gap.7z"), "x.bin");
    z(join(r.dir, "src"), "a", "-mx0", "-v256k", join(r.dir, "Cut.7z"), "x.bin");
    rmSync(join(r.dir, "src"), { recursive: true });
    rmSync(join(r.dir, "Gap.7z.002"));
    rmSync(join(r.dir, "Cut.7z.003"));
    await r.unpacker.check("t1");
    const sets = await r.settledOf();
    const by = Object.fromEntries(sets.map((s) => [s.name, s]));
    expect(by.Gap.state).toBe("missing");
    expect(by.Cut.state).toBe("missing");
    expect(existsSync(join(r.dir, "Cut"))).toBe(false);
    expect(readdirSync(r.dir).some((n) => n.startsWith("."))).toBe(false);
  });

  it("not enough room on the disk: nothing is unpacked", async () => {
    const r = rig({ free: 1000 });
    put(join(r.dir, "src", "x.bin"), randomBytes(50_000));
    z(join(r.dir, "src"), "a", join(r.dir, "Room.7z"), "x.bin");
    rmSync(join(r.dir, "src"), { recursive: true });
    await r.unpacker.check("t1");
    const [s] = await r.settledOf();
    expect(s.state).toBe("failed");
    expect(s.error).toMatch(/Not enough free space/);
  });

  it("a file named .zip that isn't one is quietly skipped", async () => {
    const r = rig();
    put(join(r.dir, "fake.zip"), randomBytes(4000));
    await r.unpacker.check("t1");
    const [s] = await r.settledOf();
    expect(s.state).toBe("skipped");
  });

  it("removing the torrent while it unpacks stops 7-Zip and leaves no half folder", async () => {
    const r = rig();
    put(join(r.dir, "src", "x.bin"), randomBytes(60_000_000));
    z(join(r.dir, "src"), "a", "-mx1", join(r.dir, "Slow.7z"), "x.bin");
    rmSync(join(r.dir, "src"), { recursive: true });
    await r.unpacker.check("t1");
    const end = Date.now() + 10_000;
    while (r.unpacker.sets("t1")[0]?.state !== "unpacking" && Date.now() < end) await new Promise((res) => setTimeout(res, 10));
    r.unpacker.forget("t1");
    await new Promise((res) => setTimeout(res, 1500));
    expect(r.unpacker.sets("t1")).toEqual([]);
    expect(readdirSync(r.dir).sort()).toEqual(["Slow.7z"]);
  });
});

describe.skipIf(!existsSync(TAR))("without 7-Zip: Windows' tar", () => {
  it("unpacks a single ZIP", async () => {
    const r = rig({ seven: null });
    put(join(r.dir, "Plain.zip"), rawZip([{ name: "Plain/readme.txt", data: Buffer.from("hi") }]));
    await r.unpacker.check("t1");
    const [s] = await r.settledOf();
    expect(s.state).toBe("done");
    expect(readFileSync(join(r.dir, "Plain", "readme.txt"), "utf8")).toBe("hi");
  });
  it("says that parts need 7-Zip", async () => {
    const r = rig({ seven: null });
    put(join(r.dir, "a.7z.001"), randomBytes(10));
    put(join(r.dir, "a.7z.002"), randomBytes(10));
    await r.unpacker.check("t1");
    const [s] = await r.settledOf();
    expect(s.state).toBe("failed");
    expect(s.error).toMatch(/need 7-Zip/);
  });
});
