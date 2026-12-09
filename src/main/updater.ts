// Updates from GitHub. 15 seconds after Vyse Torrent starts, and every 4 hours after that, it
// looks for a newer release of github.com/Sameer786op/vysetorrent and downloads it in the
// background. Installing means a short stop (downloads pick up where they were), so it happens:
// - straight away when the new version is ready within the first minutes after starting (the
//   usual case: you just opened the app);
// - later, at a quiet moment: the window is in the tray and nothing is downloading or unpacking.
//   The app comes back in the tray, as it was;
// - or when you press "Restart now" (toast, Settings), or quit from the tray.
// Your torrents and settings live in %APPDATA%\Vyse Torrent, which an update never touches.
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";
import updater from "electron-updater";
import type { Toast } from "@shared/api";
import type { UpdateState } from "@shared/types";
import { IPC } from "@shared/ipc";
import { broadcast } from "./broadcast";
import { log, logNow } from "./log";

const { autoUpdater } = updater;

// tests (a throwaway profile only): a local feed instead of GitHub, shorter waits, and
// VT_UPDATE_HOLD, which goes through every step except starting the installer
const test = process.env.VT_USER_DATA ? process.env : {};
const testFeed = test.VT_UPDATE_URL;
const hold = !!test.VT_UPDATE_HOLD;
const ms = (v: string | undefined, d: number) => (v !== undefined && Number.isFinite(Number(v)) ? Number(v) : d);

const FIRST_CHECK = ms(test.VT_UPDATE_FIRST_MS, 15_000);
const EVERY = 4 * 3600_000;
// an update ready this soon after the app started goes in at once, before you're busy with it
const INSTALL_AT_START = ms(test.VT_UPDATE_SOON_MS, 3 * 60_000);
const QUIET_CHECK = ms(test.VT_UPDATE_QUIET_MS, 60_000);

export interface UpdateDeps {
  /** nobody would notice a short stop now: the window is away and nothing is downloading */
  quiet(): boolean;
  /** the window is out of sight (in the tray) */
  hidden(): boolean;
  /** stop the engine and unpacking and save everything, so the installer can replace files */
  prepare(): Promise<void>;
  toast(t: Toast): void;
}

let state: UpdateState = { status: "idle", version: app.getVersion() };
let installing = false;
let deps: UpdateDeps | null = null;
const startedAt = Date.now();

/** the marker that brings the app back in the tray after an update made while it was there */
const hiddenMark = () => join(app.getPath("userData"), "update-hidden");

/** what went wrong, in words; the details go to the log */
function plain(msg: string): string {
  if (/net::ERR_(INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|CONNECTION_|ADDRESS_|NETWORK_|TIMED_OUT|PROXY)/.test(msg) || /ENOTFOUND|ETIMEDOUT|ECONNRE/.test(msg))
    return "no connection to GitHub. It tries again by itself.";
  if (/\b(404|403|429)\b/.test(msg)) return "GitHub didn't hand out the release. It tries again later.";
  if (/sha512|checksum/i.test(msg)) return "the download came out damaged. It downloads it again next time.";
  return msg;
}

function set(patch: Partial<UpdateState>): void {
  state = { ...state, ...patch };
  broadcast(IPC.update, state);
}

export const updateState = (): UpdateState => state;

/** the app was started by the installer after an update: should it stay in the tray? */
export function startedByUpdate(): { updated: boolean; hidden: boolean } {
  const updated = process.argv.includes("--updated");
  const mark = hiddenMark();
  const hidden = updated && existsSync(mark);
  rmSync(mark, { force: true });
  return { updated, hidden };
}

export function initUpdates(d: UpdateDeps): void {
  deps = d;
  // a development build has no release to compare itself with, and a test profile only ever
  // talks to its own local feed
  if (!app.isPackaged || (process.env.VT_USER_DATA && !testFeed)) {
    state = { ...state, status: "off" };
    return;
  }
  if (testFeed) autoUpdater.setFeedURL({ provider: "generic", url: testFeed });
  autoUpdater.allowDowngrade = false;
  autoUpdater.allowPrerelease = false;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = !hold;
  autoUpdater.logger = null;

  autoUpdater.on("checking-for-update", () => set({ status: "checking", error: undefined }));
  autoUpdater.on("update-not-available", () => set({ status: "latest", checkedAt: Date.now() }));
  autoUpdater.on("update-available", (i) => {
    log(`update: ${i.version} found, downloading`);
    set({ status: "downloading", next: i.version, percent: 0 });
  });
  autoUpdater.on("download-progress", (p) => set({ status: "downloading", percent: Math.round(p.percent) }));
  autoUpdater.on("update-downloaded", (i) => {
    log(`update: ${i.version} downloaded`);
    set({ status: "ready", next: i.version, percent: 100, checkedAt: Date.now() });
    if (Date.now() - startedAt < INSTALL_AT_START) {
      deps?.toast({ id: "update", title: `Updating to ${i.version}`, body: "Back in a few seconds. Downloads carry on where they were.", tone: "info" });
      setTimeout(() => void installNow("at start"), 2500);
      return;
    }
    deps?.toast({
      id: "update",
      title: `Vyse Torrent ${i.version} is ready`,
      body: "It installs by itself once the app is in the tray with nothing downloading. Or restart now.",
      tone: "info",
      ttl: 30_000,
      action: { label: "Restart now", run: "update" },
    });
  });
  autoUpdater.on("error", (e: Error) => {
    if (installing) return;
    const msg = String(e?.message ?? e).split("\n")[0].slice(0, 160);
    log(`update: ${msg}`);
    set({ status: "error", error: plain(msg) });
  });

  setTimeout(check, FIRST_CHECK).unref();
  setInterval(check, EVERY).unref();
  setInterval(() => {
    if (state.status === "ready" && deps?.quiet()) void installNow("quiet moment");
  }, QUIET_CHECK).unref();
}

export function check(): void {
  if (state.status === "off" || installing || state.status === "downloading" || state.status === "ready") return;
  // an error (offline, GitHub down, a broken download) arrives through the "error" event
  autoUpdater
    .checkForUpdates()
    .then((r) => r?.downloadPromise?.catch(() => undefined))
    .catch(() => undefined);
}

export async function installNow(why = "asked"): Promise<void> {
  if (state.status !== "ready" || installing || !deps) return;
  installing = true;
  if (deps.hidden()) writeFileSync(hiddenMark(), state.next ?? "");
  else rmSync(hiddenMark(), { force: true });
  if (hold) {
    logNow(`update: would install ${state.next} now (${why})${deps.hidden() ? ", back in the tray after" : ""}`);
    installing = false;
    return;
  }
  logNow(`update: installing ${state.next ?? "an update"} (${why})`);
  // the installer replaces the engine too, so it must be gone first
  await deps.prepare();
  autoUpdater.quitAndInstall(true, true);
  // the installer didn't start (its file vanished): come back as we were instead of sitting
  // there without the engine
  setTimeout(() => {
    app.relaunch();
    app.exit(0);
  }, 20_000).unref();
}
