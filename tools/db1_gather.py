"""US closes, news titles and AI decisions of other jobs, copied into one DB1 store.

    python -B -m tools.db1_gather sync      copy what is new (repeatable, no network)
    python -B -m tools.db1_gather status    what is stored: counts and days only

Reads only files that other jobs have already written and changes none of them. No trading rule reads the store.
Rows are only added. A changed value becomes a new revision and the older one stays.
`received` is when the collecting program got the value: the time in its file, or the time of the file.
`seen` is when this program stored it. What was known at some moment is decided by these two, never by `day`.
"""
import argparse
from contextlib import closing
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import sqlite3
import sys

from mi_service.locate import DB1, REGISTRY, setting
from mi_service.store import day as day_of, digest, instant, now, require
from tools import db1

STATE = Path.home()/'.local/state'
FILE = DB1+'/'+db1.GATHERED
APP = 0x50474154
OCI = '010060'
DAY = '????-??-??'
UNITS = {'SP500': 'pt', 'NASDAQCOM': 'pt', 'VIXCLS': 'pt', 'KOSPI': 'pt', 'DEXKOUS': 'KRW/USD', 'DGS2': '%', 'DGS10': '%',
         'DFEDTARU': '%', 'UNRATE': '%', 'CPIAUCSL': '1982-84=100'}
SCHEMA = f"""
BEGIN IMMEDIATE;
CREATE TABLE series(series TEXT NOT NULL, day TEXT NOT NULL, source TEXT NOT NULL, revision INTEGER NOT NULL,
  value REAL NOT NULL, unit TEXT NOT NULL, received TEXT NOT NULL, seen TEXT NOT NULL,
  PRIMARY KEY(series,day,source,revision)) WITHOUT ROWID;
CREATE TABLE news(symbol TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, day TEXT NOT NULL, published TEXT NOT NULL,
  source TEXT NOT NULL, origin TEXT NOT NULL, received TEXT NOT NULL, seen TEXT NOT NULL,
  PRIMARY KEY(symbol,id,title)) WITHOUT ROWID;
CREATE INDEX news_by_day ON news(symbol,day);
CREATE TABLE packets(symbol TEXT NOT NULL, day TEXT NOT NULL, origin TEXT NOT NULL, revision INTEGER NOT NULL,
  hash TEXT NOT NULL, titles INTEGER NOT NULL, answered INTEGER NOT NULL, flow_day TEXT NOT NULL, foreign_qty INTEGER,
  institution_qty INTEGER, received TEXT NOT NULL, seen TEXT NOT NULL, PRIMARY KEY(symbol,day,origin,revision)) WITHOUT ROWID;
CREATE TABLE decisions(symbol TEXT NOT NULL, day TEXT NOT NULL, policy TEXT NOT NULL, kind TEXT NOT NULL,
  revision INTEGER NOT NULL, hash TEXT NOT NULL, body TEXT NOT NULL, file TEXT NOT NULL, received TEXT NOT NULL,
  seen TEXT NOT NULL, PRIMARY KEY(symbol,day,policy,kind,revision));
CREATE TABLE runs(at TEXT NOT NULL, result TEXT NOT NULL, series INTEGER NOT NULL, news INTEGER NOT NULL,
  packets INTEGER NOT NULL, decisions INTEGER NOT NULL);
PRAGMA application_id={APP};
COMMIT;"""


class Stopped(Exception):
    """The run is not possible. Nothing was written."""


class Files:
    """Reads files of other programs. A damaged one leaves its part unknown and is reported by name."""
    def __init__(self):
        self.damaged = []

    def __call__(self, name, read, *args):
        try:
            return read(*args)
        except (OSError, ValueError, KeyError, TypeError, AttributeError, sqlite3.Error) as exc:
            self.damaged.append(name+' '+type(exc).__name__)


def store(file, app=APP, schema=SCHEMA):
    file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    db = sqlite3.connect(file, timeout=10)
    file.chmod(0o600)
    if not db.execute('SELECT count(*) FROM sqlite_schema').fetchone()[0]:
        db.executescript(schema)
    if db.execute('PRAGMA application_id').fetchone()[0] != app:
        db.close()
        raise Stopped('INVALID_STORE')
    return db


def written(file):
    return datetime.fromtimestamp(file.stat().st_mtime, timezone.utc).isoformat(timespec='microseconds')


# ------------------------------------------------------------------ sources

def close(code, row, source, received):
    require(type(row['value']) in (int, float) and math.isfinite(row['value']))
    return code, day_of(row['date']), source, float(row['value']), instant(received)


