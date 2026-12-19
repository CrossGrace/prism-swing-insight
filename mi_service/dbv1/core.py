"""One private extension of a v1 archive. No changes to legacy reader or lane."""
import re
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timedelta
from pathlib import Path

from ..kis_collector import SessionCalendar
from ..store import connect, day, decode, digest, encode, instant, lane, now, require, token

PROFILES = ('macro', 'us', 'domestic', 'fx', 'industry', 'company', 'regulation', 'supply', 'schedule')
SOURCES = ('kis', 'fred', *PROFILES)
VERSION = 'db1.1'
LOCK = threading.RLock()

# Shared by model input selection and snapshot evidence validation. Aliases r/f/p
# refer to raw, fact and proof. Bind the history session day or NULL for detail.
# Never substitute a receipt for a missing publication.
EFFECTIVE_SQL = """CASE
    WHEN (f.event='fr-2026-24863' AND r.source='industry') OR f.event='oci-notice-79' THEN
    CASE WHEN ?=CASE f.event WHEN 'oci-notice-79' THEN '2026-12-11' ELSE '2026-12-09' END
      AND r.origin='reconstructed' AND r.published IS NULL AND f.occurred IS NULL AND p.checked>=r.seen
      AND json_extract(f.detail,'$.time_basis')=json_extract(r.body,'$.time_basis')
      AND json_extract(f.detail,'$.known_by')=json_extract(r.body,'$.known_by')
      AND json_extract(r.body,'$.known_by')<=r.seen
      AND ((f.event='fr-2026-24863' AND f.scope='SECTOR.SOLAR'
            AND json_extract(r.body,'$.time_basis')='gpo_eastern_date_v1'
            AND json_extract(r.body,'$.known_by')='2026-12-09T05:00:00.000000+00:00')
        OR (f.event='oci-notice-79' AND f.scope='010060' AND r.source='company'
            AND p.proof_id=f.event AND r.available=r.seen AND r.seen>json_extract(r.body,'$.marker_floor')
            AND json_extract(r.body,'$.time_basis')='oci_notice_day_v1'
            AND json_extract(r.body,'$.known_by')='2026-12-10T15:00:00.000000+00:00'))
    THEN json_extract(r.body,'$.known_by') END
    WHEN f.event='fed-g17-3993' THEN
    CASE WHEN r.origin='reconstructed' AND r.source='macro' AND f.scope='GLOBAL'
      AND r.published IS NULL AND f.occurred IS NULL AND p.proof_id=f.event
      AND p.checked>=r.available AND r.available>=r.seen
      AND r.seen=json_extract(r.body,'$.release_seen') AND r.available=json_extract(r.body,'$.feed_seen')
      AND json_extract(r.body,'$.time_basis')='fed_g17_available_v1'
      AND json_extract(f.detail,'$.time_basis')='fed_g17_available_v1'
      AND json_extract(r.body,'$.known_by')='2026-12-16T14:15:00.000000+00:00'
      AND json_extract(f.detail,'$.known_by')=json_extract(r.body,'$.known_by')
      AND json_extract(r.body,'$.known_by')<=r.seen
    THEN json_extract(r.body,'$.known_by') END
    WHEN json_extract(f.detail,'$.time_basis')='publisher_archive_v1' THEN
    CASE WHEN r.origin='reconstructed' AND r.source='macro' AND f.scope='GLOBAL'
      AND p.proof_id=json_extract(r.body,'$.publisher_archive.witness.archive_id')
      AND p.checked>=r.available AND r.available=r.seen AND p.published_at=r.published
      AND json_extract(f.detail,'$.known_by')=json_extract(r.body,'$.publisher_archive.known_by')
      AND json_extract(f.detail,'$.known_by') BETWEEN r.published AND r.seen
    THEN json_extract(f.detail,'$.known_by') END
    WHEN r.origin='live' THEN r.available
    WHEN r.published IS NOT NULL THEN r.published
    WHEN r.origin='reconstructed' AND r.source='macro' AND p.checked>=r.seen
     AND f.event='bls-ppi-final-demand-2026-11' AND f.occurred IS NULL
     AND json_extract(r.body,'$.time_basis')='independent_report_v1'
     AND json_extract(f.detail,'$.time_basis')='independent_report_v1'
     AND json_extract(r.body,'$.known_by')=json_extract(f.detail,'$.known_by')
     AND json_extract(r.body,'$.known_by')<=r.seen
    THEN json_extract(r.body,'$.known_by') END"""


