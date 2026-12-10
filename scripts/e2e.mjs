// End-to-end test of the built app (out/) against torrents seeded on 127.0.0.1. No internet needed.
//   node scripts/e2e.mjs <new work dir> [exe]
// exe: a packed VyseTorrent.exe (then its own engine is used); default: Electron on the dev build.
// The test profile, downloads and "recycle bin" all live in <work dir>; the user's real app is never touched.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright-core";

const require = createRequire(import.meta.url);
const root = resolve(import.meta.dirname, "..");
const work = resolve(process.argv[2] ?? "");
const exe = process.argv[3];
if (!process.argv[2]) throw new Error("usage: node scripts/e2e.mjs <new work dir> [exe]");
mkdirSync(work, { recursive: true });
const profile = join(work, "profile");
const dl = join(work, "downloads");
const trash = join(work, "trash");
const shots = join(work, "shots");
for (const d of [profile, dl, trash, shots]) mkdirSync(d, { recursive: true });

let failures = 0;
let checks = 0;
const ok = (cond, what) => {
  checks++;
  if (cond) console.log(`  ok  ${what}`);
  else {
    failures++;
    console.log(`  FAIL ${what}`);
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, what) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(150);
  }
  throw new Error(`timed out: ${what} (${last instanceof Error ? last.message : JSON.stringify(last)})`);
}

// ---- seeder
const py = join(root, "engine", ".venv", "Scripts", "python.exe");
const sevenZip = join(root, "resources", "7zip", "7z.exe"); // npm run 7zip
if (!existsSync(sevenZip)) throw new Error("7-Zip is missing: run npm run 7zip");
const seeder = spawn(py, ["-I", join(root, "engine", "tests", "seed_server.py"), join(work, "seeder"), String(6 * 1024 * 1024), sevenZip], {
  stdio: ["pipe", "pipe", "inherit"],
});
const seed = await new Promise((res, rej) => {
  let buf = "";
  seeder.stdout.on("data", (c) => {
    buf += c;
    const i = buf.indexOf("\n");
    if (i >= 0) res(JSON.parse(buf.slice(0, i)));
  });
  seeder.on("exit", (c) => rej(new Error(`seeder exited ${c}`)));
});
console.log(`seeder on port ${seed.port}`);

