import "./paths"; // first: a test profile must be in place before anything reads userData
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { BrowserWindow, Notification, app, clipboard, dialog, ipcMain, powerMonitor, shell } from "electron";
import type { LineProgress, Toast } from "@shared/api";
import type { FileLike, UnpackSet } from "@shared/archives";
import { IPC } from "@shared/ipc";
import { limitsNow, seedingGoalReached, type GoalReached } from "@shared/limits";
import { ratio as ratioText, duration } from "@shared/format";
import { sourceFromArg } from "@shared/magnet";
import { driveOf } from "@shared/space";
import { cantStart } from "@shared/trouble";
import type { AddRequest, EngineState, Reply, RouterKind, SessionInfo, Settings, StatusBatch, Torrent } from "@shared/types";
import { boostList, refreshBoost } from "./boost";
import { broadcast } from "./broadcast";
import { EngineHost } from "./engine";
import { initLog, log, logNow } from "./log";
import { measureLine } from "./speedtest";
import { data, flushAll, settings } from "./store";
import { planTrash, runTrash, strangers } from "./trash";
import { AppTray } from "./tray";
import { routerKind } from "./router";
import { SpaceGuard } from "./space";
import { Unpacker } from "./unpack";
import { check as checkUpdates, initUpdates, installNow, startedByUpdate, updateState } from "./updater";

const DEV_ID = "app.vyse.torrent.dev";
app.setAppUserModelId(app.isPackaged ? "app.vyse.torrent" : DEV_ID);
initLog();

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.exit(0);

let win: BrowserWindow | null = null;
let tray: AppTray | null = null;
let quitting = false;
let rendererReady = false;
// the installer started us after an update made while the app sat in the tray: stay there
let startHidden = false;
const waitingSources: string[] = [];
let latest: { torrents: Torrent[]; session: SessionInfo | null } = { torrents: [], session: null };

// ------------------------------------------------------------------ settings on first start

function firstRunDefaults(): void {
  const s = settings.value;
  const patch: Partial<Settings> = {};
  // a port of our own, kept from then on (routers remember mappings by port)
  if (!s.port) patch.port = 49160 + Math.floor(Math.random() * 15000);
  if (!s.downloadDir) patch.downloadDir = app.getPath("downloads");
  if (Object.keys(patch).length) settings.set(patch);
}

// ------------------------------------------------------------------ engine

const engine = new EngineHost(() => ({
  stateDir: join(app.getPath("userData"), "engine"),
  port: settings.value.port,
  profile: settings.value.profile,
}));

function engineSettings(s: Settings, boostExisting = false): Record<string, unknown> {
  // the normal limits, or the other ones in the hours the schedule marks
  const { down, up } = limitsNow(s, new Date());
  return {
    down,
    up,
    boost: s.boostTrackers ? boostList() : [],
    boostExisting: boostExisting && s.boostTrackers,
    maxActive: s.maxActive,
    encryption: s.encryption,
    profile: s.profile,
    port: s.port,
  };
}

/** the limits last sent to the engine, so the schedule only resends them when they change */
let appliedLimits = "";

function applySettings(boostExisting = false): void {
  if (!engine.ready) return;
  const es = engineSettings(settings.value, boostExisting);
  appliedLimits = `${es.down}/${es.up}`;
  void engine.request("apply", { settings: es }).then((r) => {
    if (!r.ok) log(`apply settings: ${r.error}`);
  });
}

engine.on("state", (s: EngineState) => {
  pushStatus();
  if (s.state === "ready") {
    log(`engine ready ${s.version} (libtorrent ${s.lt})`);
    applySettings();
    // sources that arrived while the engine was starting
    if (!settings.value.askOnAdd) drainDirect();
    unpacker.resume();
    void refreshBoost().then((changed) => changed && applySettings(true));
  }
});

/** what each stuck download's sources said, logged once per change */
const stuckSaid = new Map<string, string>();

