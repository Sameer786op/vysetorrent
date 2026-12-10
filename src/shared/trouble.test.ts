import { describe, expect, it } from "vitest";
import type { Torrent } from "./types";
import { PUBLIC_WAIT, cantStart, deadLinks, sourceLine, type Trouble } from "./trouble";

const NOW = 1_800_000_000;
const refusedSite: Trouble = {
  since: NOW - 60,
  trackers: [{ host: "datanodes.to", state: "refused", reason: "Sharing torrent files is not allowed" }],
  web: [{ host: "tunnel5.dlproxy.uk", state: "failed", reason: "410 Gone" }],
};
const T = (p: Partial<Torrent>): Torrent =>
  ({ id: "a", name: "Big.zip", state: "downloading", private: true, seeds: 0, peers: 0, down: 0, trouble: refusedSite, ...p }) as Torrent;

describe("can't start", () => {
  it("the real case: the tracker says no and the web link expired", () => {
    const c = cantStart(T({}), NOW)!;
    expect(c.title).toBe("It can't start: its sources turn it away");
    expect(c.lines).toEqual([
      "datanodes.to (tracker) says “Sharing torrent files is not allowed”",
      "tunnel5.dlproxy.uk (web link): the link has expired (410 Gone)",
    ]);
    expect(c.body).toContain("get a fresh .torrent");
    expect(c.fresh).toBe(true);
  });

  it("says nothing while something comes in, while it's paused, or before the engine reports trouble", () => {
    expect(cantStart(T({ peers: 1 }), NOW)).toBeNull();
    expect(cantStart(T({ down: 500 }), NOW)).toBeNull();
    expect(cantStart(T({ state: "paused" }), NOW)).toBeNull();
    expect(cantStart(T({ state: "seeding" }), NOW)).toBeNull();
    expect(cantStart(T({ trouble: undefined }), NOW)).toBeNull();
  });

  it("waits a little for a private torrent, minutes for a public one (the DHT may still find people)", () => {
    expect(cantStart(T({ trouble: { ...refusedSite, since: NOW - 3 } }), NOW)).toBeNull();
    const pub = T({ private: false, trouble: { ...refusedSite, since: NOW - 60 } });
    expect(cantStart(pub, NOW)).toBeNull();
    const later = cantStart(pub, NOW + PUBLIC_WAIT)!;
    expect(later.body).toContain("DHT");
  });

  it("a tracker that can't be reached is not the site turning it away", () => {
    const c = cantStart(T({ trouble: { since: NOW - 60, trackers: [{ host: "t.example", state: "unreachable", reason: "" }], web: [] } }), NOW)!;
    expect(c.title).toBe("It can't start: its tracker can't be reached");
    expect(c.lines).toEqual(["t.example (tracker) can't be reached"]);
    expect(c.fresh).toBe(false);
  });

  it("an expired web link on a download that still gets data from people", () => {
    const busy = T({ peers: 6, seeds: 2, down: 300_000, trouble: undefined, webFailed: [{ host: "tunnel5.dlproxy.uk", state: "failed", reason: "410 Gone" }] });
    const d = deadLinks(busy, NOW)!;
    expect(d.title).toBe("Its web link doesn't work any more");
    expect(d.lines).toEqual(["tunnel5.dlproxy.uk (web link): the link has expired (410 Gone)"]);
    expect(d.body).toContain("fresh .torrent");
    // a passing hiccup (a busy server) isn't called dead, nor is anything once it's finished
    expect(deadLinks({ ...busy, webFailed: [{ host: "w", state: "failed", reason: "503 Service Unavailable" }] }, NOW)).toBeNull();
    expect(deadLinks({ ...busy, complete: true }, NOW)).toBeNull();
    // when nothing comes in at all, the Can't start notice says it instead
    expect(deadLinks(T({ webFailed: busy.webFailed }), NOW)).toBeNull();
  });

  it("puts HTTP answers in plain words", () => {
    expect(sourceLine({ host: "t", state: "refused", reason: "Not Found", http: 404 }, "tracker")).toBe("t (tracker): it doesn't know this torrent (404 Not Found)");
    expect(sourceLine({ host: "t", state: "refused", reason: "Forbidden", http: 403 }, "tracker")).toBe("t (tracker): it's refused (403 Forbidden)");
    expect(sourceLine({ host: "w", state: "failed", reason: "503 Service Unavailable" }, "web")).toBe("w (web link): the site is having trouble (503 Service Unavailable)");
    expect(sourceLine({ host: "w", state: "failed", reason: "connection refused" }, "web")).toBe("w (web link) failed: connection refused");
  });
});
