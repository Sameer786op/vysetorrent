// Unpacks the archives in finished torrents, one at a time, next to the archive in a folder named
// after it. Files are unpacked into a hidden folder first and only get their real name when
// everything came out, so a half-unpacked folder never shows up. Nothing is written outside it.
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { canUnpackInPlace, findArchiveSets, unsafeEntry, type FileLike, type UnpackSet } from "@shared/archives";
import { bytes } from "@shared/format";
import { errorLine, extractArgs, extractListArgs, failKind, lastPercent, listEntries, run, tarExtractArgs, tarListArgs } from "./sevenzip";
import { inPlaceStarted, unpackInPlace } from "./zipinplace";

export type UnpackMap = Record<string, UnpackSet[]>;

export interface UnpackDeps {
  /** 7z.exe, or null when it is missing */
  sevenZip(): string | null;
  /** Windows' tar.exe, or null */
  tar(): string | null;
  /** a torrent's save folder and its files as the torrent lists them */
  torrent(id: string): Promise<{ path: string; files: FileLike[] } | null>;
  load(): UnpackMap;
  save(all: UnpackMap): void;
  /** for the window; called often while unpacking */
  changed(all: UnpackMap): void;
  /** every set of a torrent has come to an end (done, skipped, failed, …) */
  settled?(id: string, sets: UnpackSet[]): void;
  log(msg: string): void;
  freeBytes?(dir: string): Promise<number | null>;
  /** the user chose to unpack this download's zip in place when there's no room otherwise */
  inPlace?(id: string): boolean;
  /** stop sharing the torrent and let go of its files (before its zip is cut) */
  hold?(id: string): Promise<void>;
  /** room to leave on the disk (tests) */
  spare?: number;
}

interface Job {
  id: string;
  key: string;
  password?: string;
}

/** room left over on the disk after unpacking */
const SPARE = 256 * 1024 * 1024;

