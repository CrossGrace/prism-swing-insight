"""R1 retrospective source checks. Never mark a reconstruction as a live observation."""
from contextlib import closing
from datetime import date, datetime, timedelta
from hashlib import sha256
from pathlib import Path
import json
import sqlite3

from mi_service.dbv1.legacy_fred import reviewed
from mi_service.locate import locate
from mi_service.store import KST, instant

from .store import before_open, CODES


def valid_date(key):
    if not isinstance(key, str) or date.fromisoformat(key).isoformat() != key:
        raise ValueError('BAD_DATE')
    return key


def development_day(day, code):
    if code not in CODES or not '2025-12-22' <= valid_date(day) <= (
            '2026-07-08' if code == '005930' else '2026-07-10'):
        raise ValueError('OUTSIDE_DEVELOPMENT')


def eligible_days(path: Path):
    """Choose dates before building requests. No intraday results go into a query."""
    result = {}
    with closing(sqlite3.connect(locate(path.resolve()).as_uri()+'?mode=ro', uri=True)) as db:
        db.execute('BEGIN')
        cfg = json.loads(db.execute('SELECT calendar FROM db1_config').fetchone()[0])
        if cfg.get('minute_research') != 1 or sorted(cfg['symbols']) != sorted(CODES):
            raise ValueError('ARCHIVE_ID')
        sessions = [s['date'] for s in cfg['sessions']]
        start = sessions.index('2025-12-22')
        previous = dict(zip(sessions[1:], sessions))
        for code in CODES:
            last = '2026-07-08' if code == '005930' else '2026-07-10'
            if last not in sessions or start == 0:
                raise ValueError('CALENDAR_RANGE')
            prices = {}
            for interval, first in [('1d', sessions[start-1]), ('1m', sessions[start])]:
                rows = db.execute("""SELECT start,ohlcv FROM (
                    SELECT start,ohlcv,confirmed,row_number() OVER
                    (PARTITION BY start ORDER BY available DESC) AS rn
                    FROM db1_bars WHERE symbol=? AND interval=? AND basis='unadjusted' AND
                    origin='receipt' AND start>=? AND start<?)
                    WHERE rn=1 AND confirmed=1 AND ohlcv IS NOT NULL""",
                                  (code, interval, first, last+'T23:59:59'))
                for timestamp, raw in rows:
                    day = timestamp[:10]
                    if interval == '1d':
                        prices[day] = int(json.loads(raw)['close'])
                    else:
                        development_day(day, code)
                        prior = prices.get(previous[day])
                        if prior and 0 < int(json.loads(raw)['low'])*100 <= 94*prior:
                            result.setdefault(day, set()).add(code)
    return {day: sorted(result[day]) for day in sorted(result)}


def dart_available(filing_day, published, sessions):
    """An undated time becomes usable only on the following KRX session."""
    valid_date(filing_day)
    if published is not None:
        stamp = datetime.fromisoformat(instant(published)).astimezone(KST)
        if stamp.date().isoformat() != filing_day:
            raise ValueError('FILING_DATE_MISMATCH')
        return stamp
    later = [valid_date(d) for d in sessions if d > filing_day]
    if not later:
        return None
    return datetime.fromisoformat(min(later)).replace(tzinfo=KST)


def fred_value(spec, day, now):
    """Use only a pinned release and vintage already independently reviewed in DB1."""
    cutoff = before_open(day)
    req = dict(mode='backfill', target_date=day, cutoff_at=instant((cutoff-timedelta(microseconds=1)).isoformat()))
    item, _, _ = reviewed(spec, req, now)
    if not item['version_verified'] or datetime.fromisoformat(item['published_at']) >= cutoff:
        raise ValueError('FRED_VINTAGE_UNPROVEN')
    return dict(origin='reconstructed', decisionEligible=False, series=item['series'], value=item['value'],
                vintage=item['realtime_start'], published=item['published_at'], source=spec['artifact_sha256'])


def reference_candidate(path: Path):
    """First -6% day in the hash-pinned, previously reviewed OCI sample. Never train on it."""
    raw = path.read_bytes()
    if sha256(raw).hexdigest() != '0e4a219a6e48e09173cd03bc9ff62803955a089a2c7226795e9968b67cf90b3c':
        raise ValueError('REFERENCE_MISMATCH')
    for row in json.loads(raw):
        low = min(b['low'] for b in row['bars'])
        if low*100 <= 94*row['priorCompleteClose']:
            return dict(day=row['date'], ticker='010060', cohort='REFERENCE_ONLY')
    return None
