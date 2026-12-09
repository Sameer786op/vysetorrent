// Self-update test against a feed served on 127.0.0.1: an older packed copy finds the newer
// release, downloads it and goes all the way to installing it, without starting the installer
// (VT_UPDATE_HOLD). The real install, the real profile and the real update cache are never touched.
//   node scripts/e2e-update.mjs <new work dir> <older VyseTorrent.exe> <folder with latest.yml + installer>
// Make the older copy with: npx electron-builder --win --x64 --dir --publish never
//   -c.extraMetadata.version=0.0.1 -c.directories.output=release-old
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, join, resolve } from "node:path";
import { _electron as electron } from "playwright-core";

const [workArg, exe, feedArg] = process.argv.slice(2);
if (!workArg || !exe || !feedArg) throw new Error("usage: node scripts/e2e-update.mjs <new work dir> <older exe> <feed folder>");
const work = resolve(workArg);
const feed = resolve(feedArg);
const profile = join(work, "profile");
const local = join(work, "local"); // stands in for %LOCALAPPDATA%: the update cache goes here
const shots = join(work, "shots");
for (const d of [profile, local, shots]) mkdirSync(d, { recursive: true });
// a --dir build has no app-update.yml, which every installed copy has: it names the update cache
const yml = join(resolve(exe, ".."), "resources", "app-update.yml");
if (!existsSync(yml)) copyFileSync(join(feed, "win-unpacked", "resources", "app-update.yml"), yml);
const next = /^version:\s*(\S+)/m.exec(readFileSync(join(feed, "latest.yml"), "utf8"))[1];
const installer = /^path:\s*(.+)$/m.exec(readFileSync(join(feed, "latest.yml"), "utf8"))[1].trim();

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

// ---- the feed
const asked = [];
const server = createServer((req, res) => {
  const name = decodeURIComponent(new URL(req.url, "http://x").pathname.slice(1));
  asked.push(name);
  const f = join(feed, basename(name));
  if (!name || !existsSync(f)) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { "content-length": statSync(f).size });
  res.end(readFileSync(f));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
console.log(`feed of ${next} on port ${port}`);

writeFileSync(
  join(profile, "settings.json"),
  JSON.stringify({ notify: false, welcomed: true, closeToTray: true, port: 50000 + Math.floor(Math.random() * 9000), boostTrackers: false }),
);
const logText = () => (existsSync(join(profile, "vysetorrent.log")) ? readFileSync(join(profile, "vysetorrent.log"), "utf8") : "");
const flags = ["--disable-features=CalculateNativeWinOcclusion", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling"];

async function start(extraEnv, args = []) {
  const env = {
    ...process.env,
    VT_USER_DATA: profile,
    VT_ENGINE_ARGS: "--local-only",
    LOCALAPPDATA: local,
    VT_UPDATE_HOLD: "1",
    VT_UPDATE_FIRST_MS: "800",
    ...extraEnv,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  const app = await electron.launch({ executablePath: exe, args: [...flags, ...args], env });
  const page = await app.firstWindow();
  page.on("console", (m) => m.type() === "error" && console.log(`  [window console] ${m.text()}`));
  page.on("pageerror", (e) => {
    failures++;
    console.log(`  FAIL page error: ${e.message}`);
  });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.setIgnoreMouseEvents(true)));
  await page.setViewportSize({ width: 1280, height: 820 }).catch(() => undefined);
  return { app, page };
}
async function stop(app) {
  const proc = app.process();
  await app.evaluate(({ app }) => app.quit()).catch(() => undefined);
  await new Promise((r) => (proc.exitCode !== null ? r() : proc.once("exit", r)));
}
const visible = (app) => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible() ?? false);
const updatesRow = (page) => page.getByRole("region", { name: "App" });

