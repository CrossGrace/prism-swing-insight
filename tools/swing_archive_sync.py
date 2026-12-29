"""Append finished OCI continuous sessions to the retrospective MI chart."""
import argparse
from contextlib import closing
import hashlib
import os
from pathlib import Path
import sqlite3
import tempfile

from mi_service.imports import ingest
from mi_service.locate import locate
from mi_service.store import connect, decode, lane, local_day, now, require
from tools import watch_prices as watch
from tools.watchlist import verify_copy

OCI = '010060'


def recent(store, after, at):
    require(store.config.get('watch_prices') == 1 and store.lane == 'archive')
    require(store.cal.covers(local_day(at)))
    days = watch.daily_due(store, at)
    require(days and after in {s.date for s in days})
    pending = {s.date: watch.labels(s, at) for s in days if s.date > after}
    require(len(pending) <= 10)
    if not pending:
        return []
    batches = {day: [] for day in pending}
    for row in watch.prices(store, OCI, '1m', at):
        day = local_day(row['start'])
        if day in batches:
            stamp = watch.local_time(row['start']).strftime('%H%M%S')
            bar = decode(row['ohlcv'])
            batches[day].append([stamp, *(float(bar[key]) for key in watch.FIELDS)])
    result = []
    for day, rows in sorted(batches.items()):
        expected, times = pending[day], [row[0] for row in rows]
        require(expected and times and times == sorted(set(times)) and set(times) <= set(expected)
                and [times[0], times[-1]] == [expected[0], expected[-1]])
        # A volatility interruption leaves minutes without a trade. They are never filled in.
        # The evening and morning collections may still bring a late one, so such a day waits for the next date.
        if times != expected and day >= local_day(at):
            break
        result.append([day, rows])
    return result


def fingerprint(db):
    h = hashlib.sha256()
    for statement in db.iterdump():
        h.update(statement.encode())
    return h.digest()


def sync(root, apply=False):
    root = locate(root)
    with connect(root, write=apply) as db:
        require(lane(db) == 'archive')
        last = db.execute("""SELECT max(day),max(CASE WHEN slot='1d' THEN day END)
            FROM series WHERE entity='KR.010060' AND source='sessions.v1'""").fetchone()
        require(last[0] and last[0] == last[1])
        sessions = recent(watch.Store(watch.HOME/'market'), last[0], now())
        if not sessions or not apply:
            return [d for d, _ in sessions]
        # Keep one standalone verified snapshot under the writer lock.
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            copy = Path(tmp)/'previous.sqlite'
            verify_copy(root/'mi.sqlite3', copy)
            with closing(sqlite3.connect(copy)) as restored:
                require(fingerprint(restored) == fingerprint(db))
            copy.replace(root/'before-chart-sync.sqlite')
        ingest(db, dict(version=1, ticker=OCI, sessions=sessions), fixture=False)
        return [d for d, _ in sessions]


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--archive', type=Path, required=True)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    os.umask(0o077)
    print('applied' if args.apply else 'pending', sync(args.archive, args.apply))
