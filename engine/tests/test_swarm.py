"""Offline swarm tests: the real engine downloads from a seeder on 127.0.0.1. No internet needed."""

from __future__ import annotations

import filecmp
import os
import time

import pytest

from swarm import EngineProc, Seeder, make_files, make_torrent

MB = 1024 * 1024


@pytest.fixture()
def folder_torrent(tmp_path):
    """A 3-file folder torrent (~40 MB) seeded locally."""
    src = tmp_path / "src"
    spec = {"Show/ep1.mkv": 24 * MB, "Show/ep2.mkv": 14 * MB, "Show/notes.txt": 3000}
    make_files(str(src), spec)
    tfile = str(tmp_path / "show.torrent")
    tid = make_torrent(str(src / "Show"), tfile, trackers=["http://127.0.0.1:1/announce"])
    seeder = Seeder(tfile, str(src))
    yield {"tid": tid, "tfile": tfile, "src": str(src), "seeder": seeder, "spec": spec}
    seeder.close()


def magnet_of(tid: str) -> str:
    return f"magnet:?xt=urn:btih:{tid}&dn=Show"


def test_magnet_pick_files_download(tmp_path, folder_torrent):
    s = folder_torrent
    dest = tmp_path / "dl"
    eng = EngineProc(str(tmp_path / "state"))
    try:
        r = eng.send("add", source=magnet_of(s["tid"]), path=str(dest), pending=True, boost=False)
        assert r["ok"] and r["id"] == s["tid"]
        eng.send("add_peer", id=s["tid"], peers=[["127.0.0.1", s["seeder"].port]])
        meta = eng.wait("metadata", 30)
        names = sorted(f["path"].replace("\\", "/") for f in meta["files"])
        assert names == ["Show/ep1.mkv", "Show/ep2.mkv", "Show/notes.txt"]
        assert meta["pending"] is True
        # nothing comes down while the files aren't chosen
        t = eng.wait_torrent(s["tid"], lambda t: t["state"] == "pending", 10)
        assert t["size"] == 0
        # skip ep2
        prios = [0] * 3
        for f in meta["files"]:
            prios[f["i"]] = 0 if f["path"].endswith("ep2.mkv") else 4
        assert eng.send("confirm", id=s["tid"], priorities=prios)["ok"]
        fin = eng.wait("finished", 60)
        assert fin["id"] == s["tid"]
        assert filecmp.cmp(dest / "Show/ep1.mkv", os.path.join(s["src"], "Show/ep1.mkv"), shallow=False)
        assert filecmp.cmp(dest / "Show/notes.txt", os.path.join(s["src"], "Show/notes.txt"), shallow=False)
        ep2 = dest / "Show/ep2.mkv"
        # a skipped file is never written in full (only its edge pieces may touch it)
        assert not ep2.exists() or ep2.stat().st_size < 14 * MB or not filecmp.cmp(
            ep2, os.path.join(s["src"], "Show/ep2.mkv"), shallow=False)
        t = eng.wait_torrent(s["tid"], lambda t: t["state"] == "seeding" and t["size"] > 0, 10)
        assert t["complete"] and t["size"] == 24 * MB + 3000
        files = eng.send("files", id=s["tid"])["files"]
        by = {f["path"].replace("\\", "/"): f for f in files}
        assert by["Show/ep1.mkv"]["done"] == 24 * MB and by["Show/ep2.mkv"]["prio"] == 0
    finally:
        assert eng.quit() == 0


def test_pick_files_after_seed_dropped(tmp_path, folder_torrent):
    """libtorrent hangs up on the seed once the file list is in and nothing is wanted;
    choosing the files later must dial it again (here it is only known from the magnet)."""
    s = folder_torrent
    dest = tmp_path / "dl"
    eng = EngineProc(str(tmp_path / "state"))
    try:
        magnet = magnet_of(s["tid"]) + f"&x.pe=127.0.0.1:{s['seeder'].port}"
        assert eng.send("add", source=magnet, path=str(dest), pending=True, boost=False)["ok"]
        meta = eng.wait("metadata", 30)
        # wait until the seed is gone, like a user taking their time over the list
        eng.wait_torrent(s["tid"], lambda t: t["state"] == "pending" and t["peers"] + t["seeds"] == 0, 20)
        time.sleep(1.5)
        prios = [0 if f["path"].endswith("ep2.mkv") else 4 for f in sorted(meta["files"], key=lambda f: f["i"])]
        assert eng.send("confirm", id=s["tid"], priorities=prios)["ok"]
        fin = eng.wait("finished", 30)
        assert fin["id"] == s["tid"]
        assert filecmp.cmp(dest / "Show/ep1.mkv", os.path.join(s["src"], "Show/ep1.mkv"), shallow=False)
    finally:
        assert eng.quit() == 0