export async function freeBytes(dir: string): Promise<number | null> {
  try {
    const s = await statfs(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

/** "name", or "name (2)", "name (3)", … when it is taken */
export function freeFolderName(dir: string, name: string): string {
  if (!existsSync(join(dir, name))) return name;
  for (let i = 2; i < 1000; i++) {
    const n = `${name} (${i})`;
    if (!existsSync(join(dir, n))) return n;
  }
  return `${name} (${Date.now()})`;
}

/** what an in-place unpack keeps beside the zip meanwhile */
function sidecarOf(zip: string): string {
  return join(dirname(zip), `.${basename(zip)}.vt-inplace`);
}

/** the hidden folder an in-place unpack fills (kept across stops: its files are out of the zip) */
function inPlaceOut(dir: string, name: string, id: string): string {
  return join(dir, `.${name}.unpacking-inplace-${id.slice(0, 8)}`);
}

export class Unpacker {
  private all: UnpackMap;
  private queue: Job[] = [];
  private running: (Job & { abort: AbortController; why?: "forget" | "stop" }) | null = null;
  private lastPush = 0;
  private pushTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(private deps: UnpackDeps) {
    this.all = deps.load() ?? {};
  }

  get(): UnpackMap {
    return this.all;
  }

  sets(id: string): UnpackSet[] {
    return this.all[id] ?? [];
  }

  busy(): boolean {
    return !!this.running || this.queue.length > 0;
  }

  /** a zip of this torrent is being unpacked in place right now (it mustn't share meanwhile) */
  inPlaceRunning(id: string): boolean {
    if (this.running?.id !== id) return false;
    return !!this.find(id, this.running.key)?.inPlace;
  }

  /** the torrent fetches its zip again: what an unfinished in-place unpack left is cleared and
   * the set forgotten, so the fresh zip unpacks anew */
  dropInPlace(id: string, key: string, savePath: string): void {
    const s = this.find(id, key);
    if (!s) return;
    const first = join(savePath, s.first);
    const dir = dirname(first);
    const side = sidecarOf(first);
    for (const p of [side, `${side}.list`, `${side}.tmp`, inPlaceOut(dir, s.name, id)]) rmSync(p, { recursive: true, force: true });
    this.all[id] = this.sets(id).filter((x) => x.key !== key);
    this.store();
  }

  /** after a restart: sets that were waiting or half done go again */
  resume(): void {
    for (const [id, sets] of Object.entries(this.all)) {
      for (const s of sets) {
        if (this.running && this.running.id === id && this.running.key === s.key) continue;
        if (s.state === "unpacking") {
          s.state = "waiting";
          s.percent = 0;
        }
        if (s.state === "waiting") this.enqueue({ id, key: s.key });
      }
    }
    this.store();
    this.pump();
  }

  /**
   * Looks for archives in a torrent. New ones that are complete wait their turn; `manual` also
   * tries again the ones that failed or were missing parts. Returns how many sets it has.
   */
  async check(id: string, manual = false): Promise<number> {
    const info = await this.deps.torrent(id);
    if (!info) return this.sets(id).length;
    const found = findArchiveSets(info.files);
    const old = new Map(this.sets(id).map((s) => [s.key, s]));
    const next: UnpackSet[] = [];
    for (const f of found) {
      const prev = old.get(f.key);
      const keep =
        prev &&
        (prev.state === "done" ||
          prev.state === "unpacking" ||
          prev.state === "waiting" ||
          prev.state === "password" ||
          // a failure or a skip stays until asked again; missing parts are looked at again
          ((prev.state === "failed" || prev.state === "skipped") && !manual) ||
          (prev.state === "missing" && !f.ready && !f.missing));
      if (keep) {
        next.push(prev);
        continue;
      }
      const s: UnpackSet = { key: f.key, name: f.name, first: f.first, parts: f.parts, size: f.size, state: "waiting", percent: 0 };
      if (f.missing) {
        s.state = "missing";
        s.error = f.missing;
      } else if (!f.ready) {
        continue; // still downloading: it comes up again when the torrent finishes
      }
      next.push(s);
      if (s.state === "waiting") this.enqueue({ id, key: s.key });
    }
    if (next.length || this.all[id]) {
      this.all[id] = next;
      this.store();
    }
    this.pump();
    // only news is told: a torrent finishing again (fetched anew) changes nothing that was settled
    if (next.some((s) => old.get(s.key) !== s)) this.settle(id);
    return next.length;
  }

  /** the password for a set that asked for one */
  password(id: string, key: string, password: string): void {
    const s = this.find(id, key);
    if (!s) return;
    s.state = "waiting";
    s.percent = 0;
    this.store();
    this.enqueue({ id, key, password });
    this.pump();
  }

  /** unpack a set again (after a failure, or into a fresh folder) */
  again(id: string, key: string): void {
    const s = this.find(id, key);
    if (!s || s.state === "unpacking" || s.state === "waiting") return;
    s.state = "waiting";
    s.percent = 0;
    s.error = undefined;
    s.wrongPassword = false;
    this.store();
    this.enqueue({ id, key });
    this.pump();
  }

  skip(id: string, key: string): void {
    const s = this.find(id, key);
    if (!s) return;
    this.queue = this.queue.filter((j) => !(j.id === id && j.key === key));
    if (this.running && this.running.id === id && this.running.key === key) {
      this.running.why = "forget";
      this.running.abort.abort();
    }
    s.state = "skipped";
    s.percent = 0;
    this.store();
    this.settle(id);
  }

  /** the torrent is gone: stop its work and forget it */
  forget(id: string): void {
    this.queue = this.queue.filter((j) => j.id !== id);
    if (this.running?.id === id) {
      this.running.why = "forget";
      this.running.abort.abort();
    }
    if (this.all[id]) {
      delete this.all[id];
      this.store();
    }
  }

  /** quitting: stop now; what was running goes again next time */
  stop(): void {
    this.stopped = true;
    this.queue = [];
    if (this.running) {
      this.running.why = "stop";
      this.running.abort.abort();
    }
  }

  mark(id: string, key: string, patch: Partial<UnpackSet>): void {
    const s = this.find(id, key);
    if (!s) return;
    Object.assign(s, patch);
    this.store();
  }

  // ---- inside

  private find(id: string, key: string): UnpackSet | undefined {
    return this.all[id]?.find((s) => s.key === key);
  }

  private enqueue(job: Job): void {
    if (this.queue.some((j) => j.id === job.id && j.key === job.key)) {
      if (job.password) this.queue = this.queue.map((j) => (j.id === job.id && j.key === job.key ? job : j));
      return;
    }
    if (this.running && this.running.id === job.id && this.running.key === job.key) return;
    this.queue.push(job);
  }

  private store(): void {
    this.deps.save(this.all);
    this.push(true);
  }

  private push(now = false): void {
    const t = Date.now();
    if (now || t - this.lastPush > 200) {
      this.lastPush = t;
      if (this.pushTimer) clearTimeout(this.pushTimer);
      this.pushTimer = null;
      this.deps.changed(this.all);
    } else if (!this.pushTimer) {
      this.pushTimer = setTimeout(() => this.push(true), 220);
    }
  }

  private settle(id: string): void {
    const sets = this.sets(id);
    if (!sets.length) return;
    if (sets.some((s) => s.state === "waiting" || s.state === "unpacking")) return;
    this.deps.settled?.(id, sets);
  }

  private pump(): void {
    if (this.running || this.stopped) return;
    const job = this.queue.shift();
    if (!job) return;
    const abort = new AbortController();
    this.running = { ...job, abort };
    void this.work(this.running).finally(() => {
      const why = this.running?.why;
      this.running = null;
      if (why !== "stop") this.pump();
    });
  }

  private async work(job: Job & { abort: AbortController; why?: string }): Promise<void> {
    const s = this.find(job.id, job.key);
    if (!s) return;
    const info = await this.deps.torrent(job.id);
    if (!info) {
      // the engine is restarting: the set stays waiting and goes again once it is back (resume)
      return;
    }
    const first = join(info.path, s.first);
    const dir = dirname(first);
    const end = (state: UnpackSet["state"], patch: Partial<UnpackSet> = {}) => {
      Object.assign(s, { state, noRoom: undefined, ...patch });
      this.store();
      this.settle(job.id);
    };
    const seven = this.deps.sevenZip();
    // an in-place unpack that already cut its zip carries on where it was
    if (seven && inPlaceStarted(sidecarOf(first))) {
      try {
        return await this.inPlace(job, s, first, dir, seven, end);
      } catch (e) {
        this.deps.log(`unpack ${s.first} in place: ${(e as Error).message}`);
        return end("failed", { error: (e as Error).message, percent: 0 });
      }
    }
    if (!existsSync(first)) return end("failed", { error: "The archive isn't in the download folder any more.", percent: 0 });

    s.state = "unpacking";
    s.percent = 0;
    s.error = undefined;
    this.store();
    const temp = join(dir, `.${s.name}.unpacking-${job.id.slice(0, 8)}`);
    const cleanup = () => {
      try {
        rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
      } catch {
        /* a file still held: the next try clears it */
      }
    };
    const stoppedEarly = () => {
      cleanup();
      if (job.why === "stop") {
        s.state = "waiting";
        s.percent = 0;
        this.deps.save(this.all);
      }
    };

    try {
      if (!seven) {
        await this.withTar(job, s, first, dir, temp, end, stoppedEarly);
        return;
      }
      // 1. look inside first: passwords, room on the disk, and names that would escape the folder
      const l = await listEntries(seven, first, job.password, job.abort.signal);
      if (l.aborted) return stoppedEarly();
      if (l.code !== 0) return this.fail(l.err || l.out, !!job.password, end);
      const entries = l.entries;
      if (entries.some((e) => unsafeEntry(e.path))) {
        return end("failed", { error: "It tries to put files outside its own folder, so it was left packed.", percent: 0 });
      }
      if (entries.some((e) => e.encrypted) && !job.password) return end("password", { wrongPassword: false, percent: 0 });
      const need = entries.reduce((n, e) => n + (e.folder ? 0 : e.size), 0);
      const free = await (this.deps.freeBytes ?? freeBytes)(dir);
      const spare = this.deps.spare ?? SPARE;
      if (free !== null && free < need + spare) {
        // no room for the zip and its files at once: a zip can make room by being used up
        if (canUnpackInPlace(s) && this.deps.inPlace?.(job.id)) return await this.inPlace(job, s, first, dir, seven, end);
        return end("failed", {
          error: `Not enough free space: it needs ${bytes(need)}, ${bytes(free)} is free.`,
          noRoom: { need: need + spare, free },
          percent: 0,
        });
      }

      // 2. unpack into the hidden folder
      cleanup();
      mkdirSync(temp, { recursive: true });
      const x = await run(seven, extractArgs(first, temp, job.password), {
        signal: job.abort.signal,
        onOut: (chunk) => {
          const p = lastPercent(chunk);
          if (p !== null && p > s.percent) {
            s.percent = p;
            this.push();
          }
        },
      });
      if (x.aborted) return stoppedEarly();
      if (x.code !== 0 && x.code !== 1) {
        cleanup();
        return this.fail(x.err || x.out, !!job.password, end);
      }

      // 3. give it its real name
      const target = this.settleFolder(temp, dir, s.name);
      this.deps.log(`unpacked ${s.first} -> ${target}`);
      end("done", {
        target,
        percent: 100,
        at: Date.now(),
        wrongPassword: false,
        error: x.code === 1 ? `Unpacked with warnings: ${errorLine(x.err)}` : undefined,
      });
    } catch (e) {
      cleanup();
      this.deps.log(`unpack ${s.first}: ${(e as Error).message}`);
      end("failed", { error: (e as Error).message, percent: 0 });
    }
  }

  /** unpacks a zip a batch at a time, cutting the zip short behind each batch (zipinplace.ts) */
  private async inPlace(
    job: Job & { abort: AbortController; why?: string },
    s: UnpackSet,
    first: string,
    dir: string,
    seven: string,
    end: (st: UnpackSet["state"], p?: Partial<UnpackSet>) => void,
  ): Promise<void> {
    const sidecar = sidecarOf(first);
    const out = inPlaceOut(dir, s.name, job.id);
    const started = inPlaceStarted(sidecar);
    s.state = "unpacking";
    s.inPlace = true;
    if (!started) s.percent = 0;
    s.error = undefined;
    s.noRoom = undefined;
    this.store();
    this.deps.log(`unpacking ${s.first} in place${started ? " (carrying on)" : ""}`);
    await this.deps.hold?.(job.id);
    // a run that never cut the zip starts clean
    if (!started) rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    const r = await unpackInPlace({
      zip: first,
      out,
      sidecar,
      names: async (z) => {
        const l = await listEntries(seven, z, job.password, job.abort.signal);
        return new Map(l.entries.flatMap((e) => (e.offset === undefined ? [] : [[e.offset, e.path] as [number, string]])));
      },
      extract: async (z, o, list, onPercent, signal) => {
        const x = await run(seven, extractListArgs(z, o, list, job.password), {
          signal,
          onOut: (c) => {
            const p = lastPercent(c);
            if (p !== null) onPercent(p);
          },
        });
        return { ok: x.code === 0, aborted: x.aborted, error: x.code === 0 ? undefined : errorLine(x.err || x.out) };
      },
      free: () => (this.deps.freeBytes ?? freeBytes)(dir),
      margin: this.deps.spare ?? SPARE,
      maxBatch: 16 * 1024 ** 3,
      progress: (f) => {
        const p = Math.floor(f * 1000) / 10;
        if (p > s.percent) {
          s.percent = p;
          this.push();
        }
      },
      beforeFirstCut: async () => {
        // from here on the zip isn't the torrent's any more: sharing it again fetches it anew
        s.trashed = true;
        this.deps.save(this.all);
      },
      signal: job.abort.signal,
      log: this.deps.log,
    });
    if (r.state === "stopped") {
      if (job.why === "stop") {
        s.state = "waiting";
        this.deps.save(this.all);
      } else if ((s.state as UnpackSet["state"]) === "skipped" && inPlaceStarted(sidecar)) {
        s.error = "Stopped partway: the rest is still in the zip. Press Try again to carry on.";
        this.store();
      }
      return;
    }
    if (r.state === "failed") {
      if (failKind(r.error) === "password") return end("password", { wrongPassword: !!job.password, percent: s.percent });
      this.deps.log(`unpack ${s.first} in place: ${r.error}`);
      return end("failed", { error: r.error, noRoom: r.noRoom, percent: 0 });
    }
    const target = this.settleFolder(out, dir, s.name);
    this.deps.log(`unpacked ${s.first} in place (${r.files} items) -> ${target}`);
    end("done", { target, percent: 100, at: Date.now(), trashed: true, inPlace: true, wrongPassword: false, error: undefined });
  }

  /** moves the hidden folder to its real name; one top folder named like the archive is skipped */
  private settleFolder(temp: string, dir: string, name: string): string {
    const items = readdirSync(temp);
    let from = temp;
    if (items.length === 1 && items[0].toLowerCase() === name.toLowerCase() && statSync(join(temp, items[0])).isDirectory()) {
      from = join(temp, items[0]);
    }
    const target = join(dir, freeFolderName(dir, name));
    renameSync(from, target);
    if (from !== temp) rmSync(temp, { recursive: true, force: true });
    return target;
  }

  private fail(text: string, hadPassword: boolean, end: (st: UnpackSet["state"], p?: Partial<UnpackSet>) => void): void {
    const kind = failKind(text);
    if (kind === "password") return end("password", { wrongPassword: hadPassword, percent: 0 });
    if (kind === "missing") return end("missing", { error: "A part is missing or damaged.", percent: 0 });
    if (kind === "notArchive") return end("skipped", { error: "Not an archive after all.", percent: 0 });
    if (kind === "space") return end("failed", { error: "The disk ran out of space.", percent: 0 });
    end("failed", { error: errorLine(text) || "7-Zip couldn't unpack it.", percent: 0 });
  }

  /** without 7-Zip: Windows' tar for a single archive with no password */
  private async withTar(
    job: Job & { abort: AbortController },
    s: UnpackSet,
    first: string,
    dir: string,
    temp: string,
    end: (st: UnpackSet["state"], p?: Partial<UnpackSet>) => void,
    stoppedEarly: () => void,
  ): Promise<void> {
    const tar = this.deps.tar();
    if (!tar || s.parts.length > 1) {
      return end("failed", { error: "Archives in parts need 7-Zip, and it's missing from this install. Reinstall Vyse Torrent to get it back.", percent: 0 });
    }
    const l = await run(tar, tarListArgs(first), { signal: job.abort.signal });
    if (l.aborted) return stoppedEarly();
    if (l.code !== 0) return end("failed", { error: errorLine(l.err) || "Windows couldn't open it.", percent: 0 });
    if (l.out.split(/\r?\n/).some((p) => p && unsafeEntry(p))) {
      return end("failed", { error: "It tries to put files outside its own folder, so it was left packed.", percent: 0 });
    }
    rmSync(temp, { recursive: true, force: true });
    mkdirSync(temp, { recursive: true });
    s.percent = 50;
    this.push(true);
    const x = await run(tar, tarExtractArgs(first, temp), { signal: job.abort.signal });
    if (x.aborted) return stoppedEarly();
    if (x.code !== 0) {
      rmSync(temp, { recursive: true, force: true });
      return end("failed", { error: errorLine(x.err) || "Windows couldn't unpack it.", percent: 0 });
    }
    const target = this.settleFolder(temp, dir, s.name);
    end("done", { target, percent: 100, at: Date.now() });
  }
}
