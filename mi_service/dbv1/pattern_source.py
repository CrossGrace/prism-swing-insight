"""Bounded read-only adapter for the optional DB1 research score."""
import os
from copy import copy
from pathlib import Path

from ..store import decode, digest, encode, local_day
from . import market
from .core import Store, check, shift
from .pattern_v2 import Session, cases, observe, score
from research.swing.universe import PRIMARY


def scoped(store, ticker, t):
    # The legacy search, context AND feature source must share these bounds.
    # Never pass an unrestricted query to market.prices and filter afterwards.
    d = local_day(t)
    check(ticker in PRIMARY, 'RESEARCH_LOCKED', 403)
    if '2025-12-22' <= d <= ('2026-07-08' if ticker == '005930' else '2026-07-10'):
        first = '2025-12-22'
    elif '2026-09-11' <= d <= '2026-12-18':
        first = '2026-09-11'
    elif d >= '2026-12-23':
        first = '2026-12-23'
    else:
        check(False, 'RESEARCH_LOCKED', 403)
    view = copy(store)
    view.cal = copy(store.cal)
    view.cal.sessions = tuple(x for x in store.cal.sessions if first <= x.date <= d)
    check(view.cal.sessions and view.cal.sessions[-1].date == d, 'NOT_SESSION', 404)
    view.cal.first, view.cal.last = view.cal.sessions[0].date, d
    return view


def _minute(t):
    return ((int(t[11:13])+9) % 24)*60 + int(t[14:16])


def _closes(store, db, ticker, origin, t, sessions):
    # Include only prior days. The query session's closing print cannot enter.
    if len(sessions) < 2:
        return {}
    rows = market.prices(db, ticker, '1d', t, origin, since=sessions[0].open_at,
                         end_cap=sessions[-2].close_at, watch=store.config.get('watch_prices') == 1)
    calendar = {d.close_at: d for d in sessions[:-1]}
    return {calendar[r['end']].date: float(decode(r['ohlcv'])['close']) for r in rows
            if r['end'] in calendar and market._valid(store, db, r, calendar[r['end']].open_at, r['end'])}


def _kospi(store, db, origin, t, sessions):
    # No user-selectable paths, implicit fallback to unrelated stores or network refresh.
    path = os.environ.get('PRISM_PATTERN_KOSPI_ROOT')
    if path:
        check(Path(path).is_absolute() and Path(path).resolve() == Path(path), 'INDEX_ROOT', 503)
        source = Store(path, clock=store.clock)
        check(source.lane == store.lane and 'INDEX.KOSPI' in source.config.get('symbols', ['INDEX.KOSPI']),
              'INDEX_SCOPE', 503)
        with source.read() as index_db:
            return _closes(source, index_db, 'INDEX.KOSPI',
                           'live' if origin == 'receipt' else origin, t, sessions)
    if origin == 'receipt' or 'INDEX.KOSPI' not in store.config.get('symbols', ['INDEX.KOSPI']):
        return {}
    return _closes(store, db, 'INDEX.KOSPI', origin, t, sessions)


def _gaps(db, ticker, t, origin, sessions):
    """Use only independently recorded whole-minute evidence. No guessed halts."""
    result = {}
    if origin == 'reconstructed':
        return result
    first, last = sessions[0].open_at, min(t, sessions[-1].close_at)
    # A KIS exclusion may be a genuine zero print, a correction or an invalid candle.
    rows = db.execute("""
        SELECT b.start,b.end,r.body,r.hash,r.natural_key FROM db1_bars b JOIN db1_raw r USING(id)
        WHERE b.symbol=? AND b.interval='1m' AND b.origin=? AND b.start>=? AND b.end<=?
        AND b.confirmed=0 AND b.end<=b.available AND b.available<=b.written AND b.written<=?
        AND r.source='kis' AND r.origin=b.origin AND r.seen=b.available AND r.available=b.available
        AND NOT EXISTS (SELECT 1 FROM db1_bars x WHERE x.symbol=b.symbol AND x.interval='1m'
            AND x.end=b.end AND x.origin=b.origin AND x.available>=b.available AND x.written<=?
            AND x.id!=b.id)""", (ticker, origin, first, last, t, t))
    for start, end, body, sha, key in rows:
        item = decode(body)
        m = _minute(start)
        if (key == encode([ticker, '1m', start, end, 'unadjusted']) and end == shift(start, 60)
                and digest(item) == sha and isinstance(item, list) and len(item) == 6
                and item[0] == f'{m//60:02}{m%60:02}00' and type(item[5]) is int and item[5] == 0
                and all(type(v) is int and v > 0 for v in item[1:5])):
            result[local_day(start), m] = 'NO_TRADE'
    # Optional archived KRX evidence, keyed independently of the KIS candle.
    rows = db.execute("""SELECT r.body,r.hash,r.natural_key,b.start,b.end FROM db1_raw r
        JOIN db1_bars b USING(id)
        WHERE r.source='KRX' AND r.origin=? AND b.origin=r.origin
        AND b.symbol=? AND b.interval='1m' AND b.confirmed=0 AND b.ohlcv IS NULL
        AND b.start>=? AND b.end<=? AND b.end<=r.seen AND r.seen<=r.available
        AND r.available=b.available AND b.available<=b.written AND b.written<=?""",
        (origin, ticker, first, last, t))
    for body, sha, key, start, end in rows:
        if key != ticker+'/'+start or end != shift(start, 60):
            continue
        d, m = local_day(start), _minute(start)
        item = dict(ticker=ticker, date=d, minute=m, source='KRX', wholeMinute=True, halted=True)
        if (start[17:26] == '00.000000' and
                sha == digest(item) and body == encode(item)):
            result[d, m] = 'HALT'
    return result


