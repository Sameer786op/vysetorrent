"""Vyse Torrent engine.

libtorrent driven over JSON lines: the app writes one command per line on stdin, the engine
answers with one event per line on stdout. Everything heavy (network, disk, hashing) runs on
libtorrent's own C++ threads; this loop only hands commands over and collects alerts.

Commands carry an optional "req" id; every command gets a {"type":"reply","req":...} answer.
Torrents are kept as fast-resume files in <state>/resume, so a restarted engine (or app) brings
every torrent back exactly where it was.
"""

from __future__ import annotations

import argparse
import json
import os
import queue
import sys
import threading
import time
import traceback
import warnings
from urllib.parse import urlsplit

import libtorrent as lt

# python -I leaves the script's own folder off the path; the packed engine has its modules built in
if not getattr(sys, "frozen", False):
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from webboost import WebBoost  # noqa: E402

# session.status() is the cheapest way to read session-wide rates; it is only marked deprecated
warnings.filterwarnings("ignore", category=DeprecationWarning)

VERSION = "0.4.4"

# peer_info::utp_socket (bit 17); the Python bindings leave this flag out
UTP_SOCKET = int(getattr(lt.peer_info, "utp_socket", 1 << 17))

TICK = 0.5  # seconds between status batches
TROUBLE_EVERY = 3.0  # seconds between looks at the trackers of a download that gets nothing
RESUME_EVERY = 60.0  # seconds between resume-data saves of changed torrents

DHT_ROUTERS = ",".join([
    "dht.libtorrent.org:25401",
    "router.bittorrent.com:6881",
    "router.utorrent.com:6881",
    "dht.transmissionbt.com:6881",
    "dht.aelitis.com:6881",
])

PRIO_SKIP, PRIO_LOW, PRIO_NORMAL, PRIO_HIGH = 0, 1, 4, 7

_out_lock = threading.Lock()


def emit(kind: str, **data) -> None:
    data["type"] = kind
    line = json.dumps(data, separators=(",", ":"), ensure_ascii=True)
    with _out_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def log(msg: str) -> None:
    sys.stderr.write(f"[engine {time.strftime('%H:%M:%S')}] {msg}\n")
    sys.stderr.flush()


def write_atomic(path: str, data: bytes) -> None:
    tmp = path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def secs(v) -> int:
    """libtorrent hands durations out as timedelta (or plain numbers in older builds)."""
    if hasattr(v, "total_seconds"):
        return int(v.total_seconds())
    try:
        return int(v)
    except (TypeError, ValueError):
        return 0


def host_of(url: str) -> str:
    """The site of a tracker or web link: never its path or query, which can hold a passkey."""
    try:
        return urlsplit(url).hostname or "?"
    except ValueError:
        return "?"


def tracker_state(t: dict) -> dict:
    """How a tracker answered: working, trying (no answer yet), refused (it said no, with its own
    reason, or an HTTP error) or unreachable. A tracker has one entry per network adapter; one
    that works wins, and a refusal says more than an adapter that couldn't reach it."""
    tried = []
    for ep in t.get("endpoints", []):
        for ih in ep.get("info_hashes", []):
            if not isinstance(ih, dict):
                continue
            err = ih.get("last_error")
            err = err if isinstance(err, dict) else {}
            if ih.get("fails", 0) or ih.get("start_sent") or ih.get("updating") or err.get("value", 0):
                tried.append((ih, err))
    out = {"host": host_of(t["url"]), "state": "trying", "reason": ""}
    if not tried or all(ih.get("fails", 0) == 0 and not ih.get("start_sent") for ih, _ in tried):
        return out
    if any(ih.get("fails", 0) == 0 and ih.get("start_sent") for ih, _ in tried):
        out["state"] = "working"
        return out
    for ih, err in tried:
        if not ih.get("fails", 0):
            continue
        msg = str(ih.get("message") or "")
        if err.get("category") == "http" and err.get("value", 0):
            out.update(state="refused", reason=msg, http=int(err["value"]))
            return out
        if msg:
            out.update(state="refused", reason=msg)
            return out
    out["state"] = "unreachable"
    return out


def hid(ih) -> str:
    """Stable id of a torrent: the best info-hash as 40 hex characters."""
    return str(ih.get_best())


# --------------------------------------------------------------------------- settings

def base_settings(port: int, local_only: bool) -> dict:
    iface = "127.0.0.1" if local_only else "0.0.0.0"
    ifaces = f"{iface}:{port}" if local_only else f"0.0.0.0:{port},[::]:{port}"
    cat = lt.alert.category_t
    mask = (cat.error_notification | cat.status_notification | cat.storage_notification
            | cat.port_mapping_notification | cat.performance_warning)
    s = {
        "user_agent": f"VyseTorrent/{VERSION}",
        "peer_fingerprint": lt.generate_fingerprint("VT", *[int(x) for x in VERSION.split(".")], 0),
        "listen_interfaces": ifaces,
        "alert_mask": int(mask),
        "alert_queue_size": 4000,
        "enable_dht": not local_only,
        "enable_lsd": not local_only,
        "enable_upnp": not local_only,
        "enable_natpmp": not local_only,
        "dht_bootstrap_nodes": DHT_ROUTERS,
    }
    if local_only:
        # tests run whole swarms on 127.0.0.1, trackers and web links too
        s["allow_multiple_connections_per_ip"] = True
        s["ssrf_mitigation"] = False
    return s


