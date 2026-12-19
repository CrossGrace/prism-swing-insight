"""Run with python -m tools.oci_preopen_snapshot. Private disposable MI host only."""
import argparse
import asyncio
from http.client import HTTPConnection
from urllib.parse import urlencode
import hashlib
import json
import os
import re
import stat
import tempfile
from io import BytesIO
from pathlib import Path
from threading import Thread
from types import SimpleNamespace

from mi_service.api import Handler, Server
from mi_service.store import connect, lane, require
from tools.oci_preopen import Pricing, replay


def pin(source, expected, root):
    require(re.fullmatch('[a-f0-9]{64}', expected))
    dest = root / 'mi.sqlite3'
    # A single-file checkpoint is the only accepted input. Never open the original in SQLite.
    for suffix in ('-wal', '-journal'):
        side = Path(str(source) + suffix)
        require(not side.is_symlink() and (not side.exists() or side.stat().st_size == 0))
    with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as src:
        info = os.fstat(src.fileno())
        require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= 256 * 1024**2)
        remaining = info.st_size
        checksum = hashlib.sha256()
        with dest.open('xb') as out:
            while remaining:
                block = src.read(min(remaining, 1024**2))
                require(block)
                checksum.update(block)
                out.write(block)
                remaining -= len(block)
        require(not src.read(1) and checksum.hexdigest() == expected)
    dest.chmod(0o400)
    with connect(root) as db:
        require(lane(db) == 'archive' and db.execute('PRAGMA query_only').fetchone()[0] == 1)
        require(db.execute('PRAGMA quick_check').fetchone()[0] == 'ok')


def reader(root, port=None):
    def get(route, **params):
        require(route in ("asof", "indicators"))
        path = "/v1/" + route + "?" + urlencode(params)
        if port is None:
            raw = f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:18799\r\n\r\n".encode("ascii")
            out = BytesIO()
            Handler(SimpleNamespace(makefile=lambda *args: BytesIO(raw), sendall=out.write),
                    ("127.0.0.1", 0), SimpleNamespace(root=root, server_port=18799))
            headers, body = out.getvalue().split(b"\r\n\r\n", 1)
            require(headers.split()[1] == b"200" and b"Cache-Control: no-store" in headers)
        else:
            conn = HTTPConnection("127.0.0.1", port, timeout=3)
            try:
                conn.request("GET", path)
                response = conn.getresponse()
                require(response.status == 200 and response.getheader("Cache-Control") == "no-store")
                body = response.read(1048577)
            finally:
                conn.close()
        require(len(body) <= 1048576)
        return json.loads(body)
    return get


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("sha256")
    parser.add_argument("ledger", type=Path)
    parser.add_argument("--wire", action="store_true")
    parser.add_argument("--calibration", action="store_true")
    parser.add_argument("--offset-bp", type=int, default=0)
    parser.add_argument("--max-distance-bp", type=int, default=100)
    parser.add_argument("--band-bp", type=int, default=300)
    args = parser.parse_args()
    pricing = Pricing(args.offset_bp, args.max_distance_bp, args.band_bp)
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="oci-paper-") as folder:
        root = Path(folder)
        pin(args.snapshot, args.sha256, root)

        def run(port=None):
            output = asyncio.run(replay(reader(root, port), "archive", args.ledger,
                                        pricing, calibration=args.calibration))
            print(json.dumps(dict(output, snapshot=args.sha256, transport="wire" if args.wire else "tcp")))

        if args.wire:
            run()
        else:
            with Server(root, 0) as server:
                thread = Thread(target=server.serve_forever, daemon=True)
                thread.start()
                try:
                    run(server.server_port)
                finally:
                    server.shutdown()
                    thread.join(2)


if __name__ == "__main__":
    main()