def fred(file):
    """[(series, day, source, value, received)] of the hourly FRED file."""
    return [close(name.removeprefix('FRED.'), row, 'FRED', item['received'])
            for name, item in json.loads(file.read_bytes())['series'].items() for row in item['rows']]


def closes(file):
    """The same rows of one check of the US closes: what each provider sent and what was chosen."""
    saved = json.loads(file.read_bytes())
    chosen = {code: item['rows'] for code, item in saved['snapshot']['series'].items()}
    return [close(code, row, row['source'], row['received'])
            for part in (saved['collected'], chosen) for code, rows in part.items() for row in rows]


def packet(body, symbol, day, origin, received, known=()):
    """(series rows, packet row, news rows) of one 08:33 packet."""
    hash = body['inputHash']
    require(hash == digest({k: v for k, v in body.items() if k != 'inputHash'}))
    index, flow = body['numbers'][0], body['flows'][0]
    require(body['ticker'] == symbol and body['day'] == day and index['id'] == 'KIS.0001')
    titles = body['titles']
    # A rebuilt packet was saved only after its title query had been answered. The daily job also saves a packet
    # after a failed query. There an empty list means a day without news only if the job recorded the answer.
    answered = bool(titles) or origin == 'rebuilt' or hash in known
    return ([('KOSPI', index['observedDay'], 'KIS', float(index['value']), received)] if index['value'] else [],
            (symbol, day, origin, hash, len(titles), answered, flow['day'], flow['foreign'], flow['institution'], received),
            [(symbol, row['id'], row['title'], day, instant(row['publishedAt']), 'KIS', origin, received) for row in titles])


def answers(file):
    """The hashes of the packets whose title query the daily job recorded as answered in full."""
    body = json.loads(file.read_bytes())
    require(body['day'] == file.stem)
    return set(body['answered'].values())


def live(file, known):
    body = json.loads(file.read_bytes())
    received = instant(body['receivedAt']) if body['receivedAt'] else written(file)
    return packet(body, file.stem, file.parent.name, 'live', received, known)


def rebuilt(file):
    """The packets collected afterwards for the days before the daily job. Their time is that of the finished file."""
    received = written(file)
    with closing(sqlite3.connect(file.as_uri()+'?mode=ro', uri=True)) as db:
        found = [packet(json.loads(raw), symbol, day, 'rebuilt', received)
                 for symbol, day, raw in db.execute('SELECT ticker,day,payload FROM packets ORDER BY day,ticker')]
        if db.execute("SELECT 1 FROM sqlite_schema WHERE name='index_repairs'").fetchone():
            found.extend(([('KOSPI', day, 'KIS', value, instant(recorded))], None, []) for day, value, recorded in
                         db.execute('SELECT observed_day,value,recorded FROM index_repairs'))
    return found


def decision_files(state):
    """(symbol, day, policy, kind, file). `r5` is the session that sets the ladder, `morning` the one opinion that
    R4, S1 and the R5 confirmation use, `supplement` an opinion asked later for a missed morning."""
    for policy, pattern, symbol in (
            ('r5', 'prism-r5/*/'+DAY, lambda folder: folder.parent.name),
            ('morning', DB1+'/paper/sessions/'+DAY, lambda folder: OCI),
            ('morning', 'prism-watchlist/*/forward/morning/'+DAY, lambda folder: folder.parents[2].name),
            ('supplement', 'prism-watchlist/*/forward/supplements/'+DAY, lambda folder: folder.parents[2].name)):
        for folder in sorted(state.glob(pattern)):
            for file in sorted(folder.rglob('*.json')):
                kind = '.'.join(file.relative_to(folder).with_suffix('').parts)
                yield symbol(folder), folder.name, policy, kind, file


def decision(symbol, day, file):
    """(hash, text) of one saved file, unchanged."""
    raw = file.read_bytes()
    body = json.loads(raw)
    require(not file.is_symlink() and body.get('ticker', symbol) == symbol and body.get('date', day) == day)
    return hashlib.sha256(raw).hexdigest(), raw.decode()


# ------------------------------------------------------------------ rows

def add(db, table, key, value, rest, seen, newer=lambda old: True):
    """1 if `value` differs from the newest stored revision of `key`, else 0. `value` is the columns after the revision."""
    names = [row[1] for row in db.execute(f'PRAGMA table_info({table})')]
    where = ' AND '.join(name+'=?' for name in names[:len(key)])
    columns = ','.join(names[len(key)+1:len(key)+1+len(value)])
    old = db.execute(f'SELECT revision,received,{columns} FROM {table} WHERE {where} ORDER BY revision DESC LIMIT 1', key).fetchone()
    if old and (old[2:] == value or not newer(old[1])):
        return 0
    row = (*key, old[0]+1 if old else 1, *value, *rest, seen)
    db.execute(f"INSERT INTO {table} VALUES({','.join('?'*len(row))})", row)
    return 1


