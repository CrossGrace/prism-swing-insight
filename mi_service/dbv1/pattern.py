"""Read-only OCI search and a separate local indicator refresh."""
import math
from datetime import date, timedelta
from decimal import Decimal, InvalidOperation, ROUND_HALF_EVEN, localcontext
from itertools import groupby

from ..store import decode, digest, encode, local_day
from . import market
from .core import Fault, check, shift, stamp
from .intake import candle

# Window, exclusion horizon, offline reference ceiling (5m still requires an explicit ceiling).
PROFILES = {'1m': (30, 15, .60), '5m': (20, 3, .70), '1d': (20, 5, .75), '1w': (6, 1, .55)}
FORMULA = 'pattern.sma5-mom5.decimal8.v1'
CONTINUOUS_MINUTES = 380


def _shape(bars):
    values = [bar['close'] for bar in bars]
    mean = math.fsum(values) / len(values)
    centered = [v - mean for v in values]
    norm = math.hypot(*centered)
    if not norm or min(values) == max(values):
        return None
    # Unit length is z-normalization divided by sqrt(window).
    return [v / norm for v in centered]


def _proof_matches(store, db, row):
    # Approved can attach proof to a nested original. Rebuild the candle from
    # that exact record, never trust normalized wrapper fields on their own.
    # Read one body at a time rather than materializing up to 50k raw payloads.
    body, sha = db.execute('SELECT body,hash FROM db1_raw WHERE id=?', (row['id'],)).fetchone()
    try:
        raw = decode(body)
        if not isinstance(raw, dict) or digest(raw) != sha:
            return False
        bar = candle(store, raw, {'symbols':[row['symbol']]}, row['published'])
    except (Fault, KeyError, TypeError, ValueError, OverflowError, RecursionError, InvalidOperation):
        return False
    fields = ('symbol','interval','start','end','basis','revision','ohlcv','confirmed')
    return bar == tuple(row[k] for k in fields)


def _valid(store, db, row, start, end):
    if (row['simultaneous'] != 1 or row['source'] != 'kis' or row['raw_origin'] != row['origin']
            or (row['origin']=='receipt' and (row['published'] is not None or row['seen']!=row['available']))
            or (row['origin']=='reconstructed' and (not row['published'] or not row['verified']))
            or row['basis'] != 'unadjusted' or row['start'] != start or row['end'] != end
            or not end <= row['seen'] <= row['available'] <= row['written']
            or row['published'] and not end <= row['published'] <= row['seen']):
        return False
    if row['origin']=='reconstructed' and not _proof_matches(store, db, row):
        return False
    try:
        values = decode(row['ohlcv'])
        o, h, low, c, v = (Decimal(values[k]) for k in ('open','high','low','close','volume'))
    except (KeyError, ValueError, TypeError, InvalidOperation):
        return False
    return (all(n.is_finite() and 0 < n < 10**20 for n in (o,h,low,c,v))
            and low <= min(o,c) <= max(o,c) <= h and v == int(v))


def _groups(cal, sessions, interval, t, coverage, dates):
    """Yield a run boundary or a complete calendar bucket of expected source spans."""
    if interval in ('1m','5m'):
        step = int(interval[0])
        for day in sessions:
            yield None
            if shift(day.open_at, 390*60) != day.close_at:
                coverage['unsupported_sessions'].append(day.date)
                continue
            if day.date not in dates and shift(day.open_at, CONTINUOUS_MINUTES*60) < t:
                coverage['expected'] += CONTINUOUS_MINUTES // step
                coverage['incomplete'] += CONTINUOUS_MINUTES // step
                continue
            for i in range(0, CONTINUOUS_MINUTES, step):
                if shift(day.open_at, (i+step)*60) > t:
                    break
                yield [(shift(day.open_at, j*60), shift(day.open_at, (j+1)*60))
                       for j in range(i, i+step)]
    elif interval == '1d':
        for day in sessions:
            if day.close_at <= t:
                yield [(day.open_at, day.close_at)]
    else:
        # Include future calendar entries (never their prices) to identify the final session.
        def monday(day):
            d = date.fromisoformat(day.date)
            return d - timedelta(days=d.weekday())

        for start, group in groupby(cal.sessions, monday):
            days = list(group)
            if days[0].date > sessions[-1].date:
                break
            if str(start) < cal.first or str(start + timedelta(days=4)) > cal.last:
                coverage['uncertified_weeks'].append(str(start))
                yield None
            elif days[-1].close_at <= t:
                yield [(day.open_at, day.close_at) for day in days]


