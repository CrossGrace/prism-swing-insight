"""Local receipts for three US indices. No credentials or network access in the readers."""
from datetime import date, datetime, timedelta, timezone
import fcntl
import json
import math
import os
from pathlib import Path
import sys
from zoneinfo import ZoneInfo

from tools.display_fred_history import publish, stamp

CODES = ('SP500', 'NASDAQCOM', 'VIXCLS')
SOURCES = {code: (('CBOE', 'KIS', 'FRED') if code == 'VIXCLS' else ('KIS', 'FRED')) for code in CODES}
NY = ZoneInfo('America/New_York')
FILE = 'index-closes.json'
LIMIT = 262144


def require(ok):
    if not ok:
        raise ValueError('invalid index receipt')


def instant(value):
    at = datetime.fromisoformat(value.replace('Z', '+00:00'))
    require(at.strftime('%Y-%m-%dT%H:%M:%SZ') == value and at.tzinfo == timezone.utc)
    return at


def validate(data, cutoff):
    require(set(data) == {'version','checkedAt','series'} and type(data['version']) is int and data['version'] == 1)
    checked = instant(data['checkedAt'])
    require(checked <= cutoff and set(data['series']) == set(CODES))
    for code, entry in data['series'].items():
        require(set(entry) == {'rows','error'} and entry['error'] in (None, 'unavailable'))
        rows = entry['rows']
        require(isinstance(rows, list) and len(rows) <= 120 and (rows or entry['error']))
        prev = None
        for row in rows:
            require(set(row) == {'date','value','source','received'} and row['source'] in SOURCES[code])
            price = row['value']
            require(type(price) in (int,float) and math.isfinite(price) and price > 0)
            day = date.fromisoformat(row['date'])
            require(day.isoformat() == row['date'] and day.weekday() < 5 and (not prev or day < prev))
            received = instant(row['received'])
            closed = datetime(day.year,day.month,day.day,16,15,tzinfo=NY)
            require(closed <= received <= checked)
            prev = day
    return data


def read_closes(display_root, as_of):
    try:
        if not display_root:
            return None
        root = Path(display_root)
        path = root/FILE
        if not root.is_absolute() or root.is_symlink() or path.is_symlink() or not path.is_file():
            return None
        with path.open('rb') as handle:
            raw = handle.read(LIMIT+1)
        require(len(raw) <= LIMIT)
        cutoff = datetime.fromisoformat(as_of.replace('Z','+00:00'))
        require(cutoff.tzinfo is not None)
        return validate(json.loads(raw), cutoff)
    except (OSError, AttributeError, KeyError, ValueError, TypeError, OverflowError, RecursionError):
        return None


def merge(previous, fresh, checked):
    incoming = dict(version=1, checkedAt=checked, series={})
    for code in CODES:
        rows = fresh.get(code, [])
        incoming['series'][code] = dict(rows=rows, error=None if rows else 'unavailable')
    validate(incoming, instant(checked))
    if previous:
        validate(previous, instant(checked))
        for code, entry in incoming['series'].items():
            old = previous['series'][code]['rows']
            merged = {r['date']:r for r in old}
            order = SOURCES[code]
            for row in entry['rows']:
                prior = merged.get(row['date'])
                if not prior or (order.index(row['source']) <= order.index(prior['source'])
                                 and row['received'] >= prior['received']):
                    merged[row['date']] = row
            if old and entry['rows'] and entry['rows'][0]['date'] < old[0]['date']:
                entry['error'] = 'unavailable'
            entry['rows'] = [merged[d] for d in sorted(merged, reverse=True)[:120]]
    return validate(incoming, instant(checked))


def update(root, fetch, clock=stamp):
    require(root.is_absolute() and root.resolve() == root)
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(root.stat().st_uid == os.getuid() and not root.stat().st_mode & 0o077)
    folder = os.open(root, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(folder, fcntl.LOCK_EX | fcntl.LOCK_NB)
        old = read_closes(root, clock())
        require(old is not None or not os.path.lexists(root/FILE))
        fresh = fetch()
        result = merge(old, fresh, clock())
        # Keep the exact inputs of each check even when a later provider corrects a close.
        log = root/'index-receipts'
        log.mkdir(mode=0o700, exist_ok=True)
        require(not log.is_symlink() and log.stat().st_uid == os.getuid() and not log.stat().st_mode & 0o077)
        name = result['checkedAt'].replace(':','')+'.json'
        with (log/name).open('x', encoding='utf-8') as out:
            json.dump(dict(snapshot=result, collected=fresh), out, allow_nan=False, separators=(',',':'))
            out.flush()
            os.fsync(out.fileno())
        publish(root/FILE, result)
        os.fsync(folder)
        return result
    finally:
        os.close(folder)


def main():
    from tools.swing_index_sources import fetch
    os.umask(0o077)
    try:
        result = update(Path(os.environ['PRISM_DISPLAY_FRED_ROOT']), fetch)
        for code, entry in result['series'].items():
            latest = entry['rows'][0] if entry['rows'] else {}
            print(code, latest.get('source'), latest.get('date'), latest.get('received'), entry['error'] or 'ok')
        return int(any(v['error'] for v in result['series'].values()))
    except (KeyError, OSError, ValueError, TypeError, OverflowError) as exc:
        print('Index refresh failed', type(exc).__name__, file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(main())