def _history(store, db, peer, t, sessions):
    """Peers need verified closed minutes through last month, no search or chart objects."""
    spans = {}
    for d in sessions:
        n = market._minutes(store, d, False)
        if n:
            grid = market._boundaries(d.open_at, n)
            spans.update(zip(grid[1:], grid))
    for r in market._receipt_minutes(db, peer, sessions[0].open_at, sessions[-1].close_at, t):
        end = r['end']
        decoded = []
        if end in spans and market._valid(store, db, r, spans[end], end, decoded=decoded,
                                          parse=market._receipt_ohlcv, receipt_stream=True):
            yield spans[end], decoded[0]


def _tape(store, db, ticker, origin, t, sessions, minutes):
    daily = _closes(store, db, ticker, origin, t, sessions)
    gaps = _gaps(db, ticker, t, origin, sessions)
    by_day = {}

    for start, raw in minutes:
        o, h, low, c, v = raw['open'], raw['high'], raw['low'], raw['close'], raw['volume']
        if type(o) is type(h) is type(low) is type(c) is type(v) is int:
            fields = raw
        elif all(str(n).isdecimal() for n in (o, h, low, c, v)):
            fields = dict(open=int(o), high=int(h), low=int(low), close=int(c), volume=int(v))
        else:
            continue
        by_day.setdefault(start[:10], {})[_minute(start)] = fields
    result = []
    for i, d in enumerate(sessions):
        start = _minute(d.open_at)
        length = market._minutes(store, d, False)
        last = start + (length or 1) - 1
        # A contradictory trade and halt prove neither path. Censor the minute.
        bars = by_day.get(d.date, {})
        proven = []
        for (date, m), reason in gaps.items():
            if date == d.date and start <= m <= last:
                if m in bars:
                    bars.pop(m)
                else:
                    proven.append(dict(minute=m, reason=reason))
        result.append(Session(dict(date=d.date, sessionStartMinute=start, continuousLast=last,
                                   priorCompleteClose=daily.get(sessions[i-1].date) if i else None,
                                   gaps=proven), market_bars=bars))
    return result


def read(store, db, ticker, origin, t, target, minutes):
    sessions = store.cal.sessions[-62:]
    kospi = _kospi(store, db, origin, t, sessions)
    days = _tape(store, db, ticker, origin, t, sessions, minutes)
    at = min(_minute(t)-1, days[-1].last)
    query = observe(ticker, days, len(days)-1, at, kospi)
    pool = {}
    before = query['date'][:7]+'-01'
    if query['status'] == 'OK':
        pool[ticker] = days
        if store.config.get('watch_prices') == 1:
            prior = [d for d in sessions if d.date < before]
            for peer in sorted(set(PRIMARY).intersection(store.config['symbols']) - {ticker}):
                if peer == '005930' and '2026-07-08' < local_day(t) <= '2026-07-10':
                    continue
                if prior:
                    history = _history(store, db, peer, t, prior)
                    pool[peer] = _tape(store, db, peer, origin, t, prior, history)
    result = score(query, cases(pool, kospi, target, before), target)
    return dict(result, at=at, date=query['date'])
