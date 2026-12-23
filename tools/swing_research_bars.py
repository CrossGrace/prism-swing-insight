"""Daily after-close KIS bars for the research-only watchlist symbols. No orders, models or replay.

The registered one-time test period ends on 2026-12-22 and stays closed. Collection starts the
next day and has no end date. This module never requests, reads or reports an earlier day, and
its output holds dates and counts only.
"""
import fcntl
import os

from research.swing.universe import TARGETS
from tools import swing_minute_archive as archive, watch_prices as w

FIRST = '2026-12-23'
STATUS = 'daily-status.json'
BUDGET = 2200  # Lifetime limit shared with the one-time backfill in minute-calls.
DAILY_CALLS = 48  # A normal day needs 16: one token and five pages for each symbol.


class Stop(Exception):
    """A limit, window or lock refusal. It ends the run for every symbol."""


def spent(folder):
    path = folder/'minute-calls'
    return path.stat().st_size if path.exists() else 0


def bounded(root, transport):
    def call(*args, **kwargs):
        try:
            with archive.shared_locks():
                at = w.now()
                folder = root/'daily-calls'/w.local_day(at)
                folder.mkdir(mode=0o700, parents=True, exist_ok=True)
                w.check(spent(folder) < DAILY_CALLS, 'DAILY_ALLOWANCE')
                archive.reserve(root, at, maximum=BUDGET)
                archive.reserve(folder, at, maximum=DAILY_CALLS)
                return transport(*args, **kwargs)
        except w.Fault as exc:
            raise Stop(exc.code) from None
    return call


def stored(store, code, sessions, at):
    """Missing minutes of each stored day, and the latest daily close (None when not a valid bar)."""
    since = w.instant(FIRST+'T00:00:00+09:00')
    with store.read() as db:
        have = dict(db.execute("""SELECT date(start,'+9 hours'),count(DISTINCT start) FROM db1_bars
            WHERE symbol=? AND interval='1m' AND origin='receipt' AND end>? GROUP BY 1""", (code, since)))
        daily = {w.local_day(r['end']): int(w.decode(r['ohlcv'])['close']) if r['confirmed'] else None
                 for r in db.execute("""SELECT end,confirmed,ohlcv FROM db1_bars WHERE symbol=? AND interval='1d'
                     AND origin='receipt' AND end>? ORDER BY available""", (code, since))}
    return {s.date: len(w.labels(s, at))-have[s.date] for s in sessions if s.date in have}, daily


def minutes(store, client, code, session, at):
    wanted, closing = w.labels(session, at), session.close.replace(':', '')+'00'
    rows = client.fetch_session_minute_bars(code, session.date, opening=wanted[0], closing=closing)
    w.append(store, code, '1m', [(session.date, [b.time, b.open, b.high, b.low, b.close, b.volume])
                                 for b in rows if b.time in wanted], w.now())
    # The closing auction is outside the continuous minutes but arrives in the same pages.
    for b in rows:
        if b.time == closing and b.volume > 0:
            raw = w.encode(dict(stck_bsop_date=session.date.replace('-', ''), stck_cntg_hour=closing,
                                stck_prpr=str(int(b.close)), cntg_vol=str(int(b.volume))))
            with store.write() as db:
                db.execute("""INSERT INTO watch_closes SELECT ?,?,?,? WHERE NOT EXISTS (
                    SELECT 1 FROM watch_closes WHERE symbol=? AND day=? AND raw=?)""",
                    (code, session.date, w.now(), raw, code, session.date, raw))


def daily(store, client, code, dates, have):
    missing = [i for i, day in enumerate(dates) if day not in have]
    if missing:
        # Three earlier sessions replace bars that were provisional on their own evening.
        page = dates[max(0, missing[0]-3):][:95]
        rows = w.daily_page(client, code, page)
        w.append(store, code, '1d', sorted(rows.items()), w.now())
        w.check({dates[i] for i in missing} & set(page) <= rows.keys(), 'INCOMPLETE_DAILY')


