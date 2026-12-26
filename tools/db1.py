"""DB1: one place, one symbol registry and one read interface for all collected data.

    python -B -m tools.db1 status                  where every store is, what it holds
    python -B -m tools.db1 copy  [--apply]         copy the old stores into DB1 (repeatable, resumable)
    python -B -m tools.db1 on    [--apply]         move every reader and writer to DB1
    python -B -m tools.db1 off   [--apply]         bring new rows back and return to the old places
    python -B -m tools.db1 conflicts               bars whose value differs between two stores
    python -B -m tools.db1 compact [--apply] [store ...]   store the bars in the small form (tools/db1_compact.py)
    python -B -m tools.db1 expand  [--apply] [store ...]   back to the large form, with the rows written since

Without --apply nothing is written. `copy` and `on` never change an old store. DB1 is the folder
prism-agent-db1. Each collector keeps its own SQLite file in it, so that collectors do not wait for
each other and a damaged file does not take the others with it. `connect` reads all files at once.
Output has names, counts, dates and hashes only, never a price.
"""
import argparse
from contextlib import ExitStack, closing, contextmanager
from datetime import datetime
import fcntl
import hashlib
from itertools import combinations, groupby
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
from time import monotonic

from mi_service.locate import DB1, REGISTRY, SWITCH, replace, setting, small
from mi_service.store import APP, encode, now

STATE = Path.home()/'.local/state'
FLOWS = 0x50464c57
# name: (old place, place in DB1, database file). The chart archive's old place is given by the caller.
STORES = {
    'watch': ('prism-watchlist/market', 'stores/watch', 'mi.sqlite3'),
    'minutes': ('prism-minute-archive/market', 'stores/minutes', 'mi.sqlite3'),
    'research': ('prism-minute-archive-research/market', 'stores/research', 'mi.sqlite3'),
    'chart': (None, 'stores/chart', 'mi.sqlite3'),
    'feed': ('prism-feed/flows.sqlite3', 'stores/feed/flows.sqlite3', None),
}
# Already part of DB1. They stay where the morning decision reads them.
FIXED = {'ai': 'archive/mi.sqlite3', 'reference': 'local-feed/reference/mi.sqlite3'}
# Born inside DB1: they have no old place. Each exists after the first run of its collector.
# `connect` opens every store at once and SQLite allows 10: one more store needs another way to be read.
COMPANY = 'stores/company/company.sqlite3'      # tools.company_filings
SUMMARY = 'stores/summary/summary.sqlite3'      # tools.symbol_days
GATHERED = 'stores/gathered/gathered.sqlite3'   # tools.db1_gather
BORN = {'company': COMPANY, 'summary': SUMMARY, 'gathered': GATHERED}
# When two stores hold the same bar, the first store named here answers. All values stay stored.
BARS = ('watch', 'ai', 'minutes', 'research')
# Rows of these tables may change. Every other table only grows.
MUTABLE = {'db1_config', 'db1_runs'}
# One-time test periods (KST days, inclusive). `bars` never returns them.
SEALED = {**dict.fromkeys(('010060', '005850'), [['2026-07-13', '2026-09-10']]),
          **dict.fromkeys(('000660', '009830', '012330'), [['2026-08-11', '2026-12-22']])}
# The small form of a bar store (mi_service/dbv1/compact.sql): these names are views on the table that
# holds their row numbers. The tables behind them are not content of their own.
VIEWS = {'db1_bars': 'bar_rows', 'db1_raw': 'bar_rows', 'db1_sets': 'set_rows'}
INNER = {'bar_rows', 'large_schema', 'set_rows', 'times'}
PRICES = """CREATE TABLE IF NOT EXISTS prices(
  symbol TEXT NOT NULL, trade_at TEXT NOT NULL, volume INTEGER NOT NULL, price INTEGER NOT NULL,
  received_at TEXT NOT NULL, observed_at TEXT NOT NULL, quote TEXT NOT NULL,
  PRIMARY KEY(symbol,trade_at,volume))"""


class Refused(Exception):
    """A condition for the requested change is not met. Nothing was changed."""


