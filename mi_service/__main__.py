import argparse
import os
import sqlite3
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from .api import Server
from .imports import ingest
from .providers import Job, update
from .store import backup, connect, decode, encode, lane, require


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(prog="python3 -m mi_service")
    parser.add_argument("--root", required=True, type=Path)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("init").add_argument("--lane", choices=["fixture", "archive"], default="fixture")
    commands.add_parser("serve").add_argument("--port", type=int, default=8765)
    commands.add_parser("backup").add_argument("destination")
    importer = commands.add_parser("import")
    importer.add_argument("file", type=Path)
    importer.add_argument("--archive", action="store_true")
    commands.add_parser("fixture-update").add_argument("file", type=Path)
    collector = commands.add_parser("kis-collect")
    collector.add_argument("--calendar", required=True, type=Path)
    collector.add_argument("--enable-kis-read", action="store_true")
    collector.add_argument("--confirm-private-archive-write", action="store_true")
    collector.add_argument("--lookback-days", type=int, default=240)
    collector.add_argument("--no-minutes", action="store_true")
    collector.add_argument("--repeat-seconds", type=int)
    collector.add_argument("--max-runs", type=int, default=1)
    args = parser.parse_args()
    if args.command == "serve":
        from .dbv1.diagnose import binding
        with Server(args.root, args.port) as server:
            with connect(args.root) as db:
                print(encode(binding(db,server.server_port)), flush=True)
            server.serve_forever()
    elif args.command == "backup":
        backup(args.root, args.destination)
    elif args.command == "init":
        with connect(args.root, write=True, init=args.lane):
            pass
    elif args.command == "kis-collect":
        require(args.enable_kis_read and args.confirm_private_archive_write)
        from .kis_collector import KisReadOnlyProvider, load_calendar, run_bounded

        calendar = load_calendar(args.calendar)
        with connect(args.root) as db:
            require(lane(db) == "archive")
            require(calendar.covers(datetime.now(ZoneInfo("Asia/Seoul")).date().isoformat()))
        provider = KisReadOnlyProvider()
        results = run_bounded(args.root, calendar, provider,
                              lookback_days=args.lookback_days,
                              collect_minutes=not args.no_minutes,
                              repeat_seconds=args.repeat_seconds, max_runs=args.max_runs)
        print(encode(dict(runs=results)), flush=True)
        if any("error" in result for result in results):
            raise SystemExit(1)
    else:
        require(args.file.is_file() and args.file.stat().st_size <= 8 * 1024 * 1024)
        data = decode(args.file.read_bytes())
        with connect(args.root, write=True) as db:
            if args.command == "import":
                print(encode(dict(inserted=ingest(db, data, not args.archive))))
            else:
                items = data["items"]
                require(isinstance(items, list) and len(items) <= 1000)
                responses = {}
                for item in items:
                    job = Job(**item["job"])
                    code = item["code"]
                    require(job not in responses and type(code) is int and 100 <= code <= 599)
                    responses[job] = code, encode(item["body"]).encode()

                def fetch(job, **limits):
                    return responses[job]

                print(encode(update(db, list(responses), fetch, max_requests=data["max_requests"],
                                    budget=data["budget"], costs=data["costs"],
                                    retry=data.get("retry", False))))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, TypeError, AttributeError, KeyError, OSError, sqlite3.Error,
            OverflowError, RecursionError, IndexError):
        raise SystemExit("MI request failed: check input, lane, schema and writer lock") from None
