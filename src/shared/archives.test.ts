import { describe, expect, it } from "vitest";
import { findArchiveSets, unpackSummary, unsafeEntry, type UnpackSet } from "./archives";

const f = (path: string, size = 100, done = size, prio = 4) => ({ path, size, done, prio });

describe("findArchiveSets", () => {
  it("new-style RAR parts make one set opened from part 1", () => {
    const sets = findArchiveSets([f("Show/Show.part2.rar"), f("Show/Show.part1.rar"), f("Show/Show.part3.rar"), f("Show/info.nfo")]);
    expect(sets).toHaveLength(1);
    expect(sets[0]).toMatchObject({ name: "Show", first: "Show/Show.part1.rar", ready: true, size: 300 });
    expect(sets[0].parts).toEqual(["Show/Show.part1.rar", "Show/Show.part2.rar", "Show/Show.part3.rar"]);
  });
  it("zero-padded part numbers", () => {
    const sets = findArchiveSets([f("a.part01.rar"), f("a.part02.rar"), f("a.part10.rar"), ...Array.from({ length: 7 }, (_, i) => f(`a.part0${i + 3}.rar`))]);
    expect(sets).toHaveLength(1);
    expect(sets[0].parts).toHaveLength(10);
    expect(sets[0].ready).toBe(true);
  });
  it("old-style RAR: .rar then .r00, .r01", () => {
    const sets = findArchiveSets([f("x/Film.r01"), f("x/Film.rar"), f("x/Film.r00")]);
    expect(sets).toHaveLength(1);
    expect(sets[0]).toMatchObject({ name: "Film", first: "x/Film.rar", ready: true });
    expect(sets[0].parts).toEqual(["x/Film.rar", "x/Film.r00", "x/Film.r01"]);
  });
  it("split archives and split files (.001)", () => {
    const sets = findArchiveSets([f("Big.7z.002"), f("Big.7z.001"), f("movie.mkv.001"), f("movie.mkv.002"), f("subs.srt.001")]);
    expect(sets.map((s) => [s.name, s.first, s.parts.length])).toEqual([
      ["Big", "Big.7z.001", 2],
      ["movie", "movie.mkv.001", 2],
      ["subs", "subs.srt.001", 1],
    ]);
  });
  it("single ZIP and 7z files, case and folders kept apart", () => {
    const sets = findArchiveSets([f("A/data.ZIP"), f("B/data.zip"), f("tools.7z"), f("readme.txt"), f("cover.jpg")]);
    expect(sets.map((s) => s.first)).toEqual(["A/data.ZIP", "B/data.zip", "tools.7z"]);
  });
  it("a gap in the parts, a missing first part, and parts left out are reported", () => {
    const gap = findArchiveSets([f("g.part1.rar"), f("g.part3.rar")])[0];
    expect(gap.ready).toBe(false);
    expect(gap.missing).toMatch(/aren't in this torrent/);
    const head = findArchiveSets([f("h.r00"), f("h.r01")])[0];
    expect(head.missing).toMatch(/first part/);
    const skipped = findArchiveSets([f("s.part1.rar"), f("s.part2.rar", 100, 0, 0)])[0];
    expect(skipped.missing).toMatch(/weren't chosen/);
  });
  it("not ready while a part is still downloading", () => {
    const s = findArchiveSets([f("d.part1.rar"), f("d.part2.rar", 100, 40)])[0];
    expect(s.ready).toBe(false);
    expect(s.missing).toBeUndefined();
  });
  it("keys are stable: lower case, forward slashes", () => {
    expect(findArchiveSets([f("Show\\Show.Part1.RAR")])[0].key).toBe("show/show.part1.rar");
  });
});

describe("unsafeEntry", () => {
  it("catches names that would land outside the folder", () => {
    for (const p of ["../evil", "a/../../b", "..\\x", "/etc/passwd", "\\\\server\\share\\x", "C:\\Windows\\x", "c:x"]) {
      expect(unsafeEntry(p), p).toBe(true);
    }
    for (const p of ["a/b.txt", "..hidden", "a..b/c", "folder\\file.mkv"]) expect(unsafeEntry(p), p).toBe(false);
  });
});

describe("unpackSummary", () => {
  const set = (state: UnpackSet["state"], extra: Partial<UnpackSet> = {}): UnpackSet => ({
    key: state,
    name: `n-${state}`,
    first: "x",
    parts: ["x"],
    size: 1,
    state,
    percent: 0,
    ...extra,
  });
  it("unpacking shows the percent and which set", () => {
    const s = unpackSummary([set("done"), set("unpacking", { percent: 42.7 }), set("waiting")]);
    expect(s).toMatchObject({ label: "Unpacking", tone: "holo", detail: "n-unpacking (2 of 3) · 42%" });
    expect(s?.percent).toBeCloseTo(0.427);
  });
  it("a password comes before everything else that has settled", () => {
    expect(unpackSummary([set("done"), set("password", { wrongPassword: true })])).toMatchObject({ label: "Needs a password", action: "password", detail: "n-password: that password didn't work" });
  });
  it("done, failed, nothing", () => {
    expect(unpackSummary([set("done", { target: "C:/x" })])).toMatchObject({ label: "Unpacked", tone: "good", action: "open" });
    expect(unpackSummary([set("failed", { error: "boom" })])).toMatchObject({ label: "Couldn't unpack", detail: "boom" });
    expect(unpackSummary([set("skipped")])).toBeNull();
    expect(unpackSummary([])).toBeNull();
  });
});