def need(ok, reason):
    if not ok:
        raise Refused(reason)


def places(state, chart):
    """{name: (old file, DB1 file)}"""
    result = {}
    for name, (old, new, file) in STORES.items():
        source, target = state/old if old else chart, state/DB1/new
        result[name] = (source/file, target/file) if file else (source, target)
    return result


def chart_place(state, value):
    """The chart archive's old folder: given once, afterwards remembered in the setting or the receipts."""
    known = setting(state/'x')
    if known:
        old = next((old for old, new in known[1]['stores'].items() if new == STORES['chart'][1]), None)
        need(old, 'CHART_PLACE')
        return state/old
    value = value or os.environ.get('PRISM_CHART_ARCHIVE') or receipts(state).get('chart', {}).get('old')
    need(value, 'CHART_PLACE: give --chart or PRISM_CHART_ARCHIVE')
    path = Path(value) if Path(value).is_absolute() else state/value
    need(path.resolve() == path and path.is_relative_to(state), 'CHART_PLACE')
    return path


def receipts(state):
    path = state/DB1/'stores/receipts.json'
    return json.loads(path.read_bytes()) if path.exists() else {}


# ------------------------------------------------------------------- content

def reader(file):
    db = sqlite3.connect(file.resolve().as_uri()+'?mode=ro', uri=True, timeout=5)
    db.execute('BEGIN')
    db.execute('SELECT 1 FROM sqlite_schema LIMIT 1').fetchall()     # The snapshot starts here.
    return db


