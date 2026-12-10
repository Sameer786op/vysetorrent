// Keeps an eye on the drives the downloads write to: says early when a download (or unpacking
// it afterwards) won't fit, and starts a download that stopped with a full disk again once
// there is room. The rules are in @shared/space.
import { canUnpackInPlace, findArchiveSets, type FileLike } from "@shared/archives";
import { SPACE_MARGIN, diskFull, driveOf, spaceProblems, spaceWords, type SpaceProblem } from "@shared/space";
import type { Toast } from "@shared/api";
import { bytes } from "@shared/format";
import type { Torrent } from "@shared/types";
import { freeBytes } from "./unpack";

const EVERY = 20_000;
// a download that stopped with a full disk is started again at most this often
const RETRY = 60_000;

export interface SpaceDeps {
  torrents(): Torrent[];
  autoUnpack(): boolean;
  /** the user chose to unpack this download in place: unpacking it needs no extra room */
  inPlace(id: string): boolean;
  /** the torrent's files, from the engine */
  files(id: string): Promise<FileLike[] | null>;
  resume(ids: string[]): Promise<unknown>;
  toast(t: Toast): void;
  changed(problems: Record<string, SpaceProblem>): void;
  log(line: string): void;
}

export class SpaceGuard {
  /** tests: pretend every drive has this many bytes free */
  fakeFree: number | null = null;
  private problems: Record<string, SpaceProblem> = {};
  private told = new Set<string>();
  /** archives in a download (bytes, and whether they're all single zips), by id and chosen size
   * (a new file choice asks again) */
  private archives = new Map<string, { size: number; zip: boolean }>();
  private retried = new Map<string, number>();
  private running = false;
  private again = false;
  private seen = "";
  private timer: NodeJS.Timeout | null = null;

  constructor(private deps: SpaceDeps) {}

  start(): void {
    this.timer = setInterval(() => void this.check(), EVERY);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  current(): Record<string, SpaceProblem> {
    return this.problems;
  }

  /** called with every status batch: a download added, finished or resumed is looked at at once */
  statusChanged(list: Torrent[]): void {
    const sig = list
      .filter((t) => (!t.complete && t.hasMeta) || t.state === "error")
      .map((t) => `${t.id}:${t.state === "error" ? "e" : ""}${t.size}`)
      .join(",");
    if (sig === this.seen) return;
    this.seen = sig;
    void this.check();
  }

  async free(dir: string): Promise<number | null> {
    if (this.fakeFree !== null) return this.fakeFree;
    return freeBytes(dir);
  }

  async check(): Promise<void> {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    try {
      const list = this.deps.torrents();
      const free: Record<string, number | null> = {};
      for (const t of list) {
        if (t.complete || !t.hasMeta) continue;
        const d = driveOf(t.path);
        if (!(d in free)) free[d] = await this.free(t.path);
      }
      const unpack = this.deps.autoUnpack();
      if (unpack) {
        for (const t of list) {
          if (t.complete || !t.hasMeta || t.size <= 0 || this.archives.has(`${t.id}:${t.size}`)) continue;
          const files = await this.deps.files(t.id).catch(() => null);
          if (!files) continue;
          const wanted = files.filter((f) => f.prio === undefined || f.prio > 0);
          const sets = findArchiveSets(wanted);
          this.archives.set(`${t.id}:${t.size}`, { size: sets.reduce((n, s) => n + s.size, 0), zip: sets.length > 0 && sets.every((s) => canUnpackInPlace(s)) });
        }
      }
      const arch = (t: Torrent) => this.archives.get(`${t.id}:${t.size}`);
      const next = spaceProblems(list, free, (t) => (unpack && !this.deps.inPlace(t.id) ? (arch(t)?.size ?? 0) : 0));
      for (const t of list) if (next[t.id]?.kind === "unpack" && arch(t)?.zip) next[t.id].zip = true;
      this.tell(list, next);
      if (JSON.stringify(next) !== JSON.stringify(this.problems)) {
        this.problems = next;
        this.deps.changed(next);
      }
      await this.restartFull(list, free);
    } finally {
      this.running = false;
      if (this.again) {
        this.again = false;
        void this.check();
      }
    }
  }

  /** one message per download and kind of problem, when it first shows */
  private tell(list: Torrent[], next: Record<string, SpaceProblem>): void {
    const byDrive = new Map<string, string[]>();
    for (const [id, p] of Object.entries(next)) {
      const key = `${id}:${p.kind}`;
      if (this.told.has(key)) continue;
      this.told.add(key);
      byDrive.set(`${p.drive}:${p.kind}`, [...(byDrive.get(`${p.drive}:${p.kind}`) ?? []), id]);
    }
    for (const ids of byDrive.values()) {
      const p = next[ids[0]];
      const name = list.find((t) => t.id === ids[0])?.name ?? "A download";
      const w = spaceWords(p, name);
      this.deps.log(`space: ${p.kind} on ${p.drive}, short by ${Math.round(p.short / 2 ** 20)} MB (${ids.length} download${ids.length > 1 ? "s" : ""})`);
      this.deps.toast(
        p.kind === "download"
          ? { id: `space-${p.drive}`, title: w.title, body: `${p.count > 1 ? "Your downloads" : name} need${p.count > 1 ? "" : "s"} about ${bytes(p.short)} more to finish. Free up space, or it stops with a full disk.`, tone: "bad", ttl: 12_000 }
          : {
              id: `unpack-space-${p.drive}`,
              title: `No room to unpack ${name}`,
              body: `Downloading carries on. Unpacking needs about ${bytes(p.short)} more on ${p.drive} once it finishes${p.zip ? ". Open it to unpack it in place instead." : "."}`,
              tone: "info",
              ttl: 12_000,
            },
      );
    }
    // a problem that went away may come back later: say so again then
    for (const key of [...this.told]) {
      const [id, kind] = key.split(":");
      if (next[id]?.kind !== kind) this.told.delete(key);
    }
  }

  /** a download stopped by a full disk goes on by itself once its drive has room again */
  private async restartFull(list: Torrent[], free: Record<string, number | null>): Promise<void> {
    const now = Date.now();
    const ready: Torrent[] = [];
    for (const t of list) {
      if (!diskFull(t)) continue;
      const f = free[driveOf(t.path)];
      const left = Math.max(0, t.size - t.done);
      if (f === null || f === undefined || f < Math.min(left, 2 * 1024 ** 3) + SPACE_MARGIN) continue;
      if (now - (this.retried.get(t.id) ?? 0) < RETRY) continue;
      this.retried.set(t.id, now);
      ready.push(t);
    }
    if (!ready.length) return;
    this.deps.log(`space: room again, resuming ${ready.map((t) => t.id.slice(0, 8)).join(", ")}`);
    await this.deps.resume(ready.map((t) => t.id));
    this.deps.toast({ id: "space-again", title: "There's room again", body: `${ready.length > 1 ? `${ready.length} downloads carry` : `${ready[0].name} carries`} on.`, tone: "good" });
  }
}
