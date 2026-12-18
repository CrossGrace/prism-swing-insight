"""Read-only OCI close-shape search on a single DB v1 snapshot."""
import math
from datetime import datetime
from decimal import Decimal, InvalidOperation

from ..store import decode, digest, local_day
from . import market
from .core import check, shift

WINDOW, HORIZON, SESSIONS = 20, 3, 62
SPAN = WINDOW + HORIZON
CONTINUOUS_MINUTES = 380


def _shape(bars):
    values = [bar['close'] for bar in bars]
    mean = math.fsum(values) / WINDOW
    centered = [v - mean for v in values]
    norm = math.hypot(*centered)
    if not norm or min(values) == max(values):
        return None
    # Unit length is z-normalization divided by sqrt(window).
    return [v / norm for v in centered]


def _valid(row, start, end):
    if (row['simultaneous'] != 1 or row['source'] != 'kis' or row['raw_origin'] != 'live'
            or row['basis'] != 'unadjusted' or row['start'] != start or row['end'] != end
            or not end <= row['seen'] <= row['available'] <= row['written']
            or row['published'] and not end <= row['published'] <= row['seen']):
        return False
    try:
        values = decode(row['ohlcv'])
        o, h, low, c, v = (Decimal(values[k]) for k in ('open','high','low','close','volume'))
    except (KeyError, ValueError, TypeError, InvalidOperation):
        return False
    return (all(n.is_finite() and 0 < n < 10**20 for n in (o,h,low,c,v))
            and low <= min(o,c) <= max(o,c) <= h and v == int(v))


def _blocks(rows, sessions, t, coverage):
    by_end = {r['end']: r for r in rows}
    runs = []
    for day in sessions:
        # Only standard-duration continuous sessions, including delayed opens.
        if shift(day.open_at, 390*60) != day.close_at:
            coverage['unsupported_sessions'].append(day.date)
            continue
        run = []
        for offset in range(0, CONTINUOUS_MINUTES, 5):
            start = shift(day.open_at, offset*60)
            end = shift(start, 300)
            if end > t:
                break
            coverage['expected'] += 1
            minutes = [by_end.get(shift(start, i*60)) for i in range(1,6)]
            if None in minutes:
                coverage['incomplete'] += 1
                run = []
                continue
            if not all(_valid(r, shift(start,i*60), shift(start,(i+1)*60))
                       for i,r in enumerate(minutes)):
                coverage['invalid'] += 1
                run = []
                continue
            if not run:
                runs.append(run)
            run.append(dict(start=start, end=end, close=float(decode(minutes[-1]['ohlcv'])['close']),
                            ids=[r['id'] for r in minutes], written=max(r['written'] for r in minutes)))
            coverage['complete'] += 1
    return runs


def _evidence(bars):
    return dict(start=bars[0]['start'], end=bars[-1]['end'],
                written_through=max(b['written'] for b in bars),
                input_hash=digest([key for b in bars for key in b['ids']]))


def read(store, db, s, t, origin, q):
    check(s == '010060' and s in store.config.get('symbols', [s]) and origin == 'live'
          and q.get('interval') == '5m' and set(q) <= {'interval','threshold','limit'})
    check('threshold' in q)
    threshold = float(q['threshold'])
    limit = int(q.get('limit','10'))
    check(0 <= threshold <= 2 and 1 <= limit <= 100)
    today = store.cal.session(local_day(t))
    check(today and t <= store.clock())
    # Freeze both the bar boundary and visible revisions, keeping the API as_of intact.
    if shift(today.open_at, 390*60) == today.close_at:
        t = min(t, shift(today.open_at, CONTINUOUS_MINUTES*60))
    sessions = [d for d in store.cal.sessions if d.date <= today.date][-SESSIONS:]
    since = sessions[0].open_at
    rows = market.prices(db, s, '1m', t, origin, since=since)
    coverage = dict(first_session=sessions[0].date, sessions=len(sessions), minutes=len(rows),
                    expected=0, complete=0, incomplete=0, invalid=0, unsupported_sessions=[],
                    eligible=0, constant=0, within_threshold=0, disjoint=0)
    runs = _blocks(rows, sessions, t, coverage)
    coverage['partial'] = bool(coverage['incomplete'] or coverage['invalid']
                               or coverage['unsupported_sessions'])
    result = dict(interval='5m', source='KIS', basis='unadjusted', window=WINDOW,
                  horizon=HORIZON, threshold=threshold, limit=limit, metric='z-euclidean-rms.v1',
                  coverage=coverage, matches=[], query=None, status='insufficient')
    elapsed = (datetime.fromisoformat(t) - datetime.fromisoformat(today.open_at)).total_seconds()
    if not rows:
        return result | dict(status='no_data')
    if today.date in coverage['unsupported_sessions'] or elapsed < WINDOW*300:
        return result
    expected = shift(today.open_at, int(elapsed//300)*300)
    if not runs or runs[-1][-1]['end'] != expected:
        return result | dict(status='stale', expected_end=expected)
    if len(runs[-1]) < WINDOW:
        return result
    query = runs[-1][-WINDOW:]
    shape = _shape(query)
    result['query'] = _evidence(query)
    if shape is None:
        return result | dict(status='constant_query')

    return _match(runs, query, shape, result)


def _match(runs, query, shape, result):
    coverage = result['coverage']
    candidates = []
    for run in runs:
        for i in range(len(run)-SPAN+1):
            if run[i+SPAN-1]['end'] > query[0]['start']:
                break
            values = _shape(run[i:i+WINDOW])
            if values is None:
                coverage['constant'] += 1
                continue
            coverage['eligible'] += 1
            distance = min(2.0, math.dist(values, shape))
            if distance <= result['threshold']:
                candidates.append((distance, run[i]['start'], run, i))
    coverage['within_threshold'] = len(candidates)
    used = set()
    for distance, _, run, i in sorted(candidates, key=lambda c: c[:2]):
        bars = run[i:i+SPAN]
        ends = {b['end'] for b in bars}
        if not used.isdisjoint(ends):
            continue
        used.update(ends)
        coverage['disjoint'] += 1
        if len(result['matches']) < result['limit']:
            result['matches'].append(dict(distance=distance, **_evidence(bars[:WINDOW]),
                                          horizon=_evidence(bars[WINDOW:])))
    if coverage['eligible']:
        result['status'] = 'matched' if candidates else 'no_match'
    return result