function noteStuck(torrents: Torrent[]): void {
  const now = Date.now() / 1000;
  const seen = new Set<string>();
  for (const t of torrents) {
    const c = cantStart(t, now);
    if (!c) continue;
    seen.add(t.id);
    const said = c.lines.join("; ");
    if (stuckSaid.get(t.id) !== said) log(`can't start ${t.id.slice(0, 8)}: ${said}`);
    stuckSaid.set(t.id, said);
  }
  for (const id of [...stuckSaid.keys()]) {
    if (seen.has(id)) continue;
    stuckSaid.delete(id);
    const t = torrents.find((x) => x.id === id);
    log(`${id.slice(0, 8)}: no longer stuck (${t ? `${t.state}, ${t.seeds + t.peers} connected` : "removed"})`);
  }
}

engine.on("status", (torrents, session) => {
  latest = { torrents, session };
  noteStuck(torrents);
  pushStatus();
  space.statusChanged(torrents);
  checkSeedingGoals();
  trashSpentArchives();
});

// ------------------------------------------------------------------ schedule and seeding goals

/** the hour turned over (or the PC woke up): the other limits may start or end */
function checkSchedule(): void {
  if (!engine.ready) return;
  const l = limitsNow(settings.value, new Date());
  if (`${l.down}/${l.up}` === appliedLimits) return;
  log(`schedule: ${l.other ? "the other limits" : "the normal limits"} now (down ${l.down}, up ${l.up} B/s)`);
  applySettings();
}

/** a torrent's seeding goal, unless it was started again by hand after reaching it */
function goalOf(t: Torrent): GoalReached | null {
  if (!t.complete || data.value.notes[t.id]?.keepSeeding) return null;
  return seedingGoalReached({ ...t, state: "seeding" }, settings.value);
}

const goalStopping = new Set<string>();

function checkSeedingGoals(): void {
  const s = settings.value;
  if (!(s.seedRatio > 0 || s.seedHours > 0) || !engine.ready) return;
  const due = latest.torrents.filter((t) => t.state === "seeding" && !goalStopping.has(t.id) && goalOf(t));
  if (!due.length) return;
  for (const t of due) goalStopping.add(t.id);
  void engine.request("pause", { ids: due.map((t) => t.id) }).finally(() => due.forEach((t) => goalStopping.delete(t.id)));
  for (const t of due) {
    const g = goalOf(t)!;
    const why = g.why === "ratio" ? `shared ${ratioText(t.uploaded, Math.max(t.downloaded, t.size))}× what it took` : `seeded for ${duration(Math.round(g.hours * 3600))}`;
    log(`seeding goal: ${t.id.slice(0, 8)} ${why}, stopped`);
    toast({ title: "Done seeding", body: `${t.name} ${why}.`, tone: "good" });
  }
}

/** Resume: one started by hand after its seeding goal keeps seeding from then on */
async function startAgain(list: string[], force = false): Promise<Reply> {
  // a torrent whose zip is being cut can't share it meanwhile
  const busy = list.filter((id) => unpacker.inPlaceRunning(id));
  if (busy.length) {
    const name = latest.torrents.find((t) => t.id === busy[0])?.name ?? "It";
    toast({ title: "Unpacking in place", body: `${name} can start again once unpacking is done.`, tone: "info" });
    list = list.filter((id) => !busy.includes(id));
    if (!list.length) return { ok: true };
  }
  const notes = { ...data.value.notes };
  let marked = false;
  for (const id of list) {
    const t = latest.torrents.find((x) => x.id === id);
    if (t && goalOf(t)) {
      notes[id] = { ...notes[id], keepSeeding: true };
      marked = true;
    }
  }
  if (marked) data.set({ notes });
  await refetchTrashed(list);
  return engine.request("resume", { ids: list, force });
}

/** what "Resume all" starts: the paused ones, not those that finished their seeding */
function resumable(): string[] {
  // nor those whose zip was used up unpacking in place (starting one fetches the whole zip again)
  const usedUp = (id: string) => unpacker.sets(id).some((s) => s.inPlace && s.trashed);
  return latest.torrents.filter((t) => (t.state === "paused" || t.state === "stopped") && !goalOf(t) && !usedUp(t.id)).map((t) => t.id);
}

engine.on("event", (ev) => {
  const type = ev.type as string;
  if (type === "finished") {
    onFinished(ev.id as string, ev.name as string);
    if (settings.value.autoUnpack) void unpacker.check(ev.id as string);
  }
  if (type === "metadata" || type === "finished" || type === "error" || type === "moved") broadcast(IPC.event, ev);
});