def test_unskip_file_after_finished(tmp_path, folder_torrent):
    """A finished torrent has hung up on its seeds; wanting a skipped file later must dial them again."""
    s = folder_torrent
    dest = tmp_path / "dl"
    eng = EngineProc(str(tmp_path / "state"))
    try:
        magnet = magnet_of(s["tid"]) + f"&x.pe=127.0.0.1:{s['seeder'].port}"
        assert eng.send("add", source=magnet, path=str(dest), pending=True, boost=False)["ok"]
        meta = eng.wait("metadata", 30)
        files = sorted(meta["files"], key=lambda f: f["i"])
        assert eng.send("confirm", id=s["tid"], priorities=[0 if f["path"].endswith("ep2.mkv") else 4 for f in files])["ok"]
        eng.wait("finished", 30)
        eng.wait_torrent(s["tid"], lambda t: t["complete"] and t["peers"] + t["seeds"] == 0, 20)
        added = eng.torrent(s["tid"])["added"]
        assert eng.send("set_files", id=s["tid"], priorities=[4] * len(files))["ok"]
        eng.wait_torrent(s["tid"], lambda t: t["complete"] and t["done"] == t["total"], 30)
        for rel in s["spec"]:
            assert filecmp.cmp(dest / rel, os.path.join(s["src"], rel), shallow=False), rel
        assert eng.torrent(s["tid"])["added"] == added, "starting afresh kept the torrent's history"
    finally:
        assert eng.quit() == 0


def test_refetch_after_files_went_away(tmp_path, folder_torrent):
    """Archives sent to the Recycle Bin after unpacking: resuming fetches them again, the rest stays."""
    s = folder_torrent
    dest = tmp_path / "dl"
    eng = EngineProc(str(tmp_path / "state"))
    try:
        magnet = magnet_of(s["tid"]) + f"&x.pe=127.0.0.1:{s['seeder'].port}"
        assert eng.send("add", source=magnet, path=str(dest), boost=False)["ok"]
        eng.wait("finished", 30)
        eng.wait_torrent(s["tid"], lambda t: t["peers"] + t["seeds"] == 0, 20)
        assert eng.send("pause", ids=[s["tid"]])["ok"]
        eng.wait_torrent(s["tid"], lambda t: t["state"] == "stopped", 10)
        os.remove(dest / "Show/ep1.mkv")
        assert eng.send("refetch", ids=[s["tid"]])["ok"]
        assert eng.send("resume", ids=[s["tid"]])["ok"]
        # trackers and the DHT would hand the seeder over again; here it is passed in by hand
        eng.send("add_peer", id=s["tid"], peers=[["127.0.0.1", s["seeder"].port]])
        t = eng.wait_torrent(s["tid"], lambda t: not t["complete"] and t["state"] != "checking", 20)
        assert t["done"] >= 14 * MB, "the files still there were kept, not fetched again"
        eng.wait_torrent(s["tid"], lambda t: t["complete"], 30)
        for rel in s["spec"]:
            assert filecmp.cmp(dest / rel, os.path.join(s["src"], rel), shallow=False), rel
    finally:
        assert eng.quit() == 0


def test_limits_reported_and_kept(tmp_path, folder_torrent):
    """App-wide caps show in the session; a torrent's own caps show on it and outlive a restart."""
    s = folder_torrent
    state = str(tmp_path / "state")
    eng = EngineProc(state)
    try:
        assert eng.send("apply", settings={"down": 300 * 1024, "up": 40 * 1024})["ok"]
        assert eng.send("add", source=s["tfile"], path=str(tmp_path / "dl"), paused=True, boost=False)["ok"]
        assert eng.send("limits", ids=[s["tid"]], down=100 * 1024, up=20 * 1024)["ok"]
        t = eng.wait_torrent(s["tid"], lambda t: t["downLimit"] == 100 * 1024, 5)
        assert t["upLimit"] == 20 * 1024
        assert eng.wait("status", 5)["session"]["limits"] == {"down": 300 * 1024, "up": 40 * 1024}
        assert eng.quit() == 0
        eng = EngineProc(state)
        t = eng.wait_torrent(s["tid"], lambda t: True, 10)
        assert (t["downLimit"], t["upLimit"]) == (100 * 1024, 20 * 1024)
        # 0 takes a torrent's own cap away again
        assert eng.send("limits", ids=[s["tid"]], down=0)["ok"]
        t = eng.wait_torrent(s["tid"], lambda t: t["downLimit"] <= 0, 5)
        assert t["upLimit"] == 20 * 1024
    finally:
        assert eng.quit() == 0


