"""Collect KIS bars oldest first into an isolated, non-trading research archive."""
from datetime import date, timedelta
import argparse
import fcntl
import os
from pathlib import Path

from tools import watch_prices as w

ROOT = Path.home()/'.local/state/prism-minute-archive'
TICKERS = ('010060', '005850', '005930')
START = '2025-12-22'


def open_archive(root, source):
    path = root/'market'
    w.check(not root.is_symlink() and not path.is_symlink() and root.resolve() == root
            and root.stat().st_uid == os.getuid() and not root.stat().st_mode & 0o077, 'ARCHIVE_SCOPE')
    if not path.exists():
        cfg = dict(source.config, symbols=sorted(TICKERS), minute_research=1)
        w.initialize(path, cfg, 'archive')
    store = w.Store(path)
    w.check(store.config.get('minute_research') == 1 and store.lane == 'archive'
            and store.config['symbols'] == sorted(TICKERS), 'ARCHIVE_ID')
    return store


def collect(store, client, sessions, at, *, limit=None):
    present = {code: w.inventory(store, code, at) for code in TICKERS}
    failures = streak = count = 0
    first = max(START, (date.fromisoformat(w.local_day(at))-timedelta(days=365)).isoformat())
    for session in sessions:
        day = session.date
        if day < first:
            continue
        wanted = w.labels(session, at)
        for code in TICKERS:
            if set(wanted) <= present[code].get(day, set()):
                continue
            if limit is not None and count >= limit:
                return failures
            count += 1
            try:
                w.token(client)
                rows = client.fetch_session_minute_bars(code, day, opening=wanted[0], closing=wanted[-1])
            except (ValueError, OSError) as exc:
                print(day, code, 'MISSING', type(exc).__name__, flush=True)
                streak += 1
                failures += 1
                if streak >= 6:
                    return failures
                continue
            streak = 0
            batch = [(day, [b.time, b.open, b.high, b.low, b.close, b.volume]) for b in rows]
            n = w.append(store, code, '1m', batch, w.now())
            print(day, code, 'appended', n, flush=True)
    if limit is None:
        dates = [s.date for s in sessions if s.date >= '2024-02-01']
        for code in TICKERS:
            have = {w.local_day(r['end']) for r in w.prices(store, code, '1d', at)}
            for i in range(0, len(dates), 90):
                page = dates[i:i+90]
                if set(page) <= have:
                    continue
                try:
                    data = w.daily_page(client, code, page)
                except (ValueError, OSError) as exc:
                    failures += 1
                    print(code, page[0], 'DAILY_MISSING', type(exc).__name__, flush=True)
                    continue
                w.append(store, code, '1d', data.items(), w.now())
    return failures


def audit(store, source, sessions, at):
    result = {}
    for code in TICKERS:
        rows = w.prices(store, code, '1m', at)
        inventory = w.inventory(store, code, at, rows)
        # Restrict comparisons to already-seen dates. No outcomes or prices in this report.
        seen = {r['end']: r['ohlcv'] for r in rows if w.local_day(r['end']) >= '2026-09-11'}
        other = {r['end']: r['ohlcv'] for r in w.prices(source, code, '1m', at) if r['end'] in seen}
        days = {}
        for session in sessions:
            if session.date < START:
                continue
            expected = set(w.labels(session, at))
            missing = expected-inventory.get(session.date, set())
            days[session.date] = dict(expected=len(expected), received=len(expected)-len(missing),
                                      missing=sorted(missing))
        daily = {w.local_day(r['end']) for r in w.prices(store, code, '1d', at)}
        result[code] = dict(days=days, complete=sum(not v['missing'] for v in days.values()),
                            compared=len(other), mismatches=sum(seen[k] != v for k,v in other.items()),
                            daily=len(daily), dailyMissing=[s.date for s in sessions if s.date not in daily])
    return dict(as_of=at, decisionEligible=False, symbols=result)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['collect', 'audit'])
    parser.add_argument('--limit', type=int, help='Bound the number of symbol-days. Skip daily bars.')
    args = parser.parse_args()
    os.umask(0o077)
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (ROOT/'run.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        source = w.Store(w.HOME/'market')
        store = open_archive(ROOT, source)
        at = w.now()
        w.check(store.cal.covers(w.local_day(at)), 'CALENDAR_EXPIRED')
        sessions = w.daily_due(store, at)
        failures = 0
        if args.action == 'collect':
            failures = collect(store, w.minute_client(), sessions, at, limit=args.limit)
        report = audit(store, source, sessions, w.now())
        w.save(ROOT/'coverage.json', report)
        for code, data in report['symbols'].items():
            print(code, data['complete'], '/', len(data['days']), 'daily', data['daily'],
                  'overlap', data['compared'], 'mismatches', data['mismatches'])
        return int(bool(failures or any(r['mismatches'] for r in report['symbols'].values())))


if __name__ == '__main__':
    raise SystemExit(main())