const t0 = Date.now();
let app;
let page;
try {
  console.log("an update found later on");
  ({ app, page } = await start({ VT_UPDATE_URL: `http://127.0.0.1:${port}/`, VT_UPDATE_SOON_MS: "0", VT_UPDATE_QUIET_MS: "1500" }));
  const old = await app.evaluate(({ app }) => app.getVersion());
  await page.getByRole("button", { name: "Settings" }).click();
  await updatesRow(page).scrollIntoViewIfNeeded();
  await until(() => updatesRow(page).innerText().then((t) => t.includes(`${next} is ready`)), 60_000, "ready");
  ok(true, `${old} finds ${next} on the feed and downloads it`);
  ok(asked.includes("latest.yml") && asked.includes(installer), `it asked for latest.yml and ${installer}`);
  const pending = join(local, "vysetorrent-updater", "pending");
  ok(existsSync(pending) && readdirSync(pending).some((f) => f.endsWith(".exe")), "the installer waits in the update cache (a test copy of it)");
  const toast = page.getByRole("status").filter({ hasText: `Vyse Torrent ${next} is ready` });
  await toast.waitFor({ timeout: 5000 });
  ok(true, "a message says the new version is ready");
  await sleep(1500);
  ok(!logText().includes("would install"), "with the window open it waits for you");
  await updatesRow(page).getByRole("button", { name: "Restart now" }).scrollIntoViewIfNeeded();
  await sleep(400);
  await page.screenshot({ path: join(shots, "01-ready.png") });
  await toast.getByRole("button", { name: "Restart now" }).click();
  await until(() => logText().includes(`would install ${next} now (asked)`), 5000, "asked");
  ok(true, "Restart now on the message installs it");
  ok(!existsSync(join(profile, "update-hidden")), "and the app comes back with its window, as it was");
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
  await until(() => logText().includes(`would install ${next} now (quiet moment), back in the tray after`), 8000, "quiet moment");
  ok(true, "in the tray with nothing downloading, it installs by itself");
  ok(existsSync(join(profile, "update-hidden")), "and it will come back in the tray");
  await stop(app);

  console.log("started by the installer, back in the tray");
  ({ app, page } = await start({}, ["--updated"]));
  await sleep(3500);
  ok(!(await visible(app)), "the window stays in the tray");
  ok(logText().includes("(back in the tray)"), "the log says it was updated");
  ok(!existsSync(join(profile, "update-hidden")), "the marker is used up");
  await stop(app);

  console.log("feed down, then back; an update ready at start");
  await new Promise((r) => server.close(r));
  ({ app, page } = await start({ VT_UPDATE_URL: `http://127.0.0.1:${port}/` }, ["--updated"]));
  await until(() => visible(app), 10_000, "window shown");
  ok(true, "started by the installer from an open window, the window shows");
  await page.getByRole("status").filter({ hasText: "Updated to" }).waitFor({ timeout: 6000 });
  ok(true, "and says it was updated");
  await page.getByRole("button", { name: "Settings" }).click();
  await updatesRow(page).scrollIntoViewIfNeeded();
  await until(() => updatesRow(page).innerText().then((t) => t.includes("Couldn't look for updates")), 30_000, "error shown");
  ok(true, "no feed: Settings says it couldn't look");
  await page.screenshot({ path: join(shots, "02-error.png") });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  await updatesRow(page).getByRole("button", { name: "Try again" }).click();
  await page.getByRole("status").filter({ hasText: `Updating to ${next}` }).waitFor({ timeout: 30_000 });
  ok(true, "Try again finds it, and ready minutes after start it says it updates now");
  await until(() => logText().includes(`would install ${next} now (at start)`), 6000, "at start");
  ok(true, "and installs it straight away");
} catch (e) {
  failures++;
  console.log(`  FAIL ${e.message}`);
  await page?.screenshot({ path: join(shots, "zz-failure.png") }).catch(() => undefined);
  console.log(logText().split("\n").filter((l) => l.includes("update")).slice(-8).join("\n"));
} finally {
  if (app) await stop(app).catch(() => undefined);
  server.close();
}
console.log(`\n${checks - failures}/${checks} ok, ${failures} failed, ${((Date.now() - t0) / 1000).toFixed(0)} s. Shots: ${shots}`);
process.exit(failures ? 1 : 0);