def test_peers_listed_while_downloading(tmp_path):
    """The Peers tab: a connected peer is listed with its details (this broke on real peers once)."""
    src = tmp_path / "src"
    make_files(str(src), {"Slow/data.bin": 12 * MB})
    tfile = str(tmp_path / "slow.torrent")
    tid = make_torrent(str(src / "Slow"), tfile)
    seeder = Seeder(tfile, str(src), upload_limit=300 * 1024)
    eng = EngineProc(str(tmp_path / "state"))
    try:
        assert eng.send("add", source=tfile, path=str(tmp_path / "dl"), boost=False)["ok"]
        eng.send("add_peer", id=tid, peers=[["127.0.0.1", seeder.port]])
        eng.wait_torrent(tid, lambda t: t["state"] == "downloading" and t["seeds"] + t["peers"] >= 1, 20)
        # the peer's "seed" flag comes a moment after it connects
        deadline = time.time() + 10
        while True:
            r = eng.send("peers", id=tid)
            assert r["ok"], r
            if r["peers"] and r["peers"][0]["seed"]:
                break
            assert time.time() < deadline, r
            time.sleep(0.2)
        p = r["peers"][0]
        assert p["ip"] == "127.0.0.1" and p["incoming"] is False and p["progress"] == 1.0
        assert isinstance(p["utp"], bool) and isinstance(p["encrypted"], bool)
    finally:
        assert eng.quit() == 0
        seeder.close()


def test_resume_clears_an_error(tmp_path, folder_torrent):
    """A torrent stopped by a disk error (here: its folder can't be made) goes on after Resume."""
    s = folder_torrent
    dest = tmp_path / "dl"
    dest.mkdir()
    blocker = dest / "Show"
    blocker.write_bytes(b"in the way")  # a file where the torrent's folder should go
    eng = EngineProc(str(tmp_path / "state"))
    try:
        assert eng.send("add", source=s["tfile"], path=str(dest), boost=False)["ok"]
        eng.send("add_peer", id=s["tid"], peers=[["127.0.0.1", s["seeder"].port]])
        t = eng.wait_torrent(s["tid"], lambda t: t["state"] == "error", 30)
        assert t["error"]
        blocker.unlink()
        assert eng.send("resume", ids=[s["tid"]])["ok"]
        eng.send("add_peer", id=s["tid"], peers=[["127.0.0.1", s["seeder"].port]])
        eng.wait_torrent(s["tid"], lambda t: t["complete"], 60)
        assert filecmp.cmp(dest / "Show/ep1.mkv", os.path.join(s["src"], "Show/ep1.mkv"), shallow=False)
    finally:
        assert eng.quit() == 0


def test_confirm_before_file_list_takes_everything(tmp_path, folder_torrent):
    s = folder_torrent
    dest = tmp_path / "dl"
    eng = EngineProc(str(tmp_path / "state"))
    try:
        magnet = magnet_of(s["tid"]) + f"&x.pe=127.0.0.1:{s['seeder'].port}"
        assert eng.send("add", source=magnet, path=str(dest), pending=True, boost=False)["ok"]
        # "Download everything" pressed while the list is still loading
        assert eng.send("confirm", id=s["tid"])["ok"]
        fin = eng.wait("finished", 60)
        assert fin["id"] == s["tid"]
        for rel in s["spec"]:
            assert filecmp.cmp(dest / rel, os.path.join(s["src"], rel), shallow=False), rel
    finally:
        assert eng.quit() == 0


