"""Explicit, separate private writer. No auto-start and no inherited auth search."""
import argparse
import os
import secrets
import sys
from pathlib import Path

from ..api import Server
from ..store import decode, encode
from .adapters import Approved
from .api import Handler
from .core import Store, check, initialize
from .diagnose import binding
from .worker import Worker


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('operation',choices=['init','serve'])
    parser.add_argument('--root',type=Path,required=True)
    parser.add_argument('--calendar',type=Path)
    parser.add_argument('--reference-root',type=Path)
    parser.add_argument('--plan',type=Path)
    parser.add_argument('--reference-refresh',action='store_true')
    parser.add_argument('--network',action='store_true')
    parser.add_argument('--port',type=int,default=0)
    args = parser.parse_args()
    if args.reference_refresh:
        check(args.operation=='serve' and args.plan and args.reference_root and not args.network)
    if args.operation=='init':
        check(args.calendar and not args.plan and not args.network)
        initialize(args.root,decode(args.calendar.read_bytes()),'archive')
        return
    store = Store(args.root)
    read = os.environ['PRISM_DB_READER']
    check(len(read)>=32 and read.isascii() and read.isalnum())
    write = worker = None
    check(not args.network or args.plan)
    if args.plan:
        write = os.environ['PRISM_DB_WRITER']
        check(len(write)>=32 and write.isascii() and write.isalnum() and not secrets.compare_digest(read,write))
        check(not args.plan.is_symlink() and args.plan.stat().st_size<16000000
              and not args.plan.stat().st_mode & 0o077)
        keys = {k:os.getenv(v) for k,v in [('luna','OPENAI_API_KEY'),('fred','FRED_API_KEY'),
                ('perplexity','PERPLEXITY_API_KEY')]} if args.network else {}
        worker = Worker(store,Approved(decode(args.plan.read_bytes()),keys,network=args.network))
    with Server(args.root,args.port) as server:
        server.reference_root = args.reference_root
        server.reference_refresh = args.reference_refresh
        server.RequestHandlerClass = Handler
        server.reader,server.writer,server.worker,server.store = read,write,worker,store
        with store.read() as db:
            print(encode(binding(db,server.server_port) | dict(writer=bool(worker),calendar=store.rev)),flush=True)
        server.serve_forever()


if __name__=='__main__':
    try:
        main()
    except Exception:
        sys.exit('DB1 unavailable: check private root, calendar, port and role configuration')
