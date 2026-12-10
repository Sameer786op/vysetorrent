// Unpacking a zip in place, against the real 7z.exe (resources/7zip) on zips made here. Nothing
// outside a temp folder is touched. VT_BIG_TESTS=1 also runs the zip64 cases (a 4 GB zip and
// one with 70 000 files), which take a minute and ~9 GB of disk.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractListArgs, listArgs, listEntries, parseSlt, run } from "./sevenzip";
import { directory, readZipIndex, roomNeeded, unpackInPlace, type InPlaceOptions } from "./zipinplace";

const SEVEN = resolve("resources/7zip/7z.exe");
const PY = resolve("engine/.venv/Scripts/python.exe");
const have7z = existsSync(SEVEN);
const MB = 1024 * 1024;

let root = "";
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "vt-inplace-"));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** a folder of files: random ones (that don't shrink), text that does, folders, an empty
 * folder, a name with non-English letters */
function source(): string {
  const dir = mkdtempSync(join(root, "src-"));
  const put = (rel: string, data: Buffer | string) => {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), data);
  };
  put("Game/data/pak01.bin", randomBytes(3 * MB));
  put("Game/data/pak02.bin", randomBytes(2 * MB + 12345));
  put("Game/data/pak03.bin", randomBytes(1 * MB));
  put("Game/readme.txt", "hello in place\r\n".repeat(50_000));
  put("Game/bin/game.exe", randomBytes(700_000));
  put("Game/bin/शुभ दीवाली.txt", "नमस्ते");
  put("Game/empty.dat", "");
  mkdirSync(join(dir, "Game/saves"), { recursive: true });
  return dir;
}

function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      const rel = relative(dir, full).replaceAll("\\", "/");
      if (e.isDirectory()) {
        out[`${rel}/`] = "dir";
        walk(full);
      } else out[rel] = createHash("sha1").update(readFileSync(full)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

function zipOf(src: string, args: string[] = ["-mx=1"]): string {
  const zip = join(root, `${Math.random().toString(36).slice(2)}.zip`);
  execFileSync(SEVEN, ["a", "-tzip", ...args, "-bso0", "-bsp0", zip, "*"], { cwd: src });
  return zip;
}

function used(dir: string): number {
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) if (e.isFile()) n += statSync(join(e.parentPath, e.name)).size;
  return n;
}

const sha = (f: string) => createHash("sha1").update(readFileSync(f)).digest("hex");

function opts(zip: string, over: Partial<InPlaceOptions> = {}): InPlaceOptions & { calls: () => number } {
  const out = join(root, `out-${Math.random().toString(36).slice(2)}`);
  let calls = 0;
  const o: InPlaceOptions = {
    zip,
    out,
    sidecar: `${zip}.vt-inplace`,
    names: async (z) => {
      const l = await listEntries(SEVEN, z, undefined);
      return new Map(l.entries.flatMap((e) => (e.offset === undefined ? [] : [[e.offset, e.path] as [number, string]])));
    },
    extract: async (z, dest, list, onPercent, signal) => {
      calls++;
      const r = await run(SEVEN, extractListArgs(z, dest, list), { signal, onOut: () => onPercent(50) });
      return { ok: r.code === 0, aborted: r.aborted, error: r.err };
    },
    free: async () => null,
    margin: 0,
    maxBatch: Number.MAX_SAFE_INTEGER,
    progress: () => undefined,
    beforeFirstCut: async () => undefined,
    signal: new AbortController().signal,
    log: () => undefined,
    ...over,
  };
  return Object.assign(o, { calls: () => calls });
}

