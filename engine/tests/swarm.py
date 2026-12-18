"""Helpers for offline swarm tests: make torrents from scratch files and seed them on 127.0.0.1."""

from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import threading
import time

import libtorrent as lt

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE = os.path.join(os.path.dirname(HERE), "vt_engine.py")


def make_files(root: str, spec: dict[str, int], seed: int = 1) -> None:
    """spec: relative path -> size in bytes. Content is pseudo-random but repeatable."""
    import random
    rnd = random.Random(seed)
    for rel, size in spec.items():
        path = os.path.join(root, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            left = size
            while left > 0:
                n = min(left, 1 << 20)
                f.write(rnd.randbytes(n))
                left -= n


def make_torrent(content: str, out_file: str, piece: int = 256 * 1024, private: bool = False,
                 trackers: list[str] | None = None) -> str:
    """Torrent for a file or folder; returns the 40-hex id."""
    fs = lt.file_storage()
    lt.add_files(fs, content)
    flags = lt.create_torrent.v1_only if hasattr(lt.create_torrent, "v1_only") else 0
    ct = lt.create_torrent(fs, piece, flags=flags)
    for t in trackers or []:
        ct.add_tracker(t)
    if private:
        ct.set_priv(True)
    lt.set_piece_hashes(ct, os.path.dirname(os.path.abspath(content)))
    data = lt.bencode(ct.generate())
    with open(out_file, "wb") as f:
        f.write(data)
    ti = lt.torrent_info(out_file)
    return str(ti.info_hashes().get_best())


class Seeder:
    """A plain libtorrent session that seeds one torrent on 127.0.0.1."""

    def __init__(self, torrent_file: str, content_parent: str, upload_limit: int = 0):
        s = {
            "listen_interfaces": "127.0.0.1:0",
            "enable_dht": False, "enable_lsd": False, "enable_upnp": False, "enable_natpmp": False,
            "allow_multiple_connections_per_ip": True,
            "alert_mask": 0,
        }
        self.ses = lt.session(s)
        atp = lt.add_torrent_params()
        atp.ti = lt.torrent_info(torrent_file)
        atp.save_path = content_parent
        atp.flags |= lt.torrent_flags.seed_mode
        self.h = self.ses.add_torrent(atp)
        if upload_limit:
            # session limits skip peers on the local network; a torrent's own limit does not
            self.h.set_upload_limit(upload_limit)
        deadline = time.time() + 10
        while not self.ses.is_listening() and time.time() < deadline:
            time.sleep(0.05)
        self.port = self.ses.listen_port()

    def close(self) -> None:
        self.ses.pause()
        del self.h
        del self.ses


class EngineProc:
    """The real engine as a child process, spoken to over JSON lines."""

    def __init__(self, state: str, *extra: str, python: str | None = None, local: bool = True):
        self.p = subprocess.Popen(
            [python or sys.executable, "-I", ENGINE, "--state", state, *(["--local-only"] if local else []), *extra],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.events: queue.Queue = queue.Queue()
        self.req = 0
        self.last_status: dict = {}
        self.stderr: list[str] = []
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=self._err, daemon=True).start()
        self.ready = self.wait("ready", 20)

    def _read(self) -> None:
        for raw in self.p.stdout:
            try:
                ev = json.loads(raw)
            except json.JSONDecodeError:
                continue
            if ev["type"] == "status":
                self.last_status = ev
            self.events.put(ev)

    def _err(self) -> None:
        for raw in self.p.stderr:
            self.stderr.append(raw.decode("utf-8", "replace"))

    def send(self, cmd: str, **kw) -> dict:
        self.req += 1
        rid = self.req
        kw.update(cmd=cmd, req=rid)
        self.p.stdin.write((json.dumps(kw) + "\n").encode())
        self.p.stdin.flush()
        return self.wait("reply", 20, lambda e: e.get("req") == rid)

    def wait(self, kind: str, timeout: float, pred=None) -> dict:
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                ev = self.events.get(timeout=max(0.01, deadline - time.time()))
            except queue.Empty:
                break
            if ev["type"] == kind and (pred is None or pred(ev)):
                return ev
        raise TimeoutError(f"no {kind} event in {timeout}s; stderr: {''.join(self.stderr)[-2000:]}")

    def torrent(self, tid: str) -> dict | None:
        for t in self.last_status.get("torrents", []):
            if t["id"] == tid:
                return t
        return None

    def wait_torrent(self, tid: str, pred, timeout: float) -> dict:
        deadline = time.time() + timeout
        while time.time() < deadline:
            t = self.torrent(tid)
            if t is not None and pred(t):
                return t
            time.sleep(0.1)
        raise TimeoutError(f"torrent {tid} never got there; last: {self.torrent(tid)}; "
                           f"stderr: {''.join(self.stderr)[-2000:]}")

    def quit(self, timeout: float = 20) -> int:
        try:
            self.p.stdin.write(b'{"cmd":"quit","req":-1}\n')
            self.p.stdin.flush()
        except OSError:
            pass
        return self.p.wait(timeout)

    def kill(self) -> None:
        self.p.kill()
        self.p.wait(10)


def compact(ip: str, port: int) -> bytes:
    import socket
    import struct
    return socket.inet_aton(ip) + struct.pack(">H", port)


class FakeSite:
    """A torrent site on 127.0.0.1, like one whose .torrent files carry a passkey and a timed
    download link: /refuse/announce turns everyone away with a reason, /ok/announce hands out the
    peers it is given, and /gone/... answers 410 like an expired link."""

    def __init__(self, peers: list[tuple[str, int]] | None = None):
        import http.server
        site = self
        self.peers = peers or []
        self.hits: list[str] = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                site.hits.append(self.path.split("?")[0])
                if self.path.startswith("/refuse/"):
                    self._send(200, lt.bencode({b"failure reason": b"Sharing torrent files is not allowed"}))
                elif self.path.startswith("/ok/"):
                    peers = b"".join(compact(ip, port) for ip, port in site.peers)
                    self._send(200, lt.bencode({b"interval": 1800, b"peers": peers}))
                else:
                    self._send(410, b"Gone: this link has expired")

            def _send(self, code: int, body: bytes):
                self.send_response(code)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def url(self, path: str) -> str:
        return f"http://127.0.0.1:{self.port}{path}"

    def close(self) -> None:
        self.srv.shutdown()


class WebSeedSite:
    """A web link on 127.0.0.1 serving a folder's files with byte ranges (/files/<path>), like a
    site's download proxy. With crawl=n, all but every n-th request crawl at crawl_rate bytes/s
    (the right bytes, slowly), as some proxies do. /gone/... answers 410."""

    def __init__(self, root: str, crawl: int = 0, crawl_rate: int = 4096):
        import http.server
        from urllib.parse import unquote
        site = self
        self.root = root
        self.crawl = crawl
        self.count = 0
        self.crawled = 0
        self.lock = threading.Lock()

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def do_GET(self):
                path = unquote(self.path.split("?")[0])
                if path.startswith("/gone/"):
                    return self._plain(410, b"Gone: this link has expired")
                file = os.path.join(site.root, *path[len("/files/"):].split("/"))
                if not path.startswith("/files/") or not os.path.isfile(file):
                    return self._plain(404, b"Not found")
                size = os.path.getsize(file)
                start, end = 0, size - 1
                rng = self.headers.get("Range")
                if rng and rng.startswith("bytes="):
                    a, _, b = rng[6:].partition("-")
                    start, end = int(a), min(size - 1, int(b) if b else size - 1)
                with site.lock:
                    n = site.count
                    site.count += 1
                    slow = bool(site.crawl) and n % site.crawl != 0
                    site.crawled += int(slow)
                self.send_response(206 if rng else 200)
                if rng:
                    self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
                self.send_header("Content-Length", str(end - start + 1))
                self.send_header("Accept-Ranges", "bytes")
                self.end_headers()
                step = 2048 if slow else 256 * 1024
                try:
                    with open(file, "rb") as f:
                        f.seek(start)
                        left = end - start + 1
                        while left > 0:
                            data = f.read(min(step, left))
                            self.wfile.write(data)
                            left -= len(data)
                            if slow:
                                time.sleep(step / crawl_rate)
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    self.close_connection = True

            def _plain(self, code: int, body: bytes):
                self.send_response(code)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        class Server(http.server.ThreadingHTTPServer):
            daemon_threads = True

        self.srv = Server(("127.0.0.1", 0), Handler)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def url(self, path: str) -> str:
        return f"http://127.0.0.1:{self.port}{path}"

    def close(self) -> None:
        self.srv.shutdown()


def relink(torrent_file: str, out_file: str, announce: str, web: list[str]) -> None:
    """The same torrent (same id) with other trackers and web links, as a site hands out afresh."""
    with open(torrent_file, "rb") as f:
        d = lt.bdecode(f.read())
    d.pop(b"announce-list", None)
    d[b"announce"] = announce.encode()
    d[b"url-list"] = [u.encode() for u in web]
    with open(out_file, "wb") as f:
        f.write(lt.bencode(d))
