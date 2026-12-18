"""Versioned KIS inputs and deterministic RGB PNG. No file or network cache."""
import struct
import zlib
from decimal import Decimal, ROUND_HALF_EVEN

from ..store import decode, digest, encode, local_day
from .core import check

PERIODS = (5,20,61,121)
FORMULA = 'sma-decimal-half-even-8.v1'
RENDER = 'close-ohlc-ordinal.v1'


def prices(db, s, interval, t, origin, *, since=None, end_cap=None):
    # Calendar limits bar ends only. Revisions remain visible through the requested as_of.
    end_at = min(t, end_cap) if end_cap is not None else t
    clock = 'r.published' if origin == 'reconstructed' else 'b.available'
    # Bound the search before ranking. Existing chart reads keep their full history.
    scope = '' if since is None else ' AND b.end>?'
    ties = 'r.published' if origin=='reconstructed' else 'b.available,r.seen'
    # Rank visible receipt revisions before dropping quarantined dates. An older
    # confirmed value must not resurface after a later exclusion is written.
    confirmed = '' if origin=='receipt' else ' AND b.confirmed=1'
    if since is not None:
        check((origin in ('live','reconstructed') and interval in ('1m','1d')) or
              (origin=='receipt' and s=='010060' and interval=='1d'))
        # Allow two full 62-session vintages. Never silently truncate revisions.
        visible = 'r.published<=?' if origin=='reconstructed' else 'b.available<=? AND b.written<=?'
        bounds = (s,interval,origin,since,end_at,t) + (() if origin=='reconstructed' else (t,))
        count = db.execute(f"""SELECT count(*) FROM (
            SELECT 1 FROM db1_bars b JOIN db1_raw r USING(id)
            WHERE b.symbol=? AND b.interval=? AND b.origin=?
            {confirmed} AND b.end>? AND b.end<=? AND {visible}
            LIMIT 50001)""", bounds).fetchone()[0]
        check(count <= 50000, 'PATTERN_RANGE_LIMIT', 422)
    args = (s,interval,origin,end_at,t,t) + (() if since is None else (since,))
    extra = '' if since is None else f"""r.source,r.origin AS raw_origin,
        count(*) OVER (PARTITION BY b.end,{ties}) AS simultaneous,"""
    if since is not None and origin=='reconstructed':
        extra += '''EXISTS(SELECT 1 FROM db1_proofs p WHERE p.raw=b.id
                    AND p.published_at=r.published AND p.proof_id IS NOT NULL) AS verified,'''
    return db.execute(f"""WITH eligible AS (
        SELECT b.*,r.seen,r.published,{extra}row_number() OVER (
         PARTITION BY b.end ORDER BY {clock} DESC,r.seen DESC,b.rowid DESC) AS n
        FROM db1_bars b JOIN db1_raw r USING(id)
        WHERE b.symbol=? AND b.interval=? AND b.origin=?{confirmed}
          AND b.end<=? AND {clock}<=? AND (b.origin='reconstructed' OR b.written<=?){scope})
        SELECT * FROM eligible WHERE n=1 AND confirmed=1 ORDER BY end""", args).fetchall()


def version(rows, i):
    inputs = [r['id'] for r in rows[max(0,i-max(PERIODS)+1):i+1]]
    return digest([inputs,FORMULA,RENDER]), inputs


def materialize(db, s, interval, at, origin):
    rows = prices(db,s,interval,at,origin)
    closes = [Decimal(decode(r['ohlcv'])['close']) for r in rows]
    for i,r in enumerate(rows):
        key, inputs = version(rows,i)
        if db.execute('SELECT 1 FROM db1_sets WHERE id=?',(key,)).fetchone():
            continue
        points = {f'SMA{p}': str((sum(closes[i+1-p:i+1])/p).quantize(
            Decimal('0.00000001'), rounding=ROUND_HALF_EVEN)) if i+1 >= p else None for p in PERIODS}
        db.execute('INSERT INTO db1_sets VALUES(?,?,?,?,?,?,?)',
                   (key,r['id'],encode(inputs),FORMULA,encode(points),RENDER,at))


def read(store, db, s, t, origin, q):
    interval = q.get('interval','1d')
    count = int(q.get('bars','120'))
    names = q.get('indicators','SMA20').split(',')
    check(interval in ('1d','1m') and 1 <= count <= 500 and
          len(names) <= len(PERIODS) and set(names) <= {f'SMA{p}' for p in PERIODS})
    rows = prices(db,s,interval,t,origin)
    points,missing = [],set()
    for i in range(max(0,len(rows)-count),len(rows)):
        r = rows[i]
        if interval == '1m' and local_day(r['start']) != local_day(t):
            continue
        key,_ = version(rows,i)
        ready = db.execute('SELECT indicators,ready FROM db1_sets WHERE id=?',(key,)).fetchone()
        if not ready or origin == 'live' and ready[1] > t:
            missing.add('INDICATORS_PENDING')
            ready = None
        values = decode(ready[0]) if ready else {}
        if ready and any(values[name] is None for name in names):
            missing.add('WARMUP')
        points.append(dict(day=local_day(r['start']),start=r['start'],end=r['end'],
            **decode(r['ohlcv']),revision=r['revision'],basis=r['basis'],source='KIS',
            written_at=r['written'],available_at=r['available'],published_at=r['published'],first_seen_at=r['seen'],
            ready_at=ready[1] if ready else None,bar_id=r['id'],snapshot_id=key if ready else None,
            indicators={k:values.get(k) for k in names}))
    check(points,'NO_DATA',404)
    if len(points)<count:
        missing.add('SHORT_RANGE')
    due = [d.date for d in store.cal.sessions if d.close_at <= t][-count:]
    gaps = sorted(set(due)-{p['day'] for p in points}) if interval=='1d' else []
    if gaps:
        missing.add('MISSING_SESSIONS')
    stale = bool(gaps and due[-1] in gaps)
    return dict(points=points,count=len(points),shortfall=count-len(points),gaps=gaps,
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