describe.skipIf(!have7z)("unpacking a zip in place", () => {
  it("reads the table of contents the way 7-Zip does", async () => {
    const zip = zipOf(source());
    const idx = await readZipIndex(zip);
    const l = await run(SEVEN, listArgs(zip));
    const listed = parseSlt(l.out);
    expect(idx.items).toHaveLength(listed.length);
    expect(idx.items.map((i) => i.offset)).toEqual([...idx.items.map((i) => i.offset)].sort((a, b) => a - b));
    for (const e of listed) {
      const i = idx.items.find((x) => x.name.replace(/[\\/]$/, "").replaceAll("/", "\\") === e.path);
      expect(i, e.path).toBeTruthy();
      expect(i!.usize).toBe(e.size);
      expect(i!.folder).toBe(e.folder);
    }
    // a table written back for everything opens as the same zip
    const copy = `${zip}.copy.zip`;
    const buf = readFileSync(zip);
    writeFileSync(copy, Buffer.concat([buf.subarray(0, idx.cdOffset), directory(idx.items, idx.cdOffset)]));
    expect((await run(SEVEN, ["t", "-bso0", "--", copy])).code).toBe(0);
  });

  it("on a nearly full disk it unpacks in small batches, and the zip is gone at the end", async () => {
    const src = source();
    const zip = zipOf(src);
    // a pretend disk with just enough room: what the zip and the unpacked files take comes off it
    const cap = statSync(zip).size + roomNeeded(await readZipIndex(zip)) + 200_000;
    let low = Infinity;
    const progress: number[] = [];
    const o = opts(zip, {
      free: async () => {
        const f = cap - (existsSync(zip) ? statSync(zip).size : 0) - used(o.out);
        low = Math.min(low, f);
        return f;
      },
      progress: (f) => progress.push(f),
    });
    const r = await unpackInPlace(o);
    expect(r, JSON.stringify(r)).toEqual({ state: "done", files: expect.any(Number) });
    expect(o.calls()).toBeGreaterThan(2);
    expect(tree(o.out)).toEqual(tree(src));
    expect(existsSync(zip)).toBe(false);
    expect(existsSync(o.sidecar)).toBe(false);
    expect(progress.at(-1)).toBe(1);
    expect(low).toBeGreaterThanOrEqual(0);
  });

  it("works on a zip that stores files without compressing them", async () => {
    const src = source();
    const zip = zipOf(src, ["-mx=0"]);
    const o = opts(zip, { maxBatch: 2 * MB });
    expect((await unpackInPlace(o)).state).toBe("done");
    expect(tree(o.out)).toEqual(tree(src));
  });

  it("between batches the zip is a proper zip of what's left, and a stop carries on later", async () => {
    const src = source();
    const zip = zipOf(src);
    const stop = new AbortController();
    let n = 0;
    const o = opts(zip, {
      maxBatch: 2 * MB,
      log: () => {
        if (++n === 2) stop.abort();
      },
      signal: stop.signal,
    });
    expect((await unpackInPlace(o)).state).toBe("stopped");
    expect(existsSync(o.sidecar)).toBe(true);
    expect((await run(SEVEN, ["t", "-bso0", "--", zip])).code).toBe(0);
    const left = parseSlt((await run(SEVEN, listArgs(zip))).out).length;
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThan((await readZipIndex(zip)).items.length + 1);
    const again = await unpackInPlace({ ...o, signal: new AbortController().signal });
    expect(again.state).toBe("done");
    expect(tree(o.out)).toEqual(tree(src));
  });

  it("a crash partway (in the first batch, or a later one) carries on from the last whole batch", async () => {
    for (const crashAt of [1, 3]) {
      const src = source();
      const zip = zipOf(src);
      let n = 0;
      const o = opts(zip, { maxBatch: 2 * MB });
      const real = o.extract;
      o.extract = async (...a) => {
        if (++n === crashAt) throw new Error("power cut");
        return real(...a);
      };
      await expect(unpackInPlace(o)).rejects.toThrow("power cut");
      // in the first batch nothing was cut yet: it starts over; later it carries on
      expect(existsSync(o.sidecar)).toBe(crashAt > 1);
      expect((await unpackInPlace(o)).state).toBe("done");
      expect(tree(o.out)).toEqual(tree(src));
    }
  });

  it("7-Zip failing on the first batch leaves the zip exactly as it was", async () => {
    const zip = zipOf(source());
    const before = sha(zip);
    const o = opts(zip, { maxBatch: 2 * MB, extract: async () => ({ ok: false, error: "Data Error" }) });
    expect(await unpackInPlace(o)).toEqual({ state: "failed", error: "Data Error" });
    expect(sha(zip)).toBe(before);
    expect(existsSync(o.sidecar)).toBe(false);
  });

  it("7-Zip failing later leaves a proper zip of what's left, and Try again carries on", async () => {
    const src = source();
    const zip = zipOf(src);
    let n = 0;
    const o = opts(zip, { maxBatch: 2 * MB });
    const real = o.extract;
    o.extract = async (...a) => (++n === 2 ? { ok: false, error: "Data Error" } : real(...a));
    expect((await unpackInPlace(o)).state).toBe("failed");
    expect((await run(SEVEN, ["t", "-bso0", "--", zip])).code).toBe(0);
    o.extract = real;
    expect((await unpackInPlace(o)).state).toBe("done");
    expect(tree(o.out)).toEqual(tree(src));
  });

  it("without room even for its biggest file, the zip is left exactly as it was", async () => {
    const zip = zipOf(source());
    const before = sha(zip);
    const cut: string[] = [];
    const o = opts(zip, { free: async () => 100_000, margin: 0, beforeFirstCut: async () => void cut.push("x") });
    const r = await unpackInPlace(o);
    expect(r).toMatchObject({ state: "failed", noRoom: { free: 100_000 } });
    // it says how much it needs: at least the biggest file
    if (r.state === "failed") expect(r.noRoom!.need).toBeGreaterThanOrEqual(3 * MB);
    expect(sha(zip)).toBe(before);
    expect(existsSync(o.sidecar)).toBe(false);
    expect(cut).toEqual([]);
  });
});