def publish(root, store, codes, sessions, checked, errors):
    at, dates, symbols = w.now(), [s.date for s in sessions], {}
    for code in TARGETS:
        if code not in codes:
            symbols[code] = dict(result='NOT_ENROLLED', through=None, pending=dates, gaps={})
            continue
        gaps, closes = stored(store, code, sessions, at)
        done = [d for d in dates if d in gaps and d in closes]
        pending = [d for d in dates if d not in done]
        last = done[-1] if done else None
        symbols[code] = dict(result='PENDING' if pending else 'PARTIAL' if any(gaps.values()) else 'OK',
                             error=errors.get(code), through=last, pending=pending,
                             # Whether the daily close equals the 15:30 auction. The price itself stays private.
                             close=w.close_info(store, code, last, at, closes[last])['closeStatus'] if last else None,
                             gaps={d: dict(minutes=n, checked=checked.get((code, d), []))
                                   for d, n in gaps.items() if n})
    report = dict(version=1, as_of=at, first=FIRST, decisionEligible=False, symbols=symbols,
                  callsToday=spent(root/'daily-calls'/w.local_day(at)), callsLeft=BUDGET-spent(root))
    w.save(root/STATUS, report)
    return report


def run():
    root = archive.RESEARCH_ROOT
    codes = archive.research_codes(root)
    w.check(codes and root.resolve() == root and root.stat().st_uid == os.getuid()
            and not root.stat().st_mode & 0o077 and not (root/'run.lock').is_symlink(), 'RESEARCH_NOT_ENROLLED')
    with (root/'run.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        source = w.Store(w.HOME/'market')
        store = archive.roll_calendar(archive.open_archive(root, source, research=True), source)
        at = w.now()
        today = w.local_day(at)
        w.check(store.cal.covers(today), 'CALENDAR_EXPIRED')
        with store.write() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS watch_closes(
              symbol TEXT,day TEXT,received TEXT,raw TEXT,PRIMARY KEY(symbol,day,received))""")
        sessions = [s for s in w.daily_due(store, at) if s.date >= FIRST]
        try:
            old = w.decode((root/STATUS).read_bytes())['symbols']
            checked = {(c, d): g['checked'] for c, r in old.items() for d, g in r['gaps'].items()}
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            checked = {}  # Only the second look at holes depends on it.
        jobs, dates = [], [s.date for s in sessions]
        have = {code: stored(store, code, sessions, at) for code in codes}
        for code in codes:
            if not set(dates) <= have[code][1].keys():
                jobs.append((code, None))
        # Newest first: an old hole must not starve the latest session.
        for session in reversed(sessions):
            for code in codes:
                seen = checked.get((code, session.date), [])
                # A stored day with holes gets one more look on a later date. KIS omits halted minutes.
                if have[code][0].get(session.date, 1) and len(seen) < 2 and today not in seen:
                    jobs.append((code, session))
        errors = {}
        try:
            if jobs:
                client = w.minute_client()
                client._opener = bounded(root, client._opener)
                w.token(client)
            for code, session in jobs:
                try:
                    if session is None:
                        daily(store, client, code, dates, have[code][1])
                    else:
                        minutes(store, client, code, session, at)
                        checked[code, session.date] = [*checked.get((code, session.date), []), today]
                except (w.Fault, ValueError, KeyError, TypeError, OSError) as exc:
                    errors[code] = reason(exc)
                publish(root, store, codes, sessions, checked, errors)
        except Exception as exc:
            errors = dict.fromkeys(codes, reason(exc))
        report = publish(root, store, codes, sessions, checked, errors)
        for code, row in report['symbols'].items():
            print(code, row['result'], 'through', row['through'], 'pending', len(row['pending']),
                  'missing', sum(g['minutes'] for g in row['gaps'].values()), row.get('error') or '', flush=True)
        print('calls', report['callsToday'], 'left', report['callsLeft'], flush=True)
        return int(bool(errors) or any(r['pending'] for r in report['symbols'].values()))


def reason(exc):
    if isinstance(exc, Stop):
        return str(exc)
    return exc.code if isinstance(exc, (w.Fault, w.KISHTTPError)) else type(exc).__name__


if __name__ == '__main__':
    os.umask(0o077)
    try:
        raise SystemExit(run())
    except Exception as exc:
        print('STOPPED', reason(exc), flush=True)
        raise SystemExit(2)