// ------------------------------------------------------------------ the router

let router: RouterKind = "unknown";
let routerBusy = false;

/** asks the router what internet address it has (double NAT or not). Tests pretend with
 * VT_FAKE_ROUTER, and a test profile never asks the real router */
async function checkRouter(): Promise<void> {
  const test = !!process.env.VT_USER_DATA;
  const fake = test ? process.env.VT_FAKE_ROUTER : undefined;
  if ((test && !fake) || routerBusy) return;
  routerBusy = true;
  try {
    const kind = fake ? (fake as RouterKind) : await routerKind().catch(() => "unknown" as const);
    if (kind === router) return;
    router = kind;
    log(`router: internet side is ${kind}${kind === "private" ? " (another router in front: double NAT)" : kind === "cgnat" ? " (provider's shared address)" : ""}`);
    pushStatus();
  } finally {
    routerBusy = false;
  }
}

function pushStatus(): void {
  const session = latest.session ? { ...latest.session, router } : null;
  const batch: StatusBatch = { torrents: latest.torrents, session, engine: engine.state };
  let down = 0;
  let up = 0;
  let active = 0;
  let size = 0;
  let done = 0;
  for (const t of latest.torrents) {
    down += t.down;
    up += t.up;
    if (t.state === "downloading" || t.state === "metadata") {
      active++;
      size += t.size;
      done += t.done;
    }
  }
  tray?.update(down, up, active);
  if (win && !win.isDestroyed()) {
    win.setProgressBar(active > 0 && size > 0 ? done / size : -1);
    // a hidden window gets nothing; it asks for the latest when it comes back
    if (win.isVisible() && !win.isMinimized()) win.webContents.send(IPC.status, batch);
  }
}

function onFinished(id: string, name: string): void {
  const notes = data.value.notes;
  if (notes[id]?.notified) return;
  data.set({ notes: { ...notes, [id]: { ...notes[id], notified: true } } });
  if (!settings.value.notify || !Notification.isSupported()) return;
  const n = new Notification({ title: "Download finished", body: name || "A torrent finished downloading." });
  n.on("click", () => {
    showWindow();
    win?.webContents.send(IPC.navigate, `torrent:${id}`);
  });
  n.show();
}

// ------------------------------------------------------------------ unpacking

function sevenZipPath(): string | null {
  if (process.env.VT_7Z) return process.env.VT_7Z === "none" ? null : process.env.VT_7Z;
  const exe = app.isPackaged ? join(process.resourcesPath, "7zip", "7z.exe") : join(app.getAppPath(), "resources", "7zip", "7z.exe");
  return existsSync(exe) ? exe : null;
}

function tarPath(): string | null {
  const exe = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  return existsSync(exe) ? exe : null;
}

const unpacker = new Unpacker({
  sevenZip: sevenZipPath,
  tar: tarPath,
  // asks the engine itself: a small torrent can finish before a status batch has even listed it
  torrent: async (id) => {
    if (!engine.ready) return null;
    const r = await engine.request("files", { id });
    const path = (r.path as string | undefined) ?? latest.torrents.find((x) => x.id === id)?.path;
    if (!r.ok || !r.files || !path) return null;
    return { path, files: r.files as FileLike[] };
  },
  load: () => structuredClone(data.value.unpack ?? {}),
  save: (all) => data.set({ unpack: structuredClone(all) }),
  changed: (all) => broadcast(IPC.unpackUpdate, all),
  settled: onUnpacked,
  log,
  freeBytes: (dir) => space.free(dir),
  inPlace: (id) => !!data.value.notes[id]?.inPlace,
  hold: holdForInPlace,
  // tests: a pretend disk can be small
  spare: process.env.VT_USER_DATA && process.env.VT_UNPACK_SPARE ? Number(process.env.VT_UNPACK_SPARE) : undefined,
});