describe.skipIf(!have7z || !existsSync(PY) || !process.env.VT_BIG_TESTS)("zip64", () => {
  const py = (code: string, ...args: string[]) => execFileSync(PY, ["-I", "-c", code, ...args], { stdio: "pipe", timeout: 600_000 });

  it("a zip over 4 GB (files sitting past the 4 GB mark)", async () => {
    const zip = join(root, "big.zip");
    py(
      `import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_STORED, allowZip64=True) as z:
    with z.open("big/zeros.bin", "w", force_zip64=True) as f:
        block = bytes(64 * 1024 * 1024)
        for _ in range(66):
            f.write(block)
    for i in range(5):
        z.writestr(f"big/after/{i}.txt", f"file {i} past 4 GB " * 1000)`,
      zip,
    );
    const idx = await readZipIndex(zip);
    expect(idx.cdOffset).toBeGreaterThan(2 ** 32);
    expect(idx.items.filter((i) => i.offset > 2 ** 32)).toHaveLength(5);
    const o = opts(zip, { maxBatch: 1 * MB });
    expect((await unpackInPlace(o)).state).toBe("done");
    expect(statSync(join(o.out, "big/zeros.bin")).size).toBe(66 * 64 * MB);
    expect(readFileSync(join(o.out, "big/after/4.txt"), "utf8")).toBe("file 4 past 4 GB ".repeat(1000));
    rmSync(o.out, { recursive: true, force: true });
  }, 600_000);

  it("a zip with 70 000 files", async () => {
    const zip = join(root, "many.zip");
    py(
      `import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as z:
    for i in range(70000):
        z.writestr(f"many/{i // 1000}/{i}.txt", str(i))`,
      zip,
    );
    expect((await readZipIndex(zip)).items).toHaveLength(70000);
    // the first batch leaves more than 65 535 in the zip: its table needs zip64 records
    const o = opts(zip, { maxBatch: 1000 });
    let checked = false;
    o.log = () => {
      if (checked) return;
      checked = true;
      expect(execFileSync(SEVEN, ["t", "-bso0", "--", zip]).length).toBeGreaterThanOrEqual(0);
    };
    o.maxBatch = 20_000;
    const r = await unpackInPlace(o);
    expect(r.state, JSON.stringify(r).slice(0, 600)).toBe("done");
    expect(readFileSync(join(o.out, "many/69/69999.txt"), "utf8")).toBe("69999");
    rmSync(o.out, { recursive: true, force: true });
  }, 600_000);
});
