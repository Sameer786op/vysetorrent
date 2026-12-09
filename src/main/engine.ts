// Runs the torrent engine (engine/vt_engine.py, or the packed vt-engine.exe) and talks to it in
// JSON lines. If it ever stops on its own it is started again a moment later; it reloads every
// torrent from its resume files, so downloads carry on where they were.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";
import { LineSplitter, parseEvent } from "@shared/lines";
import type { EngineState, Reply, SessionInfo, Torrent } from "@shared/types";
import { log } from "./log";

const BACKOFF = [1000, 2000, 5000, 10_000, 30_000];

interface Waiting {
  resolve(r: Reply): void;
  timer: NodeJS.Timeout;
}

export interface EngineCommand {
  file: string;
  args: string[];
}

/** where the engine is: the packed exe, or the Python script and its venv while developing */
export function engineCommand(): EngineCommand | null {
  if (process.env.VT_ENGINE_EXE) return { file: process.env.VT_ENGINE_EXE, args: [] };
  if (app.isPackaged) {
    const exe = join(process.resourcesPath, "engine", "vt-engine.exe");
    return existsSync(exe) ? { file: exe, args: [] } : null;
  }
  const root = join(app.getAppPath(), "engine");
  const py = join(root, ".venv", "Scripts", "python.exe");
  if (!existsSync(py)) return null;
  return { file: py, args: ["-I", "-u", join(root, "vt_engine.py")] };
}

export interface EngineOptions {
  stateDir: string;
  port: number;
  profile: "tuned" | "default";
  /** extra arguments (tests: --local-only) */
  extra?: string[];
}

export declare interface EngineHost {
  on(event: "status", fn: (torrents: Torrent[], session: SessionInfo) => void): this;
  on(event: "event", fn: (ev: Record<string, unknown>) => void): this;
  on(event: "state", fn: (s: EngineState) => void): this;
}

export class EngineHost extends EventEmitter {
  state: EngineState = { state: "starting" };
  private child: ChildProcessWithoutNullStreams | null = null;
  private waiting = new Map<number, Waiting>();
  private req = 0;
  private crashes: number[] = [];
  private stopping = false;
  private restartTimer: NodeJS.Timeout | null = null;
  private stderrTail: string[] = [];

  constructor(private readonly opts: () => EngineOptions) {
    super();
  }

  start(): void {
    if (this.child || this.stopping) return;
    const cmd = engineCommand();
    if (!cmd) {
      this.setState({ state: "failed", reason: "The download engine is missing. Reinstall Vyse Torrent." });
      return;
    }
    const o = this.opts();
    const args = [...cmd.args, "--state", o.stateDir, "--port", String(o.port), "--profile", o.profile, ...(o.extra ?? [])];
    if (process.env.VT_ENGINE_ARGS) args.push(...process.env.VT_ENGINE_ARGS.split(" ").filter(Boolean));
    this.setState({ state: "starting" });
    this.stderrTail = [];
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(cmd.file, args, { windowsHide: true, stdio: "pipe", env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    } catch (e) {
      this.onExit(-1, String(e));
      return;
    }
    this.child = child;
    const lines = new LineSplitter((l) => this.onLine(l));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c: string) => lines.push(c));
    child.stderr.setEncoding("utf8");
    // the engine's own notes go to the app's log too, but only so many per run
    let logged = 0;
    child.stderr.on("data", (c: string) => {
      for (const l of c.split(/\r?\n/)) {
        if (!l.trim()) continue;
        this.stderrTail.push(l);
        if (this.stderrTail.length > 30) this.stderrTail.shift();
        if (logged < 300) log(++logged === 300 ? "engine: more notes are left out until it starts again" : l.slice(0, 500));
      }
    });
    child.on("error", (e) => log(`engine error: ${e.message}`));
    child.on("exit", (code) => {
      if (this.child === child) this.onExit(code ?? -1, this.stderrTail.slice(-6).join(" | "));
    });
    log(`engine start (pid ${child.pid})`);
  }

  private onLine(line: string): void {
    const ev = parseEvent(line);
    if (!ev) return;
    switch (ev.type) {
      case "ready":
        this.setState({ state: "ready", version: String(ev.version), lt: String(ev.lt) });
        break;
      case "status":
        this.emit("status", ev.torrents as Torrent[], ev.session as SessionInfo);
        break;
      case "reply": {
        const w = this.waiting.get(ev.req as number);
        if (w) {
          clearTimeout(w.timer);
          this.waiting.delete(ev.req as number);
          const { type: _t, req: _r, ...rest } = ev;
          w.resolve(rest as Reply);
        }
        break;
      }
      case "bye":
        break;
      default:
        this.emit("event", ev);
    }
  }

  private onExit(code: number, why: string): void {
    this.child = null;
    for (const [, w] of this.waiting) {
      clearTimeout(w.timer);
      w.resolve({ ok: false, error: "The download engine restarted. Try again." });
    }
    this.waiting.clear();
    if (this.stopping) return;
    log(`engine stopped (code ${code})${why ? `: ${why.slice(0, 600)}` : ""}`);
    const now = Date.now();
    this.crashes = [...this.crashes.filter((t) => now - t < 10 * 60_000), now];
    const wait = BACKOFF[Math.min(this.crashes.length - 1, BACKOFF.length - 1)];
    this.setState({ state: "restarting", reason: why || `stopped (code ${code})`, inMs: wait });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.start();
    }, wait);
  }

  private setState(s: EngineState): void {
    this.state = s;
    this.emit("state", s);
  }

  get ready(): boolean {
    return this.state.state === "ready" && !!this.child;
  }

  request(cmd: string, params: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<Reply> {
    const child = this.child;
    if (!child || this.state.state !== "ready") {
      return Promise.resolve({ ok: false, error: "The download engine is starting. Try again in a moment." });
    }
    const req = ++this.req;
    return new Promise<Reply>((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(req);
        resolve({ ok: false, error: "The download engine didn't answer in time." });
      }, timeoutMs);
      this.waiting.set(req, { resolve, timer });
      child.stdin.write(JSON.stringify({ ...params, cmd, req }) + "\n");
    });
  }

  /** saves every torrent's progress and stops; kills it if that takes too long */
  stop(timeoutMs = 12_000): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    const child = this.child;
    if (!child) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        log("engine didn't stop in time: killed");
        child.kill();
        resolve();
      }, timeoutMs);
      child.once("exit", done);
      try {
        child.stdin.write(JSON.stringify({ cmd: "quit", req: 0 }) + "\n");
      } catch {
        child.kill();
      }
    });
  }

  /** test hook: the engine's process id */
  get pid(): number | undefined {
    return this.child?.pid;
  }
}