class Fault(Exception):
    def __init__(self, code, status=400):
        self.code, self.status = code, status
        super().__init__(code)


def check(ok, code='BAD_REQUEST', status=400):
    if not ok:
        raise Fault(code, status)


def stamp(s):
    check(isinstance(s, str) and re.fullmatch(
        r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)', s))
    return instant(s)


def shift(s, seconds):
    return (datetime.fromisoformat(s) + timedelta(seconds=seconds)).isoformat(timespec='microseconds')


def symbol(s):
    check(isinstance(s, str) and re.fullmatch(r'[0-9]{6}|INDEX\.(KOSPI|KOSDAQ)', s))
    return s


def scopes(s):
    return ['GLOBAL', *(['SECTOR.SOLAR'] if s == '010060' else []), s]


def continuous_phases(calendar, cal):
    ends = {}
    for d, phase in calendar.get('continuous',{}).items():
        session = cal.session(d)
        check(session and isinstance(phase,dict) and set(phase)=={'start','end'})
        start, end = stamp(phase['start']), stamp(phase['end'])
        check(session.open_at==start<end<=session.close_at and end[17:26]=='00.000000','PHASE')
        ends[d] = end
    return ends


def initialize(root, calendar, sandbox, *, new=True):
    cal = SessionCalendar(calendar)
    continuous_phases(calendar,cal)
    for d, entries in calendar.get('due',{}).items():
        check(cal.session(d) and set(entries)<=set(SOURCES))
        for value in entries.values():
            if value is not None:
                check(stamp(value)==value,'NON_UTC_SCHEDULE')
    path = Path(root).resolve()
    check(sandbox in ('fixture', 'archive'))
    with connect(path, write=True, init=sandbox if new else None) as db:
        require(lane(db) == sandbox)
        db.executescript(Path(__file__).with_name('schema.sql').read_text())
        with db:
            db.execute('INSERT INTO db1_config VALUES(?,?,?)', (encode(calendar), digest(calendar), sandbox))


class Store:
    def __init__(self, root, clock=now):
        self.root, self.clock = Path(root), clock
        with self.read() as db:
            cfg, self.rev, self.lane = db.execute('SELECT * FROM db1_config').fetchone()
            require(lane(db) == self.lane and digest(decode(cfg)) == self.rev)
            require(self.lane == 'fixture' or clock is now)
            self.config = decode(cfg)
            self.cal = SessionCalendar(self.config)
            self.continuous = continuous_phases(self.config,self.cal)

    @contextmanager
    def read(self):
        from contextlib import ExitStack
        with ExitStack() as stack:
            try:
                db = stack.enter_context(connect(self.root))
            except (ValueError,OSError,sqlite3.Error):
                raise Fault('STORAGE',503) from None
            yield db

    @contextmanager
    def write(self, lease=None):
        with LOCK, connect(self.root, write=True) as db, db:
            db.execute('PRAGMA foreign_keys=ON')
            db.execute('BEGIN IMMEDIATE')
            if lease:
                self.fence(db, lease)
            yield db
            if lease:
                self.fence(db, lease)

    def fence(self, db, lease):
        check(db.execute('SELECT 1 FROM db1_runs WHERE id=? AND owner=? AND expires>?',
                         (*lease, self.clock())).fetchone(), 'LEASE_LOST', 409)

    def reserve(self, body, version):
        check(set(body) == {'mode','sources','symbols','target_date','cutoff_at','idempotency_key'})
        req = body.copy()
        key = token(req.pop('idempotency_key'))
        check(req['mode'] in ('incremental','backfill','reprocess','validate'))
        for field, allowed in [('symbols', symbol), ('sources', lambda s: s in SOURCES)]:
            values = req[field]
            check(type(values) is list and 1 <= len(values) <= 16 and
                  len(set(values)) == len(values) and all(map(allowed, values)))
            req[field] = sorted(values)
        check(set(req['symbols'])<=set(self.config.get('symbols',['010060','INDEX.KOSPI','INDEX.KOSDAQ'])),
              'UNREGISTERED')
        session = self.cal.session(day(req['target_date']))
        check(session, 'NOT_SESSION')
        t = self.clock()
        req['cutoff_at'] = stamp(req['cutoff_at'])
        check(req['cutoff_at'] <= t and req['cutoff_at'][:10] <= session.close_at[:10])
        from ..store import local_day
        check(local_day(req['cutoff_at']) == session.date)
        req.update(calendar=self.rev, version=version, schema=VERSION)
        rid = digest(req)
        with self.write() as db:
            old = db.execute('SELECT id FROM db1_runs WHERE idem=?', (key,)).fetchone()
            check(not old or old[0] == rid, 'KEY_CONFLICT', 409)
            row = db.execute('SELECT * FROM db1_runs WHERE id=?', (rid,)).fetchone()
            if row:
                check(row['idem'] == key, 'KEY_CONFLICT', 409)
                if row['status'] == 'SUCCEEDED' or row['status'] == 'RUNNING' and row['expires'] > t:
                    return rid, None
                check(row['owner'] < 3, 'RETRY_LIMIT', 409)
                owner = row['owner'] + 1
                db.execute("""UPDATE db1_runs SET owner=?,expires=?,status='RUNNING',
                              finished=NULL,error=NULL WHERE id=?""", (owner, shift(t, 300), rid))
            else:
                owner = 1
                db.execute("INSERT INTO db1_runs VALUES(?,?,?,'RUNNING',?,?,?,NULL,NULL)",
                           (rid,key,encode(req),owner,shift(t,300),t))
            return rid, owner


def quality(db, run, target, at, error=None, attempt=1, **metrics):
    db.execute('INSERT INTO db1_quality VALUES(NULL,?,?,?,?,?,?,?,?)',
               (run,target,VERSION,'FAIL' if error else 'PASS',error,attempt,encode(metrics),at))


def status(db, rid):
    row = db.execute('SELECT * FROM db1_runs WHERE id=?', (rid,)).fetchone()
    check(row, 'NO_RUN', 404)
    result = {k: row[k] for k in ('id','status','owner','started','finished','error')}
    result['history'] = [dict(r) for r in db.execute(
        'SELECT * FROM db1_history WHERE id=? ORDER BY owner',(rid,))]
    result['sources'] = [dict(r) | {'counts': decode(r['counts'])} for r in db.execute(
        'SELECT * FROM db1_attempts WHERE id=? ORDER BY owner,source,page,attempt', (rid,))]
    result['quality'] = [dict(r) for r in db.execute(
        'SELECT target,result,error,attempt,at FROM db1_quality WHERE run=? ORDER BY seq LIMIT 100',(rid,))]
    receipts = db.execute("SELECT metrics FROM db1_quality WHERE run=? AND target='KIS_RECEIPTS' AND attempt=?",
                          (rid,row['owner'])).fetchone()
    if receipts:
        result['receipts'] = decode(receipts[0])
    exempt = db.execute("SELECT metrics FROM db1_quality WHERE run=? AND target='NO_PUBLICATION_EXPECTED' AND attempt=?",
                        (rid,row['owner'])).fetchone()
    result['no_publication_expected'] = decode(exempt[0]) if exempt else {}
    result['pages'] = [dict(r) for r in db.execute(
        'SELECT source,page,received,sha FROM db1_pages WHERE run=? ORDER BY source,page',(rid,))]
    result['reserved_units'] = db.execute(
        'SELECT coalesce(sum(units),0) FROM db1_budget WHERE run=?',(rid,)).fetchone()[0]
    return result
