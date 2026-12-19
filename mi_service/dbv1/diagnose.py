"""Local route diagnosis. Addresses describe supplied bindings, never infer remote state."""
import argparse
import sqlite3
import subprocess
from pathlib import Path

from ..store import connect, digest, encode, lane, local_day
from .core import Fault, Store, check, scopes, stamp, symbol
from .read import snapshot
from .intake import report_scope


def identity(db):
    path = Path(db.execute('PRAGMA database_list').fetchone()['file'])
    stat = path.stat()
    return dict(db_id=digest([stat.st_dev, stat.st_ino]), lane=lane(db))


def revision():
    try:
        return subprocess.check_output(['git','rev-parse','HEAD'],cwd=Path(__file__).parent,
                                       stderr=subprocess.DEVNULL,timeout=2,text=True).strip()
    except (OSError,subprocess.SubprocessError):
        return None


def binding(db,port):
    """Local startup record only. No network endpoint or token."""
    return identity(db) | dict(port=port,address=f'http://127.0.0.1:{port}',sha=revision())


def trace(db, scope, date, start, t):
    row, _, _ = snapshot(db, date, scope, 'daily_detailed', 'live', t)
    if row:
        evidence = db.execute("""SELECT e.fact,f.raw FROM db1_evidence e
            JOIN db1_facts f ON f.id=e.fact WHERE snapshot=? ORDER BY e.fact""", (row['id'],))
        return dict(stage='response', snapshot=row['id'], evidence=list(map(dict, evidence)))
    found = db.execute("""SELECT 1 FROM db1_facts f JOIN db1_raw r ON r.id=f.raw
        WHERE f.scope=? AND r.origin='live' AND r.available>? AND r.available<=? LIMIT 1""",
                       (scope, start, t)).fetchone()
    if not found:
        attempts = db.execute("""SELECT a.source,a.status,a.error,p.received,p.sha
            FROM db1_attempts a JOIN db1_runs r ON a.id=r.id
            LEFT JOIN db1_pages p ON p.run=a.id AND p.source=a.source AND p.page=a.page
            WHERE json_extract(r.request,'$.target_date')=? AND a.finished<=?
            AND json_extract(r.request,'$.mode')='incremental'
            ORDER BY a.finished DESC,a.rowid DESC""",(date,t))
        for attempt in attempts:
            if attempt['source']=='kis' or report_scope(attempt['source'])!=scope:
                continue
            return dict(stage='normalization' if attempt['sha'] else 'collection',
                        source=attempt['source'], page_sha=attempt['sha'],
                        reason=attempt['error'] or 'NO_AVAILABLE_FACT')
        return dict(stage='collection', reason='NO_AVAILABLE_FACT')
    late = db.execute("""SELECT 1 FROM db1_summaries WHERE day=? AND scope=?
        AND track='daily_detailed' AND origin='live' AND cutoff<=? AND ready>?""",
                      (date, scope, t, t)).fetchone()
    return dict(stage='publication', reason='NOT_READY' if late else 'NO_VISIBLE_SUMMARY')


def probe(root, port, s, as_of, *, legacy=False):
    check(0 < port <= 65535)
    result = dict(configured_address=f'http://127.0.0.1:{port}',
                  routes=['/v1/asof', '/v1/indicators'] if legacy else
                  ['/api/intelligence/read', '/api/market/read', '/api/pattern/search'])
    t, s = stamp(as_of), symbol(s)
    try:
        if legacy:
            with connect(root) as db:
                return result | identity(db) | dict(
                    last_receipt=db.execute('SELECT max(at) FROM receipts').fetchone()[0],
                    last_available=db.execute('SELECT max(available) FROM records').fetchone()[0])
        store = Store(root)
        date = local_day(t)
        with store.read() as db:
            result.update(identity(db), calendar=store.rev,
                          last_receipt=db.execute('SELECT max(received) FROM db1_pages').fetchone()[0],
                          last_ready=db.execute('SELECT max(ready) FROM db1_summaries').fetchone()[0])
            prior = [d for d in store.cal.sessions if d.date < date]
            if not store.cal.covers(date) or not store.cal.session(date) or not prior:
                return result | dict(stage='calendar', reason='NOT_SESSION_OR_NO_PREVIOUS')
            return result | dict(as_of=t, symbol=s, live_detail={
                scope: trace(db, scope, date, prior[-1].close_at, t) for scope in scopes(s)})
    except (sqlite3.Error, OSError, ValueError, TypeError, Fault) as exc:
        return result | dict(stage='storage', reason=getattr(exc, 'code', 'STORAGE'), code=503)


def main():
    parser = argparse.ArgumentParser()
    for name in ('legacy', 'api'):
        parser.add_argument('--'+name+'-root', required=True, type=Path)
        parser.add_argument('--'+name+'-port', required=True, type=int)
    parser.add_argument('--symbol', required=True)
    parser.add_argument('--as-of', required=True)
    args = parser.parse_args()
    results = [probe(args.legacy_root,args.legacy_port,args.symbol,args.as_of,legacy=True),
               probe(args.api_root,args.api_port,args.symbol,args.as_of)]
    print(encode(dict(probe_sha=revision(), configured_services=results)))
    return int(any(row.get('code')==503 for row in results))


if __name__ == '__main__':
    raise SystemExit(main())