def _series(store, db, s, t, interval, origin):
    today = store.cal.session(local_day(t))
    check(today and t <= store.clock())
    minute = interval in ('1m','5m')
    cutoff = t
    if minute and shift(today.open_at, 390*60) == today.close_at:
        cutoff = min(t, shift(today.open_at, CONTINUOUS_MINUTES*60))
    sessions = [d for d in store.cal.sessions if d.date <= today.date]
    if minute:
        sessions = sessions[-62:]
    raw = '1m' if minute else '1d'
    rows = market.prices(db, s, raw, t, origin, since=sessions[0].open_at, end_cap=cutoff)
    coverage = dict(first_session=sessions[0].date, sessions=len(sessions), raw_rows=len(rows),
                    raw_interval=raw, expected=0, complete=0, incomplete=0, invalid=0,
                    unsupported_sessions=[], uncertified_weeks=[], eligible=0, constant=0,
                    within_threshold=0, disjoint=0)
    if minute:
        coverage['minutes'] = len(rows)
    by_end = {r['end']: r for r in rows}
    runs, run, expected = [], [], None
    dates = {local_day(r['end']) for r in rows} if minute else set()
    for spans in _groups(store.cal, sessions, interval, cutoff, coverage, dates):
        if spans is None:
            run = []
            continue
        expected = spans[-1][1]
        coverage['expected'] += 1
        bucket = [by_end.get(end) for _,end in spans]
        if None in bucket:
            coverage['incomplete'] += 1
            run = []
            continue
        if not all(_valid(store, db, r, *span) for r,span in zip(bucket, spans)):
            coverage['invalid'] += 1
            run = []
            continue
        if not run:
            runs.append(run)
        price = decode(bucket[-1]['ohlcv'])['close']
        run.append(dict(start=spans[0][0], end=expected, close=float(price), price=price,
                        ids=[r['id'] for r in bucket], written=max(r['written'] for r in bucket)))
        coverage['complete'] += 1
    coverage['partial'] = any(coverage[k] for k in
                              ('incomplete','invalid','unsupported_sessions','uncertified_weeks'))
    if minute and (not expected or expected <= today.open_at):
        expected = None
    state = 'current'
    if not rows:
        state = 'no_data'
    elif not expected:
        state = 'insufficient'
    elif not runs or runs[-1][-1]['end'] != expected:
        state = 'stale'
    return runs, dict(interval=interval, coverage=coverage, expected_end=expected,
                      cutoff=cutoff, status=state)


def _ids(bars):
    return [key for b in bars for key in b['ids']]


def _evidence(bars):
    return dict(start=bars[0]['start'], end=bars[-1]['end'],
                written_through=max(b['written'] for b in bars), input_hash=digest(_ids(bars)))


def _snapshot(store, interval, run):
    tail = run[-6:]
    ids = _ids(tail)
    key = digest([FORMULA, store.rev, interval, [b['ids'] for b in tail]])
    return key, ids


def _points(closes):
    with localcontext() as ctx:
        ctx.prec, ctx.rounding = 40, ROUND_HALF_EVEN
        prices = [Decimal(value) for value in closes[-6:]]
        return dict(SMA5=format(sum(prices[-5:])/5,'.8f') if len(prices)>=5 else None,
                    MOM5=format(prices[-1]-prices[0],'.8f') if len(prices)==6 else None)


def _intervals(store, origin):
    if origin=='receipt':
        check(store.config.get('kis_receipts'), 'RECEIPT_DISABLED')
        return ('1d','1w')
    return PROFILES


def refresh(store, t, origin='live'):
    """Explicit local writer. Refresh only current snapshots, never backdate readiness."""
    check(origin in ('live','reconstructed','receipt'))
    t = stamp(t)
    check('010060' in store.config.get('symbols', ['010060']))
    results = {}
    with store.write() as db:
        for interval in _intervals(store, origin):
            runs, meta = _series(store, db, '010060', t, interval, origin)
            if meta['status'] != 'current':
                results[interval] = meta['status']
                continue
            run = runs[-1]
            key, ids = _snapshot(store, interval, run)
            points = _points([b['price'] for b in run[-6:]])
            added = db.execute('INSERT OR IGNORE INTO db1_sets VALUES(?,?,?,?,?,?,?)',
                               (key,ids[-1],encode(ids),FORMULA,encode(points),interval,store.clock()))
            results[interval] = 'created' if added.rowcount else 'unchanged'
    return results


