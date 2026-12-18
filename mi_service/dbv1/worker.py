"""Durable page receipts. Transport and model calls hold neither WAL nor flock."""
import time
from concurrent.futures import ThreadPoolExecutor

from ..store import decode, encode
from . import luna, market
from .core import Fault, check, quality, scopes
from .intake import SECRET, preserve, save_page


class Retry(Exception):
    def __init__(self, code, delay=1):
        self.code, self.delay = code, delay


class Worker:
    def __init__(self, store, adapter, *, inline=False, sleep=time.sleep):
        check(store.lane == adapter.lane,'LANE')
        self.store,self.adapter,self.sleep = store,adapter,sleep
        self.capture = getattr(adapter,'capture',False)
        self.pool = None if inline else ThreadPoolExecutor(max_workers=1)

    def submit(self, body):
        lease = self.store.reserve(body,self.adapter.version)
        if lease[1]:
            if self.pool:
                self.pool.submit(self.run,lease)
            else:
                self.run(lease)
        return lease[0]

    def apply_page(self,lease,req,source,page):
        with self.store.write(lease) as db:
            row = db.execute('SELECT * FROM db1_inbox WHERE run=? AND source=? AND page=?',
                             (lease[0],source,page)).fetchone()
            items = decode(row['items'])
            if self.capture:
                counts = dict(captured=len(items),accepted=0,rejected=0)
            else:
                counts = save_page(self.store,db,lease[0],req,source,items,row['received'])
            error = 'QUARANTINED' if counts['rejected'] else None
            if self.capture and not row['more']:
                error = 'REVIEW_PENDING'
            if not items and source in ('kis','fred'):
                error = 'NO_BARS' if source=='kis' else 'NO_RELEASE'
            state = 'INVALID' if error else 'MORE' if row['more'] else 'DONE'
            db.execute("""UPDATE db1_attempts SET finished=?,status=?,error=?,counts=?,cost=?
                WHERE id=? AND source=? AND page=? AND status='STAGED'""",
                (self.store.clock(),state,error,encode(counts),row['cost'],lease[0],source,page))
            db.execute('DELETE FROM db1_inbox WHERE run=? AND source=? AND page=?',
                       (lease[0],source,page))
            return error,row['more']

    def collect(self, lease, req, source):
        store = self.store
        for page in range(1,17):
            with store.read() as db:
                last = db.execute("""SELECT * FROM db1_attempts WHERE id=? AND source=? AND page=?
                    ORDER BY owner DESC,attempt DESC LIMIT 1""",(lease[0],source,page)).fetchone()
            if last and last['status']=='DONE':
                return None
            if last and last['status']=='MORE':
                continue
            if last and last['status']=='STAGED':
                error,more = self.apply_page(lease,req,source,page)
                if error or not more:
                    return error
                continue
            if last and last['status']!='RETRY':
                return last['error'] or 'UNCERTAIN'
            first = last['attempt']+1 if last else 1
            if last and last['status']=='RETRY' and last['finished'] and store.lane=='archive':
                from .core import shift
                if shift(last['finished'],5)>store.clock():
                    return 'WAIT_BEFORE_RETRY'
            if first>3:
                return 'RETRY_LIMIT'
            for attempt in range(first,4):
                key = (*lease,source,page,attempt)
                with store.write(lease) as db:
                    db.execute("""INSERT INTO db1_attempts VALUES(?,?,?,?,?,?,NULL,'DISPATCH',
                                  NULL,'{}',NULL)""", (*key,store.clock()))
                try:
                    items,more,cost,raw,lookup,seen = self.adapter.fetch(source,req,page)
                    received = seen or store.clock()
                    with store.write(lease) as db:
                        preserve(db,lease[0],source,page,received,raw,lookup)
                        serialized = encode(items)
                        check(len(serialized)<=4194304 and not SECRET.search(serialized),'UNSAFE_RAW')
                        db.execute('INSERT INTO db1_inbox VALUES(?,?,?,?,?,?,?)',
                                   (lease[0],source,page,received,serialized,more,cost))
                        db.execute("""UPDATE db1_attempts SET status='STAGED'
                            WHERE id=? AND owner=? AND source=? AND page=? AND attempt=?""",key)
                    error,more = self.apply_page(lease,req,source,page)
                    if error:
                        return error
                    if not more:
                        return None
                    break
                except (Retry,Fault,ValueError,TypeError,KeyError,OSError) as exc:
                    retry = isinstance(exc,Retry)
                    error = exc.code if isinstance(exc,(Fault,Retry)) else 'UNCERTAIN'
                    if retry and exc.delay>5:
                        retry = False
                        error = 'RETRY_AFTER_LIMIT'
                    with store.write(lease) as db:
                        db.execute("""UPDATE db1_attempts SET finished=?,status=?,error=?
                            WHERE id=? AND owner=? AND source=? AND page=? AND attempt=?""",
                            (store.clock(),'RETRY' if retry else 'FAILED',error,*key))
                    if not retry or attempt>=2:
                        return error
                    self.sleep(exc.delay)
        return 'PAGE_LIMIT'

    def run(self, lease):
        store = self.store
        failed,ok = {},0
        with store.read() as db:
            req = decode(db.execute('SELECT request FROM db1_runs WHERE id=?',(lease[0],)).fetchone()[0])
        try:
            if hasattr(self.adapter,'authorize'):
                self.adapter.store,self.adapter.lease = store,lease
                self.adapter.authorize(req)
            if req['mode']=='validate':
                with store.read() as db:
                    check(not db.execute('PRAGMA foreign_key_check').fetchone() and
                          db.execute('PRAGMA quick_check').fetchone()[0]=='ok','INTEGRITY')
            else:
                if req['mode']!='reprocess':
                    for source in req['sources']:
                        error = self.collect(lease,req,source)
                        if error:
                            failed[source] = error
                        else:
                            ok += 1
                if self.capture:
                    raise Fault('REVIEW_PENDING')
                # A rejected review must not dispatch Luna on previously stored facts.
                if any(code.startswith('REPLAY_') for code in failed.values()):
                    raise Fault('REPLAY_REJECTED')
                origin = 'reconstructed' if req['mode']=='backfill' else 'live'
                with store.write(lease) as db:
                    for s in req['symbols']:
                        for interval in ('1d','1m'):
                            market.materialize(db,s,interval,store.clock(),origin)
                session = store.cal.session(req['target_date'])
                tracks = ['daily_detailed']
                if req['cutoff_at']>=session.close_at:
                    tracks.append('historical')
                expected = store.config.get('due',{}).get(session.date,{})
                missing = sorted(set(failed) | {k for k,v in expected.items()
                                 if v and v<=req['cutoff_at'] and k not in req['sources']})
                for track in tracks:
                    for scope in sorted({v for s in req['symbols'] for v in scopes(s)}):
                        try:
                            luna.publish(store,lease,req,track,scope,origin,missing,self.adapter.generate)
                        except Fault as exc:
                            failed[scope+'.'+track] = exc.code
        except Exception as exc:
            failed['pipeline'] = exc.code if isinstance(exc,Fault) else 'INTERNAL'
        with store.write(lease) as db:
            if failed and not ok:
                ok = db.execute('SELECT 1 FROM db1_pages WHERE run=? LIMIT 1',(lease[0],)).fetchone()
            result = 'SUCCEEDED' if not failed else 'PARTIAL' if ok else 'FAILED'
            for source,error in failed.items():
                quality(db,lease[0],source,store.clock(),error)
            finished = store.clock()
            db.execute('INSERT INTO db1_history VALUES(?,?,?,?,?)',
                       (*lease,finished,result,encode(failed) if failed else None))
            db.execute('UPDATE db1_runs SET status=?,finished=?,error=? WHERE id=?',
                       (result,finished,encode(failed) if failed else None,lease[0]))