/** before its zip is cut: the torrent stops sharing and lets go of its files */
async function holdForInPlace(id: string): Promise<void> {
  if (!engine.ready) return;
  await engine.request("pause", { ids: [id] });
  const until = Date.now() + 30_000;
  while (Date.now() < until) {
    const t = latest.torrents.find((x) => x.id === id);
    if (!t || t.state === "stopped" || t.state === "paused") break;
    await new Promise((r) => setTimeout(r, 250));
  }
  // libtorrent closes the files just after it says paused
  await new Promise((r) => setTimeout(r, 1000));
}

/** downloads whose zip the user chose to unpack in place */
function inPlaceIds(): string[] {
  return Object.entries(data.value.notes)
    .filter(([, n]) => n.inPlace)
    .map(([id]) => id);
}

function setInPlace(id: string, on: boolean): void {
  const notes = { ...data.value.notes };
  notes[id] = { ...notes[id], inPlace: on || undefined };
  data.set({ notes });
  log(`in place for ${id.slice(0, 8)}: ${on ? "on" : "off"}`);
  broadcast(IPC.inPlace, inPlaceIds());
  void space.check();
  // a zip that already failed for want of room goes again now
  if (on) for (const s of unpacker.sets(id)) if (s.state === "failed" && s.noRoom) unpacker.again(id, s.key);
}

/** locked archives already told about, so a wrong password doesn't bring the news again */
const space = new SpaceGuard({
  torrents: () => latest.torrents,
  autoUnpack: () => settings.value.autoUnpack,
  inPlace: (id) => !!data.value.notes[id]?.inPlace,
  files: async (id) => {
    if (!engine.ready) return null;
    const r = await engine.request("files", { id });
    return r.ok && r.files ? (r.files as FileLike[]) : null;
  },
  resume: (ids) => engine.request("resume", { ids }),
  toast: (t) => toast(t),
  changed: (all) => broadcast(IPC.space, all),
  log,
});

const toldLocked = new Set<string>();

function onUnpacked(id: string, sets: UnpackSet[]): void {
  const name = latest.torrents.find((t) => t.id === id)?.name ?? "";
  const pw = sets.find((s) => s.state === "password" && !toldLocked.has(`${id}/${s.key}`));
  if (pw) toldLocked.add(`${id}/${pw.key}`);
  const fresh = sets.filter((s) => s.state === "done" && s.at && Date.now() - s.at < 10_000);
  if (!pw && !fresh.length) return;
  const title = pw ? "A password is needed" : "Unpacked";
  const body = pw
    ? `${pw.name}${name ? ` (${name})` : ""} is locked.`
    : fresh.length === 1
      ? fresh[0].name
      : `${fresh.length} archives${name ? ` from ${name}` : ""}`;
  toast({ title, body: pw ? `${body} Press “Needs a password” on its row.` : body, tone: pw ? "info" : "good" });
  if (!settings.value.notify || !Notification.isSupported() || win?.isFocused()) return;
  const n = new Notification({ title, body: pw ? `${body} Open Vyse Torrent to enter it.` : body });
  n.on("click", () => {
    showWindow();
    win?.webContents.send(IPC.navigate, `torrent:${id}`);
  });
  n.show();
}

const trashing = new Set<string>();

/** "Delete archives after unpacking": once a torrent stops seeding, its unpacked archives go */
function trashSpentArchives(): void {
  if (!settings.value.deleteArchives) return;
  for (const t of latest.torrents) {
    if (t.state !== "stopped" || trashing.has(t.id)) continue;
    const sets = unpacker.sets(t.id).filter((s) => s.state === "done" && !s.trashed);
    if (sets.length) void trashArchives(t.id, t.path, sets);
  }
}

async function trashArchives(id: string, savePath: string, sets: UnpackSet[]): Promise<void> {
  trashing.add(id);
  try {
    for (const s of sets) {
      const r = await runTrash({ items: s.parts.map((p) => join(savePath, p)), dirs: [] });
      if (!r.failed.length) unpacker.mark(id, s.key, { trashed: true });
      log(`archives of ${s.name} to the recycle bin: ${s.parts.length - r.failed.length}/${s.parts.length}`);
    }
  } finally {
    trashing.delete(id);
  }
}

// ------------------------------------------------------------------ adding torrents

