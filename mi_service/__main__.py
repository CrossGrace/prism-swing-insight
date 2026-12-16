import argparse
import json
import os
import sqlite3
from pathlib import Path

from .api import Server
from .imports import ingest
from .providers import Job, update
from .store import backup, connect, encode, lane, require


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
    args = parser.parse_args()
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
        data = json.loads(args.file.read_bytes())
        with connect(args.root, write=True) as db:
            if args.command == "import":
                print(encode(dict(inserted=ingest(db, data, not args.archive))))
            else:
                jobs = [Job(**item["job"]) for item in data["items"]]
                responses = dict(zip(jobs, data["items"]))

                def fetch(job, **limits):
                    response = responses[job]
                    return response["code"], encode(response["body"]).encode()

                print(encode(update(db, jobs, fetch, max_requests=data["max_requests"],
                                    budget=data["budget"], costs=data["costs"],
                                    retry=data.get("retry") is True)))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, TypeError, AttributeError, KeyError, OSError, sqlite3.Error,
            OverflowError, RecursionError, IndexError):
        raise SystemExit("MI request failed: check input, lane, schema and writer lock") from None
