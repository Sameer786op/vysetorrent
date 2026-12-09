// Speed limits, the weekly schedule for the other limits, and seeding goals.
// Pure rules, shared by the main process (which applies them) and the window (which shows them).

import type { LineSpeed, Settings, Torrent } from "./types";

/** hours in a week: the schedule has one cell for each, Monday 00:00 first */
export const WEEK = 168;
export const EMPTY_WEEK = "0".repeat(WEEK);
export const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** the schedule cell for a moment: Monday = row 0 ... Sunday = row 6, in local time */
export function slotOf(d: Date): number {
  return ((d.getDay() + 6) % 7) * 24 + d.getHours();
}

/** a schedule as saved: 168 characters of 0 and 1; anything else is read as all off */
export function cleanWeek(v: unknown): string {
  return typeof v === "string" && v.length === WEEK && /^[01]+$/.test(v) ? v : EMPTY_WEEK;
}

/** the week with these cells turned on or off */
export function paint(week: string, cells: Iterable<number>, on: boolean): string {
  const a = cleanWeek(week).split("");
  for (const c of cells) if (c >= 0 && c < WEEK) a[c] = on ? "1" : "0";
  return a.join("");
}

/** the same hours on every day of the given rows (days), e.g. every night from 00 to 07 */
export function hoursOf(days: number[], from: number, to: number): number[] {
  const out: number[] = [];
  for (const d of days) for (let h = from; h < to; h++) out.push(d * 24 + h);
  return out;
}

/** true when the other limits are the ones in force at this moment */
export function otherLimitsNow(s: Pick<Settings, "schedule" | "week">, d: Date): boolean {
  return !!s.schedule && cleanWeek(s.week)[slotOf(d)] === "1";
}

/** when the schedule next switches between the two sets of limits; null if it never does */
export function nextSwitch(s: Pick<Settings, "schedule" | "week">, d: Date): Date | null {
  if (!s.schedule) return null;
  const week = cleanWeek(s.week);
  const now = slotOf(d);
  for (let i = 1; i <= WEEK; i++) {
    if (week[(now + i) % WEEK] !== week[now]) {
      const at = new Date(d);
      at.setMinutes(0, 0, 0);
      at.setHours(at.getHours() + i);
      return at;
    }
  }
  return null;
}

/** upload held at 80% of the measured line, so downloads' replies never wait behind it */
export function autoUploadCap(line: LineSpeed | null): number {
  if (!line || line.up <= 0) return 0;
  return Math.max(20 * 1024, Math.round(line.up * 0.8));
}

export interface Limits {
  down: number; // bytes/s, 0 = none
  up: number;
  other: boolean; // the scheduled other limits are in force
  tuned: boolean; // upload is the auto-tuned cap
}

/** the app-wide limits in force at this moment */
export function limitsNow(s: Settings, d: Date): Limits {
  const other = otherLimitsNow(s, d);
  const down = other ? s.altDown : s.downLimit;
  const own = other ? s.altUp : s.upLimit;
  const tuned = own <= 0 && s.autoTune && autoUploadCap(s.line) > 0;
  return { down: Math.max(0, down), up: own > 0 ? own : tuned ? autoUploadCap(s.line) : 0, other, tuned };
}

/** uploaded ÷ downloaded, where a torrent that came complete counts its size as downloaded */
export function shareRatio(t: Pick<Torrent, "uploaded" | "downloaded" | "complete" | "size">): number {
  const down = Math.max(t.downloaded, t.complete ? t.size : 0);
  if (down <= 0) return t.uploaded > 0 ? Infinity : 0;
  return t.uploaded / down;
}

export type GoalReached = { why: "ratio"; ratio: number } | { why: "time"; hours: number };

/** a seeding torrent that has done its share, by the app's goals; null while it should go on */
export function seedingGoalReached(
  t: Pick<Torrent, "state" | "uploaded" | "downloaded" | "complete" | "size" | "seedTime">,
  s: Pick<Settings, "seedRatio" | "seedHours">,
): GoalReached | null {
  if (t.state !== "seeding" || !t.complete) return null;
  if (s.seedRatio > 0) {
    const r = shareRatio(t);
    if (r >= s.seedRatio) return { why: "ratio", ratio: r };
  }
  if (s.seedHours > 0 && t.seedTime >= s.seedHours * 3600) return { why: "time", hours: t.seedTime / 3600 };
  return null;
}
