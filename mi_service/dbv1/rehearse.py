"""Read-only source → two fresh private copies. No in-place upgrade command."""
from collections import Counter
from pathlib import Path

from ..api import query
from ..imports import FRED
from ..store import backup, connect, decode, digest, instant, lane, now
from .core import Store, check, initialize
from .intake import SECRET


def inventory(root, cutoff):
    with connect(root) as db:
        old = [tuple(r) for r in db.execute("""SELECT kind,id,source,day,payload,captured,available,
            inserted,origin FROM records ORDER BY kind,id""")]
        return dict(keys=digest(old),rows=len(old),lane=lane(db),
                    sources=dict(Counter(r[2] for r in old)),
                    legacy=digest(query(db,'chart',dict(entity='FRED.DGS10',interval='1d',asOf=cutoff))))


def transfer(store):
    with store.read() as source:
        cursor = source.execute('SELECT * FROM records ORDER BY kind,id')
        while batch := cursor.fetchmany(250):
            with store.write() as db:
                for r in batch:
                    body = r['payload']
                    sha = digest(decode(body))
                    existing = db.execute('SELECT hash FROM db1_migration WHERE kind=? AND legacy=?',
                                          (r['kind'],r['id'])).fetchone()
                    if existing:
                        check(existing[0]==sha,'SOURCE_CHANGED')
                        continue
                    outcome = 'unknown'
                    # Retain traceable late observations for audit only. A vintage
                    # date without a release instant cannot prove an old snapshot.
                    if (r['kind']=='series' and r['entity'].removeprefix('FRED.') in FRED and
                            r['source']=='DAILY' and r['origin']=='late' and not SECRET.search(body)):
                        value = decode(body)
                        seen = instant(r['captured'])
                        if (value.get('observationDate')==r['day'] and
                                seen==instant(value['capturedAt'])<=instant(r['available'])<=now()):
                            key = r['entity']+':'+r['day']
                            revision = r['vintage']
                            added = db.execute('INSERT OR IGNORE INTO db1_raw VALUES(?,?,?,?,?,?,?,?,?,?)',
                                (digest(['legacy',key,revision,sha]),'fred',key,revision,sha,body,None,
                                 seen,r['available'],'unknown')).rowcount
                            outcome = 'late_quarantine' if added else 'duplicate'
                    db.execute('INSERT INTO db1_migration VALUES(?,?,?,?)',(r['kind'],r['id'],outcome,sha))
    with store.read() as db:
        rows = [tuple(r) for r in db.execute('SELECT * FROM db1_migration ORDER BY kind,legacy')]
        check(not db.execute('PRAGMA foreign_key_check').fetchone(),'ORPHAN')
        return dict(count=len(rows),hash=digest(rows),classes=dict(Counter(r[2] for r in rows)))


def rehearse(source, destination, calendar):
    source,destination = Path(source).resolve(),Path(destination).resolve()
    check(not destination.is_relative_to(source) and not destination.exists())
    destination.mkdir(mode=0o700)
    saved,clone = destination/'backup',destination/'candidate'
    cutoff = now()
    before = inventory(source,cutoff)
    backup(source,saved)
    backup(saved,clone)
    check(before==inventory(saved,cutoff)==inventory(clone,cutoff),'BACKUP')
    initialize(clone,calendar,before['lane'],new=False)
    store = Store(clone)
    result = transfer(store)
    check(result==transfer(store) and before['rows']==result['count'],'REPLAY')
    check(before==inventory(clone,cutoff)==inventory(source,cutoff),'DRIFT')
    return dict(before=before,classification=result)