def tuned_settings() -> dict:
    """Our defaults: find more peers, connect to them sooner, keep the pipes full."""
    cores = os.cpu_count() or 4
    return {
        # more peers, found and tried faster
        "connections_limit": 800,
        "connection_speed": 100,
        "torrent_connect_boost": 60,
        "peer_connect_timeout": 7,
        "max_peerlist_size": 4000,
        "announce_to_all_tiers": True,
        "announce_to_all_trackers": True,
        # keep every connection busy. With request_queue_time 3 s, the queue caps one peer at
        # about queue x 16 KiB / 3 s: 1500 stopped fast peers near 8 MB/s ("max outstanding piece
        # requests reached" in real use); 4000 lets one go to about 21 MB/s
        "max_out_request_queue": 4000,
        "max_allowed_in_request_queue": 2000,
        "request_queue_time": 3,
        "piece_extent_affinity": True,
        "send_buffer_watermark": 1024 * 1024,
        "send_buffer_watermark_factor": 50,
        # upload slots by real speed, seeds feed the fastest peers
        "choking_algorithm": 2,  # rate_based_choker
        "seed_choking_algorithm": 1,  # fastest_upload
        # disk and hashing sized to this PC
        "aio_threads": max(4, min(16, cores)),
        "hashing_threads": max(2, min(8, cores // 2)),
        "max_queued_disk_bytes": 128 * 1024 * 1024,
        # encryption on (helps where an ISP slows plain BitTorrent), plain still allowed
        "in_enc_policy": 1,
        "out_enc_policy": 1,
        "allowed_enc_level": 3,
        # a queue: this many downloads at once, the rest wait their turn
        "active_downloads": 5,
        "active_seeds": -1,
        "active_limit": -1,
        "dont_count_slow_torrents": True,
    }


def default_settings() -> dict:
    """Plain libtorrent defaults (the benchmark's baseline)."""
    d = lt.default_settings()
    keep = ["connections_limit", "connection_speed", "torrent_connect_boost", "peer_connect_timeout",
            "max_peerlist_size", "announce_to_all_tiers", "announce_to_all_trackers",
            "max_out_request_queue", "max_allowed_in_request_queue", "request_queue_time",
            "piece_extent_affinity", "send_buffer_watermark", "send_buffer_watermark_factor",
            "choking_algorithm", "seed_choking_algorithm", "aio_threads", "hashing_threads",
            "max_queued_disk_bytes", "in_enc_policy", "out_enc_policy", "allowed_enc_level",
            "active_downloads", "active_seeds", "active_limit", "dont_count_slow_torrents"]
    return {k: d[k] for k in keep}


# --------------------------------------------------------------------------- engine

class Engine:
    def __init__(self, state_dir: str, port: int, disk: str, local_only: bool, profile: str):
        self.state_dir = state_dir
        self.resume_dir = os.path.join(state_dir, "resume")
        os.makedirs(self.resume_dir, exist_ok=True)
        self.port = port
        self.local_only = local_only
        self.profile = profile
        self.limits = {"down": 0, "up": 0}
        self.boost: list[str] = []
        self.extra = self._load_json("extra.json", {"pending": [], "boosted": {}})
        self.pending: set[str] = set(self.extra.get("pending", []))
        self.boosted: dict[str, list[str]] = dict(self.extra.get("boosted", {}))
        # peers met while a torrent waits for its files to be chosen. libtorrent drops them once
        # it has nothing to fetch, so they are dialled again when the choice is made.
        self.met: dict[str, set] = {}
        # torrents being checked for a refetch, and those checked and due to start afresh
        self.refetching: set[str] = set()
        self.swap_due: set[str] = set()
        self.status: dict[str, lt.torrent_status] = {}
        self.meta: dict[str, dict] = {}
        self.handles: dict[str, lt.torrent_handle] = {}
        self.resume_outstanding = 0
        self.stopping = False
        self.listen: dict = {}
        self.portmaps: dict[str, dict] = {}
        # why a download gets nothing: web links that failed (url -> what they answered), and
        # a look at its trackers every few seconds while it has no one to download from
        self.web_fail: dict[str, dict[str, str]] = {}
        self.trouble: dict[str, tuple[float, dict | None]] = {}
        self.trouble_since: dict[str, float] = {}
        # what each tracker last said, so the log gets it once (tid, host) -> (reason, when)
        self.tracker_said: dict[tuple[str, str], tuple[str, float]] = {}
        # web links fetched with several requests at once (webboost.py)
        self.web = WebBoost(log, f"VyseTorrent/{VERSION}", allow_local=local_only)
        # finished downloads whose last pieces are still on their way to disk: "finished" (which
        # starts unpacking) waits for libtorrent's write buffer to empty
        self.flushing: dict[str, float] = {}

        params = lt.session_params()
        sess_file = os.path.join(state_dir, "session.dat")
        if os.path.exists(sess_file) and not local_only:
            try:
                with open(sess_file, "rb") as f:
                    params = lt.read_session_params(f.read(), lt.save_state_flags_t.save_dht_state)
            except Exception as e:  # a broken file only costs a slower DHT start
                log(f"session state unreadable: {e}")
                params = lt.session_params()
        if disk and disk != "default":
            params.disk_io_constructor = f"{disk}_disk_io_constructor"
        params.settings = self._settings()
        self.ses = lt.session(params)
        self._load_resume()

    # ---- persistence

    def _load_json(self, name: str, fallback):
        try:
            with open(os.path.join(self.state_dir, name), "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return fallback

    def _save_extra(self) -> None:
        data = {"pending": sorted(self.pending), "boosted": self.boosted}
        write_atomic(os.path.join(self.state_dir, "extra.json"), json.dumps(data).encode())

    def _resume_path(self, tid: str) -> str:
        return os.path.join(self.resume_dir, tid + ".fastresume")

    def _load_resume(self) -> None:
        for name in sorted(os.listdir(self.resume_dir)):
            if not name.endswith(".fastresume"):
                continue
            path = os.path.join(self.resume_dir, name)
            try:
                with open(path, "rb") as f:
                    atp = lt.read_resume_data(f.read())
                h = self.ses.add_torrent(atp)
                self._track(h)
            except Exception as e:
                log(f"resume file {name} unusable: {e}")
                try:
                    os.replace(path, path + ".bad")
                except OSError:
                    pass

    def _settings(self) -> dict:
        s = base_settings(self.port, self.local_only)
        s.update(tuned_settings() if self.profile == "tuned" else default_settings())
        s["download_rate_limit"] = int(self.limits["down"])
        s["upload_rate_limit"] = int(self.limits["up"])
        return s

    # ---- torrents

    def _track(self, h: lt.torrent_handle) -> str:
        tid = hid(h.info_hashes())
        self.handles[tid] = h
        ti = h.torrent_file()
        if ti is not None:
            self._remember_meta(tid, ti)
        return tid

    def _remember_meta(self, tid: str, ti) -> None:
        fs = ti.files()
        n = fs.num_files()
        pads = sum(1 for i in range(n) if fs.file_flags(i) & lt.file_storage.flag_pad_file)
        self.meta[tid] = {"name": ti.name(), "total": ti.total_size(), "files": n - pads,
                          "private": bool(ti.priv())}

    def _handle(self, tid: str) -> lt.torrent_handle:
        h = self.handles.get(tid)
        if h is None or not h.is_valid():
            raise KeyError(f"no torrent {tid}")
        return h

    @staticmethod
    def _files_of(ti) -> list[dict]:
        fs = ti.files()
        out = []
        for i in range(fs.num_files()):
            if fs.file_flags(i) & lt.file_storage.flag_pad_file:
                continue
            out.append({"i": i, "path": fs.file_path(i), "size": fs.file_size(i)})
        return out

    def _add_boost(self, atp, tid: str) -> None:
        have = set(atp.trackers)
        extra = [u for u in self.boost if u not in have]
        if not extra:
            return
        top = max(atp.tracker_tiers) + 1 if atp.tracker_tiers else 0
        atp.trackers = list(atp.trackers) + extra
        atp.tracker_tiers = list(atp.tracker_tiers) + [top] * len(extra)
        self.boosted[tid] = extra

    def _unboost(self, tid: str) -> None:
        """A private torrent may only talk to its own tracker: take ours away again."""
        ours = set(self.boosted.pop(tid, []))
        if not ours:
            return
        h = self.handles.get(tid)
        if h is not None and h.is_valid():
            keep = [t for t in h.trackers() if t["url"] not in ours]
            h.replace_trackers(keep)
        self._save_extra()

    def summary(self, tid: str, st) -> dict:
        m = self.meta.get(tid, {})
        flags = st.flags
        paused = bool(flags & lt.torrent_flags.paused)
        auto = bool(flags & lt.torrent_flags.auto_managed)
        S = lt.torrent_status.states
        errmsg = ""
        try:
            if st.errc.value() != 0:
                errmsg = st.errc.message()
        except Exception:
            pass
        complete = st.state in (S.finished, S.seeding) or (st.has_metadata and st.total_wanted > 0
                                                             and st.total_wanted_done >= st.total_wanted)
        if errmsg:
            state = "error"
        elif st.moving_storage:
            state = "moving"
        elif st.state in (S.checking_files, S.checking_resume_data, S.allocating):
            state = "checking"
        elif paused:
            state = ("queued" if auto else "paused") if not complete else ("queued" if auto else "stopped")
        elif tid in self.pending:
            state = "pending"
        elif st.state == S.downloading_metadata:
            state = "metadata"
        elif complete:
            state = "seeding"
        else:
            state = "downloading"
        if state == "queued" and complete:
            state = "seeding"  # a finished torrent waiting for a seed slot
        live = st.num_peers > 0 and not paused
        web = self.web.rate(tid)
        stuck = state in ("downloading", "metadata") and st.num_peers == 0 and not self.web.helping(tid)
        trouble = self._trouble(tid) if stuck else self._no_trouble(tid)
        dead = self._dead_links(tid) if not complete and tid in self.web_fail else None
        return {
            **({"trouble": trouble} if trouble else {}),
            **({"webFailed": dead} if dead else {}),
            "id": tid,
            "name": m.get("name") or st.name or tid,
            "state": state,
            "progress": st.progress,
            "size": st.total_wanted,
            "done": st.total_wanted_done,
            "total": m.get("total", 0),
            "files": m.get("files", 0),
            # a torrent with no connections isn't ticked, so libtorrent keeps its last rates
            "down": (st.download_payload_rate if live else 0) + int(web),
            "up": st.upload_payload_rate if live else 0,
            "seeds": st.num_seeds,
            "peers": max(0, st.num_peers - st.num_seeds),
            "seedsTotal": max(st.num_complete, st.list_seeds),
            "peersTotal": max(st.num_incomplete, st.list_peers - st.list_seeds),
            "uploaded": st.all_time_upload,
            "downloaded": st.all_time_download,
            "added": st.added_time,
            "completed": st.completed_time,
            "path": st.save_path,
            "private": m.get("private", False),
            "error": errmsg,
            "queue": st.queue_position,
            "hasMeta": st.has_metadata,
            "incoming": st.has_incoming,
            "connections": st.num_connections + self.web.connections(tid),
            "availability": round(st.distributed_copies, 3) if st.distributed_copies >= 0 else -1,
            "complete": complete,
            "downLimit": int(getattr(st, "download_limit", -1)),
            "upLimit": int(getattr(st, "upload_limit", -1)),
            "seedTime": secs(getattr(st, "seeding_duration", 0)),
            "activeTime": secs(getattr(st, "active_duration", 0)),
        }

    def _no_trouble(self, tid: str) -> None:
        self.trouble.pop(tid, None)
        self.trouble_since.pop(tid, None)
        return None

    def _trouble(self, tid: str) -> dict | None:
        """For a download with no one to download from: its sources, when every one of them has
        turned it away or can't be reached (none still trying, none working)."""
        now = time.time()
        at, v = self.trouble.get(tid, (0.0, None))
        if now - at < TROUBLE_EVERY:
            return v
        v = None
        h = self.handles.get(tid)
        if h is not None and h.is_valid():
            ours = set(self.boosted.get(tid, []))
            trackers = [tracker_state(t) for t in h.trackers() if t["url"] not in ours]
            seeds = list(h.url_seeds())
            fails = self.web_fail.get(tid, {})
            for u in list(fails):
                if u not in seeds:
                    del fails[u]
            web = [{"host": host_of(u), "state": "failed" if u in fails else "trying", "reason": fails.get(u, "")}
                   for u in seeds]
            stuck = (trackers or web) and all(t["state"] in ("refused", "unreachable") for t in trackers) \
                and all(w["state"] == "failed" for w in web)
            if stuck:
                since = self.trouble_since.setdefault(tid, now)
                v = {"since": int(since), "trackers": trackers, "web": web}
            else:
                self.trouble_since.pop(tid, None)
        self.trouble[tid] = (now, v)
        return v

    def _dead_links(self, tid: str) -> list[dict] | None:
        """The web links of a download that failed (and what they answered), still on it."""
        h = self.handles.get(tid)
        fails = self.web_fail.get(tid, {})
        if h is None or not h.is_valid() or not fails:
            return None
        seeds = set(h.url_seeds())
        out = [{"host": host_of(u), "state": "failed", "reason": r} for u, r in fails.items() if u in seeds]
        return out or None

    # ---- commands

    def _links_of(self, src: str):
        """The trackers and web links a .torrent file or magnet brings, and its id."""
        atp = lt.parse_magnet_uri(src) if src.startswith("magnet:") else lt.load_torrent_file(src)
        tiers = list(atp.tracker_tiers)
        trackers = [(u, tiers[i] if i < len(tiers) else 0) for i, u in enumerate(atp.trackers)]
        return hid(atp.info_hashes), trackers, list(atp.url_seeds), atp

    def _new_links(self, tid: str, trackers, web) -> tuple[list, list]:
        h = self._handle(tid)
        have_t = {t["url"] for t in h.trackers()}
        have_w = set(h.url_seeds())
        return [u for u, _ in trackers if u not in have_t], [u for u in web if u not in have_w]

    def cmd_preview(self, c) -> dict:
        src = c["source"]
        tid, trackers, web, atp = self._links_of(src)
        dup = tid in self.handles and self.handles[tid].is_valid()
        # a download already in the list: how many trackers and web links this file would add
        new = sum(len(x) for x in self._new_links(tid, trackers, web)) if dup else 0
        if src.startswith("magnet:"):
            return {"id": tid, "name": atp.name or "", "magnet": True, "files": None,
                    "duplicate": dup, "newLinks": new}
        ti = atp.ti
        return {"id": tid, "name": ti.name(), "magnet": False, "total": ti.total_size(),
                "files": self._files_of(ti), "private": bool(ti.priv()), "comment": ti.comment(),
                "duplicate": dup, "newLinks": new}

    def cmd_refresh(self, c) -> dict:
        """A fresh .torrent file (or magnet) for a download already in the list: its trackers and
        web links take over, and what's downloaded stays. A private torrent's links are the
        site's to give (an old passkey or an expired link only gets refused), so its old ones
        go; a public torrent keeps them and gains the new ones."""
        tid, trackers, web, _ = self._links_of(c["source"])
        h = self._handle(tid)
        private = bool(self.meta.get(tid, {}).get("private"))
        new_t, new_w = self._new_links(tid, trackers, web)
        if private and trackers:
            h.replace_trackers([{"url": u, "tier": tier} for u, tier in trackers])
        else:
            for u, tier in trackers:
                if u in new_t:
                    h.add_tracker({"url": u, "tier": tier})
        if private and web:
            for u in h.url_seeds():
                if u not in web:
                    h.remove_url_seed(u)
        for u in new_w:
            h.add_url_seed(u)
        self.web_fail.pop(tid, None)
        self._no_trouble(tid)
        if new_t or (private and trackers):
            h.force_reannounce(0, -1, lt.torrent_handle.ignore_min_interval)
        h.save_resume_data(lt.torrent_handle.save_info_dict)
        self.resume_outstanding += 1
        self._refresh([tid])
        log(f"{tid[:8]}: links from a fresh file: {len(new_t)} new tracker(s), {len(new_w)} new web link(s)"
            f"{' (the old ones dropped: private)' if private and (trackers or web) else ''}")
        return {"ok": True, "id": tid, "name": self.meta.get(tid, {}).get("name", ""),
                "trackers": len(new_t), "web": len(new_w)}

    def cmd_add(self, c) -> dict:
        src = c["source"]
        if src.startswith("magnet:"):
            atp = lt.parse_magnet_uri(src)
            private = False  # a magnet is public until its metadata says otherwise
        else:
            atp = lt.load_torrent_file(src)
            private = bool(atp.ti.priv()) if atp.ti is not None else False
        tid = hid(atp.info_hashes)
        if tid in self.handles and self.handles[tid].is_valid():
            return {"ok": False, "duplicate": True, "id": tid, "error": "This torrent is already in your list."}
        atp.save_path = c["path"]
        atp.flags |= lt.torrent_flags.auto_managed
        atp.flags &= ~lt.torrent_flags.paused
        atp.flags &= ~lt.torrent_flags.duplicate_is_error
        if c.get("paused"):
            atp.flags |= lt.torrent_flags.paused
            atp.flags &= ~lt.torrent_flags.auto_managed
        if c.get("pending"):
            # fetch the file list only; nothing is downloaded until the files are chosen
            atp.flags |= lt.torrent_flags.default_dont_download
        prios = c.get("priorities")
        if prios is not None:
            atp.file_priorities = [int(p) for p in prios]
        if c.get("sequential"):
            atp.flags |= lt.torrent_flags.sequential_download
        if not private and c.get("boost", True):
            self._add_boost(atp, tid)
        h = self.ses.add_torrent(atp)
        self._track(h)
        if c.get("pending"):
            self.pending.add(tid)
            self.met[tid] = {(str(ip), int(port)) for ip, port in (atp.peers or [])}
        self._refresh([tid])
        self._save_extra()
        h.save_resume_data(lt.torrent_handle.save_info_dict)
        self.resume_outstanding += 1
        return {"ok": True, "id": tid}

    def cmd_confirm(self, c) -> dict:
        """The files are chosen: start downloading.

        While a torrent waits with nothing wanted, libtorrent calls it finished and hangs up on
        every seed, and won't dial a peer it just dropped for a minute or more. So the torrent is
        added again, fresh, with the choice made and the peers it met: they are dialled at once.
        """
        tid = c["id"]
        old = self._handle(tid)
        ti = old.torrent_file()
        prios = c.get("priorities")
        atp = lt.add_torrent_params()
        if ti is not None:
            atp.ti = ti
            n = ti.files().num_files()
            atp.file_priorities = [int(p) for p in prios] if prios is not None else [PRIO_NORMAL] * n
        else:
            # still waiting for the file list: everything is wanted once it comes
            atp.info_hashes = old.info_hashes()
            atp.name = old.status().name
        atp.save_path = c.get("path") or old.save_path()
        atp.trackers = [t["url"] for t in old.trackers()]
        atp.tracker_tiers = [int(t.get("tier", 0)) for t in old.trackers()]
        url_seeds = list(old.url_seeds()) if hasattr(old, "url_seeds") else []
        if url_seeds:
            atp.url_seeds = url_seeds
        keep = lt.torrent_flags.paused | lt.torrent_flags.auto_managed | lt.torrent_flags.sequential_download
        atp.flags = (atp.flags & ~keep & ~lt.torrent_flags.duplicate_is_error) | (old.flags() & keep)
        self._note_peers([tid])
        atp.peers = sorted(self.met.pop(tid, set()))
        self.ses.remove_torrent(old)
        h = self.ses.add_torrent(atp)
        self._track(h)
        self.pending.discard(tid)
        self._save_extra()
        if not self.local_only:
            h.force_dht_announce()
        h.save_resume_data(lt.torrent_handle.save_info_dict)
        self.resume_outstanding += 1
        self._refresh([tid])
        return {"ok": True}

    def _note_peers(self, ids=None) -> None:
        for tid in list(self.pending if ids is None else ids):
            h = self.handles.get(tid)
            if h is None or not h.is_valid():
                continue
            seen = self.met.setdefault(tid, set())
            for p in h.get_peer_info():
                # only peers we dialled listen on the port we see
                if p.flags & lt.peer_info.outgoing_connection and len(seen) < 400:
                    seen.add((str(p.ip[0]), int(p.ip[1])))

    def _refresh(self, ids) -> None:
        """Take a fresh status now, so the next batch never shows the state from before a command."""
        for tid in ids:
            h = self.handles.get(tid)
            if h is not None and h.is_valid():
                self.status[tid] = h.status()

    def cmd_pause(self, c) -> dict:
        for tid in c["ids"]:
            h = self._handle(tid)
            h.unset_flags(lt.torrent_flags.auto_managed)
            h.pause(lt.torrent_handle.graceful_pause)
        self._refresh(c["ids"])
        return {"ok": True}

    def cmd_resume(self, c) -> dict:
        for tid in c["ids"]:
            h = self._handle(tid)
            # a torrent stopped by an error (a full disk, a folder it couldn't write) stays stopped
            # until the error is cleared: Resume is how you say it's sorted
            if h.status().errc.value() != 0:
                h.clear_error()
            if c.get("force"):
                h.unset_flags(lt.torrent_flags.auto_managed)
            else:
                h.set_flags(lt.torrent_flags.auto_managed)
            h.resume()
        self._refresh(c["ids"])
        return {"ok": True}

    def cmd_remove(self, c) -> dict:
        for tid in c["ids"]:
            h = self._handle(tid)
            flags = lt.options_t.delete_files if c.get("deleteFiles") else 0
            self.ses.remove_torrent(h, flags)
            self._forget(tid)
        return {"ok": True}

    def _forget(self, tid: str) -> None:
        self.handles.pop(tid, None)
        self.status.pop(tid, None)
        self.meta.pop(tid, None)
        self.pending.discard(tid)
        self.met.pop(tid, None)
        self.refetching.discard(tid)
        self.swap_due.discard(tid)
        self.boosted.pop(tid, None)
        self.web_fail.pop(tid, None)
        self.web.forget(tid)
        self.flushing.pop(tid, None)
        self._no_trouble(tid)
        self._save_extra()
        try:
            os.remove(self._resume_path(tid))
        except OSError:
            pass

    def cmd_recheck(self, c) -> dict:
        for tid in c["ids"]:
            self._handle(tid).force_recheck()
        return {"ok": True}

    def cmd_reannounce(self, c) -> dict:
        for tid in c["ids"]:
            h = self._handle(tid)
            h.force_reannounce(0, -1, lt.torrent_handle.ignore_min_interval)
            if not self.local_only:
                h.force_dht_announce()
        return {"ok": True}

    def cmd_files(self, c) -> dict:
        h = self._handle(c["id"])
        ti = h.torrent_file()
        if ti is None:
            return {"ok": True, "files": None}
        prog = h.file_progress(lt.torrent_handle.piece_granularity)
        prios = h.get_file_priorities()
        files = self._files_of(ti)
        for f in files:
            f["done"] = prog[f["i"]]
            f["prio"] = prios[f["i"]]
        return {"ok": True, "files": files, "path": h.save_path()}

    def cmd_set_files(self, c) -> dict:
        tid = c["id"]
        h = self._handle(tid)
        prios = [int(p) for p in c["priorities"]]
        st = h.status()
        if st.is_finished and tid not in self.pending:
            ti = h.torrent_file()
            old = h.get_file_priorities()
            prog = h.file_progress(lt.torrent_handle.piece_granularity)
            fs = ti.files() if ti is not None else None
            more = fs is not None and any(
                p > 0 and i < len(old) and old[i] == 0 and prog[i] < fs.file_size(i) for i, p in enumerate(prios))
            if more:
                # a finished torrent hangs up on its seeds and won't dial them again, so the
                # torrent starts afresh (progress, stats and peers kept) to fetch the new files
                atp = self._fresh_params(h)
                atp.file_priorities = prios
                atp.piece_priorities = []  # saved piece priorities would win over the new file ones
                self._swap(tid, h, atp)
                return {"ok": True}
        h.prioritize_files(prios)
        return {"ok": True}

    def _fresh_params(self, h) -> "lt.add_torrent_params":
        """The torrent as libtorrent would save it (pieces, stats, peers), read back as new
        add params. Other alerts that come in meanwhile are handled as usual."""
        h.save_resume_data(lt.torrent_handle.save_info_dict)
        buf = None
        deadline = time.time() + 10
        while buf is None and time.time() < deadline:
            self.ses.wait_for_alert(100)
            for a in self.ses.pop_alerts():
                if isinstance(a, (lt.save_resume_data_alert, lt.save_resume_data_failed_alert)) and a.handle == h:
                    if isinstance(a, lt.save_resume_data_failed_alert):
                        raise RuntimeError(a.message())
                    buf = lt.write_resume_data_buf(a.params)  # the latest one wins
                    continue
                try:
                    self._on_alert(a)
                except Exception as e:
                    log(f"alert {type(a).__name__}: {e}")
        if buf is None:
            raise RuntimeError("the torrent didn't answer in time")
        return lt.read_resume_data(buf)

    def _swap(self, tid: str, old, atp) -> lt.torrent_handle:
        """Replace a torrent with the same one added again from these params."""
        atp.flags &= ~lt.torrent_flags.duplicate_is_error
        atp.peers = sorted(set(atp.peers) | self.met.pop(tid, set()))
        self.ses.remove_torrent(old)
        h = self.ses.add_torrent(atp)
        self._track(h)
        if not self.local_only:
            h.force_dht_announce()
        h.save_resume_data(lt.torrent_handle.save_info_dict)
        self.resume_outstanding += 1
        self._refresh([tid])
        return h

    def cmd_refetch(self, c) -> dict:
        """Files of these torrents went away on purpose (archives sent to the Recycle Bin after
        unpacking): look at what is still on disk and download the rest again.

        The files are checked first (that also lets go of the ones libtorrent held open). Once
        checked, the torrent is added again fresh: a recheck alone leaves it hung up on every seed
        it knew while it was finished."""
        for tid in c["ids"]:
            self._handle(tid).force_recheck()
            self.refetching.add(tid)
        return {"ok": True}

    def _swap_checked(self) -> None:
        """Torrents whose files were looked at again for a refetch start afresh from what the
        check found, so they dial their seeds again."""
        for tid in list(self.swap_due):
            self.swap_due.discard(tid)
            h = self.handles.get(tid)
            try:
                if h is None or not h.is_valid() or h.status().is_finished:
                    continue
                self._swap(tid, h, self._fresh_params(h))
                log(f"{tid[:8]}: fetching what went away again")
            except Exception as e:
                log(f"refetch of {tid[:8]}: {e}")

    def cmd_peers(self, c) -> dict:
        h = self._handle(c["id"])
        out = []
        for p in h.get_peer_info():
            ip, port = p.ip
            fl = p.flags
            src = p.source
            out.append({
                "ip": ip, "port": port,
                "client": p.client.decode("utf-8", "replace") if isinstance(p.client, bytes) else str(p.client),
                "down": p.payload_down_speed, "up": p.payload_up_speed,
                "progress": round(p.progress, 4),
                "encrypted": bool(fl & lt.peer_info.rc4_encrypted or fl & lt.peer_info.plaintext_encrypted),
                "utp": bool(int(fl) & UTP_SOCKET),
                "incoming": not bool(fl & lt.peer_info.local_connection),
                "seed": bool(fl & lt.peer_info.seed),
                "from": [n for n, b in (("tracker", lt.peer_info.tracker), ("dht", lt.peer_info.dht),
                                         ("pex", lt.peer_info.pex), ("lsd", lt.peer_info.lsd))
                         if src & b],
            })
        out.extend(self.web.peers(c["id"]))
        out.sort(key=lambda p: -(p["down"] + p["up"]))
        return {"ok": True, "peers": out}

    def cmd_trackers(self, c) -> dict:
        h = self._handle(c["id"])
        ours = set(self.boosted.get(c["id"], []))
        out = []
        for t in h.trackers():
            working, message, seeds, peers, fails = False, "", -1, -1, 0
            for ep in t.get("endpoints", []):
                for ih in ep.get("info_hashes", [ep]):
                    if not isinstance(ih, dict):
                        continue
                    fails = max(fails, ih.get("fails", 0))
                    if ih.get("is_working") or ih.get("last_error", {}) in (None, 0):
                        pass
                    msg = ih.get("message") or ""
                    err = ih.get("last_error")
                    if err and getattr(err, "value", lambda: 0)() != 0:
                        message = err.message()
                    elif msg:
                        message = msg
                    if ih.get("scrape_complete", -1) >= 0:
                        seeds = max(seeds, ih["scrape_complete"])
                    if ih.get("scrape_incomplete", -1) >= 0:
                        peers = max(peers, ih["scrape_incomplete"])
                    if ih.get("updating") is False and ih.get("fails", 0) == 0 and ih.get("start_sent"):
                        working = True
            out.append({"url": t["url"], "tier": t.get("tier", 0), "working": working, "message": message,
                        "seeds": seeds, "peers": peers, "fails": fails, "boost": t["url"] in ours,
                        "verified": bool(t.get("verified"))})
        return {"ok": True, "trackers": out}

    def cmd_add_peer(self, c) -> dict:
        tid = c["id"]
        h = self._handle(tid)
        for ip, port in c["peers"]:
            h.connect_peer((ip, int(port)))
            # a torrent about to be added again keeps it for its new self
            if tid in self.pending or tid in self.refetching or tid in self.swap_due:
                self.met.setdefault(tid, set()).add((str(ip), int(port)))
        return {"ok": True}

    def cmd_limits(self, c) -> dict:
        """Per-torrent limits in bytes/s (0 = none)."""
        for tid in c["ids"]:
            h = self._handle(tid)
            if "down" in c:
                h.set_download_limit(int(c["down"]) or -1)
            if "up" in c:
                h.set_upload_limit(int(c["up"]) or -1)
        self._refresh(c["ids"])
        return {"ok": True}

    def cmd_apply(self, c) -> dict:
        """App-wide settings: speed caps, tracker boost list, queue, port, profile."""
        s = c.get("settings", {})
        changed = {}
        if "down" in s or "up" in s:
            self.limits["down"] = int(s.get("down", self.limits["down"]) or 0)
            self.limits["up"] = int(s.get("up", self.limits["up"]) or 0)
            changed["download_rate_limit"] = self.limits["down"]
            changed["upload_rate_limit"] = self.limits["up"]
        if "boost" in s:
            self.boost = [u for u in s["boost"] if isinstance(u, str) and "://" in u][:60]
            if s.get("boostExisting"):
                self._boost_existing()
        if "maxActive" in s:
            n = int(s["maxActive"])
            changed["active_downloads"] = n if n > 0 else -1
        if "profile" in s and s["profile"] != self.profile:
            self.profile = s["profile"]
            changed.update(tuned_settings() if self.profile == "tuned" else default_settings())
        if "port" in s and int(s["port"]) != self.port:
            self.port = int(s["port"])
            changed["listen_interfaces"] = base_settings(self.port, self.local_only)["listen_interfaces"]
        if "encryption" in s:
            pol = {"prefer": 1, "require": 0, "off": 2}.get(s["encryption"], 1)
            changed["in_enc_policy"] = pol
            changed["out_enc_policy"] = pol
        if changed:
            self.ses.apply_settings(changed)
        return {"ok": True}

    def _boost_existing(self) -> None:
        for tid, h in list(self.handles.items()):
            if not h.is_valid() or self.meta.get(tid, {}).get("private"):
                continue
            have = {t["url"] for t in h.trackers()}
            extra = [u for u in self.boost if u not in have]
            if not extra:
                continue
            tier = max([t.get("tier", 0) for t in h.trackers()] or [-1]) + 1
            try:
                for u in extra:
                    h.add_tracker({"url": u, "tier": tier})  # the bindings take a dict here
            except Exception as e:  # one torrent must never stop the rest of the settings
                log(f"boost for {tid[:8]}: {e}")
                continue
            self.boosted[tid] = list(dict.fromkeys(self.boosted.get(tid, []) + extra))
        self._save_extra()

    def cmd_hold(self, c) -> dict:
        """Hold every transfer for a moment (the line speed test), or let them go again."""
        if c.get("on", True):
            self.ses.pause()
        else:
            self.ses.resume()
        return {"ok": True, "held": self.ses.is_paused()}

    def cmd_stats(self, c) -> dict:
        return {"ok": True, "session": self.session_summary()}

    def session_summary(self) -> dict:
        st = self.ses.status()
        web = int(self.web.total_rate())
        return {
            "down": st.payload_download_rate + web,
            "up": st.payload_upload_rate,
            "downAll": st.download_rate + web,
            "upAll": st.upload_rate,
            "dhtNodes": st.dht_nodes,
            "port": self.ses.listen_port(),
            "listening": self.ses.is_listening(),
            "incoming": any(s.has_incoming for s in self.status.values()),
            "peers": st.num_peers,
            "portmaps": list(self.portmaps.values()),
            "listen": self.listen,
            "profile": self.profile,
            "limits": {"down": int(self.limits["down"]), "up": int(self.limits["up"])},
        }

    # ---- alerts

    def handle_alerts(self) -> None:
        for a in self.ses.pop_alerts():
            try:
                self._on_alert(a)
            except Exception as e:
                log(f"alert {type(a).__name__}: {e}")

    def _stale(self, h) -> bool:
        """True for a handle we no longer use: removed, or replaced by the same torrent added again."""
        try:
            if not h.is_valid():
                return True
            cur = self.handles.get(hid(h.info_hashes()))
        except Exception:
            return True
        return cur is not None and cur != h

    def _on_alert(self, a) -> None:
        if isinstance(a, lt.save_resume_data_failed_alert):
            self.resume_outstanding = max(0, self.resume_outstanding - 1)
            return
        if isinstance(a, lt.torrent_alert) and self._stale(a.handle):
            if isinstance(a, lt.save_resume_data_alert):
                self.resume_outstanding = max(0, self.resume_outstanding - 1)
            return
        if isinstance(a, lt.state_update_alert):
            for st in a.status:
                if not self._stale(st.handle):
                    self.status[hid(st.info_hashes)] = st
        elif isinstance(a, lt.save_resume_data_alert):
            self.resume_outstanding = max(0, self.resume_outstanding - 1)
            tid = hid(a.handle.info_hashes())
            if tid in self.handles:
                write_atomic(self._resume_path(tid), lt.write_resume_data_buf(a.params))
        elif isinstance(a, lt.metadata_received_alert):
            h = a.handle
            tid = hid(h.info_hashes())
            ti = h.torrent_file()
            if ti is not None:
                self._remember_meta(tid, ti)
                if ti.priv():
                    self._unboost(tid)
                emit("metadata", id=tid, name=ti.name(), total=ti.total_size(), files=self._files_of(ti),
                     private=bool(ti.priv()), pending=tid in self.pending)
            h.save_resume_data(lt.torrent_handle.save_info_dict)
            self.resume_outstanding += 1
        elif isinstance(a, lt.torrent_finished_alert):
            tid = hid(a.handle.info_hashes())
            if tid in self.pending:
                return  # "finished" with nothing chosen yet
            st = a.handle.status()
            if st.total_wanted == 0 or st.total_wanted_done < st.total_wanted:
                # a stale alert from before the files were chosen
                log(f"{tid[:8]}: finished? not yet ({st.total_wanted_done} of {st.total_wanted})")
                return
            log(f"{tid[:8]}: finished")
            self.flushing[tid] = time.time()
            a.handle.flush_cache()
            a.handle.save_resume_data(lt.torrent_handle.save_info_dict)
            self.resume_outstanding += 1
        elif isinstance(a, lt.cache_flushed_alert):
            tid = hid(a.handle.info_hashes())
            if self.flushing.pop(tid, None) is not None:
                self._emit_finished(tid)
        elif isinstance(a, lt.torrent_checked_alert):
            tid = hid(a.handle.info_hashes())
            if tid in self.refetching:
                self.refetching.discard(tid)
                self.swap_due.add(tid)
        elif isinstance(a, lt.listen_succeeded_alert):
            self.listen = {"ok": True, "port": a.port, "address": str(a.address),
                           "transport": "utp" if a.socket_type == lt.socket_type_t.utp else "tcp"}
            emit("listen", **self.listen)
        elif isinstance(a, lt.listen_failed_alert):
            self.listen = {"ok": False, "port": a.port, "error": a.error.message()}
            emit("listen", **self.listen)
        elif isinstance(a, lt.portmap_alert):
            kind = "upnp" if int(a.map_transport) == 1 else "natpmp"
            proto = "tcp" if int(a.map_protocol) == 1 else "udp"
            self.portmaps[f"{kind}/{proto}"] = {"ok": True, "via": kind, "proto": proto, "port": a.external_port}
            emit("portmap", ok=True, via=kind, proto=proto, port=a.external_port)
        elif isinstance(a, lt.portmap_error_alert):
            kind = "upnp" if int(a.map_transport) == 1 else "natpmp"
            emit("portmap", ok=False, via=kind, error=a.error.message())
        elif isinstance(a, (lt.torrent_error_alert, lt.file_error_alert)):
            tid = hid(a.handle.info_hashes()) if a.handle.is_valid() else ""
            emit("error", id=tid, message=a.message())
        elif isinstance(a, lt.storage_moved_alert):
            emit("moved", id=hid(a.handle.info_hashes()), path=a.storage_path)
            a.handle.save_resume_data(lt.torrent_handle.save_info_dict)
            self.resume_outstanding += 1
        elif isinstance(a, lt.storage_moved_failed_alert):
            emit("error", id=hid(a.handle.info_hashes()), message=a.message())
        elif isinstance(a, lt.torrent_delete_failed_alert):
            emit("error", id="", message=a.message())
        elif isinstance(a, lt.performance_alert):
            log(a.message())
        elif isinstance(a, lt.tracker_error_alert):
            # once per change of what a tracker says (a host, never its passkey)
            reason = a.failure_reason() or a.error.message()
            if "unreachable" in reason:
                return  # an adapter with no way out (a VPN or virtual one); others still try
            tid = hid(a.handle.info_hashes())
            key = (tid, host_of(a.tracker_url()))
            last = self.tracker_said.get(key)
            now = time.time()
            if last is None or last[0] != reason or now - last[1] > 1800:
                self.tracker_said[key] = (reason, now)
                log(f"{tid[:8]}: tracker {key[1]} says: {reason}")
        elif isinstance(a, lt.hash_failed_alert):
            self.web.hash_failed(self, hid(a.handle.info_hashes()), int(a.piece_index))
        elif isinstance(a, lt.url_seed_alert):
            # a web link that failed: what it answered ("410 Gone"), kept until it is replaced
            tid = hid(a.handle.info_hashes())
            msg = a.error_message() or (a.error.message() if a.error.value() else "") or "failed"
            if self.web_fail.get(tid, {}).get(a.server_url()) != msg:
                log(f"{tid[:8]}: web link on {host_of(a.server_url())} failed: {msg}")
            self.web_fail.setdefault(tid, {})[a.server_url()] = msg

    def _emit_finished(self, tid: str) -> None:
        h = self.handles.get(tid)
        if h is None or not h.is_valid():
            return
        emit("finished", id=tid, name=self.meta.get(tid, {}).get("name", ""), path=h.save_path())

    def _flush_overdue(self) -> None:
        """A flush that never says it's done doesn't hold "finished" back for long."""
        now = time.time()
        for tid, at in list(self.flushing.items()):
            if now - at > 20:
                del self.flushing[tid]
                log(f"{tid[:8]}: disk flush took over 20 s")
                self._emit_finished(tid)

    # ---- loop

    def save_changed(self) -> None:
        for tid, h in list(self.handles.items()):
            if h.is_valid() and h.need_save_resume_data():
                h.save_resume_data(lt.torrent_handle.save_info_dict | lt.torrent_handle.only_if_modified)
                self.resume_outstanding += 1

    def shutdown(self) -> None:
        self.stopping = True
        self.web.stop_all()
        self.ses.pause()
        for h in list(self.handles.values()):
            if h.is_valid():
                h.save_resume_data(lt.torrent_handle.save_info_dict)
                self.resume_outstanding += 1
        deadline = time.time() + 8
        while self.resume_outstanding > 0 and time.time() < deadline:
            self.ses.wait_for_alert(200)
            self.handle_alerts()
        if not self.local_only:
            try:
                buf = lt.write_session_params_buf(self.ses.session_state(lt.save_state_flags_t.save_dht_state))
                write_atomic(os.path.join(self.state_dir, "session.dat"), buf)
            except Exception as e:
                log(f"could not save session state: {e}")
        self._save_extra()
        # tear libtorrent down in order (status objects and handles first, then the session,
        # which also takes the router port mappings away) while Python is still fully alive
        self.status.clear()
        self.handles.clear()
        del self.ses
        import gc
        gc.collect()

    def run(self, commands: "queue.Queue") -> None:
        emit("ready", version=VERSION, lt=lt.__version__, port=self.port,
             torrents=len(self.handles), profile=self.profile)
        next_tick = 0.0
        next_resume = time.time() + RESUME_EVERY
        while True:
            # commands first, so the UI never waits on a status tick
            while True:
                try:
                    c = commands.get_nowait()
                except queue.Empty:
                    break
                if c is None or c.get("cmd") == "quit":
                    self.shutdown()
                    emit("bye", req=(c or {}).get("req"))
                    return
                self.dispatch(c)
            now = time.time()
            try:
                if now >= next_tick:
                    # send what the last update brought, then ask for the next one
                    self.web.tick(self)
                    self.emit_status()
                    self.ses.post_torrent_updates()
                    if self.pending:
                        self._note_peers()
                    next_tick = now + TICK
                if self.flushing:
                    self._flush_overdue()
                if now >= next_resume:
                    self.save_changed()
                    next_resume = now + RESUME_EVERY
                self.ses.wait_for_alert(50)
                self.handle_alerts()
                self.web.drain(self)
                if self.swap_due:
                    self._swap_checked()
            except Exception:
                # one bad tick must never take the engine down
                log(traceback.format_exc())
                time.sleep(0.2)

    def emit_status(self) -> None:
        torrents = []
        for tid, st in list(self.status.items()):
            if tid not in self.handles:
                continue
            try:
                torrents.append(self.summary(tid, st))
            except Exception as e:
                log(f"status of {tid}: {e}")
        emit("status", torrents=torrents, session=self.session_summary())

    def dispatch(self, c: dict) -> None:
        req = c.get("req")
        fn = getattr(self, "cmd_" + str(c.get("cmd", "")), None)
        if fn is None:
            emit("reply", req=req, ok=False, error=f"unknown command {c.get('cmd')}")
            return
        try:
            res = fn(c) or {}
            res.setdefault("ok", True)
            emit("reply", req=req, **res)
        except KeyError as e:
            emit("reply", req=req, ok=False, error=str(e).strip("'\""))
        except Exception as e:
            log(traceback.format_exc())
            emit("reply", req=req, ok=False, error=str(e))


def read_commands(q: "queue.Queue") -> None:
    for raw in sys.stdin.buffer:
        line = raw.decode("utf-8", "replace").strip()
        if not line:
            continue
        try:
            q.put(json.loads(line))
        except json.JSONDecodeError:
            emit("reply", req=None, ok=False, error="bad json")
    q.put(None)  # the app went away: shut down cleanly


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Vyse Torrent engine")
    ap.add_argument("--state", required=True, help="folder for resume data and session state")
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--disk", default="pread", choices=["default", "mmap", "posix", "pread"],
                    help="disk back-end; pread measured fastest on Windows (bench_disk.py)")
    ap.add_argument("--profile", default="tuned", choices=["tuned", "default"])
    ap.add_argument("--local-only", action="store_true", help="tests: 127.0.0.1, no DHT/LSD/UPnP")
    a = ap.parse_args(argv)
    try:
        sys.stdout.reconfigure(newline="\n")
    except Exception:
        pass
    os.makedirs(a.state, exist_ok=True)
    eng = Engine(a.state, a.port, a.disk, a.local_only, a.profile)
    q: queue.Queue = queue.Queue()
    threading.Thread(target=read_commands, args=(q,), daemon=True).start()
    eng.run(q)
    sys.stdout.flush()
    sys.stderr.flush()
    # skip interpreter teardown: libtorrent's module globals must not be freed after the session
    os._exit(0)


if __name__ == "__main__":
    sys.exit(main())
