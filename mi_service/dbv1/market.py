"""Versioned KIS inputs and deterministic RGB PNG. No file or network cache."""
import re
import struct
import zlib
from datetime import date, datetime, timedelta
from decimal import Decimal, InvalidOperation, ROUND_HALF_EVEN
from itertools import groupby
from functools import lru_cache

from ..store import decode, digest, encode, local_day
from .core import Fault, check, shift
from .intake import candle

PERIODS = (5,20,61,121)
FORMULA = 'sma-decimal-half-even-8.v1'
RENDER = 'close-ohlc-ordinal.v1'


BAR = 'b.id,b.symbol,b.interval,b.start,b.end,b.basis,b.revision,b.ohlcv,b.confirmed,b.available,b.origin,b.written'
RECEIVED = f"""(SELECT {BAR},b.rowid AS seq,r.seen,r.published,r.source,r.origin AS raw_origin,
    r.available AS raw_available FROM db1_bars b JOIN db1_raw r USING(id))"""


def small(db):
    """The store is in the small form of compact.sql: db1_raw, db1_bars and db1_sets are views without a rowid."""
    return db.execute("SELECT 1 FROM sqlite_schema WHERE type='view' AND name='db1_received'").fetchone() is not None


def received(db):
    """Every bar with its source record. The small form keeps both in one row and has a view for them."""
    return 'db1_received' if small(db) else RECEIVED


def newest(db):
    """ORDER BY of the receipts of one bar. The small form allows only one receipt per bar and time."""
    return 'available DESC' if small(db) else 'available DESC,rowid DESC'


def prices(db, s, interval, t, origin, *, since=None, end_cap=None, watch=False):
    # Calendar limits bar ends only. Revisions remain visible through the requested as_of.
    end_at = min(t, end_cap) if end_cap is not None else t
    clock = 'b.published' if origin == 'reconstructed' else 'b.available'
    # Bound the search before ranking. Existing chart reads keep their full history.
    scope = '' if since is None else ' AND b.end>?'
    ties = 'b.published' if origin=='reconstructed' else 'b.available,b.seen'
    # Rank visible receipt revisions before dropping quarantined dates. An older
    # confirmed value must not resurface after a later exclusion is written.
    confirmed = '' if origin=='receipt' else ' AND b.confirmed=1'
    if since is not None:
        check((origin in ('live','reconstructed') and interval in ('1m','1d')) or
              (origin=='receipt' and s=='010060' and interval=='1d') or
              (origin=='receipt' and watch and interval in ('1m', '1d')))
        # Allow two full 62-session vintages. Never silently truncate revisions.
        visible = 'b.published<=?' if origin=='reconstructed' else 'b.available<=? AND b.written<=?'
        bounds = (s,interval,origin,since,end_at,t) + (() if origin=='reconstructed' else (t,))
        count = db.execute(f"""SELECT count(*) FROM (
            SELECT 1 FROM {received(db)} b
            WHERE b.symbol=? AND b.interval=? AND b.origin=?
            {confirmed} AND b.end>? AND b.end<=? AND {visible}
            LIMIT 50001)""", bounds).fetchone()[0]
        check(count <= 50000, 'PATTERN_RANGE_LIMIT', 422)
    args = (s,interval,origin,end_at,t,t) + (() if since is None else (since,))
    extra = '' if since is None else f"""b.source,b.raw_origin,b.raw_available,
        count(*) OVER (PARTITION BY b.end,{ties}) AS simultaneous,"""
    if since is not None and origin=='reconstructed':
        extra += '''EXISTS(SELECT 1 FROM db1_proofs p WHERE p.raw=b.id
                    AND p.published_at=b.published AND p.proof_id IS NOT NULL) AS verified,'''
    return db.execute(f"""WITH eligible AS (
        SELECT {BAR},b.seen,b.published,{extra}row_number() OVER (
         PARTITION BY b.end ORDER BY {clock} DESC,b.seen DESC,b.seq DESC) AS n
        FROM {received(db)} b
        WHERE b.symbol=? AND b.interval=? AND b.origin=?{confirmed}
          AND b.end<=? AND {clock}<=? AND (b.origin='reconstructed' OR b.written<=?){scope})
        SELECT * FROM eligible WHERE n=1 AND confirmed=1 ORDER BY end""", args).fetchall()


