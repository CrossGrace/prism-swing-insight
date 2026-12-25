"""Read-only OCI search and a separate local indicator refresh."""
import math
from decimal import Decimal, ROUND_HALF_EVEN, localcontext

from ..store import decode, digest, encode, local_day
from . import market
from .core import check, shift, stamp

# Window, exclusion horizon, offline reference ceiling (5m still requires an explicit ceiling).
PROFILES = {'1m': (30, 15, .60), '5m': (20, 3, .70), '1d': (20, 5, .75), '1w': (6, 1, .55)}
FORMULA = 'pattern.sma5-mom5.decimal8.v1'


def _shape(bars):
    return _close_shape([bar['close'] for bar in bars])


def _close_shape(values):
    mean = math.fsum(values) / len(values)
    centered = [v - mean for v in values]
    norm = math.hypot(*centered)
    if not norm or min(values) == max(values):
        return None
    # Unit length is z-normalization divided by sqrt(window).
    return [v / norm for v in centered]


def _ids(bars):
    return [key for b in bars for key in b['ids']]


def _evidence(bars):
    return dict(start=bars[0]['start'], end=bars[-1]['end'],
                input_ids=_ids(bars), written_through=max(b['written'] for b in bars), input_hash=digest(_ids(bars)))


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
        if store.config.get('watch_prices') == 1:
            return PROFILES
        check(store.config.get('kis_receipts'), 'RECEIPT_DISABLED')
        return ('1d','1w')
    return PROFILES


def _allowed(store, ticker, origin):
    if store.config.get('watch_prices') == 1:
        return origin == 'receipt' and ticker in store.config.get('symbols', [])
    return ticker == '010060' and ticker in store.config.get('symbols', [ticker])


def refresh(store, t, origin='live', *, ticker='010060'):
    """Explicit local writer. Refresh only current snapshots, never backdate readiness."""
    check(origin in ('live','reconstructed','receipt'))
    t = stamp(t)
    check(_allowed(store, ticker, origin))
    results = {}
    with store.write() as db:
        for interval in _intervals(store, origin):
            runs, meta = market.series(store, db, ticker, t, interval, origin)
            if meta['status'] != 'current':
                results[interval] = meta['status']
                continue
            run = runs[-1]
            key, ids = _snapshot(store, interval, run)
            points = _points([b['price'] for b in run[-6:]])
            if db.execute('SELECT 1 FROM db1_sets WHERE id=?',(key,)).fetchone():
                results[interval] = 'unchanged'
                continue
            db.execute('INSERT INTO db1_sets VALUES(?,?,?,?,?,?,?)',
                       (key,ids[-1],encode(ids),FORMULA,encode(points),interval,store.clock()))
            results[interval] = 'created'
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


def _current(store, db, s, t, interval, origin, minute_values=None):
    runs, meta = market.series(store, db, s, t, interval, origin, minute_values=minute_values)
    if meta['status'] == 'current':
        meta['latest'] = _evidence(runs[-1][-1:])
        meta['indicators'] = _indicators(store, db, interval, runs[-1], t)
    return runs, meta


def read(store, db, s, t, origin, q):
    interval = q.get('interval', '1m' if q.get('score') == 'v2' else None)
    v2 = 'score' in q
    if v2:
        from . import pattern_source
        check(q['score'] == 'v2' and q.get('target','7') in ('3','7'))
        target = int(q.get('target','7'))
        q = {k:v for k,v in q.items() if k not in ('score','target')}
        store = pattern_source.scoped(store, s, t)
    check((origin in ('live','receipt') and 'availability' not in q) or
          (origin=='reconstructed' and q.get('availability')=='published'))
    intervals = _intervals(store, origin)
    check(_allowed(store, s, origin)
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
    minute_values = [] if v2 else None
    runs, result = _current(store, db, s, t, interval, origin, minute_values)
    result.update(availability=q.get('availability','received'), source='KIS', basis='unadjusted', window=window, horizon=horizon,
                  threshold=threshold, limit=limit, metric='z-euclidean-rms.v1', matches=[], query=None,
                  context={k:_current(store,db,s,t,k,origin,minute_values)[1] for k in context})
    if v2:
        if interval != '1m' and '1m' not in context:
            market.series(store, db, s, t, '1m', origin, minute_values=minute_values)
        result['score'] = pattern_source.read(store, db, s, origin, t, target, minute_values)
        result['decisionEligible'] = False
    if interval in ('1m','5m') and result['status']=='stale':
        opening = next(d.open_at for d in reversed(store.cal.sessions) if d.date<=local_day(t))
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
        # Overlapping windows share most closes. Extract once per continuous run.
        closes = [b['close'] for b in run]
        for i in range(len(run)-span+1):
            if run[i+span-1]['end'] > query[0]['start']:
                break
            values = _close_shape(closes[i:i+window])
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