function sourcesFrom(argv: string[]): string[] {
  return argv.slice(app.isPackaged ? 1 : 2).map(sourceFromArg).filter((s): s is string => !!s);
}

/** a magnet link or .torrent from Windows, the tray or a second start */
function offer(source: string): void {
  if (!settings.value.askOnAdd) {
    waitingSources.push(source);
    drainDirect();
    return;
  }
  showWindow();
  if (rendererReady && win) win.webContents.send(IPC.addOpen, source);
  else waitingSources.push(source);
}

/** "don't ask": straight into the download folder */
function drainDirect(): void {
  if (!engine.ready) return;
  while (waitingSources.length) {
    const source = waitingSources.shift()!;
    void engine.request("add", { source, path: settings.value.downloadDir }).then(async (r) => {
      if (!r.ok && r.duplicate) {
        // the same download from a fresh file: it takes the file's new links
        const f = await refreshLinks(source);
        const name = latest.torrents.find((t) => t.id === r.id)?.name;
        const n = f.ok ? Number(f.trackers ?? 0) + Number(f.web ?? 0) : 0;
        toast(n > 0 ? { title: "Updated with the new links", body: name, tone: "good" } : { title: "Already in your list", body: name, tone: "info" });
        return;
      }
      toast(r.ok ? { title: "Added", body: "Downloading into your download folder.", tone: "good" } : { title: "Couldn't add it", body: r.error, tone: "bad" });
    });
  }
}

/** a fresh .torrent or magnet for a download already in the list (the engine logs what changed,
 * with no passkeys) */
async function refreshLinks(source: string): Promise<Reply & { id?: string; name?: string; trackers?: number; web?: number }> {
  const r = await engine.request("refresh", { source });
  if (r.ok) log(`fresh links for ${String(r.id).slice(0, 8)}: ${r.trackers} tracker(s), ${r.web} web link(s)`);
  return r as Reply & { id?: string; name?: string; trackers?: number; web?: number };
}

function toast(t: Toast): void {
  win?.webContents.send(IPC.toast, t);
}

// ------------------------------------------------------------------ window

function showWindow(): void {
  if (!win || win.isDestroyed()) {
    createWindow();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  pushStatus();
}

function createWindow(): void {
  rendererReady = false;
  win = new BrowserWindow({
    width: 1220,
    height: 800,
    minWidth: 940,
    minHeight: 620,
    show: false,
    backgroundColor: "#09090b",
    title: "Vyse Torrent",
    icon: join(app.getAppPath(), "build", "icon.png"),
    titleBarStyle: "hidden",
    titleBarOverlay: { color: "#00000000", symbolColor: "#f2ede8", height: 40 },
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      sandbox: true,
      contextIsolation: true,
      spellcheck: false,
    },
  });
  win.setMenu(null);
  win.once("ready-to-show", () => {
    if (!process.argv.includes("--hidden") && !startHidden) win?.show();
    startHidden = false;
  });
  win.on("show", () => pushStatus());
  win.on("restore", () => pushStatus());
  win.on("close", (e) => {
    if (!quitting && settings.value.closeToTray) {
      e.preventDefault();
      win?.hide();
    }
  });
  win.on("closed", () => {
    win = null;
    rendererReady = false;
  });
  // links open in the browser, never inside the app
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  else void win.loadFile(join(import.meta.dirname, "../renderer/index.html"));
}

// ------------------------------------------------------------------ IPC

function ids(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && /^[0-9a-f]{40}$/.test(x)) : [];
}