def _receipt_minutes(db, symbol, since, end, t):
    """Stream visible revisions in db1_prices order. No window sort or second count scan."""
    rows = db.execute(f"""SELECT b.end,b.start,b.available,b.seen,b.confirmed,b.id,b.written,b.ohlcv,
                b.source='kis' AND b.raw_origin=b.origin AND b.raw_available=b.available
                AND b.published IS NULL AND b.seen=b.available AND b.basis='unadjusted'
                AND b.end<=b.seen AND b.available<=b.written AS receipt_valid
        FROM {received(db)} b
        WHERE b.symbol=? AND b.interval='1m' AND b.origin='receipt'
          AND b.end>? AND b.end<=? AND b.available<=? AND b.written<=?
        ORDER BY b.end,b.available,b.seq LIMIT 50001""", (symbol,since,end,t,t))
    prior = best = None
    tied = False
    for n, row in enumerate(rows):
        check(n < 50000, 'PATTERN_RANGE_LIMIT', 422)
        stamp = row['end']
        if stamp != prior:
            if best is not None and best['confirmed'] == 1:
                yield dict(best, receipt_valid=0) if tied else best
            prior, best, tied = stamp, row, False
            continue
        # Rank by available, seen, rowid. A conflict at the winning vintage
        # invalidates that minute even when an older revision was confirmed.
        key = row['available'], row['seen'] or ''
        old = best['available'], best['seen'] or ''
        if key >= old:
            best, tied = row, key == old
    if best is not None and best['confirmed'] == 1:
        yield dict(best, receipt_valid=0) if tied else best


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


def _ohlcv(raw):
    values = decode(raw)
    o, h, low, c, v = (Decimal(values[k]) for k in ('open','high','low','close','volume'))
    if (all(n.is_finite() and 0 < n < 10**20 for n in (o,h,low,c,v))
            and low <= min(o,c) <= max(o,c) <= h and v == int(v)):
        return values
    return None


# The receipt writer serializes five ordered, positive integers as JSON
# strings. Whole-token matching preserves the duplicate-key and numeric
# bounds of _ohlcv. Noncanonical records use the original strict decoder.
def _integer_record(value):
    return re.compile('{' + ','.join(f'"{k}":{value}' for k in ('close','high','low','open','volume')) + '}')


_RECEIPT_STRINGS = _integer_record('"([1-9][0-9]{0,19})"')
_RECEIPT_INTS = _integer_record('([1-9][0-9]{0,19})')


def _receipt_ohlcv(raw):
    if isinstance(raw, str):
        match = _RECEIPT_STRINGS.fullmatch(raw) or _RECEIPT_INTS.fullmatch(raw)
        if match:
            c, h, low, o, v = map(int, match.groups())
            return dict(close=c, high=h, low=low, open=o, volume=v) if low <= o <= h and low <= c <= h else None
    return _ohlcv(raw)


def _valid(store, db, row, start, end, *, decoded=None, parse=_ohlcv, receipt_stream=False):
    if receipt_stream:
        # Compact v2 receipt stream checked the same provenance in its SELECT.
        if not row['receipt_valid'] or row['start'] != start or row['end'] != end:
            return False
    elif (row['simultaneous'] != 1 or row['source'] != 'kis' or row['raw_origin'] != row['origin']
            or row['raw_available']!=row['available']
            or (row['origin']=='receipt' and (row['published'] is not None or row['seen']!=row['available']))
            or (row['origin']=='reconstructed' and (not row['published'] or not row['verified']))
            or row['basis'] != ('index_reported' if row['symbol'].startswith('INDEX.') else 'unadjusted') or row['start'] != start or row['end'] != end
            or not end <= row['seen'] <= row['available'] <= row['written']
            or row['published'] and not end <= row['published'] <= row['seen']):
        return False
    elif row['origin']=='reconstructed' and not _proof_matches(store, db, row):
        return False
    try:
        values = parse(row['ohlcv'])
    except (KeyError, ValueError, TypeError, InvalidOperation):
        return False
    if values is None:
        return False
    if decoded is not None:
        decoded.append(values)
    return True


