"""Real-world speed check: the same torrent, downloaded for a fixed time with plain libtorrent
settings and with ours, in turns, starting from nothing each time.

    .venv\\Scripts\\python.exe bench.py <magnet or .torrent> --work <empty folder> [--seconds 120] [--rounds 2]

It prints the speed every second and a summary at the end. The downloaded data is deleted after
each run. A busy line or a swarm that changes between runs moves the numbers, so it alternates
the order and runs each setup more than once.
"""

from __future__ import annotations

import argparse
import os
import random
import shutil
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "tests"))
from swarm import EngineProc  # noqa: E402

MB = 1024 * 1024


def one_run(source: str, work: str, profile: str, seconds: int) -> dict:
    state = os.path.join(work, f"state-{profile}")
    dl = os.path.join(work, f"dl-{profile}")
    for d in (state, dl):
        shutil.rmtree(d, ignore_errors=True)
    port = random.randint(49160, 64160)
    eng = EngineProc(state, "--profile", profile, "--port", str(port), local=False)
    try:
        r = eng.send("add", source=source, path=dl, boost=(profile == "tuned"))
        if not r.get("ok"):
            raise RuntimeError(r.get("error"))
        tid = r["id"]
        t0 = time.time()
        meta_at = first_mb_at = None
        samples: list[float] = []
        peers_max = 0
        last = None
        while time.time() - t0 < seconds:
            time.sleep(1)
            t = eng.torrent(tid)
            if not t:
                continue
            last = t
            el = time.time() - t0
            if meta_at is None and t.get("hasMeta"):
                meta_at = el
            if first_mb_at is None and t["done"] >= MB:
                first_mb_at = el
            samples.append(t["down"])
            peers_max = max(peers_max, t["seeds"] + t["peers"])
            print(f"  {profile:7s} {el:6.1f}s  {t['down'] / MB:7.2f} MB/s  {t['done'] / MB:9.1f} MB  "
                  f"seeds {t['seeds']:3d} peers {t['peers']:3d}", flush=True)
        done = (last or {}).get("done", 0)
        return {
            "profile": profile,
            "avg": done / seconds,
            "peak": max(samples or [0]),
            "meta": meta_at,
            "first_mb": first_mb_at,
            "peers_max": peers_max,
            "done": done,
        }
    finally:
        eng.quit()
        shutil.rmtree(dl, ignore_errors=True)
        shutil.rmtree(state, ignore_errors=True)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("source")
    ap.add_argument("--work", required=True)
    ap.add_argument("--seconds", type=int, default=120)
    ap.add_argument("--rounds", type=int, default=2)
    a = ap.parse_args()
    os.makedirs(a.work, exist_ok=True)
    results = []
    for rnd in range(a.rounds):
        order = ["default", "tuned"] if rnd % 2 == 0 else ["tuned", "default"]
        for profile in order:
            print(f"round {rnd + 1}: {profile}", flush=True)
            results.append(one_run(a.source, a.work, profile, a.seconds))
    print("\nsummary (average over the whole run, from the moment it was added)")
    for profile in ("default", "tuned"):
        rs = [r for r in results if r["profile"] == profile]
        avg = sum(r["avg"] for r in rs) / len(rs)
        peak = max(r["peak"] for r in rs)
        fm = [r["first_mb"] for r in rs if r["first_mb"] is not None]
        pm = max(r["peers_max"] for r in rs)
        print(f"  {profile:7s} avg {avg / MB:6.2f} MB/s  peak {peak / MB:6.2f} MB/s  "
              f"first MB after {sum(fm) / len(fm) if fm else float('nan'):5.1f}s  most peers {pm}")


if __name__ == "__main__":
    main()