def collect(state, sealed, files):
    """(series rows, packet rows, news rows, decision rows, packets of sealed days) of all source files."""
    folder = state/'prism-display-fred'
    series = files('prism-display-fred/history.json', fred, folder/'history.json') or []
    for file in sorted((folder/'index-receipts').glob('*.json')):
        series.extend(files('index receipt '+file.name, closes, file) or [])
    found, old = [], state/'prism-swing-news-reconstructed/reconstructed.sqlite3'
    if old.is_file():
        found.extend(files('rebuilt packets', rebuilt, old) or [])
    folder, known = state/'prism-kis-titles', set()
    for file in (folder/'answered').glob(DAY+'.json'):
        known.update(files('title answers '+file.stem, answers, file) or ())
    for file in sorted(folder.glob(DAY+'/*.json')):
        found.append(files('packet '+file.parent.name+' '+file.stem, live, file, known) or ([], None, []))
    packets, news, held = [], [], 0
    for index, row, titles in found:
        series.extend(index)
        if row and any(first <= row[1] <= last for first, last in sealed.get(row[0], [])):
            held += 1               # Titles of a sealed test period tell its prices. They stay where they are.
        elif row:
            packets.append(row)
            news.extend(titles)
    decisions = [(symbol, day, policy, kind, *saved, file.relative_to(state).as_posix(), written(file))
                 for symbol, day, policy, kind, file in decision_files(state)
                 if (saved := files('decision '+file.relative_to(state).as_posix(), decision, symbol, day, file))]
    return series, packets, news, decisions, held


def sync(state, at=None):
    """One transaction: a stopped run leaves nothing behind."""
    if not setting(state/'x'):
        raise Stopped('DB1_NOT_IN_USE')
    sealed = {code: row['sealed'] for code, row in json.loads((state/REGISTRY).read_bytes())['symbols'].items()}
    file, files, at = state/FILE, Files(), at or now()
    with closing(store(file)) as db, open(file.with_name('sync.lock'), 'a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Stopped('ALREADY_RUNNING') from None
        series, packets, news, decisions, held = collect(state, sealed, files)
        with db:
            db.execute('BEGIN IMMEDIATE')
            # In the order of receipt. An old file read again is not newer than the stored value, so it changes nothing.
            count = [sum(add(db, 'series', row[:3], row[3:4], (UNITS.get(row[0], ''), row[4]), at,
                             lambda known, received=row[4]: received > known)
                         for row in sorted(series, key=lambda row: row[4])),
                     sum(db.execute('INSERT OR IGNORE INTO news VALUES(?,?,?,?,?,?,?,?,?)', (*row, at)).rowcount for row in news),
                     sum(add(db, 'packets', row[:3], row[3:6], row[6:], at) for row in packets),
                     sum(add(db, 'decisions', row[:4], row[4:5], row[5:], at) for row in decisions)]
            db.execute('INSERT INTO runs VALUES(?,?,?,?,?,?)', (at, 'DAMAGED_INPUT' if files.damaged else 'OK', *count))
    print('new', *(f'{name} {n}' for name, n in zip(('series', 'news', 'packets', 'decisions'), count)), 'sealed packets left out', held)
    for name in files.damaged:
        print('UNREADABLE', name, file=sys.stderr)
    return int(bool(files.damaged))


def status(state):
    file = state/FILE
    if not file.is_file():
        print('NOT_STARTED')
        return 0
    with closing(sqlite3.connect(file.as_uri()+'?mode=ro', uri=True)) as db:
        for table, name in (('series', "series||' '||source"), ('news', 'symbol'), ('packets', "symbol||' '||origin"),
                            ('decisions', "symbol||' '||policy")):
            for row in db.execute(f'SELECT {name},count(*),min(day),max(day) FROM {table} GROUP BY 1 ORDER BY 1'):
                print(table, *row)
        print('last run', *(db.execute('SELECT * FROM runs ORDER BY rowid DESC LIMIT 1').fetchone() or ('none',)))
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('action', choices=('sync', 'status'))
    parser.add_argument('--state', type=Path, default=STATE)
    args = parser.parse_args(argv)
    os.umask(0o077)
    try:
        return {'sync': sync, 'status': status}[args.action](args.state)
    except Stopped as exc:
        print('STOPPED', exc, file=sys.stderr)
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