def _minutes(store, day, auction):
    # Only a certified continuous phase can shorten the default 09:00-15:20 profile.
    end = store.continuous.get(day.date)
    if not end:
        if shift(day.open_at,390*60)!=day.close_at:
            return None
        end = shift(day.open_at,380*60)
    if auction:
        end = day.close_at
    return int((datetime.fromisoformat(end)-datetime.fromisoformat(day.open_at)).total_seconds()//60)


@lru_cache(maxsize=16)
def _times(open_time, minutes):
    # Memoize only clock strings, never a payload or date-dependent decision.
    return tuple(shift('2000-01-01'+open_time, j*60)[10:] for j in range(minutes+1))


def _boundaries(opening, minutes):
    if int(opening[11:13])*60 + int(opening[14:16]) + minutes >= 1440:
        return [shift(opening, j*60) for j in range(minutes+1)]
    return [opening[:10]+suffix for suffix in _times(opening[10:], minutes)]


def _groups(store, sessions, interval, t, coverage, dates, auction):
    """Yield a run boundary or a complete calendar bucket of expected source spans."""
    cal = store.cal
    if interval in ('1m','5m'):
        step = int(interval[0])
        for day in sessions:
            yield None
            minutes = _minutes(store,day,auction)
            if minutes is None:
                coverage['unsupported_sessions'].append(day.date)
                continue
            if day.date not in dates and day!=sessions[-1] and shift(day.open_at, minutes*60) < t:
                coverage['expected'] += minutes // step
                coverage['incomplete'] += minutes // step
                continue
            opening = day.open_at
            boundaries = _boundaries(opening, minutes)
            for i in range(0, minutes-step+1, step):
                if boundaries[i+step] > t:
                    break
                yield [(boundaries[j], boundaries[j+1]) for j in range(i, i+step)]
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


def series(store, db, s, t, interval, origin, *, chart=False, minute_values=None):
    # A writer can finish outside calendar coverage. Only closed, certified spans count.
    date_key = local_day(t)
    check(chart or store.cal.session(date_key) or (origin=='receipt' and store.cal.covers(date_key)))
    sessions = [d for d in store.cal.sessions if d.date <= date_key]
    check(sessions and t <= store.clock())
    today = sessions[-1]
    minute = interval in ('1m','5m')
    cutoff = t
    # Preserve the legacy raw 1m chart through the auction. Search uses continuous trading.
    auction = chart and interval=='1m' and not store.config.get('watch_prices')
    if minute:
        minutes = _minutes(store,today,auction)
        if minutes is not None:
            cutoff = min(t, shift(today.open_at,minutes*60))
        sessions = sessions[-1:] if chart else sessions[-62:]
    raw = '1m' if minute else '1d'
    watch = store.config.get('watch_prices')==1 and s in store.config.get('symbols', [])
    receipt_stream = not chart and watch and origin == 'receipt' and interval == '1m' and minute_values is not None
    if receipt_stream:
        rows = list(_receipt_minutes(db, s, sessions[0].open_at, cutoff, t))
    else:
        rows = prices(db, s, raw, t, origin, since=sessions[0].open_at, end_cap=cutoff, watch=watch)
    coverage = dict(first_session=sessions[0].date, sessions=len(sessions), raw_rows=len(rows),
                    raw_interval=raw, expected=0, complete=0, incomplete=0, invalid=0,
                    unsupported_sessions=[], uncertified_weeks=[], eligible=0, constant=0,
                    within_threshold=0, disjoint=0)
    if minute:
        coverage['minutes'] = len(rows)
    by_end = {r['end']: r for r in rows}
    runs, run, expected = [], [], None
    if receipt_stream and all(d.open >= '09:00' for d in sessions):
        # The continuous KRX session then falls within one UTC date.
        dates = {end[:10] for end in by_end}
    else:
        dates = {local_day(r['end']) for r in rows} if minute else set()
    gaps = []
    # Per-request only. Raw proofs and revision checks still run for every row.
    parse = _receipt_ohlcv if receipt_stream else lru_cache(maxsize=256)(_ohlcv)
    for spans in _groups(store, sessions, interval, cutoff, coverage, dates, auction):
        if spans is None:
            run = []
            continue
        expected = spans[-1][1]
        coverage['expected'] += 1
        # A minute has just one component. No reduction or zip is needed.
        single = len(spans) == 1
        bucket = [by_end.get(expected)] if single else [by_end.get(end) for _,end in spans]
        if None in bucket:
            if chart:
                gaps.extend(end for _,end in spans if end not in by_end)
            coverage['incomplete'] += 1
            run = []
            continue
        decoded = []
        if single:
            valid = _valid(store, db, bucket[0], *spans[0], decoded=decoded, parse=parse, receipt_stream=receipt_stream)
            invalid = None if valid else [expected]
        else:
            invalid = [span[1] for r,span in zip(bucket,spans)
                       if not _valid(store, db, r, *span, decoded=decoded, parse=parse)]
        if invalid:
            if chart:
                gaps.extend(invalid)
            coverage['invalid'] += 1
            run = []
            continue
        if not run:
            runs.append(run)
        if minute_values is not None and interval == '1m':
            minute_values.append((spans[0][0], decoded[0]))
        price = decoded[-1]['close']
        ids = [bucket[0]['id']] if single else [r['id'] for r in bucket]
        written = bucket[0]['written'] if single else max(r['written'] for r in bucket)
        run.append(dict(start=spans[0][0], end=expected, close=float(price), price=price,
                        rows=bucket, ids=ids, written=written))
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
    return runs, dict(interval=interval, gaps=gaps, coverage=coverage, expected_end=expected,
                      cutoff=cutoff, status=state)


def version(run, i, interval):
    inputs = [key for bar in run[max(0,i-max(PERIODS)+1):i+1] for key in bar['ids']]
    # Keep the native 1d and 1m version keys readable.
    basis = inputs if interval in ('1m','1d') else [interval, inputs]
    return digest([basis,FORMULA,RENDER]), inputs


def materialize(store, db, s, interval, at, origin, *, required_input=None):
    runs, _ = series(store,db,s,at,interval,origin,chart=True)
    for run in runs:
        closes = [Decimal(bar['price']) for bar in run]
        for i,bar in enumerate(run):
            key, inputs = version(run,i,interval)
            if required_input is not None and required_input not in inputs:
                continue
            if db.execute('SELECT 1 FROM db1_sets WHERE id=?',(key,)).fetchone():
                continue
            points = {f'SMA{p}': str((sum(closes[i+1-p:i+1])/p).quantize(
                Decimal('0.00000001'), rounding=ROUND_HALF_EVEN)) if i+1 >= p else None for p in PERIODS}
            db.execute('INSERT INTO db1_sets VALUES(?,?,?,?,?,?,?)',
                       (key,inputs[-1],encode(inputs),FORMULA,encode(points),RENDER,at))


def aggregate(bar):
    rows = bar['rows']
    values = [decode(r['ohlcv']) for r in rows]
    if len(rows)==1:
        return values[0]
    return dict(open=values[0]['open'],close=values[-1]['close'],
                high=max((v['high'] for v in values),key=Decimal),
                low=min((v['low'] for v in values),key=Decimal),
                volume=str(sum(int(Decimal(v['volume'])) for v in values)))


def read(store, db, s, t, origin, q):
    interval = q.get('interval','1d')
    count = int(q.get('bars','120'))
    names = q.get('indicators','SMA20').split(',')
    check(interval in ('1d','1m','5m','1w') and 1 <= count <= 500 and
          len(names) <= len(PERIODS) and set(names) <= {f'SMA{p}' for p in PERIODS})
    runs, meta = series(store,db,s,t,interval,origin,chart=True)
    selected = [(run,i) for run in runs for i in range(len(run))][-count:]
    points,missing = [],set()
    for run,i in selected:
        bar = run[i]
        rows = bar['rows']
        key,_ = version(run,i,interval)
        ready = db.execute('SELECT indicators,ready FROM db1_sets WHERE id=?',(key,)).fetchone()
        if not ready or origin != 'reconstructed' and ready[1] > t:
            missing.add('INDICATORS_PENDING')
            ready = None
        values = decode(ready[0]) if ready else {}
        if ready and any(values[name] is None for name in names):
            missing.add('WARMUP')
        native = interval in ('1d','1m')
        points.append(dict(day=local_day(bar['start']),start=bar['start'],end=bar['end'],
            **aggregate(bar),revision=rows[0]['revision'] if native else digest(bar['ids']),
            basis=rows[0]['basis'],source='KIS',input_ids=bar['ids'],
            written_at=bar['written'],available_at=max(r['available'] for r in rows),
            published_at=max(r['published'] for r in rows) if all(r['published'] for r in rows) else None,
            first_seen_at=max(r['seen'] for r in rows),ready_at=ready[1] if ready else None,
            bar_id=bar['ids'][0] if native else digest(bar['ids']),snapshot_id=key if ready else None,
            indicators={k:values.get(k) for k in names}))
    check(points,'NO_DATA',404)
    if len(points)<count:
        missing.add('SHORT_RANGE')
    gaps = meta['gaps']
    if len(points)==count:
        gaps = [end for end in gaps if end>points[0]['start']]
    if interval=='1d':
        due = [d.date for d in store.cal.sessions if d.close_at<=t][-count:]
        gaps = sorted(set(due)-{p['day'] for p in points})
    if gaps:
        missing.add('MISSING_MINUTES' if interval in ('1m','5m') else 'MISSING_SESSIONS')
    stale = meta['status']=='stale'
    return dict(points=points,input_hash=digest([k for p in points for k in p['input_ids']]),count=len(points),shortfall=count-len(points),gaps=gaps,
                interval=interval,formula=FORMULA,renderer=RENDER,
                snapshot_ids=[p['snapshot_id'] for p in points],missing=sorted(missing),
                actual_range=[points[0]['start'],points[-1]['end']],
                last_success=max(p['available_at'] for p in points),
                status='stale' if stale else 'partial' if missing else 'complete')


def png(points):
    w,h = max(320,5*len(points)),240
    pixels = [bytearray(b'\xff' * (3*w)) for _ in range(h)]
    values = [float(v) for p in points for v in (p['low'],p['high'],*p['indicators'].values()) if v]
    low,high = min(values),max(values)

    def y(v):
        return h-8-round((float(v)-low)*(h-16)/(high-low or 1))

    def line(x,a,xx,b,color):
        n = max(abs(xx-x),abs(b-a),1)
        for i in range(n+1):
            pos = 3*(x+round((xx-x)*i/n))
            pixels[a+round((b-a)*i/n)][pos:pos+3] = color

    prev = {}
    for i,p in enumerate(points):
        x = int((i+.5)*w/len(points))
        color = b'\xb8\x30\x31' if Decimal(p['close']) >= Decimal(p['open']) else b'\x20\x40\xb0'
        line(x,y(p['low']),x,y(p['high']),color)
        for dx in (-1,0,1):
            line(x+dx,y(p['open']),x+dx,y(p['close']),color)
        for j,(k,v) in enumerate(sorted(p['indicators'].items())):
            if v and k in prev:
                line(*prev[k],x,y(v),bytes([30,100+j*30,45]))
            if v:
                prev[k] = x,y(v)
            else:
                prev.pop(k,None)

    def chunk(name,data):
        return struct.pack('>I',len(data))+name+data+struct.pack('>I',zlib.crc32(name+data))
    return (b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',w,h,8,2,0,0,0))+
            chunk(b'IDAT',zlib.compress(b''.join(b'\0'+row for row in pixels)))+chunk(b'IEND',b''))
