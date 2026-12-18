# Vyse Torrent

A fast torrent app for Windows, tuned for speed out of the box. Free and open source (MIT), with
no account, no telemetry and no ads.

**[Download for Windows](https://github.com/Sameer786op/vysetorrent/releases/latest)** (Windows 10
or 11, 64-bit): get `VyseTorrent-Setup-<version>.exe` from the latest release and run it. It
keeps itself up to date after that. More in [Install](#install).

![Vyse Torrent: the downloads list with a finished download's details and speed graph](docs/screenshot.png)

No torrent app can download faster than the people sharing a file can upload, or faster than your
internet line. What makes one app slower than another is almost always the same few things: how
many peers it finds and really connects to, whether other peers can reach you, whether a full
upload starves your download, and how it handles the disk. Vyse Torrent gets those right by
itself instead of hiding them in settings.

It runs on [libtorrent](https://libtorrent.org) 2.1.3, the engine inside qBittorrent and Deluge,
driven with settings tuned for speed.

## What it does

- **Add** by magnet link, `.torrent` file, drag and drop or paste. Pick the files and the folder
  while the file list arrives. Magnet links on websites and `.torrent` files open in it.
- **Reachable:** a fixed port opened on your router with UPnP and NAT-PMP, and a status that says
  whether peers can reach you, with a fix when they can't. It also asks the router (on your local
  network) what internet address it has, so a router behind another router (double NAT) or
  behind your provider's shared address is named, with what to change.
- **More peers:** DHT, peer exchange, local discovery, uTP and TCP, encryption to get past
  internet providers that slow BitTorrent, and an optional tracker boost (a daily-checked list of
  working public trackers, added to public torrents only; private torrents are never touched).
- **Faster web links:** a torrent with a web link (a site's direct download link inside the
  `.torrent`) is fetched with 8 requests at once instead of libtorrent's one. Some sites serve
  these links through a proxy where one request crawls at a few KB/s while the next runs at MB/s;
  a request that crawls is dropped and asked again from where it got to, so the slow ones are
  replaced and the fast ones kept. Every piece is still checked against the torrent's hashes. It
  steps aside while a speed limit is on.
- **Tuned engine:** more connections, a faster connect rate, deep request queues (one fast peer
  can send about 21 MB/s), rate-based upload slots, piece-extent affinity, and disk threads sized
  to your PC.
- **Upload tuning:** measure your line once and upload is capped just under its peak, so your
  download's requests never wait behind it.
- **Auto-extract:** finished ZIP, 7z and RAR files (parts too: `.part1.rar`, `.r00`, `.001`) are
  unpacked into a folder next to them. Locked ones ask for their password. Archives can go to the
  Recycle Bin once seeding stops, and come back first if you resume.
- **Unpack in place:** when there's no room for a zip and its files side by side, a zip can be
  unpacked in place: its files come out a batch at a time and the zip is cut short behind each
  batch, so it needs little more than room for its biggest file. The zip is used up, so that
  download stops sharing. A stop partway (quitting, a crash) carries on where it was.
- **Schedule and limits:** app-wide speed limits, other limits for hours you mark on a week grid
  (for example full speed at night), limits for a single download, seeding goals (stop at a share
  ratio or after some hours), and how many downloads run at once.
- **Room check:** the Add window shows how much room the drive has, and a download that won't
  fit (or won't have room to unpack) is marked early, instead of stopping at 99% with a full disk.
  One that did stop picks up by itself once there's room again.
- **Says why it can't start:** a download that every tracker and web link turns away gets a
  "Can't start" mark, and its details say what each one answered (the tracker's own words, an
  expired link). A web link that stopped working on a running download is pointed out too.
- **Fresh .torrent, same download:** adding a `.torrent` (or magnet) for a download already in
  the list offers its new trackers and web links; the download takes them and keeps what it has.
  For a private torrent the site's new links replace the old ones (an old passkey or an expired
  link only gets turned away).
- **Details:** files with priorities, peers, trackers and a live speed graph for each download.
- **Updates itself** from this repository's releases.

## Install

Download `VyseTorrent-Setup-<version>.exe` from
[Releases](https://github.com/Sameer786op/vysetorrent/releases) and run it. It installs for your
user only (no admin rights) into `%LOCALAPPDATA%\Programs\VyseTorrent`.

- The installer isn't signed, so Windows SmartScreen may warn about it: **More info › Run anyway**.
- On the first start Windows asks whether to let Vyse Torrent through the firewall. Press
  **Allow**, or peers can't reach you.
- Your torrents and settings live in `%APPDATA%\Vyse Torrent`. Updates and uninstalling leave
  them alone.

### Updates

15 seconds after it starts, and every 4 hours after that, the app looks for a newer release here
and downloads it in the background (only the parts that changed, when it can). It installs:

- straight away when the new version is ready in the first minutes after you open the app;
- by itself later, once the app sits in the tray with nothing downloading (it comes back in the
  tray);
- or when you press **Restart now** (on its message or in Settings › App › Updates), or quit.

Installing takes a few seconds, and downloads carry on where they were.

## What it connects to

Besides peers and trackers of the torrents you add:

- your router, on the local network only (UPnP), to open the port and read its internet address;
- `raw.githubusercontent.com` once a day, for the tracker boost list (only with tracker boost on);
- `speed.cloudflare.com` when you press **Measure my line**;
- `github.com` for updates.

There is no account, no telemetry and no ads.

Vyse Torrent is a tool for sharing files. Use it for files you have the right to download and
share.

## Building from source

You need Windows 10 or 11 (x64), Node.js 22 or newer and Python 3.11.

```powershell
npm install
# the engine's Python, with libtorrent
py -3.11 -m venv engine\.venv
engine\.venv\Scripts\python.exe -m pip install -r engine\requirements.txt
# 7-Zip's command line for unpacking (checked against its SHA-256; nothing is installed)
npm run 7zip
```

- `npm run dev`: the app with live reload (it uses the engine straight from `engine\vt_engine.py`).
- `npm run dist:win`: packs the engine with PyInstaller (`npm run engine`), builds the app and
  writes the installer to `release\`.

### Tests

- `npm test`: unit tests (vitest) for the shared rules (schedule, limits, archives, formatting,
  reachability, room) and for unpacking with the real 7-Zip, in place too. With
  `VT_BIG_TESTS=1` it also unpacks a 4 GB zip and one of 70 000 files in place (zip64; a few
  minutes and about 9 GB of disk).
- `npm run test:engine`: the engine against real libtorrent swarms on 127.0.0.1 (no internet):
  file lists from magnet links, byte-identical files, pause and resume, restarts, skipped files,
  limits.
- `node scripts/e2e.mjs <new empty folder> [VyseTorrent.exe]`: the whole app, driven with
  Playwright, downloading from a local seeder: add, finish, unpack (with a locked archive, and a
  zip unpacked in place), limits, seeding goals, schedule. Without an exe it runs the dev build (`npx electron-vite build`
  first). It uses its own profile in that folder and never touches your real one.
- `node scripts/e2e-update.mjs <new empty folder> <older VyseTorrent.exe> release`: an older copy
  updates itself from a feed served on 127.0.0.1, up to the point of starting the installer. Make
  the older copy with
  `npx electron-builder --win --x64 --dir --publish never -c.extraMetadata.version=0.0.1 -c.directories.output=release-old`.

### Releasing an update

Installed copies update themselves from this repository's GitHub releases
(`src/main/updater.ts`, electron-updater). To ship one:

1. Raise `version` in `package.json` (and `VERSION` in `engine/vt_engine.py`).
2. `npm run dist:win`. Besides the installer this writes `latest.yml`, which says what the
   newest version is, and a `.blockmap`, which lets an update download only the parts that
   changed.
3. Commit, push, and make a release tagged `v<version>` with those three files:

```bash
v=$(node -p "require('./package.json').version")
gh release create "v$v" --title "Vyse Torrent $v" --notes "What changed" \
  release/VyseTorrent-Setup-$v.exe release/VyseTorrent-Setup-$v.exe.blockmap release/latest.yml
```

## Layout

- `engine/vt_engine.py`: the torrent engine. libtorrent driven over JSON lines on stdin/stdout;
  the networking, disk and hashing run on libtorrent's own threads. `engine/webboost.py` fetches
  web links with several requests at once and hands the pieces to libtorrent. `engine/tests` holds the swarm
  tests and the local seeder the e2e test uses; `bench.py` and `bench_disk.py` compare settings
  and disk back-ends on real torrents.
- `src/main`: Electron main process. The engine host that restarts it if it stops (`engine.ts`),
  unpacking (`unpack.ts`, `sevenzip.ts`, in place: `zipinplace.ts`), the room check (`space.ts`),
  the router check (`router.ts`), the Recycle Bin (`trash.ts`), the tracker boost list
  (`boost.ts`), the line test (`speedtest.ts`), updates (`updater.ts`), the tray, the log and the
  crash-safe settings store (`store.ts`).
- `src/shared`: types and the rules both sides use: schedule and limits (`limits.ts`), archive
  sets (`archives.ts`), reachability (`reach.ts`), formatting, magnet links.
- `src/renderer`: the window (React, Tailwind, motion). `pages/Downloads.tsx`, `pages/Settings.tsx`
  and the components for adding, details, dialogs and the week grid.
- `scripts`: engine and 7-Zip fetch scripts, icons, and the e2e tests.

## License

MIT, see [LICENSE](LICENSE). The installer also carries:

- libtorrent (BSD 3-Clause) and Python (PSF License), inside the packed engine;
- 7-Zip's `7z.exe` and `7z.dll` (GNU LGPL with the unRAR restriction; see `License.txt` next to
  them in the install folder), used to unpack archives.
