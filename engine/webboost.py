"""Web link boost: several HTTP range requests at once for a download's web links (url-list),
handed to libtorrent piece by piece with add_piece.

libtorrent keeps one connection per web link. Some sites serve their files through a proxy where
one request crawls at a few KB/s while the next runs at MB/s, and the one connection that crawls
holds the whole download. Here a few workers each fetch a run of missing pieces; a request that
crawls is dropped and asked again from where it got to, so slow requests are replaced and fast
ones kept. libtorrent checks every piece against the torrent's hashes, as it does for any peer.

Threads only do HTTP. Everything that touches libtorrent runs on the engine's own loop
(tick and drain), so the handles are only used from one thread.
"""

from __future__ import annotations

import collections
import http.client
import ipaddress
import queue
import random
import ssl
import threading
import time
from urllib.parse import quote, urljoin, urlsplit

import libtorrent as lt

KB = 1024
MB = 1024 * 1024

WORKERS = 8  # requests at once for one download
JOB_BYTES = 8 * MB  # a run of whole pieces per job (a big piece is one job on its own)
MEM_CAP = 256 * MB  # workers x job size stays under this
GRACE = 4.0  # seconds a request runs before its speed is judged
FLOOR = 48 * KB  # a request under this after GRACE crawls
CEILING = 512 * KB  # the crawl line never asks more than this
START_GOOD = 640 * KB  # what a healthy request does, before any has finished
STALL = 10.0  # seconds without a byte: the request is dead
REFILL = 1.0  # seconds between looks at which pieces are missing
RECENT = 30.0  # a piece handed to libtorrent isn't fetched again for this long (it's being checked)
WRONG_DATA = 3  # pieces that fail their hash before a web link is given up
REPORT_EVERY = 300.0  # seconds between speed lines in the log


def host_of(url: str) -> str:
    try:
        return urlsplit(url).hostname or "?"
    except ValueError:
        return "?"


class Dead(Exception):
    """The site said no for good (401/403/404/410/416, no ranges): this web link is given up."""


class Job:
    """Pieces first..first+n-1 and the byte ranges that make them up, in order."""

    __slots__ = ("base", "pieces", "sizes", "segs")

    def __init__(self, base: str, pieces: list[int], sizes: list[int], segs: list[tuple[str | None, int, int]]):
        self.base = base  # the web link it comes from
        self.pieces = pieces
        self.sizes = sizes
        self.segs = segs  # (url or None for padding, start, length)


