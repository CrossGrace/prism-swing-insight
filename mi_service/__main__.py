import argparse
import os
import sqlite3
from pathlib import Path

from .api import Server
from .collect import collect, configure, normalize_fred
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
    configure(commands.add_parser("collect", allow_abbrev=False))
    normalize = commands.add_parser("normalize-fred", allow_abbrev=False)
    normalize.add_argument("--day", required=True)
    normalize.add_argument("--archive", action="store_true")
    args = parser.parse_args()
    if args.command == "normalize-fred":
        with connect(args.root, write=True) as db:
            print(encode(normalize_fred(db, args.day, args.archive)))
        return
    if args.command == "collect":
        result = collect(args)
        print(encode(result))
        if (result["status"] not in ("complete", "not_due", "source_saved")
                or result.get("summary", {}).get("status", "complete") != "complete"):
            raise SystemExit(1)
        return
    if args.command == "serve":
        with connect(args.root) as db:
            mode = lane(db)
        with Server(args.root, args.port) as server:
            print(encode(dict(port=server.server_port, lane=mode)), flush=True)
            server.serve_forever()
    elif args.command == "backup":
        backup(args.root, args.destination)
    elif args.command == "init":
        with connect(args.root, write=True, init=args.lane):
            pass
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