def test_torrent_file_preview_and_add(tmp_path, folder_torrent):
    s = folder_torrent
    dest = tmp_path / "dl"
    eng = EngineProc(str(tmp_path / "state"))
    try:
        pv = eng.send("preview", source=s["tfile"])
        assert pv["ok"] and pv["id"] == s["tid"] and len(pv["files"]) == 3 and not pv["duplicate"]
        assert pv["total"] == sum(s["spec"].values())
        r = eng.send("add", source=s["tfile"], path=str(dest), boost=False)
        assert r["ok"]
        assert eng.send("preview", source=s["tfile"])["duplicate"] is True
        dup = eng.send("add", source=s["tfile"], path=str(dest))
        assert dup["ok"] is False and dup["duplicate"] is True
        eng.send("add_peer", id=s["tid"], peers=[["127.0.0.1", s["seeder"].port]])
        eng.wait("finished", 60)
        for rel in s["spec"]:
            assert filecmp.cmp(dest / rel, os.path.join(s["src"], rel), shallow=False), rel
        peers = eng.send("peers", id=s["tid"])["peers"]
        assert isinstance(peers, list)
        tr = eng.send("trackers", id=s["tid"])
        assert tr["ok"] and tr["trackers"][0]["url"] == "http://127.0.0.1:1/announce"
    finally:
        assert eng.quit() == 0


def test_pause_resume_and_restart_keeps_progress(tmp_path):
    src = tmp_path / "src"
    make_files(str(src), {"big.bin": 48 * MB})
    tfile = str(tmp_path / "big.torrent")
    tid = make_torrent(str(src / "big.bin"), tfile)
    # a slow seeder (4 MB/s) so there is time to pause half way
    seeder = Seeder(tfile, str(src), upload_limit=4 * MB)
    dest = tmp_path / "dl"
    state = str(tmp_path / "state")
    eng = EngineProc(state)
    try:
        assert eng.send("add", source=tfile, path=str(dest), boost=False)["ok"]
        eng.send("add_peer", id=tid, peers=[["127.0.0.1", seeder.port]])
        eng.wait_torrent(tid, lambda t: t["done"] > 8 * MB, 30)
        assert eng.send("pause", ids=[tid])["ok"]
        t = eng.wait_torrent(tid, lambda t: t["state"] == "paused", 10)
        done_at_pause = t["done"]
        time.sleep(1.5)
        assert eng.torrent(tid)["done"] <= done_at_pause + 4 * MB  # in-flight blocks only
        # quit while paused part way, start a new engine on the same state folder
        assert eng.quit() == 0
        eng = EngineProc(state)
        t = eng.wait_torrent(tid, lambda t: t["state"] in ("paused",) and t["done"] > 0, 30)
        assert t["done"] >= done_at_pause - 1 * MB, "progress was lost across the restart"
        assert eng.send("resume", ids=[tid])["ok"]
        eng.send("add_peer", id=tid, peers=[["127.0.0.1", seeder.port]])
        eng.wait("finished", 60)
        assert filecmp.cmp(dest / "big.bin", src / "big.bin", shallow=False)
    finally:
        eng.quit()
        seeder.close()


def test_remove_with_files(tmp_path, folder_torrent):
    s = folder_torrent
    dest = tmp_path / "dl"
    state = tmp_path / "state"
    eng = EngineProc(str(state))
    try:
        assert eng.send("add", source=s["tfile"], path=str(dest), boost=False)["ok"]
        eng.send("add_peer", id=s["tid"], peers=[["127.0.0.1", s["seeder"].port]])
        eng.wait("finished", 60)
        time.sleep(0.5)
        assert (state / "resume" / f"{s['tid']}.fastresume").exists()
        assert eng.send("remove", ids=[s["tid"]], deleteFiles=True)["ok"]
        deadline = time.time() + 10
        while (dest / "Show/ep1.mkv").exists() and time.time() < deadline:
            time.sleep(0.1)
        assert not (dest / "Show/ep1.mkv").exists()
        assert not (state / "resume" / f"{s['tid']}.fastresume").exists()
        time.sleep(1)
        assert eng.torrent(s["tid"]) is None
    finally:
        assert eng.quit() == 0