class TorrentBoost:
    def __init__(self, tid: str, ti, urls: list[str], user_agent: str, allow_local: bool):
        self.tid = tid
        self.ti = ti
        self.fs = ti.files()
        self.urls = list(urls)
        self.user_agent = user_agent
        self.allow_local = allow_local
        plen = ti.piece_length()
        self.per_job = max(1, JOB_BYTES // plen)
        self.workers = max(1, min(WORKERS, MEM_CAP // (self.per_job * plen)))
        self.lock = threading.Lock()
        self.jobs: collections.deque[Job] = collections.deque()
        self.claimed: set[int] = set()
        self.handed: set[int] = set()  # fetched, waiting in done for the engine loop
        self.done: queue.Queue = queue.Queue()
        self.stop_ev = threading.Event()
        self.received = 0
        self.in_flight = 0
        self.replaced = 0  # slow requests dropped and asked again
        self.good = float(START_GOOD)
        self.dead: dict[str, str] = {}  # url -> what it answered
        self.worked: set[str] = set()  # urls that sent data
        self.last_byte = 0.0
        self.started = time.time()
        self.single = self.fs.num_files() == 1
        self.threads = [threading.Thread(target=self._work, name=f"web-{tid[:6]}-{i}", daemon=True)
                        for i in range(self.workers)]
        for t in self.threads:
            t.start()

    # ---- main thread

    def live_urls(self) -> list[str]:
        with self.lock:
            return [u for u in self.urls if u not in self.dead]

    def wants(self) -> int:
        with self.lock:
            return max(0, self.workers * 2 - len(self.jobs))

    def refill(self, missing: list[int], room: int) -> None:
        """Queue jobs from these missing pieces (in order), runs of neighbours together."""
        new: list[Job] = []
        run: list[int] = []
        for p in missing:
            if len(new) >= room:
                break
            if run and (p != run[-1] + 1 or len(run) >= self.per_job):
                job = self._job(run)
                if job:
                    new.append(job)
                run = []
            run.append(p)
        if run and len(new) < room:
            job = self._job(run)
            if job:
                new.append(job)
        with self.lock:
            for j in new:
                self.claimed.update(j.pieces)
                self.jobs.append(j)

    def _job(self, pieces: list[int]) -> Job | None:
        segs: list[tuple[str | None, int, int]] = []
        sizes = []
        live = self.live_urls()
        if not live:
            return None
        base = random.choice(live)
        for p in pieces:
            size = self.ti.piece_size(p)
            sizes.append(size)
            for sl in self.ti.map_block(p, 0, size):
                fi = sl.file_index
                if self.fs.file_flags(fi) & lt.file_storage.flag_pad_file:
                    url = None
                else:
                    url = self.file_url(base, fi)
                    if url is None:
                        return None
                if segs and segs[-1][0] == url and (url is None or segs[-1][1] + segs[-1][2] == sl.offset):
                    u, s, n = segs[-1]
                    segs[-1] = (u, s, n + sl.size)
                else:
                    segs.append((url, sl.offset, sl.size))
        return Job(base, pieces, sizes, segs)

    def file_url(self, base: str, fi: int) -> str | None:
        """Where a file of the torrent is on this web link, as libtorrent builds it."""
        path = quote(self.fs.file_path(fi).replace("\\", "/"), safe="/")
        if self.single:
            return base + path if base.endswith("/") else base
        if "?" in base:
            return None
        return (base if base.endswith("/") else base + "/") + path

    def stop(self) -> None:
        self.stop_ev.set()
        with self.lock:
            self.jobs.clear()

    # ---- workers

    def threshold(self) -> float:
        return max(FLOOR, min(CEILING, 0.2 * self.good))

    def _work(self) -> None:
        conns: dict[tuple[str, str], http.client.HTTPConnection] = {}
        try:
            while not self.stop_ev.is_set():
                with self.lock:
                    job = self.jobs.popleft() if self.jobs else None
                if job is None:
                    self.stop_ev.wait(0.2)
                    continue
                try:
                    self._fetch(job, conns)
                except Dead:
                    pass
                except Exception:  # one bad job must never end the worker
                    time.sleep(1.0)
                finally:
                    with self.lock:
                        self.claimed.difference_update(job.pieces)
        finally:
            for c in conns.values():
                try:
                    c.close()
                except Exception:
                    pass

    def _fetch(self, job: Job, conns) -> None:
        buf = bytearray()
        k = 0  # next piece of the job to hand over

        def take(chunk: bytes) -> None:
            nonlocal k
            buf.extend(chunk)
            while k < len(job.pieces) and len(buf) >= job.sizes[k]:
                p = job.pieces[k]
                with self.lock:
                    self.handed.add(p)
                self.done.put((p, bytes(buf[:job.sizes[k]])))
                del buf[:job.sizes[k]]
                k += 1

        for url, start, length in job.segs:
            if self.stop_ev.is_set():
                return
            if url is None:
                take(bytes(length))  # padding: zeros, never fetched
            else:
                self._read(job.base, url, start, length, take, conns)

    def _conn(self, url: str, conns):
        parts = urlsplit(url)
        key = (parts.scheme, parts.netloc)
        c = conns.get(key)
        if c is None:
            if parts.scheme == "https":
                c = http.client.HTTPSConnection(parts.hostname, parts.port or 443, timeout=STALL,
                                                context=ssl.create_default_context())
            else:
                c = http.client.HTTPConnection(parts.hostname, parts.port or 80, timeout=STALL)
            conns[key] = c
        return key, c

    def _drop(self, key, conns) -> None:
        c = conns.pop(key, None)
        if c is not None:
            try:
                c.close()
            except Exception:
                pass

    def _mark_dead(self, base: str, reason: str) -> None:
        with self.lock:
            self.dead.setdefault(base, reason)
        raise Dead(reason)

    def _read(self, base: str, url: str, start: int, length: int, sink, conns) -> None:
        """Bytes start..start+length-1 of url into sink, asking again when a request crawls or
        breaks, from where it got to."""
        got = 0
        fails = 0
        target = url
        hops = 0
        while got < length:
            if self.stop_ev.is_set():
                return
            key, c = self._conn(target, conns)
            parts = urlsplit(target)
            path = parts.path or "/"
            if parts.query:
                path += "?" + parts.query
            first = start + got
            t0 = time.time()
            got_req = 0
            with self.lock:
                self.in_flight += 1
            try:
                c.request("GET", path, headers={
                    "Range": f"bytes={first}-{start + length - 1}",
                    "User-Agent": self.user_agent,
                    "Accept-Encoding": "identity",
                })
                if not self.allow_local and c.sock is not None:
                    ip = ipaddress.ip_address(c.sock.getpeername()[0])
                    if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_unspecified:
                        self._drop(key, conns)
                        self._mark_dead(base, "points into your local network")
                r = c.getresponse()
                if r.status in (301, 302, 303, 307, 308):
                    loc = r.getheader("Location")
                    r.read()
                    self._drop(key, conns)
                    hops += 1
                    if not loc or hops > 5:
                        self._mark_dead(base, f"{r.status} {r.reason} (too many redirects)")
                    target = urljoin(target, loc)
                    continue
                if r.status in (401, 403, 404, 410, 416):
                    r.read(2048)
                    self._drop(key, conns)
                    self._mark_dead(base, f"{r.status} {r.reason}")
                if r.status in (429, 500, 502, 503, 504) or r.status >= 400:
                    r.read(2048)
                    self._drop(key, conns)
                    fails += 1
                    if fails > 20:
                        return
                    after = r.getheader("Retry-After") or ""
                    wait = float(after) if after.isdigit() else min(30.0, 1.5 ** fails)
                    self.stop_ev.wait(min(60.0, wait))
                    continue
                if r.status == 206:
                    cr = r.getheader("Content-Range") or ""
                    if not cr.startswith(f"bytes {first}-"):
                        self._drop(key, conns)
                        self._mark_dead(base, "answers other bytes than it was asked for")
                elif r.status == 200:
                    if first != 0:
                        self._drop(key, conns)
                        self._mark_dead(base, "can't send part of the file")
                else:
                    self._drop(key, conns)
                    self._mark_dead(base, f"{r.status} {r.reason}")
                want = length - got
                slow = False
                while got_req < want:
                    chunk = r.read1(min(256 * KB, want - got_req))
                    if not chunk:
                        break
                    got_req += len(chunk)
                    now = time.time()
                    with self.lock:
                        self.received += len(chunk)
                        self.last_byte = now
                    sink(chunk)
                    if self.stop_ev.is_set():
                        break
                    el = now - t0
                    if el > GRACE and got_req / el < self.threshold() and got_req < want:
                        slow = True
                        break
                got += got_req
                el = max(0.05, time.time() - t0)
                if got_req:
                    with self.lock:
                        self.worked.add(base)
                if slow or got_req < want or self.stop_ev.is_set():
                    # an unfinished response can't share its connection: a new one asks again
                    self._drop(key, conns)
                    if slow:
                        with self.lock:
                            self.replaced += 1
                        self.stop_ev.wait(random.uniform(0.1, 0.4))
                    elif not got_req:
                        fails += 1
                        if fails > 20:
                            return
                        self.stop_ev.wait(min(30.0, 1.5 ** fails))
                    continue
                if not r.isclosed():
                    self._drop(key, conns)  # more body than was asked for (a 200): not reusable
                if el >= 0.5 and got_req >= 256 * KB:
                    with self.lock:
                        self.good = 0.7 * self.good + 0.3 * (got_req / el)
                fails = 0
            except Dead:
                raise
            except (OSError, http.client.HTTPException, ValueError):
                # a stall (no byte for STALL seconds), a reset, a broken response: ask again
                got += got_req
                self._drop(key, conns)
                fails += 1
                if fails > 20:
                    return
                self.stop_ev.wait(min(30.0, 0.5 * 1.5 ** fails))
            finally:
                with self.lock:
                    self.in_flight -= 1


class WebBoost:
    """The boosts of every download, started and stopped by the engine loop."""

    def __init__(self, log, user_agent: str, allow_local: bool):
        self.log = log
        self.user_agent = user_agent
        self.allow_local = allow_local
        self.boosts: dict[str, TorrentBoost] = {}
        self.rates: dict[str, float] = {}
        self.marks: dict[str, tuple[int, float]] = {}
        self.next_refill: dict[str, float] = {}
        self.recent: dict[str, dict[int, float]] = {}
        self.wrong: dict[str, int] = {}
        self.given_up: dict[str, dict[str, str]] = {}  # tid -> url -> why (until the links change)
        self.reported: dict[str, float] = {}

    # ---- what the engine shows

    def rate(self, tid: str) -> float:
        return self.rates.get(tid, 0.0)

    def total_rate(self) -> float:
        return sum(self.rates.values())

    def helping(self, tid: str) -> bool:
        """Running and either just started or still getting data."""
        b = self.boosts.get(tid)
        if b is None:
            return False
        now = time.time()
        return now - b.started < 30 or now - b.last_byte < 30

    def connections(self, tid: str) -> int:
        b = self.boosts.get(tid)
        return b.in_flight if b else 0

    def peers(self, tid: str) -> list[dict]:
        b = self.boosts.get(tid)
        if b is None:
            return []
        out = []
        for u in b.live_urls():
            p = urlsplit(u)
            out.append({
                "ip": host_of(u), "port": p.port or (443 if p.scheme == "https" else 80),
                "client": f"Web link · {b.in_flight} connection{'s' if b.in_flight != 1 else ''}",
                "down": int(self.rate(tid)), "up": 0, "progress": 1.0,
                "encrypted": p.scheme == "https", "utp": False, "incoming": False, "seed": True,
                "from": ["web"],
            })
        return out

    # ---- engine loop

    def eligible_urls(self, h, st, ti) -> list[str]:
        try:
            urls = [u for u in h.url_seeds() if u.startswith(("http://", "https://"))]
        except Exception:
            return []
        if not urls or ti is None:
            return []
        tid = str(h.info_hashes().get_best())
        gone = self.given_up.get(tid, {})
        if gone and set(gone) - set(urls):
            # the links changed (a fresh .torrent): what was given up is forgotten
            gone = {u: r for u, r in gone.items() if u in urls}
            self.given_up[tid] = gone
        return [u for u in urls if u not in gone]

    def tick(self, eng) -> None:
        now = time.time()
        S = lt.torrent_status.states
        seen = set()
        for tid, h in list(eng.handles.items()):
            st = eng.status.get(tid)
            if st is None or not h.is_valid():
                continue
            seen.add(tid)
            ok = (st.state == S.downloading and st.has_metadata
                  and not (st.flags & lt.torrent_flags.paused)
                  and tid not in eng.pending
                  and st.total_wanted_done < st.total_wanted
                  and not eng.ses.is_paused()
                  and int(eng.limits.get("down", 0)) == 0)
            try:
                # a speed limit is libtorrent's to keep: with one, its own connections do the work
                ok = ok and st.errc.value() == 0 and h.download_limit() <= 0
            except Exception:
                ok = False
            urls = self.eligible_urls(h, st, h.torrent_file()) if ok else []
            b = self.boosts.get(tid)
            if b is not None and (not urls or sorted(b.urls) != sorted(urls)):
                self.stop(tid)
                b = None
            if b is None and urls:
                ti = h.torrent_file()
                b = TorrentBoost(tid, ti, urls, self.user_agent, self.allow_local)
                self.boosts[tid] = b
                self.marks[tid] = (0, now)
                self.reported[tid] = now
                self.log(f"{tid[:8]}: web link boost on {', '.join(sorted({host_of(u) for u in urls}))}: "
                         f"{b.workers} requests at once")
            if b is None:
                continue
            self._account(tid, b, now)
            self._take_dead(eng, tid, b)
            if tid not in self.boosts:
                continue
            for u in list(b.worked):
                eng.web_fail.get(tid, {}).pop(u, None)
            if now >= self.next_refill.get(tid, 0.0) and b.wants():
                self.next_refill[tid] = now + REFILL
                self._refill(tid, h, b, now)
            if now - self.reported.get(tid, now) >= REPORT_EVERY:
                self.reported[tid] = now
                self.log(f"{tid[:8]}: web link boost: {self.rate(tid) / MB:.1f} MB/s, "
                         f"{b.in_flight} requests, {b.replaced} slow ones asked again")
        for tid in list(self.boosts):
            if tid not in seen:
                self.stop(tid)

    def _account(self, tid: str, b: TorrentBoost, now: float) -> None:
        last, at = self.marks.get(tid, (0, now))
        dt = now - at
        if dt < 0.4:
            return
        with b.lock:
            got = b.received
        inst = (got - last) / dt
        self.rates[tid] = 0.6 * self.rates.get(tid, 0.0) + 0.4 * inst if self.rates.get(tid) else inst
        if self.rates[tid] < 1:
            self.rates[tid] = 0.0
        self.marks[tid] = (got, now)

    def _take_dead(self, eng, tid: str, b: TorrentBoost) -> None:
        with b.lock:
            dead = dict(b.dead)
        if not dead:
            return
        gone = self.given_up.setdefault(tid, {})
        for u, why in dead.items():
            if u not in gone:
                gone[u] = why
                self.log(f"{tid[:8]}: web link on {host_of(u)} failed: {why}")
                eng.web_fail.setdefault(tid, {})[u] = why
        if not b.live_urls():
            self.stop(tid)

    def _refill(self, tid: str, h, b: TorrentBoost, now: float) -> None:
        st = h.status(lt.torrent_handle.query_pieces)
        have = st.pieces
        prios = h.get_piece_priorities()
        busy = {int(d["piece_index"]) for d in h.get_download_queue()}
        recent = self.recent.setdefault(tid, {})
        for p, at in list(recent.items()):
            if now - at > RECENT or (p < len(have) and have[p]):
                del recent[p]
        with b.lock:
            claimed = b.claimed | b.handed
        free, late = [], []
        for i in range(len(have)):
            if have[i] or prios[i] == 0 or i in claimed or i in recent:
                continue
            (late if i in busy else free).append(i)
        # pieces libtorrent's own peers are on come last: near the end they're all that's left
        b.refill(free + late, b.wants())

    def drain(self, eng) -> None:
        """Hand fetched pieces to libtorrent, which checks and writes them."""
        now = time.time()
        for tid, b in list(self.boosts.items()):
            h = eng.handles.get(tid)
            while True:
                try:
                    p, data = b.done.get_nowait()
                except queue.Empty:
                    break
                if h is None or not h.is_valid() or b.stop_ev.is_set():
                    continue
                try:
                    if not h.have_piece(p):
                        h.add_piece(p, data, 0)
                        self.recent.setdefault(tid, {})[p] = now
                except Exception as e:
                    self.log(f"{tid[:8]}: web link piece {p}: {e}")
                finally:
                    with b.lock:
                        b.handed.discard(p)

    def hash_failed(self, eng, tid: str, piece: int) -> None:
        """A piece that came from the web link didn't match the torrent: after a few, the link
        is given up (it sends another file, or another version of it)."""
        if piece not in self.recent.get(tid, {}):
            return
        self.recent[tid].pop(piece, None)
        self.wrong[tid] = self.wrong.get(tid, 0) + 1
        b = self.boosts.get(tid)
        if b is not None and self.wrong[tid] >= WRONG_DATA:
            why = "sends data that doesn't match this torrent"
            gone = self.given_up.setdefault(tid, {})
            for u in b.urls:
                if u not in gone:
                    gone[u] = why
                    eng.web_fail.setdefault(tid, {})[u] = why
            self.log(f"{tid[:8]}: web link boost stopped: the link {why}")
            self.stop(tid)

    def stop(self, tid: str) -> None:
        b = self.boosts.pop(tid, None)
        if b is not None:
            b.stop()
        self.rates.pop(tid, None)
        self.marks.pop(tid, None)
        self.next_refill.pop(tid, None)

    def forget(self, tid: str) -> None:
        self.stop(tid)
        self.recent.pop(tid, None)
        self.wrong.pop(tid, None)
        self.given_up.pop(tid, None)
        self.reported.pop(tid, None)

    def stop_all(self) -> None:
        for tid in list(self.boosts):
            self.stop(tid)