// ---- the app
writeFileSync(
  join(profile, "settings.json"),
  JSON.stringify({ downloadDir: dl, notify: false, welcomed: false, closeToTray: false, port: 50000 + Math.floor(Math.random() * 9000), boostTrackers: false }),
);
// VT_FAKE_ROUTER: the test pretends the router sits behind another one (double NAT)
const env = { ...process.env, VT_USER_DATA: profile, VT_ENGINE_ARGS: "--local-only", VT_TRASH_DIR: trash, VT_FAKE_ROUTER: "private", VT_UNPACK_SPARE: String(1024 * 1024) };
delete env.ELECTRON_RUN_AS_NODE;
const flags = ["--disable-features=CalculateNativeWinOcclusion", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling"];
const app = await electron.launch(
  exe ? { executablePath: exe, args: flags, env } : { executablePath: require("electron"), args: [root, ...flags], env, cwd: root },
);
const page = await app.firstWindow();
// errors in the window's console show up in the test's output
page.on("console", (m) => m.type() === "error" && console.log(`  [window console] ${m.text()}`));
// a test window must never catch the user's real clicks. "Show desktop" and the like can still
// minimize it, and a minimized window gets no updates: it comes back, without taking the focus.
await app.evaluate(({ BrowserWindow }) =>
  BrowserWindow.getAllWindows().forEach((w) => {
    w.setIgnoreMouseEvents(true);
    w.on("minimize", () => setTimeout(() => w.showInactive(), 150));
  }),
);
page.on("pageerror", (e) => {
  failures++;
  console.log(`  FAIL page error: ${e.message}`);
});
await page.setViewportSize({ width: 1280, height: 820 }).catch(() => undefined);
// let open/close animations settle first, so the pictures show the real layout
const shot = async (name) => {
  await sleep(450);
  await page.screenshot({ path: join(shots, `${name}.png`) });
};
const t0 = Date.now();

try {
  console.log("first start");
  await page.getByRole("dialog", { name: "Welcome" }).waitFor({ timeout: 20_000 });
  await shot("01-welcome");
  await page.getByRole("button", { name: "Let's go" }).click();
  await page.getByText("Drop a torrent here").waitFor({ timeout: 10_000 });
  ok(true, "welcome, then the empty list");
  await until(() => page.evaluate(() => document.body.innerText.includes("Checking reach") || document.body.innerText.includes("Reachable")), 20_000, "engine ready");
  await shot("02-empty");

  console.log("magnet: pick files, then download");
  await page.getByRole("button", { name: "Add torrent" }).first().click();
  await page.getByLabel("Magnet link").fill(seed.pack.magnet);
  await page.getByRole("button", { name: "Next" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a torrent" });
  await dialog.getByRole("list", { name: "Files in this torrent" }).waitFor({ timeout: 30_000 });
  await shot("03-add-files");
  const items = dialog.getByRole("list", { name: "Files in this torrent" }).getByRole("listitem");
  ok((await items.count()) === 3, "the file list arrived from the peer (3 files)");
  // skip Episode 2
  await dialog.getByRole("checkbox", { name: /Episode 2/ }).click();
  ok((await dialog.innerText()).includes("2 of 3 files"), "the footer counts the chosen files");
  await dialog.getByRole("button", { name: "Start download" }).click();
  await dialog.waitFor({ state: "detached", timeout: 5000 });
  const row = page.getByRole("listitem", { name: "Vyse Test Pack" });
  await row.waitFor({ timeout: 10_000 });
  await until(() => row.innerText().then((t) => /Downloading/.test(t)), 15_000, "downloading");
  await sleep(1500);
  await shot("04-downloading");
  // libtorrent's rates start after its first full second of transfer
  let total = "";
  await until(async () => /[KMG]B\/s/.test((total = await page.getByTestId("total-down").innerText())), 8000, "speed").catch(() => undefined);
  ok(/[KMG]B\/s/.test(total), `the sidebar shows the speed (${total})`);
  await until(() => row.innerText().then((t) => /Seeding/.test(t)), 60_000, "finished");
  ok(existsSync(join(dl, "Vyse Test Pack", "Episode 1.mkv")) && statSync(join(dl, "Vyse Test Pack", "Episode 1.mkv")).size === 40 * 1024 * 1024, "Episode 1 is on disk, full size");
  const ep2 = join(dl, "Vyse Test Pack", "Episode 2.mkv");
  ok(!existsSync(ep2) || statSync(ep2).size < 24 * 1024 * 1024, "Episode 2 was skipped");

  console.log("details");
  await row.click();
  const details = page.getByRole("complementary", { name: "Details" });
  await details.waitFor({ timeout: 5000 });
  await shot("05-details");
  await details.getByRole("radio", { name: "Files" }).click();
  await details.getByRole("list", { name: "Files" }).waitFor({ timeout: 5000 });
  ok((await details.getByRole("checkbox", { name: /Episode 2/ }).getAttribute("aria-checked")) === "false", "the Files tab shows Episode 2 as skipped");
  await shot("06-files");
  await details.getByRole("radio", { name: "Trackers" }).click();
  await sleep(600);
  await details.getByRole("radio", { name: "Peers" }).click();
  await sleep(800);
  await shot("07-peers");
  await details.getByRole("button", { name: "Close details" }).click();

  console.log(".torrent from Windows (second start)");
  // a drive with only 1 MB free: the Add window says the file won't fit
  await app.evaluate(() => (globalThis.__vt.space.fakeFree = 1024 * 1024));
  await app.evaluate((_, p) => globalThis.__vt.offer(p), seed.single.torrent);
  const d2 = page.getByRole("dialog", { name: "Add a torrent" });
  await d2.getByRole("list", { name: "Files in this torrent" }).waitFor({ timeout: 10_000 });
  ok((await d2.innerText()).includes("Big Buck Test.mp4"), "the .torrent shows its file at once");
  await until(() => d2.getByLabel("Room on the drive").innerText().then((t) => t.includes("Not enough room: this needs 32")), 5000, "room warning");
  ok(true, "with too little room on the drive, the Add window says so before it starts");
  await shot("07b-no-room");
  await app.evaluate(() => (globalThis.__vt.space.fakeFree = null));
  await d2.getByRole("button", { name: "Start download" }).click();
  const row2 = page.getByRole("listitem", { name: "Big Buck Test.mp4" });
  await row2.waitFor({ timeout: 10_000 });
  // no tracker, no DHT: point it at the seeder
  await app.evaluate((_, a) => globalThis.__vt.engine.request("add_peer", { id: a.id, peers: [["127.0.0.1", a.port]] }), { id: seed.single.id, port: seed.port });
  await until(() => row2.innerText().then((t) => /Downloading/.test(t) && /MB of/.test(t)), 20_000, "second download running");
  const peers = await app.evaluate((_, id) => globalThis.__vt.engine.request("peers", { id }), seed.single.id);
  ok(peers.ok && peers.peers.length >= 1 && peers.peers[0].ip === "127.0.0.1", "the Peers list works with a peer connected");

  console.log("pause and resume");
  await row2.hover();
  await row2.getByRole("button", { name: "Pause" }).click({ force: true });
  await until(() => row2.innerText().then((t) => /Paused/.test(t)), 5000, "paused");
  ok(true, "paused from its row");
  await shot("08-paused");

  console.log("short of space");
  await app.evaluate(() => {
    globalThis.__vt.space.fakeFree = 1024 * 1024;
    return globalThis.__vt.space.check();
  });
  await row2.getByRole("button", { name: /^Short of space/ }).waitFor({ timeout: 5000 });
  ok(true, "a paused download that won't fit gets a 'Short of space' mark");
  await page.getByRole("status").filter({ hasText: "is short of space" }).waitFor({ timeout: 5000 });
  ok(true, "and a message says so once");
  await row2.getByRole("button", { name: /^Short of space/ }).click({ force: true });
  const room = page.getByRole("complementary", { name: "Details" }).getByRole("region", { name: "Room on the drive" });
  await room.waitFor({ timeout: 5000 });
  ok((await room.innerText()).includes("Free up at least"), "its details say how much to free up");
  await shot("08b-short-of-space");
  await page.getByRole("complementary", { name: "Details" }).getByRole("button", { name: "Close details" }).click();
  await app.evaluate(() => {
    globalThis.__vt.space.fakeFree = null;
    return globalThis.__vt.space.check();
  });
  await row2.getByRole("button", { name: /^Short of space/ }).waitFor({ state: "detached", timeout: 5000 });
  ok(true, "with room again the mark goes away");
  await row2.getByRole("button", { name: "Resume" }).click({ force: true });
  await app.evaluate((_, a) => globalThis.__vt.engine.request("add_peer", { id: a.id, peers: [["127.0.0.1", a.port]] }), { id: seed.single.id, port: seed.port });
  await until(() => row2.innerText().then((t) => /Seeding/.test(t)), 60_000, "second finished");
  ok(statSync(join(dl, "Big Buck Test.mp4")).size === 32 * 1024 * 1024, "the single file is complete");

  console.log("the engine stops on its own");
  const pid = await app.evaluate(() => globalThis.__vt.engine.pid);
  process.kill(pid);
  await until(() => page.evaluate(() => document.body.innerText.includes("starting again")), 8000, "restart banner");
  ok(true, "the window says the engine is starting again");
  await until(() => page.evaluate(() => !document.body.innerText.includes("starting again")), 30_000, "engine back");
  await until(() => row.innerText().then((t) => /Seeding/.test(t)), 20_000, "pack back after restart");
  ok(await row2.isVisible(), "both torrents came back after the restart, still complete");

  console.log("remove: keep files, then recycle");
  await row2.hover();
  await row2.getByRole("button", { name: "Remove" }).click({ force: true });
  const rm = page.getByRole("dialog", { name: "Remove" });
  await rm.waitFor();
  await shot("09-remove");
  await rm.getByRole("button", { name: "Remove" }).click();
  await row2.waitFor({ state: "detached", timeout: 10_000 });
  ok(existsSync(join(dl, "Big Buck Test.mp4")), "removed from the list, file kept");
  await row.hover();
  await row.getByRole("button", { name: "Remove" }).click({ force: true });
  await rm.getByRole("radio", { name: /Recycle Bin/ }).click();
  await rm.getByRole("button", { name: "Remove" }).click();
  await row.waitFor({ state: "detached", timeout: 15_000 });
  await until(() => !existsSync(join(dl, "Vyse Test Pack")), 10_000, "pack folder gone");
  ok(readdirSync(trash).some((n) => n.endsWith("Vyse Test Pack")), "the pack's folder went to the (test) recycle bin in one piece");

  console.log("pasting a magnet link");
  await page.evaluate((m) => {
    const dt = new DataTransfer();
    dt.setData("text/plain", m);
    document.body.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true }));
  }, seed.tiny.magnet);
  const d3 = page.getByRole("dialog", { name: "Add a torrent" });
  await d3.getByRole("list", { name: "Files in this torrent" }).waitFor({ timeout: 30_000 });
  await d3.getByRole("button", { name: "Cancel" }).click();
  await sleep(1500);
  ok((await page.getByRole("listitem", { name: "tiny-notes" }).count()) === 0, "cancelling a magnet takes it away again");

  console.log("archives: unpacked when the download finishes");
  await page.getByRole("button", { name: "Add torrent" }).first().click();
  await page.getByLabel("Magnet link").fill(seed.archives.magnet);
  await page.getByRole("button", { name: "Next" }).click();
  const d4 = page.getByRole("dialog", { name: "Add a torrent" });
  await d4.getByRole("list", { name: "Files in this torrent" }).waitFor({ timeout: 30_000 });
  await d4.getByRole("button", { name: "Start download" }).click();
  await d4.waitFor({ state: "detached", timeout: 5000 });
  const arow = page.getByRole("listitem", { name: "Vyse Archives" });
  const base = join(dl, "Vyse Archives");
  // the locked one asks for its password; the others unpack on their own
  const pwChip = arow.getByRole("button", { name: /^Needs a password/ });
  await pwChip.waitFor({ timeout: 60_000 });
  // the locked one can ask before the others have had their turn
  await until(() => existsSync(join(base, "Show", "Episode 2.mkv")) && existsSync(join(base, "notes", "a.txt")), 15_000, "the unlocked ones unpacked");
  ok(
    existsSync(join(base, "Show", "Episode 1.mkv")) && statSync(join(base, "Show", "Episode 2.mkv")).size === 1024 * 1024 + 12345,
    "a 7z in parts (.7z.001, .002 …) unpacked into a folder named after it",
  );
  ok(existsSync(join(base, "notes", "a.txt")) && !existsSync(join(base, "notes", "notes")), "a ZIP unpacked, without a folder inside a folder");
  ok(!readdirSync(base).some((n) => n.startsWith(".")), "no half-unpacked folder is left");
  await shot("11-needs-password");
  await pwChip.click({ force: true });
  const pwd = page.getByRole("dialog", { name: "Password" });
  await pwd.waitFor({ timeout: 5000 });
  await pwd.getByLabel("Archive password").fill("nope");
  await pwd.getByRole("button", { name: "Unpack" }).click();
  await until(() => pwd.innerText().then((t) => /didn't work/.test(t)), 15_000, "wrong password noticed");
  ok(true, "a wrong password is caught and the window stays open");
  await shot("12-password");
  await pwd.getByLabel("Archive password").fill("vyse");
  await pwd.getByRole("button", { name: "Unpack" }).click();
  await pwd.waitFor({ state: "detached", timeout: 15_000 });
  await until(() => existsSync(join(base, "Locked", "secret.txt")), 15_000, "locked archive unpacked");
  ok(statSync(join(base, "Locked", "secret.txt")).size === 1000, "the right password unpacks it");
  await arow.getByRole("button", { name: /^Unpacked/ }).waitFor({ timeout: 10_000 });
  ok(true, "the row says Unpacked");
  await arow.click();
  const det = page.getByRole("complementary", { name: "Details" });
  const arch = det.getByRole("region", { name: "Archives" });
  await arch.waitFor({ timeout: 5000 });
  ok((await arch.getByRole("listitem").count()) === 3, "the details list each archive");
  await shot("13-archives");

  console.log("archives: to the recycle bin once seeding stops");
  await app.evaluate(() => globalThis.__vt.settings.set({ deleteArchives: true }));
  await arow.getByRole("button", { name: "Pause" }).click({ force: true });
  await until(() => seed.archives.parts.every((p) => !existsSync(join(base, p))), 20_000, "archives to the bin");
  ok(existsSync(join(base, "Show", "Episode 1.mkv")) && readdirSync(trash).some((n) => n.endsWith("Locked.7z")), "the archives went to the (test) recycle bin, the unpacked files stayed");
  await arow.getByRole("button", { name: "Resume" }).click({ force: true });
  // trackers and the DHT would hand the seeder over again; here it is passed in by hand
  await app.evaluate((a) => globalThis.__vt.engine.request("add_peer", a), { id: seed.archives.id, peers: [["127.0.0.1", seed.port]] });
  await until(() => seed.archives.parts.every((p) => existsSync(join(base, p)) && statSync(join(base, p)).size > 0), 30_000, "archives back");
  await until(() => arow.innerText().then((t) => /Seeding/.test(t)), 60_000, "seeding again");
  const sizes = Object.fromEntries(seed.archives.parts.map((p) => [p, statSync(join(base, p)).size]));
  ok(Object.values(sizes).reduce((a, b) => a + b, 0) === seed.archives.size, "resuming fetches the archives again, in full");
  await app.evaluate(() => globalThis.__vt.settings.set({ deleteArchives: false }));

  console.log("a download's own speed limits");
  const own = det.getByRole("region", { name: "Speed limits for this download" });
  await own.scrollIntoViewIfNeeded();
  const aid = seed.archives.id;
  const tor = (id) => app.evaluate((_, id) => globalThis.__vt.latest().torrents.find((t) => t.id === id), id);
  await own.getByLabel("Download").fill("100");
  await own.getByLabel("Download").press("Enter");
  await until(() => tor(aid).then((t) => t.downLimit === 100 * 1024), 5000, "own download limit");
  ok(true, "a download limit typed in its details reaches the engine (100 KB/s)");
  await shot("14-own-limits");
  await own.getByLabel("Download").fill("");
  await own.getByLabel("Download").press("Enter");
  await until(() => tor(aid).then((t) => t.downLimit <= 0), 5000, "own limit off");
  ok(true, "clearing it takes the limit away");
  await det.getByRole("button", { name: "Close details" }).click();

  console.log("seeding goals");
  await until(() => tor(aid).then((t) => t.state === "seeding"), 30_000, "seeding");
  // a goal of a few seconds of seeding (the window only offers whole half hours)
  await app.evaluate(() => globalThis.__vt.settings.set({ seedHours: 0.0005 }));
  await until(() => tor(aid).then((t) => t.state === "stopped"), 15_000, "stopped by its goal");
  ok(true, "a torrent past its seeding goal stops by itself");
  await until(() => page.evaluate(() => document.body.innerText.includes("Done seeding")), 5000, "toast");
  ok(true, "and says so");
  await page.evaluate(() => window.vt.torrents.resumeAll());
  await sleep(2500);
  ok((await tor(aid)).state === "stopped", "Resume all leaves a torrent that finished its seeding alone");
  await arow.getByRole("button", { name: "Resume" }).click({ force: true });
  await until(() => tor(aid).then((t) => t.state === "seeding"), 15_000, "seeding again");
  await sleep(3000);
  ok((await tor(aid)).state === "seeding", "started again by hand, it keeps seeding past the goal");
  await app.evaluate(() => globalThis.__vt.settings.set({ seedHours: 0 }));

  console.log("unpacking a zip in place");
  // a drive with room for the zip but not for the zip and its files: the room check says so early
  const MiB = 1024 * 1024;
  await app.evaluate((_, n) => (globalThis.__vt.space.fakeFree = n), 512 * MiB + 12 * MiB);
  await app.evaluate((_, p) => globalThis.__vt.offer(p), seed.room.torrent);
  const d5 = page.getByRole("dialog", { name: "Add a torrent" });
  await d5.getByRole("list", { name: "Files in this torrent" }).waitFor({ timeout: 10_000 });
  await until(() => d5.getByLabel("Room on the drive").innerText().then((t) => t.includes("not to unpack it")), 5000, "unpack room line");
  ok(true, "the Add window says there's room to download it but not to unpack it");
  await d5.getByRole("button", { name: "Start download" }).click();
  await d5.waitFor({ state: "detached", timeout: 5000 });
  const zrow = page.getByRole("listitem", { name: seed.room.name });
  // no peer yet (a .torrent file has none here): it waits at 0 %
  await zrow.getByRole("button", { name: /^No room to unpack/ }).waitFor({ timeout: 10_000 });
  ok(true, "its row gets a 'No room to unpack' mark while it downloads");
  const zdet = page.getByRole("complementary", { name: "Details" });
  // the Add window's backdrop can still be fading out: click until its details are open
  await until(async () => {
    await zrow.getByRole("button", { name: /^No room to unpack/ }).click({ force: true });
    await sleep(300);
    return zdet.innerText().then((t) => t.includes(seed.room.name), () => false);
  }, 10_000, "its details open");
  await zdet.getByRole("button", { name: "Unpack in place instead" }).click();
  await zdet.getByRole("region", { name: "Unpacking in place" }).waitFor({ timeout: 5000 });
  ok(true, "'Unpack in place instead' is offered for a zip, and its details then say it unpacks in place");
  await zrow.getByRole("button", { name: /^No room to unpack/ }).waitFor({ state: "detached", timeout: 5000 });
  ok(true, "and the mark goes away");
  await shot("16-in-place-chosen");
  // when it finishes the drive is fuller still: 8 MB free for a 9 MB zip
  await app.evaluate((_, n) => (globalThis.__vt.space.fakeFree = n), 8 * MiB);
  await app.evaluate((_, a) => globalThis.__vt.engine.request("add_peer", { id: a.id, peers: [["127.0.0.1", a.port]] }), { id: seed.room.id, port: seed.port });
  const zdir = join(dl, "Room Test");
  await zrow.getByRole("button", { name: /^Unpacked/ }).waitFor({ timeout: 60_000 });
  const hash = (f) => createHash("sha1").update(readFileSync(f)).digest("hex");
  const want = readdirSync(seed.room.src).sort();
  const got = existsSync(zdir) ? readdirSync(zdir).sort() : [];
  ok(
    JSON.stringify(got) === JSON.stringify(want) && want.every((f) => hash(join(zdir, f)) === hash(join(seed.room.src, f))),
    "with no room to unpack it next to the zip, it unpacked in place: every file came out whole",
  );
  ok(!existsSync(join(dl, seed.room.name)), "the zip was used up");
  ok(!readdirSync(dl).some((n) => n.startsWith(".Room Test")), "nothing half-done is left beside it");
  ok((await tor(seed.room.id)).state === "stopped", "the download stopped sharing first (the zip isn't whole any more)");
  const zarch = zdet.getByRole("region", { name: "Archives" });
  await until(() => zarch.innerText().then((t) => t.includes("Unpacked in place")), 5000, "archives says in place");
  ok(true, "its details say it was unpacked in place");
  await page.evaluate(() => window.vt.torrents.resumeAll());
  await sleep(2000);
  ok((await tor(seed.room.id)).state === "stopped", "Resume all leaves it alone (it would fetch the whole zip again)");
  ok(/unpacked Room Test.zip in place/.test(readFileSync(join(profile, "vysetorrent.log"), "utf8")), "the log says so");
  await shot("17-in-place-done");
  await zdet.getByRole("button", { name: "Close details" }).click();
  await app.evaluate(() => (globalThis.__vt.space.fakeFree = null));

  console.log("a download every source turns away, then a fresh .torrent");
  await app.evaluate((_, p) => globalThis.__vt.offer(p), seed.site.old);
  const d6 = page.getByRole("dialog", { name: "Add a torrent" });
  await d6.getByRole("list", { name: "Files in this torrent" }).waitFor({ timeout: 10_000 });
  await d6.getByRole("button", { name: "Start download" }).click();
  await d6.waitFor({ state: "detached", timeout: 5000 });
  const srow = page.getByRole("listitem", { name: seed.site.name });
  const stuck = srow.getByRole("button", { name: /^Can't start/ });
  await stuck.waitFor({ timeout: 40_000 });
  ok(true, "a private download its tracker refuses and whose web link expired gets a 'Can't start' mark");
  const logText = () => readFileSync(join(profile, "vysetorrent.log"), "utf8");
  await until(() => logText().includes(`can't start ${seed.site.id.slice(0, 8)}: 127.0.0.1 (tracker) says`), 5000, "logged");
  ok(logText().includes("tracker 127.0.0.1 says: Sharing torrent files is not allowed"), "the log has what the tracker said");
  const sdet = page.getByRole("complementary", { name: "Details" });
  await until(async () => {
    await stuck.click({ force: true });
    await sleep(300);
    return sdet.innerText().then((t) => t.includes(seed.site.name), () => false);
  }, 10_000, "its details open");
  const said = await sdet.getByRole("list", { name: "What its sources said" }).innerText();
  ok(
    said.includes("127.0.0.1 (tracker) says “Sharing torrent files is not allowed”") && said.includes("127.0.0.1 (web link): the link has expired (410 Gone)"),
    "its details say what the tracker said and that the web link expired",
  );
  ok(!/passkey=|old1|token=/.test(await sdet.innerText()), "without showing the passkey or the link's token");
  await sdet.getByRole("button", { name: "Choose a fresh .torrent" }).waitFor({ timeout: 2000 });
  ok(true, "and offer to choose a fresh .torrent");
  await shot("18-cant-start");
  // a fresh file from the site, opened the way Windows hands it over (the file picker is Windows')
  await app.evaluate((_, p) => globalThis.__vt.offer(p), seed.site.fresh);
  const d7 = page.getByRole("dialog", { name: "Add a torrent" });
  await d7.getByLabel("Already in your list").waitFor({ timeout: 10_000 });
  ok((await d7.innerText()).includes("2 new links"), "the Add window sees the same download and the file's new links");
  await shot("19-fresh-links");
  await d7.getByRole("button", { name: "Use the new links" }).click();
  await d7.waitFor({ state: "detached", timeout: 5000 });
  await until(() => tor(seed.site.id).then((t) => t?.complete), 60_000, "the refused download finished");
  ok(readFileSync(join(dl, seed.site.name)).equals(readFileSync(seed.site.src)), "with them it downloads, and the file is whole");
  ok((await srow.getByRole("button", { name: /^Can't start/ }).count()) === 0, "the mark is gone");
  const slog = readFileSync(join(profile, "vysetorrent.log"), "utf8");
  ok(/fresh links for \w{8}: 1 tracker\(s\), 1 web link\(s\)/.test(slog) && !/passkey=|token=/.test(slog), "the log says so, with no passkey or token");
  await sdet.getByRole("button", { name: "Close details" }).click();

  console.log("settings");
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("region", { name: "Speed" }).waitFor();
  await page.getByRole("switch", { name: "Tracker boost" }).click();
  await until(() => app.evaluate(() => globalThis.__vt.settings.value.boostTrackers === true), 3000, "boost on");
  ok(true, "a switch saves the setting");
  await page.getByLabel("Port").fill("51999");
  await page.getByLabel("Port").press("Enter");
  await until(() => app.evaluate(() => globalThis.__vt.settings.value.port === 51999), 3000, "port saved");
  await until(() => page.evaluate(() => document.body.innerText.includes("Port 51999")), 10_000, "engine listens on the new port");
  ok(true, "a new port is applied without a restart");
  const net = await page.getByRole("region", { name: "Network" }).innerText();
  ok(net.includes("sits behind another one"), "a router behind another router (double NAT) is noticed");
  ok(readFileSync(join(profile, "vysetorrent.log"), "utf8").includes("router: internet side is private"), "and logged");
  await shot("10-settings");
  const layout = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  ok(layout, "nothing scrolls sideways");

  console.log("schedule");
  const sched = page.getByRole("region", { name: "Schedule" });
  await sched.scrollIntoViewIfNeeded();
  await sched.getByRole("switch", { name: "Use other limits at set times" }).click();
  await sched.getByLabel("Download limit in marked hours").fill("200");
  await sched.getByLabel("Download limit in marked hours").press("Enter");
  const nowCell = await page.evaluate(() => {
    const d = new Date();
    const day = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"][(d.getDay() + 6) % 7];
    return `${day} ${String(d.getHours()).padStart(2, "0")}:00`;
  });
  const sess = () => app.evaluate(() => globalThis.__vt.latest().session?.limits);
  await sched.getByRole("gridcell", { name: nowCell }).click();
  await until(() => sess().then((l) => l?.down === 200 * 1024), 8000, "other limits on");
  ok(true, `marking this hour (${nowCell}) puts the other limits on at once (200 KB/s down)`);
  await page.getByRole("button", { name: /Scheduled limits on/ }).waitFor({ timeout: 3000 });
  ok(true, "the sidebar says scheduled limits are on");
  await sched.getByRole("gridcell", { name: nowCell }).scrollIntoViewIfNeeded();
  await shot("15-schedule");
  await sched.getByRole("gridcell", { name: nowCell }).click();
  await until(() => sess().then((l) => l?.down === 0), 8000, "normal limits back");
  ok(true, "unmarking it brings the normal limits back");
  const w = await app.evaluate(() => globalThis.__vt.settings.value.week);
  ok(w.length === 168 && !w.includes("1"), "the week is saved as 168 hours");
  await sched.getByRole("switch", { name: "Use other limits at set times" }).click();

  console.log("seeding goals in settings");
  const seeding = page.getByRole("region", { name: "Seeding" });
  await seeding.scrollIntoViewIfNeeded();
  const val = () => app.evaluate(() => ({ r: globalThis.__vt.settings.value.seedRatio, h: globalThis.__vt.settings.value.seedHours }));
  await seeding.getByRole("switch", { name: "Stop seeding at a share ratio" }).click();
  await seeding.getByLabel("Ratio to stop at").fill("1.5");
  await seeding.getByLabel("Ratio to stop at").press("Enter");
  await seeding.getByRole("switch", { name: "Stop seeding after a while" }).click();
  await until(() => val().then((v) => v.r === 1.5 && v.h === 24), 3000, "goals saved");
  ok(true, "a ratio goal of 1.5 and a time goal of 24 hours are saved");
  await seeding.getByLabel("Hours of seeding").fill("-3");
  await seeding.getByLabel("Hours of seeding").press("Enter");
  await until(() => val().then((v) => v.h === 0.5), 3000, "kept in range");
  ok(true, "a goal out of range is kept in range (half an hour at least)");
  await shot("16-seeding");
  await seeding.getByRole("switch", { name: "Stop seeding at a share ratio" }).click();
  await seeding.getByRole("switch", { name: "Stop seeding after a while" }).click();
  await until(() => val().then((v) => v.r === 0 && v.h === 0), 3000, "goals off");
} catch (e) {
  failures++;
  console.log(`  FAIL ${e.message}`);
  await shot("zz-failure").catch(() => undefined);
  // what the app had at that moment
  const main = await app
    .evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0];
      const t = globalThis.__vt.latest().torrents.map((t) => `${t.name}: ${t.state}`);
      return { torrents: t, visible: w?.isVisible(), minimized: w?.isMinimized(), engine: globalThis.__vt.engine.state };
    })
    .catch((x) => String(x));
  console.log(`  main: ${JSON.stringify(main)}`);
} finally {
  const quitAt = Date.now();
  const proc = app.process();
  await app.evaluate(({ app }) => app.quit()).catch(() => undefined);
  await new Promise((r) => (proc.exitCode !== null ? r() : proc.once("exit", r)));
  console.log(`quit took ${((Date.now() - quitAt) / 1000).toFixed(1)} s`);
  seeder.stdin.end();
}
console.log(`\n${checks - failures}/${checks} ok, ${failures} failed, ${((Date.now() - t0) / 1000).toFixed(0)} s. Shots: ${shots}`);
process.exit(failures ? 1 : 0);