async function removeTorrents(list: string[], deleteFiles: boolean): Promise<Reply> {
  const plans: Array<ReturnType<typeof planTrash>> = [];
  if (deleteFiles) {
    for (const id of list) {
      const t = latest.torrents.find((x) => x.id === id);
      if (!t) continue;
      const r = await engine.request("files", { id });
      const files = ((r.files as Array<{ path: string }> | null) ?? []).map((f) => f.path);
      plans.push(planTrash(t.path, files, strangers(t.path, files), `.${id}.parts`));
    }
  }
  const unpacked: Array<{ id: string; path: string; sets: UnpackSet[] }> = [];
  for (const id of list) {
    const t = latest.torrents.find((x) => x.id === id);
    if (t) unpacked.push({ id, path: t.path, sets: unpacker.sets(id).filter((s) => s.state === "done") });
  }
  const r = await engine.request("remove", { ids: list, deleteFiles: false });
  if (!r.ok) return r;
  for (const id of list) unpacker.forget(id);
  if (deleteFiles) {
    // what was unpacked from the files goes with them
    const items = unpacked.flatMap((u) => u.sets.map((s) => s.target).filter((x): x is string => !!x && existsSync(x)));
    if (items.length) plans.push({ items, dirs: [] });
  } else if (settings.value.deleteArchives) {
    for (const u of unpacked) {
      const parts = u.sets.filter((s) => !s.trashed).flatMap((s) => s.parts.map((p) => join(u.path, p)));
      if (parts.length) plans.push({ items: parts, dirs: [] });
    }
  }
  const notes = { ...data.value.notes };
  for (const id of list) delete notes[id];
  data.set({ notes });
  let failed = 0;
  for (const p of plans) failed += (await runTrash(p)).failed.length;
  return failed ? { ok: true, warning: `${failed} file(s) were in use and stayed where they were.` } : { ok: true };
}

/** seeding again after its archives went to the Recycle Bin: the torrent fetches them again */
async function refetchTrashed(list: string[]): Promise<void> {
  for (const id of list) {
    const gone = unpacker.sets(id).filter((s) => s.trashed);
    if (!gone.length) continue;
    const path = latest.torrents.find((t) => t.id === id)?.path;
    for (const s of gone) {
      // an in-place unpack that didn't finish: what it left goes, and the fresh zip unpacks anew
      if (s.inPlace && s.state !== "done" && path) unpacker.dropInPlace(id, s.key, path);
      else unpacker.mark(id, s.key, { trashed: false, inPlace: undefined });
    }
    // the engine checks what is left, then fetches the rest again
    await engine.request("refetch", { ids: [id] });
  }
}

let lineBusy = false;

