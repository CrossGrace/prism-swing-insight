"""Offline only. A reviewed normalized ledger is never an HTTP response cache."""
import hashlib
import re
import sqlite3
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from zoneinfo import ZoneInfo

from ..store import day, decode, digest, encode, token
from .core import Fault, check, stamp


def pinned(filename, sha):
    path = Path(filename)
    check(path.is_absolute() and not path.is_symlink() and path.is_file()
          and not path.stat().st_mode & 0o077 and 0 < path.stat().st_size <= 16*1024*1024
          and not any(Path(str(path)+s).exists() for s in ('-wal','-journal')), 'REPLAY_ARCHIVE')
    data = path.read_bytes()
    check(hashlib.sha256(data).hexdigest()==sha, 'REPLAY_ARCHIVE')
    return data


def ledger(spec, target, now):
    """Read only a closed, independently pinned private export."""
    data = pinned(spec['archive'],spec['archive_sha256'])
    # deserialize requires a self-contained rollback-journal export, never a live WAL.
    check(data[:16]==b'SQLite format 3\x00' and data[18:20]==b'\x01\x01', 'REPLAY_ARCHIVE')
    db = sqlite3.connect(':memory:')
    try:
        db.deserialize(data)
        db.execute('PRAGMA trusted_schema=OFF')
        db.execute('PRAGMA query_only=ON')
        db.row_factory = sqlite3.Row
        seq = spec['seq']
        check(type(seq) is int and seq>1,'REPLAY_RECEIPT')
        claim,row = [dict(r) for r in db.execute("""SELECT r.seq,r.source,r.job,r.target,r.day,
            r.vintage,r.at,r.status,r.reason,r.units,d.due_state,d.received_at,d.http_status,
            d.response_sha256,d.session_sha256,d.payload FROM receipts r JOIN daily_attempt_v1 d
            USING(seq) WHERE r.seq IN (?,?) ORDER BY r.seq LIMIT 3""",(seq-1,seq))]
        check(not db.execute('SELECT 1 FROM receipts WHERE job=? AND seq>? LIMIT 1',
                             (row['job'],seq)).fetchone(), 'REPLAY_SUPERSEDED')
    finally:
        db.close()
    series = row['target']
    check(series in ('DGS2','DGS10') and claim['seq']==seq-1 and row['seq']==seq
          and claim['units']==1 and row['units']==0 and claim['payload'] is None
          and claim['received_at'] is None and claim['http_status'] is None
          and claim['status']=='claimed' and claim['reason']=='reserved'
          and row['status']=='complete' and row['reason']=='accepted' and row['http_status']==200
          and row['response_sha256']==spec['response_sha256']
          and re.fullmatch('[a-f0-9]{64}',row['response_sha256'])
          and re.fullmatch('[a-f0-9]{64}',spec['session_sha256']), 'REPLAY_RECEIPT')
    for r in (claim,row):
        check(r['source']=='daily.v1' and r['day']==target and r['target']==series
              and r['job']==digest(['daily.v1',target,series]) and r['vintage']=='initial'
              and r['session_sha256']==spec['session_sha256'] and r['due_state']=='due', 'REPLAY_RECEIPT')
    seen = stamp(row['received_at'])
    point = decode(row['payload'])
    check(stamp(claim['at'])<=seen<=stamp(row['at'])<=now
          and encode(point)==row['payload'] and digest(point)==spec['payload_sha256']
          and set(point)=={'id','source','status','observationDate','realtime_start','value',
                           'capturedAt','publishedAt','url'}
          and point['capturedAt']==seen and point['publishedAt'] is None
          and point['source']=='FRED' and point['id']==series and point['status']=='current'
          and point['url']=='https://fred.stlouisfed.org/series/'+series
          and type(point['value']) in (int,float), 'REPLAY_PAYLOAD')
    return point,claim,row


def reviewed(spec, req, now):
    try:
        check(req['mode']=='backfill' and spec['trusted_export'] is True and set(spec)=={
            'archive','archive_sha256','seq','session_sha256','payload_sha256','response_sha256',
            'trusted_export','proof','proof_sha256','artifact'}, 'REPLAY_EXPORT')
        point,claim,row = ledger(spec,req['target_date'],now)
        proof = spec['proof']
        check(digest(proof)==spec['proof_sha256'] and set(proof)=={
            'kind','evidence_id','published_at','series','observation','vintage','unit','value',
            'url','original_version','artifact_sha256'}
            and proof['kind']=='reviewed_fred_release_v1' and proof['original_version'] is True
            and re.fullmatch('[a-f0-9]{64}',proof['artifact_sha256'])
            and proof['artifact_sha256']!=spec['archive_sha256']
            and proof['url']==point['url'] and proof['series']==point['id']
            and proof['observation']==point['observationDate'] and proof['unit']=='percent'
            and proof['vintage']==point['realtime_start']
            and re.fullmatch(r'-?[0-9]{1,12}(?:\.[0-9]{1,12})?',proof['value'])
            and Decimal(proof['value'])==Decimal(str(point['value'])), 'REPLAY_RELEASE')
        # Independent review establishes authenticity and interpretation.
        # Pin the reviewed original too. Never forward its bytes to the model.
        pinned(spec['artifact'],proof['artifact_sha256'])
        pub = stamp(proof['published_at'])
        central = datetime.fromisoformat(pub).astimezone(ZoneInfo('America/Chicago'))
        check(day(proof['observation'])<=day(proof['vintage'])==central.date().isoformat()
              and pub<=min(req['cutoff_at'],point['capturedAt']), 'REPLAY_RELEASE_TIME')
        export = dict(kind='legacy_normalized',claim=claim,receipt=row,
                      review={k:v for k,v in spec.items() if k not in ('archive','artifact')})
        item = dict(series=point['id'],date=point['observationDate'],value=proof['value'],
                    unit=proof['unit'],realtime_start=proof['vintage'],revision=proof['vintage'],
                    original=point,proof_id=token(proof['evidence_id']),version_verified=True,
                    published_at=pub,legacy_normalized=True)
        return item,export,point['capturedAt']
    except Fault as exc:
        if exc.code.startswith('REPLAY_'):
            raise
        raise Fault('REPLAY_EXPORT') from None
    except (KeyError,TypeError,ValueError,OverflowError,OSError,sqlite3.Error,AttributeError,RecursionError):
        raise Fault('REPLAY_EXPORT') from None
