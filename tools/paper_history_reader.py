"""Private child of paper_history.mjs. Serve only a digest-pinned disposable copy."""
import hashlib
import json
import os
import re
import stat
import sys
import signal
import tempfile
from io import BytesIO
from pathlib import Path
from threading import Thread
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from mi_service.api import Handler, Server
from mi_service.store import connect, lane, require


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


def wire(root):
    # Same HTTP handler, with a byte stream in place of a socket in restricted sandboxes.
    port = 18799
    print(json.dumps(dict(port=port, transport='wire')), flush=True)
    for _ in range(90):
        path = sys.stdin.readline(2049).rstrip('\n')
        if not path:
            break
        require(path.startswith(('/v1/today?', '/v1/history?', '/v1/chart?', '/v1/indicators?')) and path.isprintable())
        raw = f'GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n'.encode('ascii')
        out = BytesIO()
        Handler(SimpleNamespace(makefile=lambda *args: BytesIO(raw), sendall=out.write),
                ('127.0.0.1', 0), SimpleNamespace(root=root, server_port=port))
        headers, body = out.getvalue().split(b'\r\n\r\n', 1)
        require(b'Content-Type: application/json' in headers and b'Cache-Control: no-store' in headers)
        if len(body) > 1024**2:
            print('413 {}', flush=True)
        else:
            print(int(headers.split()[1]), body.decode('utf-8'), flush=True)


def stop(*_):
    raise SystemExit(1)


def main():
    signal.signal(signal.SIGTERM, stop)
    source, expected, mode = sys.argv[1:]
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix='paper-history-') as folder:
        root = Path(folder)
        pin(Path(source), expected, root)
        if mode == 'wire':
            wire(root)
        else:
            require(mode == 'tcp')
            with Server(root, 0) as server:
                thread = Thread(target=server.serve_forever, daemon=True)
                thread.start()
                try:
                    print(json.dumps(dict(port=server.server_port, transport='tcp')), flush=True)
                    sys.stdin.readline(1)
                finally:
                    server.shutdown()
                    thread.join(2)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        sys.exit('Snapshot or isolated HTTP reader unavailable')