def tables(db):
    """The names that hold rows. They are the same in the large and the small form."""
    names = {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")}
    return sorted(names-INNER | VIEWS.keys() if small(db) else names)


def fingerprint(db, table, through=None):
    """(rows, hash) of one table in the order of writing, optionally only its first rows."""
    h, count = hashlib.sha256(), 0
    source, number = f'"{table}" t', 't.rowid'
    if table in VIEWS and small(db):
        source, number = f'{VIEWS[table]} n CROSS JOIN {table} t ON t.id=n.id', 'n.n'
    limit = '' if through is None else f' WHERE {number}<={int(through)}'
    for row in db.execute(f'SELECT {number},t.* FROM {source}{limit} ORDER BY {number}'):
        h.update(repr(row).encode())
        count += 1
    return [count, h.hexdigest()]


def content(db):
    schema = sorted(r[0] for r in db.execute("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL"))
    return dict(schema=hashlib.sha256(encode(schema).encode()).hexdigest(),
                tables={name: fingerprint(db, name) for name in tables(db)})


def sound(db, name):
    need(db.execute('PRAGMA application_id').fetchone()[0] == (FLOWS if name == 'feed' else APP), 'WRONG_DATABASE '+name)
    need(db.execute('PRAGMA integrity_check').fetchall() == [('ok',)], 'DAMAGED '+name)
    need(db.execute('PRAGMA foreign_key_check').fetchone() is None, 'BROKEN_LINKS '+name)


def newer(name, old, new):
    """{table: rows only DB1 has}. The old rows must be the unchanged beginning of the DB1 rows."""
    result = {}
    with closing(reader(old)) as a, closing(reader(new)) as b:
        need(set(tables(a)) <= set(tables(b)), 'NOT_A_CONTINUATION '+name)
        for table in tables(b):
            total = b.execute(f'SELECT count(*) FROM "{table}"').fetchone()[0]
            if table not in tables(a):
                result[table] = total
                continue
            before = fingerprint(a, table)
            if table in MUTABLE:
                if before != fingerprint(b, table):
                    result[table] = total
                continue
            last = a.execute(f'SELECT max(rowid) FROM "{table}"').fetchone()[0]
            need(before == fingerprint(b, table, last or 0), f'NOT_A_CONTINUATION {name}.{table}')
            if total != before[0]:
                result[table] = total-before[0]
    return result


# ------------------------------------------------------------------- actions

def copy(state, chart, apply, out=print):
    need(setting(state/'x') is None, 'DB1_IN_USE: a copy would replace newer rows')
    done, todo = receipts(state), places(state, chart)
    size = sum(old.stat().st_size for old, _ in todo.values() if old.is_file())
    for name, (old, new) in todo.items():
        need(old.is_file() and not old.is_symlink(), 'MISSING_STORE '+name)
    need(shutil.disk_usage(state).free > 2*size+256*1024**2, 'DISK_SPACE')
    folder = state/DB1/'stores'
    if apply:
        need((state/DB1).is_dir(), 'MISSING_DB1')
        folder.mkdir(mode=0o700, exist_ok=True)
        lock = (folder/'copy.lock').open('a')
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    for name, (old, new) in todo.items():
        started = monotonic()
        with closing(reader(old)) as source:
            wanted = content(source)
            rows = sum(n for n, _ in wanted['tables'].values())
            if new.exists() and done.get(name, {}).get('content') == wanted:
                with closing(reader(new)) as copied:
                    if content(base_view(copied, name)) == wanted:
                        out(name, 'already copied', rows, 'rows')
                        continue
            if not apply:
                out(name, 'would copy', rows, 'rows', old.stat().st_size//1024**2, 'MB')
                continue
            part = folder/('.part-'+name)
            shutil.rmtree(part, ignore_errors=True)         # Only this tool's own unfinished copy.
            part.mkdir(mode=0o700)
            file = part/new.name
            try:
                with closing(sqlite3.connect(file)) as target:
                    source.backup(target)
                with closing(sqlite3.connect(file)) as target:
                    target.execute('PRAGMA journal_mode=WAL')
                    if name == 'feed':
                        target.execute(PRICES)
                        target.commit()
                file.chmod(0o600)
                with closing(reader(file)) as copied:
                    sound(copied, name)
                    need(content(base_view(copied, name)) == wanted, 'COPY_DIFFERS '+name)
                for extra in ('-wal', '-shm'):
                    file.with_name(file.name+extra).unlink(missing_ok=True)
                with file.open('rb') as stream:
                    os.fsync(stream.fileno())
                aside = folder/('.old-'+name)
                shutil.rmtree(aside, ignore_errors=True)
                if new.parent.exists():
                    new.parent.rename(aside)                # An earlier copy, not yet in use.
                part.rename(new.parent)
                shutil.rmtree(aside, ignore_errors=True)
            except BaseException:
                shutil.rmtree(part, ignore_errors=True)
                raise
        place = old.parent if STORES[name][2] else old
        done[name] = dict(old=place.relative_to(state).as_posix(), content=wanted, at=now(),
                          bytes=new.stat().st_size, seconds=round(monotonic()-started, 1))
        replace(folder/'receipts.json', done)
        out(name, 'copied and equal', rows, 'rows', done[name]['bytes']//1024**2, 'MB', done[name]['seconds'], 's')


class base_view:
    """The copied feed has one table more than its source. Everything else is compared as it is."""
    def __init__(self, db, name):
        self.db, self.hidden = db, name == 'feed'

    def execute(self, sql, *args):
        if self.hidden and 'sqlite_schema' in sql:
            sql = sql.replace('WHERE ', "WHERE name!='prices' AND ")
        return self.db.execute(sql, *args)


@contextmanager
def quiet(state, chart):
    """Hold every collector's own lock, so no store changes while the places are switched."""
    files = [state/'prism-watchlist/watch-prices.lock', state/'prism-watchlist/registry.lock',
             state/'prism-minute-archive/run.lock', state/'prism-minute-archive-research/run.lock',
             state/'prism-feed/collector.lock']
    files += [p.parent/'writer.lock' for name, pair in places(state, chart).items() if name != 'feed' for p in pair]
    with ExitStack() as stack:
        for file in files:
            if not file.parent.is_dir():
                continue
            handle = stack.enter_context(open(file, 'a', opener=lambda p, flags: os.open(p, flags, 0o600)))
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                raise Refused('BUSY '+file.parent.name+'/'+file.name) from None
        yield


def old_versions(known='mi_service/locate.py'):
    """Services whose code does not know DB1. They would keep using the old places after the switch."""
    # Loaded units include every instance that a timer starts, such as prism-watch@sync.
    names = subprocess.run(['systemctl', '--user', 'list-units', '--all', '--no-legend', '--plain', 'prism-*.service'],
                           capture_output=True, text=True, check=True, timeout=20).stdout.splitlines()
    result = []
    for name in sorted(line.split()[0] for line in names if line.strip()):
        shown = subprocess.run(['systemctl', '--user', 'show', name, '-p', 'WorkingDirectory', '-p', 'ExecStart', '--value'],
                               capture_output=True, text=True, check=True, timeout=20).stdout.split()
        paths = {Path(word.lstrip('!').rstrip(';')) for word in shown if word.lstrip('!').startswith('/')}
        # Stage names its version folder as an argument. The code is in main below it.
        if any((folder/'mi_service/store.py').is_file() and not (folder/known).is_file()
               for path in paths for folder in (path, path/'main')):
            result.append(name.removesuffix('.service'))
    return result


def on(state, chart, apply, out=print, versions=old_versions):
    need(setting(state/'x') is None, 'ALREADY_ON')
    done, todo = receipts(state), places(state, chart)
    behind = versions()
    if behind:
        out('services without DB1 support:', *behind)
    watch = json.loads((state/'prism-watchlist/symbols.json').read_bytes())
    with quiet(state, chart):
        for name, (old, new) in todo.items():
            need(name in done and new.is_file(), 'NOT_COPIED '+name)
            with closing(reader(old)) as a, closing(reader(new)) as b:
                same = content(a) == done[name]['content'] == content(base_view(b, name))
            out(name, 'equal' if same else 'CHANGED SINCE COPY')
            need(same or not apply, 'COPY_AGAIN '+name)
        need(not behind or not apply, 'OLD_VERSIONS')
        if not apply:
            return
        replace(state/REGISTRY, dict(version=1, symbols=registry(watch)))
        replace(state/SWITCH, dict(version=1, since=now(), stores={
            done[name]['old']: new for name, (_, new, _) in STORES.items()}))
    out('DB1 is in use. Restart the services that keep running.')


def registry(watch):
    from research.swing.universe import symbols as known
    # The dashboard lists the symbols in this order.
    rows = {code: dict(name=name, role='watch', sealed=SEALED.get(code, [])) for code, name in watch.items()}
    for item in known:
        code, name = item['ticker'], item['name']
        row = rows.setdefault(code, dict(name=name, role='research', sealed=SEALED.get(code, [])))
        need(row['name'] == name, 'NAME '+code)
    return rows


def off(state, chart, apply, out=print):
    need(setting(state/'x') is not None, 'ALREADY_OFF')
    with quiet(state, chart):
        for name, (old, new) in places(state, chart).items():
            if name == 'feed':
                continue            # The old file is still written by the collector and is complete.
            with closing(reader(new)) as db:
                need(not small(db), 'SMALL_FORM '+name+': run expand --apply first')
            need(old.is_file(), 'MISSING_STORE '+name)
            extra = newer(name, old, new)
            out(name, 'new rows in DB1:', sum(extra.values()) if extra else 0)
            if not extra or not apply:
                continue
            saved = state/DB1/'stores/returned'
            saved.mkdir(mode=0o700, exist_ok=True)
            keep = saved/(name+'-'+datetime.now().strftime('%Y%m%d-%H%M%S%f')+'.sqlite')
            with closing(reader(old)) as a, closing(sqlite3.connect(keep)) as b:
                a.backup(b)
            keep.chmod(0o600)
            with closing(reader(new)) as a:
                wanted = content(a)
                with closing(sqlite3.connect(old, timeout=5)) as b:
                    a.backup(b)
            with closing(reader(old)) as b:
                sound(b, name)
                need(content(b) == wanted, 'RETURN_DIFFERS '+name)
            out(name, 'returned, previous file kept as', keep.name)
        if apply:
            (state/SWITCH).unlink()
    if apply:
        out('The old places are in use. Restart the services that keep running.')


def status(state, chart, out=print):
    active, done, drift = setting(state/'x'), receipts(state), False
    out('DB1', 'in use since '+active[1]['since'] if active else 'not in use, old places in use')
    for name, (old, new) in places(state, chart).items():
        file = new if active else old
        if not file.is_file():
            out(name, 'MISSING')
            drift = True
            continue
        with closing(reader(file)) as db:
            rows = {t: db.execute(f'SELECT count(*) FROM "{t}"').fetchone()[0] for t in tables(db)}
            form = ('small form',) if small(db) else ()
        out(name, sum(rows.values()), 'rows', file.stat().st_size//1024**2, 'MB', *form)
        if active and name != 'feed' and old.is_file():
            with closing(reader(old)) as db:
                now_rows = {t: db.execute(f'SELECT count(*) FROM "{t}"').fetchone()[0] for t in tables(db)}
            if now_rows != {t: n for t, (n, _) in done[name]['content']['tables'].items()}:
                out(name, 'WARNING: the old store still receives rows. An old version is running.')
                drift = True
    for name, file in FIXED.items():
        out(name, (state/DB1/file).stat().st_size//1024**2, 'MB, unchanged place')
    for name, file in BORN.items():
        if (state/DB1/file).is_file():
            out(name, (state/DB1/file).stat().st_size//1024**2, 'MB, unchanged place')
    return int(drift)


# ------------------------------------------------------------- read interface

@contextmanager
def connect(state=STATE):
    """All of DB1 in one read-only connection, with the views bars, series, flows and prices.
    Company filings are in company.filings and company.accounts once they have been collected,
    the row per symbol and day of tools.symbol_days is in summary.latest, and US closes, news titles and
    AI decisions are in gathered.series, gathered.news and gathered.decisions.

    Each file is attached under its store name for anything the views leave out. `bars` holds every
    stored version of every bar. Use the function bars() for one answer per bar.
    """
    found = setting(state/'x')
    need(found, 'DB1_NOT_IN_USE')
    files = {name: state/DB1/new/(file or '') for name, (_, new, file) in STORES.items()}
    files.update({name: state/DB1/file for name, file in FIXED.items()})
    files.update({name: state/DB1/file for name, file in BORN.items() if (state/DB1/file).is_file()})
    with closing(sqlite3.connect('file::memory:', uri=True, timeout=5)) as db:
        db.row_factory = sqlite3.Row
        for name, file in files.items():
            db.execute(f'ATTACH ? AS {name}', (file.as_uri()+'?mode=ro',))
        db.execute('CREATE TEMP TABLE symbols(symbol TEXT PRIMARY KEY,name TEXT,role TEXT)')
        db.execute('CREATE TEMP TABLE sealed(symbol TEXT,first TEXT,last TEXT)')
        for code, row in json.loads((state/REGISTRY).read_bytes())['symbols'].items():
            db.execute('INSERT INTO symbols VALUES(?,?,?)', (code, row['name'], row['role']))
            db.executemany('INSERT INTO sealed VALUES(?,?,?)', [(code, *period) for period in row['sealed']])
        db.commit()
        # (view with the row number, its column) of the small form, (table, rowid) of the large form.
        rows = {name: ('db1_received', 'seq') if db.execute(
            f"SELECT 1 FROM {name}.sqlite_schema WHERE name='db1_received'").fetchone() else ('db1_bars', 'rowid') for name in BARS}
        db.execute('CREATE TEMP VIEW bars AS '+' UNION ALL '.join(
            f"""SELECT '{name}' AS store,{rank} AS rank,b.{rows[name][1]} AS seq,b.id,b.symbol,b.interval,b.start,b.end,b.basis,
            b.revision,b.ohlcv,b.confirmed,b.available,b.origin,b.written FROM {name}.{rows[name][0]} b
            WHERE NOT EXISTS (SELECT 1 FROM temp.sealed s WHERE s.symbol=b.symbol
                              AND date(b.start,'+9 hours') BETWEEN s.first AND s.last)"""
            for rank, name in enumerate(BARS)))
        db.execute("""CREATE TEMP VIEW series AS SELECT 'chart' AS store,* FROM chart.series
                      UNION ALL SELECT 'reference',* FROM reference.series""")
        db.execute('CREATE TEMP VIEW flows AS SELECT * FROM feed.observations')
        db.execute('CREATE TEMP VIEW prices AS SELECT * FROM feed.prices')
        db.execute('PRAGMA query_only=ON')
        yield db


NEWEST = """newest AS (SELECT * FROM (SELECT *,row_number() OVER (PARTITION BY store,end
    ORDER BY available DESC,written DESC,seq DESC) AS n FROM bars WHERE symbol=:symbol AND interval=:interval
    AND origin='receipt' AND available<=:at AND written<=:at) WHERE n=1)"""


def bars(db, symbol, interval, at):
    """One row per bar as known at `at`: the newest version in the first store that has the bar.

    A bar this store has excluded stays excluded. A lower store never brings it back.
    """
    return db.execute(f"""WITH {NEWEST} SELECT * FROM (SELECT *,row_number() OVER (PARTITION BY end ORDER BY rank) AS k
        FROM newest) WHERE k=1 AND confirmed=1 ORDER BY end""", dict(symbol=symbol, interval=interval, at=at)).fetchall()


def conflicts(db, at):
    """[(symbol, interval, end, store, other store, fields, 'value' or 'format', hash, other hash)]"""
    result = []
    for symbol, in db.execute('SELECT symbol FROM symbols ORDER BY symbol').fetchall():
        for interval in ('1d', '1m'):
            rows = db.execute(f'WITH {NEWEST} SELECT end,store,ohlcv FROM newest WHERE confirmed=1 ORDER BY end,rank',
                              dict(symbol=symbol, interval=interval, at=at))
            for end, same in groupby(rows, lambda row: row['end']):     # one pass: joining the stores took twenty minutes
                for (_, one, left), (_, two, right) in combinations(same, 2):
                    if left == right:
                        continue
                    x, y = json.loads(left), json.loads(right)
                    fields = sorted(k for k in x.keys() | y.keys() if x.get(k) != y.get(k))
                    value = [k for k in fields if x.get(k) is None or y.get(k) is None or float(x[k]) != float(y[k])]
                    result.append((symbol, interval, end, one, two, value or fields, 'value' if value else 'format',
                                   *(hashlib.sha256(v.encode()).hexdigest()[:12] for v in (left, right))))
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('action', choices=('status', 'copy', 'on', 'off', 'conflicts', 'compact', 'expand'))
    parser.add_argument('stores', nargs='*', metavar='store', help='for compact and expand: watch, minutes, research')
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--state', type=Path, default=STATE)
    parser.add_argument('--chart', help='old folder of the chart archive')
    parser.add_argument('--unaffected', nargs='+', default=[], metavar='SERVICE',
                        help='services checked by hand: they do not use a moved store')
    args = parser.parse_intermixed_args(argv)           # Store names before or after --apply.
    os.umask(0o077)
    try:
        state = args.state.resolve(strict=True)
        if args.action == 'conflicts':
            with connect(state) as db:
                for row in conflicts(db, now()):
                    print(*row[:5], ','.join(row[5]), *row[6:])
            return 0
        # A rehearsal folder is not used by any service.
        def behind(*known):
            return sorted(set(old_versions(*known))-set(args.unaffected)) if state == STATE.resolve() else []
        need(not args.stores or args.action in ('compact', 'expand'), 'STORES: only compact and expand take store names')
        if args.action in ('compact', 'expand'):
            from tools import db1_compact
            db1_compact.convert(state, args.action, args.stores, args.apply, versions=behind)
            if not args.apply:
                print('Nothing was changed. Add --apply to do it.')
            return 0
        chart = chart_place(state, args.chart)
        if args.action == 'status':
            return status(state, chart)
        if args.action == 'on':
            on(state, chart, args.apply, versions=behind)
        else:
            {'copy': copy, 'off': off}[args.action](state, chart, args.apply)
        if not args.apply:
            print('Nothing was changed. Add --apply to do it.')
        return 0
    except Refused as exc:
        print('STOPPED', exc, file=sys.stderr)
        return 2
    except (OSError, sqlite3.Error) as exc:
        print('STOPPED', type(exc).__name__, exc, file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
