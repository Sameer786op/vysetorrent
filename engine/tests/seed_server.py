"""Seeds test torrents on 127.0.0.1 for the app's end-to-end test, then waits until stdin closes.

    python seed_server.py <work dir> [upload limit bytes/s per torrent]

Prints one JSON line: {"port": ..., "pack": {...}, "single": {...}, "tiny": {...}} where each torrent has
torrent (path), id, magnet (with x.pe pointing at this seeder, so no tracker or DHT is needed).
"""

from __future__ import annotations

import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import libtorrent as lt  # noqa: E402

from swarm import FakeSite, make_files, make_torrent, relink  # noqa: E402

MB = 1024 * 1024


def main() -> int:
    root = sys.argv[1]
    limit = int(sys.argv[2]) if len(sys.argv) > 2 else 0
    src = os.path.join(root, "seed")
    specs = {
        "pack": ("Vyse Test Pack", {"Vyse Test Pack/Episode 1.mkv": 40 * MB, "Vyse Test Pack/Episode 2.mkv": 24 * MB,
                                    "Vyse Test Pack/Extras/readme.txt": 4000}),
        "single": ("Big Buck Test.mp4", {"Big Buck Test.mp4": 32 * MB}),
        "tiny": ("tiny-notes", {"tiny-notes/a.txt": 50_000, "tiny-notes/b.txt": 70_000}),
    }
    ses = lt.session({
        "listen_interfaces": "127.0.0.1:0",
        "enable_dht": False, "enable_lsd": False, "enable_upnp": False, "enable_natpmp": False,
        "allow_multiple_connections_per_ip": True, "alert_mask": 0,
    })
    out: dict = {}
    for key, (name, spec) in specs.items():
        if not all(os.path.exists(os.path.join(src, p)) and os.path.getsize(os.path.join(src, p)) == n for p, n in spec.items()):
            make_files(src, spec, seed=hash(key) & 0xFFFF)
        tfile = os.path.join(root, f"{key}.torrent")
        tid = make_torrent(os.path.join(src, name), tfile)
        atp = lt.add_torrent_params()
        atp.ti = lt.torrent_info(tfile)
        atp.save_path = src
        atp.flags |= lt.torrent_flags.seed_mode
        h = ses.add_torrent(atp)
        if limit and key != "tiny":
            h.set_upload_limit(limit)
        out[key] = {"torrent": tfile, "id": tid, "name": name, "size": sum(spec.values()), "files": len(spec)}
    if len(sys.argv) > 3:
        # a torrent of archives for the unpacking test, made with the given 7z.exe
        name = "Vyse Archives"
        adir = os.path.join(src, name)
        if not os.path.isdir(adir):
            import subprocess
            seven = sys.argv[3]
            work = os.path.join(root, "arc-src")
            make_files(work, {"Show/Episode 1.mkv": 2 * MB, "Show/Episode 2.mkv": MB + 12345}, seed=7)
            make_files(work, {"secret.txt": 1000}, seed=8)
            make_files(work, {"notes/a.txt": 3000, "notes/b.txt": 2000}, seed=9)
            os.makedirs(adir)
            run = lambda *a: subprocess.run([seven, *a], cwd=work, check=True, capture_output=True)  # noqa: E731
            run("a", "-mx0", "-v1m", os.path.join(adir, "Show.7z"), "Show")
            run("a", "-pvyse", "-mhe=on", os.path.join(adir, "Locked.7z"), "secret.txt")
            run("a", "-tzip", os.path.join(adir, "notes.zip"), "notes")
        tfile = os.path.join(root, "archives.torrent")
        tid = make_torrent(adir, tfile, piece=64 * 1024)
        atp = lt.add_torrent_params()
        atp.ti = lt.torrent_info(tfile)
        atp.save_path = src
        atp.flags |= lt.torrent_flags.seed_mode
        ses.add_torrent(atp)
        parts = sorted(os.listdir(adir))
        out["archives"] = {"torrent": tfile, "id": tid, "name": name, "files": len(parts), "parts": parts,
                           "size": sum(os.path.getsize(os.path.join(adir, p)) for p in parts)}

        # one zip as a single-file torrent, for unpacking in place
        zname = "Room Test.zip"
        zpath = os.path.join(src, zname)
        zsrc = os.path.join(root, "room-src")
        if not os.path.exists(zpath):
            import subprocess
            make_files(zsrc, {f"Room Test/pak{i}.bin": 1536 * 1024 for i in range(6)}, seed=11)
            make_files(zsrc, {"Room Test/readme.txt": 5000}, seed=12)
            subprocess.run([sys.argv[3], "a", "-tzip", "-mx0", zpath, "Room Test"], cwd=zsrc, check=True, capture_output=True)
        tfile = os.path.join(root, "room.torrent")
        tid = make_torrent(zpath, tfile, piece=64 * 1024)
        atp = lt.add_torrent_params()
        atp.ti = lt.torrent_info(tfile)
        atp.save_path = src
        atp.flags |= lt.torrent_flags.seed_mode
        ses.add_torrent(atp)
        out["room"] = {"torrent": tfile, "id": tid, "name": zname, "size": os.path.getsize(zpath),
                       "src": os.path.join(zsrc, "Room Test")}
    # a private torrent from a site that ties its .torrent files to a passkey and a timed web link:
    # the old file is turned away everywhere, a fresh one (same torrent) works
    site = FakeSite()
    sname = "Site Pack.bin"
    if not os.path.exists(os.path.join(src, sname)):
        make_files(src, {sname: 5 * MB}, seed=21)
    sbase = os.path.join(root, "site-base.torrent")
    sid = make_torrent(os.path.join(src, sname), sbase, piece=64 * 1024, private=True)
    old = os.path.join(root, "site-old.torrent")
    fresh = os.path.join(root, "site-fresh.torrent")
    relink(sbase, old, site.url("/refuse/announce?passkey=old1"), [site.url("/gone/old/Site%20Pack.bin?token=old2")])
    relink(sbase, fresh, site.url("/ok/announce?passkey=new1"), [site.url("/gone/new/Site%20Pack.bin?token=new2")])
    atp = lt.add_torrent_params()
    atp.ti = lt.torrent_info(sbase)
    atp.save_path = src
    atp.flags |= lt.torrent_flags.seed_mode
    ses.add_torrent(atp)
    out["site"] = {"old": old, "fresh": fresh, "id": sid, "name": sname, "size": 5 * MB, "src": os.path.join(src, sname)}

    import time
    while not ses.is_listening():
        time.sleep(0.05)
    port = ses.listen_port()
    site.peers = [("127.0.0.1", port)]
    for k, v in out.items():
        if k == "site":
            continue
        v["magnet"] = f"magnet:?xt=urn:btih:{v['id']}&dn={v['name'].replace(' ', '+')}&x.pe=127.0.0.1:{port}"
    out["port"] = port
    print(json.dumps(out), flush=True)
    sys.stdin.read()  # until the test closes our stdin
    ses.pause()
    sys.stdout.flush()
    os._exit(0)


if __name__ == "__main__":
    sys.exit(main())