def test_boost_trackers_public_only(tmp_path):
    src = tmp_path / "src"
    make_files(str(src), {"a.bin": 1 * MB, "b.bin": 1 * MB})
    pub = str(tmp_path / "pub.torrent")
    prv = str(tmp_path / "prv.torrent")
    tid_pub = make_torrent(str(src / "a.bin"), pub, trackers=["http://127.0.0.1:1/announce"])
    tid_prv = make_torrent(str(src / "b.bin"), prv, private=True, trackers=["http://127.0.0.1:2/announce"])
    eng = EngineProc(str(tmp_path / "state"))
    try:
        boost = ["udp://127.0.0.1:3/announce", "http://127.0.0.1:4/announce"]
        assert eng.send("apply", settings={"boost": boost})["ok"]
        assert eng.send("add", source=pub, path=str(tmp_path / "dl"), paused=True)["ok"]
        assert eng.send("add", source=prv, path=str(tmp_path / "dl"), paused=True)["ok"]
        urls_pub = [t["url"] for t in eng.send("trackers", id=tid_pub)["trackers"]]
        urls_prv = [t["url"] for t in eng.send("trackers", id=tid_prv)["trackers"]]
        assert urls_pub[0] == "http://127.0.0.1:1/announce" and set(boost) <= set(urls_pub)
        assert urls_prv == ["http://127.0.0.1:2/announce"]
        # a magnet is boosted at once (finds peers sooner) ...
        mag = f"magnet:?xt=urn:btih:{'ab' * 20}&dn=x"
        assert eng.send("add", source=mag, path=str(tmp_path / "dl"))["ok"]
        urls_mag = [t["url"] for t in eng.send("trackers", id="ab" * 20)["trackers"]]
        assert set(boost) <= set(urls_mag)
        # ... and a new list reaches the torrents already there, along with the other settings
        more = ["udp://127.0.0.1:5/announce"]
        r = eng.send("apply", settings={"boost": boost + more, "boostExisting": True, "maxActive": 7})
        assert r["ok"], r
        time.sleep(0.3)
        assert set(more) <= {t["url"] for t in eng.send("trackers", id=tid_pub)["trackers"]}
        assert [t["url"] for t in eng.send("trackers", id=tid_prv)["trackers"]] == ["http://127.0.0.1:2/announce"]
        assert eng.send("stats")["ok"]
    finally:
        assert eng.quit() == 0


def test_bad_commands_get_answers(tmp_path):
    eng = EngineProc(str(tmp_path / "state"))
    try:
        r = eng.send("nope")
        assert r["ok"] is False and "unknown command" in r["error"]
        r = eng.send("pause", ids=["00" * 20])
        assert r["ok"] is False and "no torrent" in r["error"]
        r = eng.send("add", source=str(tmp_path / "missing.torrent"), path=str(tmp_path))
        assert r["ok"] is False
        # still alive afterwards
        assert eng.send("stats")["ok"]
    finally:
        assert eng.quit() == 0


def test_engine_exits_when_app_goes_away(tmp_path):
    eng = EngineProc(str(tmp_path / "state"))
    eng.p.stdin.close()
    assert eng.p.wait(20) == 0


