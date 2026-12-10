import { describe, expect, it } from "vitest";
import type { Torrent } from "./types";
import { SPACE_MARGIN, diskFull, driveOf, spaceProblems, spaceWords } from "./space";

const GB = 1024 ** 3;
const T = (p: Partial<Torrent>): Torrent =>
  ({ id: "a", name: "Big", state: "downloading", complete: false, hasMeta: true, size: 200 * GB, done: 5 * GB, path: "D:\\", error: "", ...p }) as Torrent;
const none = () => 0;

describe("which drive a download is on", () => {
  it("reads drive letters and network shares", () => {
    expect(driveOf("d:\\Games")).toBe("D:");
    expect(driveOf("D:")).toBe("D:");
    expect(driveOf("\\\\nas\\media\\films")).toBe("\\\\nas\\media");
    expect(driveOf("//nas/media/films")).toBe("\\\\nas\\media");
  });
});

describe("will it fit", () => {
  it("the real case: 200 GB with 5 GB done and 192 GB free is short by about 3.5 GB", () => {
    const p = spaceProblems([T({})], { "D:": 192 * GB }, none).a;
    expect(p.kind).toBe("download");
    expect(p.left).toBe(195 * GB);
    expect(p.short).toBe(3 * GB + SPACE_MARGIN);
    expect(spaceWords(p, "Big").title).toBe("D: is short of space");
  });

  it("says nothing when it fits, or when the free space is unknown", () => {
    expect(spaceProblems([T({})], { "D:": 300 * GB }, none)).toEqual({});
    expect(spaceProblems([T({})], { "D:": null }, none)).toEqual({});
    expect(spaceProblems([T({})], {}, none)).toEqual({});
  });

  it("adds up the downloads sharing a drive, each on its own drive", () => {
    const list = [T({ id: "a", size: 60 * GB, done: 0 }), T({ id: "b", size: 60 * GB, done: 0 }), T({ id: "c", path: "E:\\x", size: 60 * GB, done: 0 })];
    const p = spaceProblems(list, { "D:": 100 * GB, "E:": 100 * GB }, none);
    expect(Object.keys(p).sort()).toEqual(["a", "b"]);
    expect(p.a.count).toBe(2);
    expect(spaceWords(p.a, "x").body).toContain("your 2 downloads on D:");
  });

  it("leaves out finished, waiting-for-files and metadata-less downloads", () => {
    const list = [T({ id: "a", complete: true }), T({ id: "b", state: "pending" }), T({ id: "c", hasMeta: false }), T({ id: "d", size: 0 })];
    expect(spaceProblems(list, { "D:": 1 * GB }, none)).toEqual({});
  });

  it("counts paused downloads: they need the room once resumed", () => {
    expect(spaceProblems([T({ state: "paused" })], { "D:": 10 * GB }, none).a.kind).toBe("download");
  });

  it("warns when the files fit but unpacking them won't", () => {
    const zip = (t: Torrent) => (t.id === "a" ? 200 * GB : 0);
    const list = [T({ id: "a" }), T({ id: "b", size: 10 * GB, done: 0 })];
    const p = spaceProblems(list, { "D:": 260 * GB }, zip);
    expect(p.a.kind).toBe("unpack");
    expect(p.a.short).toBe(195 * GB + 10 * GB + 200 * GB + SPACE_MARGIN - 260 * GB);
    expect(p.b).toBeUndefined(); // nothing of its own to unpack
    expect(spaceWords(p.a, "Big").label).toBe("No room to unpack");
  });

  it("the download problem wins over the unpack one", () => {
    expect(spaceProblems([T({})], { "D:": 100 * GB }, () => 200 * GB).a.kind).toBe("download");
  });
});

describe("a full disk", () => {
  it("is told apart from other errors", () => {
    expect(diskFull(T({ state: "error", error: "There is not enough space on the disk." }))).toBe(true);
    expect(diskFull(T({ state: "error", error: "No space left on device" }))).toBe(true);
    expect(diskFull(T({ state: "error", error: "Access is denied." }))).toBe(false);
    expect(diskFull(T({ state: "downloading", error: "" }))).toBe(false);
  });
});
