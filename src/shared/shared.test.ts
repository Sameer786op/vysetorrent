import { describe, expect, it } from "vitest";
import { bytes, duration, eta, mbps, parseBytes, percent, ratio, speed } from "./format";
import { LineSplitter, parseEvent } from "./lines";
import { findMagnet, isTorrentPath, magnetHash, magnetName, sourceFromArg } from "./magnet";
import { REACH_GRACE_MS, reachability, wanKind } from "./reach";
import type { SessionInfo } from "./types";

describe("format", () => {
  it("bytes", () => {
    expect(bytes(0)).toBe("0 B");
    expect(bytes(512)).toBe("512 B");
    expect(bytes(1536)).toBe("1.5 KB");
    expect(bytes(1024 * 1024)).toBe("1 MB");
    expect(bytes(5.25 * 1024 ** 3)).toBe("5.3 GB");
    expect(bytes(250 * 1024 ** 2)).toBe("250 MB");
    expect(speed(3 * 1024 * 1024)).toBe("3 MB/s");
  });
  it("mbps", () => {
    expect(mbps(12_500_000)).toBe("100 Mbps");
    expect(mbps(625_000)).toBe("5.0 Mbps");
  });
  it("durations and eta", () => {
    expect(duration(12)).toBe("12s");
    expect(duration(250)).toBe("4m 10s");
    expect(duration(7500)).toBe("2h 5m");
    expect(duration(200000)).toBe("2d 7h");
    expect(eta(0, 100)).toBe("");
    expect(eta(1000, 0)).toBe("");
    expect(eta(10 * 1024 * 1024, 1024 * 1024)).toBe("10s");
  });
  it("percent and ratio", () => {
    expect(percent(0.0567)).toBe("5.6%");
    expect(percent(0.999)).toBe("99%");
    expect(percent(1)).toBe("100%");
    expect(ratio(150, 100)).toBe("1.50");
    expect(ratio(5, 0)).toBe("∞");
  });
  it("parseBytes", () => {
    expect(parseBytes("500")).toBe(500 * 1024);
    expect(parseBytes("2 MB/s")).toBe(2 * 1024 * 1024);
    expect(parseBytes("1.5gb")).toBe(Math.round(1.5 * 1024 ** 3));
    expect(parseBytes("fast")).toBeNull();
  });
});

describe("lines", () => {
  it("splits across chunks and CRLF", () => {
    const got: string[] = [];
    const s = new LineSplitter((l) => got.push(l));
    s.push('{"type":"a"}\r\n{"ty');
    s.push('pe":"b"}\n\n');
    s.push('{"type":"c"}');
    s.end();
    expect(got.map((l) => parseEvent(l)?.type)).toEqual(["a", "b", "c"]);
    expect(parseEvent("not json")).toBeNull();
    expect(parseEvent("[1]")).toBeNull();
  });
});

describe("magnet", () => {
  const hash = "0123456789abcdef0123456789abcdef01234567";
  it("finds magnets in pasted text", () => {
    expect(findMagnet(`see magnet:?xt=urn:btih:${hash}&dn=Ubuntu+24.04 here`)).toBe(`magnet:?xt=urn:btih:${hash}&dn=Ubuntu+24.04`);
    expect(findMagnet(hash.toUpperCase())).toBe(`magnet:?xt=urn:btih:${hash.toUpperCase()}`);
    expect(findMagnet("hello")).toBeNull();
  });
  it("names and hashes", () => {
    expect(magnetName(`magnet:?xt=urn:btih:${hash}&dn=Big%20Buck+Bunny`)).toBe("Big Buck Bunny");
    expect(magnetHash(`magnet:?xt=urn:btih:${hash.toUpperCase()}`)).toBe(hash);
    // base32 of the same 20 bytes
    expect(magnetHash("magnet:?xt=urn:btih:AERUKZ4JVPG66AJDIVTYTK6N54ASGRLH")).toBe(hash);
  });
  it("arguments from Windows", () => {
    expect(sourceFromArg("C:\\Downloads\\x.torrent")).toBe("C:\\Downloads\\x.torrent");
    expect(sourceFromArg("--updated")).toBeNull();
    expect(isTorrentPath("a.TORRENT")).toBe(true);
  });
});

describe("reachability", () => {
  const base: SessionInfo = {
    down: 0, up: 0, downAll: 0, upAll: 0, dhtNodes: 100, port: 51413, listening: true, incoming: false, peers: 3,
    portmaps: [], listen: { ok: true, port: 51413 }, profile: "tuned",
  };
  it("incoming connections prove it", () => {
    expect(reachability({ ...base, incoming: true }, 0, true).state).toBe("yes");
  });
  it("a router mapping counts", () => {
    const r = reachability({ ...base, portmaps: [{ ok: true, via: "upnp", port: 51413 }] }, 0, true);
    expect(r).toMatchObject({ state: "yes", why: expect.stringContaining("UPnP") });
  });
  it("waits before saying no", () => {
    expect(reachability(base, 1000, true).state).toBe("checking");
    expect(reachability(base, REACH_GRACE_MS + 1, false).state).toBe("checking");
    const r = reachability({ ...base, portmaps: [{ ok: false, via: "upnp", error: "x" }] }, REACH_GRACE_MS + 1, true);
    expect(r.state).toBe("no");
    if (r.state === "no") expect(r.fix).toContain("51413");
  });
  it("a router behind another one: its mapping doesn't count, and the fix says what to change", () => {
    const s = { ...base, portmaps: [{ ok: true, via: "upnp" as const, port: 51413 }], router: "private" as const };
    expect(reachability(s, 1000, true).state).toBe("checking");
    const r = reachability(s, REACH_GRACE_MS + 1, true);
    expect(r).toMatchObject({ state: "no", why: expect.stringContaining("double NAT") });
    if (r.state === "no") expect(r.fix).toContain("bridge mode");
    // peers getting through anyway (the box in front forwards the port) prove it
    expect(reachability({ ...s, incoming: true }, REACH_GRACE_MS + 1, true).state).toBe("yes");
    // a public router address: the mapping counts again
    expect(reachability({ ...s, router: "public" }, 0, true).state).toBe("yes");
  });
  it("a shared provider address says to ask for a public one", () => {
    const r = reachability({ ...base, router: "cgnat" }, REACH_GRACE_MS + 1, true);
    expect(r).toMatchObject({ state: "no", fix: expect.stringContaining("public IP address") });
  });
  it("reads the router's internet address", () => {
    expect(wanKind("192.168.1.10")).toBe("private");
    expect(wanKind("10.20.30.40")).toBe("private");
    expect(wanKind("172.20.0.1")).toBe("private");
    expect(wanKind("172.32.0.1")).toBe("public");
    expect(wanKind("100.72.1.1")).toBe("cgnat");
    expect(wanKind("100.128.1.1")).toBe("public");
    expect(wanKind("49.36.10.1")).toBe("public");
    expect(wanKind("0.0.0.0")).toBe("unknown");
    expect(wanKind("")).toBe("unknown");
    expect(wanKind("fe80::1")).toBe("unknown");
  });
  it("a port that can't be opened is said at once", () => {
    expect(reachability({ ...base, listening: false, listen: { ok: false, port: 51413 } }, 0, true).state).toBe("no");
  });
});