def test_refused_everywhere_then_a_fresh_file(tmp_path):
    """A private torrent whose tracker turns it away and whose web link expired gets nothing and
    says why; the same torrent from a fresh file takes the new links and finishes."""
    from swarm import FakeSite, relink
    src = tmp_path / "src"
    make_files(str(src), {"Site Pack.bin": 3 * MB})
    base = str(tmp_path / "base.torrent")
    tid = make_torrent(str(src / "Site Pack.bin"), base, private=True)
    seeder = Seeder(base, str(src))
    site = FakeSite(peers=[("127.0.0.1", seeder.port)])
    old = str(tmp_path / "old.torrent")
    fresh = str(tmp_path / "fresh.torrent")
    relink(base, old, site.url("/refuse/announce?passkey=old1"), [site.url("/gone/old/Site%20Pack.bin?token=1")])
    relink(base, fresh, site.url("/ok/announce?passkey=new2"), [site.url("/gone/new/Site%20Pack.bin?token=2")])
    dest = tmp_path / "dl"
    eng = EngineProc(str(tmp_path / "state"))
    try:
        assert eng.send("add", source=old, path=str(dest))["ok"]
        t = eng.wait_torrent(tid, lambda t: "trouble" in t, 30)
        tr, web = t["trouble"]["trackers"], t["trouble"]["web"]
        assert tr == [{"host": "127.0.0.1", "state": "refused", "reason": "Sharing torrent files is not allowed"}], tr
        assert web == [{"host": "127.0.0.1", "state": "failed", "reason": "410 Gone"}], web
        assert t["trouble"]["since"] <= time.time() and t["done"] == 0
        assert t["webFailed"] == web
        # what a tracker said shows in the Trackers tab, its passkey never in the trouble report
        assert "passkey" not in str(t["trouble"])
        msg = eng.send("trackers", id=tid)["trackers"][0]["message"]
        assert msg == "Sharing torrent files is not allowed", msg

        pv = eng.send("preview", source=fresh)
        assert pv["duplicate"] is True and pv["newLinks"] == 2, pv
        assert eng.send("preview", source=old)["newLinks"] == 0
        r = eng.send("refresh", source=fresh)
        assert r["ok"] and r["id"] == tid and r["trackers"] == 1 and r["web"] == 1, r
        # private: the site's new links replace the old ones
        urls = [t["url"] for t in eng.send("trackers", id=tid)["trackers"]]
        assert urls == [site.url("/ok/announce?passkey=new2")], urls
        eng.wait("finished", 60)
        assert filecmp.cmp(dest / "Site Pack.bin", src / "Site Pack.bin", shallow=False)
        assert "trouble" not in eng.wait_torrent(tid, lambda t: t["complete"], 10)
        assert "/ok/announce" in site.hits
        # the engine's notes name no passkey or token either
        log = "".join(eng.stderr)
        assert "new tracker" in log and "passkey" not in log and "token" not in log, log
        assert "tracker 127.0.0.1 says: Sharing torrent files is not allowed" in log, log
        assert "web link on 127.0.0.1 failed: 410 Gone" in log, log
    finally:
        assert eng.quit() == 0
        site.close()
        seeder.close()


def test_refresh_a_public_torrent_keeps_its_old_links(tmp_path):
    from swarm import FakeSite, relink
    src = tmp_path / "src"
    make_files(str(src), {"pub.bin": 1 * MB})
    base = str(tmp_path / "base.torrent")
    tid = make_torrent(str(src / "pub.bin"), base)
    site = FakeSite()
    a = str(tmp_path / "a.torrent")
    b = str(tmp_path / "b.torrent")
    relink(base, a, site.url("/refuse/announce"), [])
    relink(base, b, site.url("/ok/announce"), [site.url("/gone/x/pub.bin")])
    eng = EngineProc(str(tmp_path / "state"))
    try:
        assert eng.send("add", source=a, path=str(tmp_path / "dl"), paused=True, boost=False)["ok"]
        assert eng.send("refresh", source=b)["trackers"] == 1
        urls = [t["url"] for t in eng.send("trackers", id=tid)["trackers"]]
        assert urls == [site.url("/refuse/announce"), site.url("/ok/announce")], urls
        again = eng.send("refresh", source=b)
        assert again["ok"] and again["trackers"] == 0 and again["web"] == 0, again
        bad = eng.send("refresh", source=str(tmp_path / "nope.torrent"))
        assert bad["ok"] is False
    finally:
        assert eng.quit() == 0
        site.close()


def test_web_link_boost_beats_a_crawling_link(tmp_path):
    """A private torrent whose only source is a web link where two requests in three crawl at
    4 KB/s: one libtorrent connection would take hours; the boost drops the crawling requests,
    asks again, and the download finishes byte-identical. The link's token never reaches the log."""
    from swarm import WebSeedSite, relink
    src = tmp_path / "src"
    make_files(str(src), {"Big Pack.bin": 48 * MB})
    base = str(tmp_path / "base.torrent")
    tid = make_torrent(str(src / "Big Pack.bin"), base, piece=1 * MB, private=True)
    site = WebSeedSite(str(src), crawl=3)
    linked = str(tmp_path / "linked.torrent")
    relink(base, linked, "http://127.0.0.1:1/announce?passkey=secret1", [site.url("/files/Big%20Pack.bin?token=secret2")])
    dest = tmp_path / "dl"
    eng = EngineProc(str(tmp_path / "state"))
    try:
        t0 = time.time()
        assert eng.send("add", source=linked, path=str(dest))["ok"]
        t = eng.wait_torrent(tid, lambda t: t["down"] > 0 and t["done"] > 0, 30)
        assert "trouble" not in t
        web = [p for p in eng.send("peers", id=tid)["peers"] if p["from"] == ["web"]]
        assert len(web) == 1 and web[0]["ip"] == "127.0.0.1" and web[0]["client"].startswith("Web link"), web
        eng.wait("finished", 90)
        took = time.time() - t0
        assert filecmp.cmp(dest / "Big Pack.bin", src / "Big Pack.bin", shallow=False)
        assert site.crawled > 0, "the site never crawled: the test proves nothing"
        assert took < 90, took
        done = eng.wait_torrent(tid, lambda t: t["complete"], 10)
        assert done["down"] == 0 or done["state"] == "seeding"
        log = "".join(eng.stderr)
        assert "web link boost on 127.0.0.1" in log, log
        assert "secret" not in log and "/files/" not in log, log
    finally:
        assert eng.quit() == 0
        site.close()