function registerIpc(): void {
  ipcMain.handle(IPC.appInfo, () => ({
    version: app.getVersion(),
    packaged: app.isPackaged,
    engine: engine.state,
    downloads: app.getPath("downloads"),
  }));
  ipcMain.handle(IPC.spaceGet, () => space.current());
  ipcMain.handle(IPC.spaceFree, async (_e, dir: string) => ({ free: await space.free(String(dir)), drive: driveOf(String(dir)) }));
  ipcMain.handle(IPC.updateGet, () => updateState());
  ipcMain.on(IPC.updateCheck, () => checkUpdates());
  ipcMain.on(IPC.updateInstall, () => void installNow("asked"));
  ipcMain.on(IPC.appReady, () => {
    rendererReady = true;
    pushStatus();
    while (waitingSources.length && settings.value.askOnAdd) win?.webContents.send(IPC.addOpen, waitingSources.shift());
  });
  ipcMain.handle(IPC.setHandler, () => {
    if (!app.isPackaged) return { ok: false, error: "Only the installed app can open magnet links." };
    const ok = app.setAsDefaultProtocolClient("magnet");
    return ok ? { ok: true } : { ok: false, error: "Windows didn't accept it." };
  });

  ipcMain.handle(IPC.settingsGet, () => settings.value);
  ipcMain.handle(IPC.settingsSet, (_e, patch: Partial<Settings>) => settings.set(patch));

  ipcMain.handle(IPC.preview, (_e, source: string) => engine.request("preview", { source }));
  ipcMain.handle(IPC.add, (_e, req: AddRequest) =>
    engine.request("add", { source: req.source, path: req.path, priorities: req.priorities, pending: !!req.pending, paused: !!req.paused }),
  );
  ipcMain.handle(IPC.confirm, (_e, id: string, path: string, priorities: number[] | null) =>
    engine.request("confirm", { id, path, priorities }),
  );
  ipcMain.handle(IPC.refresh, (_e, source: string) => refreshLinks(source));
  ipcMain.handle(IPC.pause, (_e, list: unknown) => engine.request("pause", { ids: ids(list) }));
  ipcMain.handle(IPC.resume, (_e, list: unknown, force?: boolean) => startAgain(ids(list), !!force));
  ipcMain.handle(IPC.limits, (_e, list: unknown, lim: { down?: number; up?: number }) => {
    const req: Record<string, unknown> = { ids: ids(list) };
    if (typeof lim?.down === "number") req.down = Math.max(0, Math.round(lim.down));
    if (typeof lim?.up === "number") req.up = Math.max(0, Math.round(lim.up));
    return engine.request("limits", req);
  });

  ipcMain.handle(IPC.unpackGet, () => unpacker.get());
  ipcMain.handle(IPC.unpackCheck, async (_e, id: string) => ({ ok: true, sets: await unpacker.check(String(id), true) }));
  ipcMain.handle(IPC.unpackPassword, (_e, id: string, key: string, password: string) => {
    unpacker.password(String(id), String(key), String(password));
    return { ok: true };
  });
  ipcMain.handle(IPC.unpackAgain, (_e, id: string, key: string) => {
    unpacker.again(String(id), String(key));
    return { ok: true };
  });
  ipcMain.handle(IPC.unpackSkip, (_e, id: string, key: string) => {
    unpacker.skip(String(id), String(key));
    return { ok: true };
  });
  ipcMain.handle(IPC.inPlaceGet, () => inPlaceIds());
  ipcMain.handle(IPC.inPlaceSet, (_e, id: string, on: boolean) => {
    setInPlace(String(id), !!on);
    return { ok: true };
  });
  ipcMain.handle(IPC.remove, (_e, list: unknown, deleteFiles: boolean) => removeTorrents(ids(list), !!deleteFiles));
  ipcMain.handle(IPC.recheck, (_e, list: unknown) => engine.request("recheck", { ids: ids(list) }));
  ipcMain.handle(IPC.reannounce, (_e, list: unknown) => engine.request("reannounce", { ids: ids(list) }));
  ipcMain.handle(IPC.files, (_e, id: string) => engine.request("files", { id }));
  ipcMain.handle(IPC.setFiles, (_e, id: string, priorities: number[]) => engine.request("set_files", { id, priorities }));
  ipcMain.handle(IPC.peers, (_e, id: string) => engine.request("peers", { id }));
  ipcMain.handle(IPC.trackers, (_e, id: string) => engine.request("trackers", { id }));
  ipcMain.handle(IPC.pauseAll, () => engine.request("pause", { ids: latest.torrents.map((t) => t.id) }));
  ipcMain.handle(IPC.resumeAll, async () => {
    const wanted = resumable();
    await refetchTrashed(wanted);
    return engine.request("resume", { ids: wanted });
  });

  ipcMain.handle(IPC.lineTest, async () => {
    if (lineBusy) return { ok: false, error: "A test is already running." };
    lineBusy = true;
    // torrents would share the line with the test and make it read low
    const held = engine.ready && (await engine.request("hold", { on: true })).ok;
    try {
      const line = await measureLine((p: LineProgress) => win?.webContents.send(IPC.lineProgress, p));
      settings.set({ line });
      log(`line measured: down ${Math.round(line.down / 1024)} KB/s, up ${Math.round(line.up / 1024)} KB/s`);
      return { ok: true, line };
    } catch (e) {
      return { ok: false, error: (e as Error).message || "The speed test didn't finish." };
    } finally {
      if (held) await engine.request("hold", { on: false });
      lineBusy = false;
    }
  });

  ipcMain.handle(IPC.pickFolder, async (_e, start?: string) => {
    const r = await dialog.showOpenDialog(win!, { properties: ["openDirectory", "createDirectory"], defaultPath: start || settings.value.downloadDir });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle(IPC.pickTorrent, async () => {
    const r = await dialog.showOpenDialog(win!, { properties: ["openFile", "multiSelections"], filters: [{ name: "Torrent files", extensions: ["torrent"] }] });
    return r.canceled ? [] : r.filePaths;
  });
  ipcMain.handle(IPC.open, async (_e, path: string) => {
    const err = await shell.openPath(path);
    if (err) toast({ title: "Couldn't open it", body: err, tone: "bad" });
  });
  ipcMain.on(IPC.reveal, (_e, path: string) => shell.showItemInFolder(path));
  ipcMain.on(IPC.external, (_e, url: string) => {
    if (/^https:\/\//.test(url)) void shell.openExternal(url);
  });
  ipcMain.on(IPC.copy, (_e, text: string) => clipboard.writeText(String(text)));
}

// ------------------------------------------------------------------ start and quit

settings.onChange((v, prev) => {
  const keys: Array<keyof Settings> = [
    ...["downLimit", "upLimit", "autoTune", "line", "maxActive", "encryption", "profile", "port", "boostTrackers"],
    ...["schedule", "week", "altDown", "altUp"],
  ] as Array<keyof Settings>;
  if (keys.some((k) => JSON.stringify(v[k]) !== JSON.stringify(prev[k]))) applySettings(v.boostTrackers && !prev.boostTrackers);
});

app.on("second-instance", (_e, argv) => {
  const sources = sourcesFrom(argv);
  if (sources.length) sources.forEach(offer);
  else showWindow();
});

app.on("before-quit", (e) => {
  if (quitting) return;
  e.preventDefault();
  quitting = true;
  logNow("quit: stopping the engine");
  unpacker.stop();
  // a hard deadline, whatever happens
  setTimeout(() => app.exit(0), 20_000).unref();
  void engine.stop().finally(() => {
    flushAll();
    tray?.destroy();
    app.exit(0);
  });
});

app.on("window-all-closed", () => {
  /* keeps running in the tray */
});

if (gotLock) {
  void app.whenReady().then(() => {
    const boot = startedByUpdate();
    startHidden = boot.hidden;
    if (boot.updated) logNow(`updated to ${app.getVersion()}${boot.hidden ? " (back in the tray)" : ""}`);
    firstRunDefaults();
    mkdirSync(join(app.getPath("userData"), "engine"), { recursive: true });
    registerIpc();
    tray = new AppTray({
      icon: join(app.getAppPath(), "build", "icon.png"),
      show: showWindow,
      add: () => {
        showWindow();
        win?.webContents.send(IPC.navigate, "add");
      },
      pauseAll: () => void engine.request("pause", { ids: latest.torrents.map((t) => t.id) }),
      resumeAll: () => {
        const wanted = resumable();
        void refetchTrashed(wanted).then(() => engine.request("resume", { ids: wanted }));
      },
      quit: () => app.quit(),
    });
    tray.create();
    createWindow();
    engine.start();
    for (const s of sourcesFrom(process.argv)) offer(s);
    space.start();
    // the router is asked shortly after start, every few hours, and after the PC wakes up (it
    // may be on another network then)
    setTimeout(() => void checkRouter(), 8000).unref();
    setInterval(() => void checkRouter(), 6 * 3600_000).unref();
    powerMonitor.on("resume", () => setTimeout(() => void checkRouter(), 20_000).unref());
    initUpdates({
      hidden: () => !win || win.isDestroyed() || !win.isVisible(),
      quiet: () =>
        (!win || win.isDestroyed() || !win.isVisible()) &&
        !lineBusy &&
        !unpacker.busy() &&
        !latest.torrents.some((t) => t.state === "downloading" || t.state === "checking" || t.state === "metadata" || t.state === "moving"),
      prepare: async () => {
        unpacker.stop();
        await engine.stop();
        flushAll();
      },
      toast,
    });
    if (boot.updated && !boot.hidden) {
      setTimeout(() => toast({ id: "updated", title: `Updated to ${app.getVersion()}`, body: "Downloads carry on where they were.", tone: "good" }), 2500);
    }
    // the tracker list is checked again every few hours while the app runs
    setInterval(() => void refreshBoost().then((changed) => changed && applySettings(true)), 6 * 3600_000).unref();
    // the schedule is looked at often, so a new hour's limits start within seconds
    setInterval(checkSchedule, 15_000).unref();
    powerMonitor.on("resume", checkSchedule);
    powerMonitor.on("unlock-screen", checkSchedule);
  });
}

// test hooks: development builds, and a packed build started on a throwaway test profile
if (!app.isPackaged || process.env.VT_USER_DATA) {
  (globalThis as Record<string, unknown>).__vt = { engine, settings, data, offer, unpacker, space, latest: () => latest };
}
