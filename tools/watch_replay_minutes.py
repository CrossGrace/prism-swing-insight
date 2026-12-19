"""Read-only KIS historical collection for the fixed OCI comparison dates."""
import argparse
import fcntl
import os
import re
from datetime import date, datetime, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile

from mi_service.store import decode, digest, encode, require
from swing_insight.minute_simulator import continuous_session_last_minute
from tools.pointb_local import minute_client
from tools.pointb_patterns import minute

START, END, SPLIT = '2026-09-11', '2026-12-18', '2026-11-06'
BASE = Path.home()/'.local/state/prism-watchlist'


def now():
    return datetime.now(timezone.utc).isoformat()


def save(path, obj):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=path.parent, delete=False) as buf:
        buf.write(encode(obj).encode())
        buf.flush()
        os.fsync(buf.fileno())
    os.replace(buf.name, path)


def read(path):
    return decode(path.read_bytes())


def lock_folder(root, name):
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(not root.is_symlink() and root.stat().st_uid == os.getuid() and not root.stat().st_mode & 0o077)
    lock = (root/name).open('a')
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    return lock


def schedule():
    from swing_insight.__main__ import _krx_minute_sessions
    days = _krx_minute_sessions(date.fromisoformat(START), date.fromisoformat(END))
    require(len(days) == 67 and days[0][0] == START and days[36][0] == SPLIT and days[-1][0] == END)
    return days


def collect(ticker, root, days):
    with lock_folder(root, 'minutes.lock'):
        sessions = []
        receipts = []
        client = None
        for day, opening, closing in days:
            path = root/'receipts'/f'{day}.json'
            last = continuous_session_last_minute(closing)
            if not path.exists():
                if client is None:
                    client = minute_client()
                start = now()
                bars = client.fetch_session_minute_bars(
                    ticker, day, opening=opening, closing=closing, strict_coverage=True)
                rows = [[b.time, b.open, b.high, b.low, b.close, b.volume]
                        for b in bars if b.time <= last]
                require(rows and rows[-1][0] == last)
                rec = dict(ticker=ticker, date=day, requested=start, received=now(),
                           source='KIS', first=opening, last=last, rows=rows)
                save(path, dict(data=rec, sha256=digest(rec)))
            page = read(path)
            rec = page['data']
            require(rec['ticker'] == ticker and rec['date'] == day and rec['first'] == opening
                    and rec['last'] == last and digest(rec) == page['sha256'])
            sessions.append([day, rec['rows']])
            receipts.append([day, page['sha256']])
            print('KIS', day, len(rec['rows']), flush=True)
            save(root/'minutes-progress.json', dict(ticker=ticker, sessions=len(sessions),
                 expected=len(days), through=day, updated=now()))
        data = dict(version=1, ticker=ticker, validationStart=SPLIT, sessions=sessions)
        target = root/'minutes.json'
        if target.exists():
            require(read(target) == data)
        save(root/'minutes-index.json', dict(ticker=ticker, sha256=digest(data), receipts=receipts,
                                           coverage=coverage(sessions, days)))
        # Publish the seed last. A reader that sees it can also verify every receipt.
        if not target.exists():
            save(target, data)


def coverage(sessions, days):
    require([v[0] for v in sessions] == [v[0] for v in days])
    missing = {}
    for (day, rows), (_, first, end) in zip(sessions, days):
        expected = set(range(minute(first), minute(end)-10))
        times = [minute(row[0]) for row in rows]
        require(times and times == sorted(set(times)) and times[-1] == max(expected)
                and set(times) <= expected and times[0] <= min(expected)+1)
        holes = sorted(expected - set(times))
        if holes:
            missing[day] = [f'{m//60:02}{m%60:02}' for m in holes]
    return dict(sessions=len(sessions), bars=sum(len(v) for _, v in sessions),
                missingMinutes=sum(map(len, missing.values())), missing=missing)


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('ticker')
    args = parser.parse_args()
    require(re.fullmatch(r'[0-9]{6}', args.ticker))
    collect(args.ticker, BASE/args.ticker, schedule())