def test_web_link_boost_folder_link_and_skipped_file(tmp_path, folder_torrent):
    """A folder torrent from a folder web link (url ending in /): pieces that span two files come
    out right, and a skipped file isn't fetched in full."""
    from swarm import WebSeedSite, relink
    s = folder_torrent
    site = WebSeedSite(s["src"], crawl=3)
    linked = str(tmp_path / "linked.torrent")
    relink(s["tfile"], linked, "http://127.0.0.1:1/announce", [site.url("/files/")])
    dest = tmp_path / "dl"
    eng = EngineProc(str(tmp_path / "state"))
    try:
        pv = eng.send("preview", source=linked)
        prios = [0] * len(pv["files"])
        for f in pv["files"]:
            prios[f["i"]] = 0 if f["path"].endswith("ep2.mkv") else 4
        assert eng.send("add", source=linked, path=str(dest), priorities=prios, boost=False)["ok"]
        eng.wait("finished", 60)
        assert filecmp.cmp(dest / "Show/ep1.mkv", os.path.join(s["src"], "Show/ep1.mkv"), shallow=False)
        assert filecmp.cmp(dest / "Show/notes.txt", os.path.join(s["src"], "Show/notes.txt"), shallow=False)
        ep2 = dest / "Show/ep2.mkv"
        assert not ep2.exists() or not filecmp.cmp(ep2, os.path.join(s["src"], "Show/ep2.mkv"), shallow=False)
        assert "web link boost on 127.0.0.1" in "".join(eng.stderr)
    finally:
        assert eng.quit() == 0
        site.close()


def test_web_link_boost_waits_while_a_limit_is_on(tmp_path):
    """With a download limit libtorrent keeps it (its own connections only); without one, the
    boost starts. A paused download stops it."""
    from swarm import WebSeedSite, relink
    src = tmp_path / "src"
    make_files(str(src), {"lim.bin": 24 * MB})
    base = str(tmp_path / "base.torrent")
    tid = make_torrent(str(src / "lim.bin"), base, piece=1 * MB)
    # libtorrent alone crawls here, and its session limit skips 127.0.0.1: only the boost is read
    site = WebSeedSite(str(src), crawl=3)
    linked = str(tmp_path / "linked.torrent")
    relink(base, linked, "http://127.0.0.1:1/announce", [site.url("/files/lim.bin")])
    eng = EngineProc(str(tmp_path / "state"))
    try:
        eng.send("apply", settings={"down": 100 * 1024})
        assert eng.send("add", source=linked, path=str(tmp_path / "dl"), boost=False, paused=True)["ok"]
        eng.send("limits", ids=[tid], down=50 * 1024)
        eng.send("resume", ids=[tid])
        time.sleep(3)
        eng.send("apply", settings={"down": 0})  # its own limit still holds it
        time.sleep(3)
        assert "web link boost" not in "".join(eng.stderr)
        assert not [p for p in eng.send("peers", id=tid)["peers"] if p["from"] == ["web"]]
        eng.send("limits", ids=[tid], down=0)
        eng.wait_torrent(tid, lambda t: t["down"] > 0, 15)
        assert "web link boost on 127.0.0.1" in "".join(eng.stderr)
        eng.send("pause", ids=[tid])
        eng.wait_torrent(tid, lambda t: t["state"] == "paused", 10)
        time.sleep(1.5)
        assert not [p for p in eng.send("peers", id=tid)["peers"] if p["from"] == ["web"]]
        eng.send("resume", ids=[tid])
        eng.wait("finished", 60)
        assert filecmp.cmp(tmp_path / "dl" / "lim.bin", src / "lim.bin", shallow=False)
    finally:
        assert eng.quit() == 0
        site.close()
