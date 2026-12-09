import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ shell: {}, net: {}, app: { getPath: () => "" } }));
vi.mock("./log", () => ({ log: () => undefined }));
vi.mock("./store", () => ({ data: { value: { boost: null }, set: () => undefined } }));

const { planTrash } = await import("./trash");
const { parseList, FALLBACK } = await import("./boost");
const { steadyRate, autoUploadCap } = await import("./speedtest");

describe("planTrash", () => {
  const root = resolve("C:/Downloads");
  it("a folder that holds only the torrent's files goes in one piece", () => {
    const p = planTrash(root, ["Show/ep1.mkv", "Show/sub/ep2.mkv"], []);
    expect(p.items).toEqual([join(root, "Show")]);
    expect(p.dirs).toEqual([]);
  });
  it("a folder with other files in it: file by file, empty folders tidied deepest first", () => {
    const p = planTrash(root, ["Show/ep1.mkv", "Show/sub/ep2.mkv"], [join(root, "Show/mine.txt")]);
    expect(p.items).toEqual([join(root, "Show/ep1.mkv"), join(root, "Show/sub/ep2.mkv")]);
    expect(p.dirs).toEqual([join(root, "Show/sub"), join(root, "Show")]);
  });
  it("a single file, plus the part file", () => {
    const p = planTrash(root, ["ubuntu.iso"], null, ".abc.parts");
    expect(p.items).toEqual([join(root, "ubuntu.iso"), join(root, ".abc.parts")]);
    expect(p.dirs).toEqual([]);
  });
  it("never names anything outside the save folder", () => {
    const p = planTrash(root, ["../evil.txt", "a/../../b", "/abs.txt", "ok.txt"], null);
    expect(p.items).toEqual([join(root, "ok.txt")]);
  });
  it("unknown folder contents: file by file", () => {
    expect(planTrash(root, ["Show/a"], null).items).toEqual([join(root, "Show/a")]);
  });
});

describe("tracker boost list", () => {
  it("keeps only tracker URLs, once each", () => {
    const text = "udp://a.org:1337/announce\n\nhttp://b.org:80/announce\nudp://a.org:1337/announce\n# note\nnot a url\nwss://c.org/announce\n";
    expect(parseList(text)).toEqual(["udp://a.org:1337/announce", "http://b.org:80/announce", "wss://c.org/announce"]);
    expect(FALLBACK.length).toBeGreaterThan(3);
  });
});

describe("speed test maths", () => {
  it("ignores the warm-up and finds the steady rate", () => {
    const s = [];
    // 0.5 MB/s for the first second, then 10 MB/s
    let bytes = 0;
    for (let t = 0; t <= 6000; t += 100) {
      s.push({ t, bytes });
      bytes += t < 1000 ? 50_000 : 1_000_000;
    }
    const r = steadyRate(s);
    expect(r).toBeGreaterThan(9_500_000);
    expect(r).toBeLessThan(10_500_000);
  });
  it("auto-tune caps upload at 80%", () => {
    expect(autoUploadCap(null)).toBe(0);
    expect(autoUploadCap({ down: 1, up: 1_000_000, at: 0 })).toBe(800_000);
    expect(autoUploadCap({ down: 1, up: 1000, at: 0 })).toBe(20 * 1024);
  });
});
