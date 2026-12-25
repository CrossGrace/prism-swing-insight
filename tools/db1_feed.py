"""Record the realtime feed into DB1 beside the order path. Reads two files of the collector, never writes them.

The live executor keeps reading latest.json as before. If this recorder stops, orders and the
collector do not notice. Only DB1 and the flow panel of the dashboard stay behind until it runs again.
- prices: the last live trade of each symbol, looked at once a second. Trades in between are not kept.
- flows: every observation of the collector's flows.sqlite3, with its original number and time.
"""
from contextlib import closing
from datetime import datetime
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import sys
from time import sleep

from mi_service.locate import locate
from mi_service.store import KST
from tools.swing_health import calendar_info

ROOT = Path.home()/'.local/state/prism-feed'
UNTIL = '16:10'         # After the 15:45 flow round. Later rows arrive with the next start.
QUOTE = ('changePct', 'bid1', 'ask1', 'bidQty1', 'askQty1', 'vi', 'halted')


def live_prices(raw):
    """[(symbol, trade time, day volume, price, received, observed, quote)] of trades that count as current."""
    value = json.loads(raw)
    return [(code, row['tradeAt'], row['volume'], row['price'], row['receivedAt'], value['at'],
             json.dumps({k: row.get(k) for k in QUOTE}))
            for code, row in value['symbols'].items()
            if row.get('receivedAt') and row.get('tradeAt') and type(row.get('price')) is int and row['price'] > 0
            and type(row.get('volume')) is int]


def flows(db, source):
    """Copy the observations DB1 does not have yet. The same number must be the same row."""
    last = db.execute('SELECT coalesce(max(id),0) FROM observations').fetchone()[0]
    with closing(sqlite3.connect(source.as_uri()+'?mode=ro', uri=True, timeout=1)) as old:
        if last and old.execute('SELECT * FROM observations WHERE id=?', (last,)).fetchone() != db.execute(
                'SELECT * FROM observations WHERE id=?', (last,)).fetchone():
            raise ValueError('flow stores differ')
        rows = old.execute('SELECT * FROM observations WHERE id>? ORDER BY id', (last,)).fetchall()
    if rows:
        with db:
            db.executemany('INSERT INTO observations VALUES('+','.join('?'*len(rows[0]))+')', rows)
    return len(rows)


def prices(db, path, seen):
    try:
        rows = live_prices(path.read_bytes())
    except FileNotFoundError:
        return 0
    fresh = [row for row in rows if seen.get(row[0]) != row[1:3]]
    if fresh:
        with db:
            db.executemany('INSERT OR IGNORE INTO prices VALUES(?,?,?,?,?,?,?)', fresh)
        seen.update((row[0], row[1:3]) for row in fresh)
    return len(fresh)


def record(root, target, running, pause=sleep):
    """Until `running` ends: prices every second, flows every ten. A busy or unreadable file is tried again."""
    seen, count, failing = {}, [0, 0], None
    with closing(sqlite3.connect(target.as_uri()+'?mode=rw', uri=True, timeout=5)) as db:
        turn = 0
        while True:
            last = not running()
            try:
                count[0] += prices(db, root/'latest.json', seen)
                if last or turn % 10 == 0:
                    count[1] += flows(db, root/'flows.sqlite3')
                failing = None
            except (OSError, sqlite3.OperationalError, json.JSONDecodeError) as exc:
                if failing != type(exc).__name__:
                    failing = type(exc).__name__
                    print('retrying', failing, flush=True)
                if last:
                    raise
            if last:
                return count
            turn += 1
            pause(1)


def closed(at):
    """No trading today, by the calendar of the collector. An unknown calendar records as on a trading day."""
    try:
        return calendar_info(at)[1] is None
    except (OSError, ValueError, KeyError, TypeError, sqlite3.Error):
        return False


def main():
    os.umask(0o077)
    target = locate(ROOT/'flows.sqlite3')
    if target == ROOT/'flows.sqlite3':
        print('DB1 is not in use')
        return 0
    now = datetime.now(KST)
    if closed(now):
        print(now.date(), 'KRX closed')
        return 0
    with (target.parent/'recorder.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print('already recording')
            return 0
        count = record(ROOT, target, lambda: datetime.now(KST).strftime('%H:%M') < UNTIL)
        print('recorded prices', count[0], 'flows', count[1])
    return 0


if __name__ == '__main__':
    sys.exit(main())