def _indicators(store, db, interval, run, t):
    key, ids = _snapshot(store, interval, run)
    row = db.execute('SELECT indicators,ready FROM db1_sets WHERE id=? AND ready<=?',
                     (key,t)).fetchone()
    values = decode(row[0]) if row else dict(SMA5=None, MOM5=None)
    status = 'pending' if not row else 'warmup' if None in values.values() else 'ready'
    return dict(status=status, source='computed', formula=FORMULA, values=values,
                snapshot_id=key if row else None, ready_at=row[1] if row else None,
                inputs=ids, end=run[-1]['end'])


def _current(store, db, s, t, interval, origin):
    runs, meta = _series(store, db, s, t, interval, origin)
    if meta['status'] == 'current':
        meta['latest'] = _evidence(runs[-1][-1:])
        meta['indicators'] = _indicators(store, db, interval, runs[-1], t)
    return runs, meta


def read(store, db, s, t, origin, q):
    interval = q.get('interval')
    check((origin in ('live','receipt') and 'availability' not in q) or
          (origin=='reconstructed' and q.get('availability')=='published'))
    intervals = _intervals(store, origin)
    check(s == '010060' and s in store.config.get('symbols', [s])
          and interval in intervals and set(q) <= {'interval','threshold','limit','context','window','horizon','availability'})
    default_window, default_horizon, ceiling = PROFILES[interval]
    check(interval != '5m' or 'threshold' in q)
    threshold = float(q.get('threshold',ceiling))
    window = int(q.get('window',default_window))
    horizon = int(q.get('horizon',default_horizon))
    limit = int(q.get('limit','10'))
    check(0 <= threshold <= 2 and 1 <= limit <= 100 and 3 <= window <= 60 and 1 <= horizon <= 30)
    context = q['context'].split(',') if 'context' in q else []
    check(len(context)==len(set(context)) and set(context)<=set(intervals)-{interval})
    runs, result = _current(store, db, s, t, interval, origin)
    result.update(availability=q.get('availability','received'), source='KIS', basis='unadjusted', window=window, horizon=horizon,
                  threshold=threshold, limit=limit, metric='z-euclidean-rms.v1', matches=[], query=None,
                  context={k:_current(store,db,s,t,k,origin)[1] for k in context})
    if interval in ('1m','5m') and result['status']=='stale':
        opening = store.cal.session(local_day(t)).open_at
        if result['expected_end'] < shift(opening, window*int(interval[0])*60):
            result['status'] = 'insufficient'
    if result['status'] != 'current':
        return result
    result['status'] = 'insufficient'
    if len(runs[-1]) < window:
        return result
    query = runs[-1][-window:]
    shape = _shape(query)
    result['query'] = _evidence(query)
    if shape is None:
        return result | dict(status='constant_query')
    return _match(runs, query, shape, result)


def _match(runs, query, shape, result):
    window = result['window']
    span = window + result['horizon']
    coverage = result['coverage']
    candidates = []
    for run in runs:
        for i in range(len(run)-span+1):
            if run[i+span-1]['end'] > query[0]['start']:
                break
            values = _shape(run[i:i+window])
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
        bars = run[i:i+span]
        ends = {b['end'] for b in bars}
        if not used.isdisjoint(ends):
            continue
        used.update(ends)
        coverage['disjoint'] += 1
        if len(result['matches']) < result['limit']:
            result['matches'].append(dict(distance=distance, **_evidence(bars[:window]),
                                          horizon=_evidence(bars[window:])))
    if coverage['eligible']:
        result['status'] = 'matched' if candidates else 'no_match'
    return result


if __name__ == '__main__':
    import argparse
    from .core import Store

    parser = argparse.ArgumentParser(description='Refresh OCI DB v1 indicator snapshots locally')
    parser.add_argument('--root', required=True)
    parser.add_argument('--as-of', required=True)
    parser.add_argument('--origin', choices=('live','reconstructed','receipt'), default='live')
    args = parser.parse_args()
    print(encode(refresh(Store(args.root), args.as_of, args.origin)))
