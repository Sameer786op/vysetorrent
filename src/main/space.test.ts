import { describe, expect, it } from "vitest";
import type { Toast } from "@shared/api";
import type { Torrent } from "@shared/types";
import { SpaceGuard } from "./space";

const GB = 1024 ** 3;
const T = (p: Partial<Torrent>): Torrent =>
  ({ id: "a", name: "Big", state: "downloading", complete: false, hasMeta: true, size: 20 * GB, done: 5 * GB, path: "D:\\", error: "", ...p }) as Torrent;

function guard(list: Torrent[], files: { path: string; size: number }[] = [], inPlace = () => false) {
  const toasts: Toast[] = [];
  const resumed: string[][] = [];
  const changes: unknown[] = [];
  const g = new SpaceGuard({
    torrents: () => list,
    autoUnpack: () => true,
    inPlace,
    files: async () => files,
    resume: async (ids) => void resumed.push(ids),
    toast: (t) => void toasts.push(t),
    changed: (all) => void changes.push(all),
    log: () => undefined,
  });
  return { g, toasts, resumed, changes };
}

describe("the space guard", () => {
  it("says it once, and again only after it went away and came back", async () => {
    const { g, toasts, changes } = guard([T({})]);
    g.fakeFree = 2 * GB;
    await g.check();
    await g.check();
    expect(toasts.map((t) => t.title)).toEqual(["D: is short of space"]);
    expect(changes).toHaveLength(1);
    g.fakeFree = 100 * GB;
    await g.check();
    expect(g.current()).toEqual({});
    g.fakeFree = 2 * GB;
    await g.check();
    expect(toasts).toHaveLength(2);
  });

  it("counts the archives in a download for unpacking it", async () => {
    const { g, toasts } = guard([T({ size: 20 * GB, done: 0 })], [{ path: "Big/game.zip", size: 20 * GB }]);
    g.fakeFree = 30 * GB;
    await g.check();
    expect(g.current().a).toMatchObject({ kind: "unpack", unpack: 20 * GB });
    expect(toasts[0].title).toBe("No room to unpack Big");
  });

  it("a single zip can be unpacked in place: it says so, and once chosen there's nothing to warn about", async () => {
    let chosen = false;
    const { g } = guard([T({ size: 20 * GB, done: 0 })], [{ path: "Big/game.zip", size: 20 * GB }], () => chosen);
    g.fakeFree = 30 * GB;
    await g.check();
    expect(g.current().a).toMatchObject({ kind: "unpack", zip: true });
    chosen = true;
    await g.check();
    expect(g.current()).toEqual({});
  });

  it("archives in parts can't be unpacked in place", async () => {
    const { g } = guard([T({ size: 20 * GB, done: 0 })], [
      { path: "Big/game.part1.rar", size: 10 * GB },
      { path: "Big/game.part2.rar", size: 10 * GB },
    ]);
    g.fakeFree = 30 * GB;
    await g.check();
    expect(g.current().a.zip).toBeUndefined();
  });

  it("starts a download stopped by a full disk again once there is room, not over and over", async () => {
    const full = T({ state: "error", error: "There is not enough space on the disk." });
    const { g, resumed, toasts } = guard([full]);
    g.fakeFree = 100 * 1024 ** 2;
    await g.check();
    expect(resumed).toEqual([]);
    g.fakeFree = 50 * GB;
    await g.check();
    await g.check();
    expect(resumed).toEqual([["a"]]);
    expect(toasts.at(-1)?.title).toBe("There's room again");
  });

  it("leaves other errors alone", async () => {
    const { g, resumed } = guard([T({ state: "error", error: "Access is denied." })]);
    g.fakeFree = 50 * GB;
    await g.check();
    expect(resumed).toEqual([]);
  });
});
