import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type Settings, type Torrent } from "./types";
import { EMPTY_WEEK, cleanWeek, hoursOf, limitsNow, nextSwitch, otherLimitsNow, paint, seedingGoalReached, shareRatio, slotOf } from "./limits";

const KB = 1024;
// 2026-12-07 is a Monday
const at = (day: number, hour: number, min = 0) => new Date(2026, 11, 7 + day, hour, min);
const S = (p: Partial<Settings>): Settings => ({ ...DEFAULT_SETTINGS, ...p });

describe("the weekly schedule", () => {
  it("numbers the hours from Monday 00:00", () => {
    expect(slotOf(at(0, 0))).toBe(0);
    expect(slotOf(at(0, 23, 59))).toBe(23);
    expect(slotOf(at(2, 13))).toBe(2 * 24 + 13);
    expect(slotOf(at(6, 23))).toBe(167); // Sunday night
  });

  it("reads a broken schedule as all off", () => {
    expect(cleanWeek("101")).toBe(EMPTY_WEEK);
    expect(cleanWeek(null)).toBe(EMPTY_WEEK);
    expect(cleanWeek("x".repeat(168))).toBe(EMPTY_WEEK);
  });

  it("paints hours on and off", () => {
    const nights = paint(EMPTY_WEEK, hoursOf([0, 1, 2, 3, 4, 5, 6], 0, 7), true);
    expect([...nights].filter((c) => c === "1").length).toBe(49);
    expect(nights[slotOf(at(3, 6))]).toBe("1");
    expect(nights[slotOf(at(3, 7))]).toBe("0");
    expect(paint(nights, [slotOf(at(3, 6))], false)[slotOf(at(3, 6))]).toBe("0");
  });

  it("uses the other limits only in marked hours, and only when the schedule is on", () => {
    const week = paint(EMPTY_WEEK, hoursOf([0, 1, 2, 3, 4], 9, 18), true); // weekday working hours
    expect(otherLimitsNow({ schedule: true, week }, at(1, 10))).toBe(true);
    expect(otherLimitsNow({ schedule: true, week }, at(1, 18))).toBe(false);
    expect(otherLimitsNow({ schedule: true, week }, at(5, 10))).toBe(false); // Saturday
    expect(otherLimitsNow({ schedule: false, week }, at(1, 10))).toBe(false);
  });

  it("knows when it switches next, across the end of the week too", () => {
    const week = paint(EMPTY_WEEK, hoursOf([0, 1, 2, 3, 4], 9, 18), true);
    expect(nextSwitch({ schedule: true, week }, at(1, 10, 25))).toEqual(at(1, 18));
    expect(nextSwitch({ schedule: true, week }, at(4, 20))).toEqual(at(7, 9)); // Friday evening -> next Monday 09:00
    expect(nextSwitch({ schedule: true, week: EMPTY_WEEK }, at(1, 10))).toBeNull();
    expect(nextSwitch({ schedule: false, week }, at(1, 10))).toBeNull();
  });
});

describe("the limits in force", () => {
  const line = { down: 10_000 * KB, up: 1000 * KB, at: 0 };
  it("uses the normal limits, with upload tuned to the line when none is set", () => {
    expect(limitsNow(S({ downLimit: 500 * KB, line }), at(0, 12))).toEqual({ down: 500 * KB, up: 800 * KB, other: false, tuned: true });
    expect(limitsNow(S({ upLimit: 50 * KB, line }), at(0, 12))).toEqual({ down: 0, up: 50 * KB, other: false, tuned: false });
    expect(limitsNow(S({ autoTune: false, line }), at(0, 12)).up).toBe(0);
    expect(limitsNow(S({}), at(0, 12))).toEqual({ down: 0, up: 0, other: false, tuned: false });
  });

  it("switches to the other limits in the marked hours", () => {
    const week = paint(EMPTY_WEEK, hoursOf([0, 1, 2, 3, 4, 5, 6], 0, 8), true); // nights
    const s = S({ downLimit: 300 * KB, upLimit: 40 * KB, schedule: true, week, altDown: 0, altUp: 0, line });
    expect(limitsNow(s, at(2, 3))).toEqual({ down: 0, up: 800 * KB, other: true, tuned: true }); // full speed at night
    expect(limitsNow(s, at(2, 12))).toEqual({ down: 300 * KB, up: 40 * KB, other: false, tuned: false });
  });
});

describe("seeding goals", () => {
  const t = (p: Partial<Torrent>) =>
    ({ state: "seeding", complete: true, size: 1000, downloaded: 1000, uploaded: 0, seedTime: 0, ...p }) as Torrent;

  it("counts a torrent that came complete by its size", () => {
    expect(shareRatio(t({ downloaded: 0, uploaded: 2000 }))).toBe(2);
    expect(shareRatio(t({ complete: false, downloaded: 0, uploaded: 5 }))).toBe(Infinity);
    expect(shareRatio(t({ complete: false, downloaded: 0, uploaded: 0 }))).toBe(0);
  });

  it("stops at the ratio or the time, whichever comes first", () => {
    expect(seedingGoalReached(t({ uploaded: 1999 }), { seedRatio: 2, seedHours: 0 })).toBeNull();
    expect(seedingGoalReached(t({ uploaded: 2000 }), { seedRatio: 2, seedHours: 0 })).toEqual({ why: "ratio", ratio: 2 });
    expect(seedingGoalReached(t({ seedTime: 3600 * 24 }), { seedRatio: 2, seedHours: 24 })).toEqual({ why: "time", hours: 24 });
    expect(seedingGoalReached(t({ uploaded: 9e9, seedTime: 9e9 }), { seedRatio: 0, seedHours: 0 })).toBeNull();
  });

  it("leaves alone what isn't seeding", () => {
    for (const state of ["downloading", "paused", "stopped", "queued", "checking"] as const) {
      expect(seedingGoalReached(t({ state, uploaded: 9e9 }), { seedRatio: 1, seedHours: 1 })).toBeNull();
    }
  });
});
