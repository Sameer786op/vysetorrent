"""Which disk back-end is fastest on this PC? Downloads one big file from a seeder on 127.0.0.1
with each back-end (the network is no limit there, so the disk path is what's measured).

    python bench_disk.py <scratch folder> [size_mb=1536] [rounds=2]
"""

from __future__ import annotations

import os
import shutil
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "tests"))
from swarm import EngineProc, Seeder, make_files, make_torrent  # noqa: E402


def main() -> int:
    root = sys.argv[1]
    size_mb = int(sys.argv[2]) if len(sys.argv) > 2 else 1536
    rounds = int(sys.argv[3]) if len(sys.argv) > 3 else 2
    os.makedirs(root, exist_ok=True)
    src = os.path.join(root, "src")
    tfile = os.path.join(root, "big.torrent")
    if not os.path.exists(os.path.join(src, "big.bin")) or os.path.getsize(os.path.join(src, "big.bin")) != size_mb << 20:
        make_files(src, {"big.bin": size_mb << 20})
    tid = make_torrent(os.path.join(src, "big.bin"), tfile, piece=4 << 20)
    seeder = Seeder(tfile, src)
    results: dict[str, list[float]] = {}
    try:
        for r in range(rounds):
            for disk in ("mmap", "posix", "pread"):
                dest = os.path.join(root, f"dl-{disk}")
                state = os.path.join(root, f"state-{disk}")
                shutil.rmtree(dest, ignore_errors=True)
                shutil.rmtree(state, ignore_errors=True)
                eng = EngineProc(state, "--disk", disk)
                try:
                    t0 = time.time()
                    assert eng.send("add", source=tfile, path=dest, boost=False)["ok"]
                    eng.send("add_peer", id=tid, peers=[["127.0.0.1", seeder.port]])
                    eng.wait("finished", 600)
                    dt = time.time() - t0
                finally:
                    eng.quit(60)
                mbps = size_mb / dt
                results.setdefault(disk, []).append(mbps)
                print(f"round {r + 1} {disk:6s} {dt:6.1f} s  {mbps:7.1f} MB/s", flush=True)
                shutil.rmtree(dest, ignore_errors=True)
                shutil.rmtree(state, ignore_errors=True)
    finally:
        seeder.close()
    print("best of each:", {k: round(max(v), 1) for k, v in results.items()})
    return 0


if __name__ == "__main__":
    sys.exit(main())
