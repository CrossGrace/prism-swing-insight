"""R5-LINES, paper only: the evening answers. One row per trading day, written once and never changed.

`asked` is written before the AI session starts, so a second session for the same day is impossible even after a crash.
Every answer carries the digest of the one before it. No network, broker or model is reachable from here.
"""
from contextlib import closing
import os
import sqlite3

from mi_service.store import decode, digest, encode, now, require

FILE = 'prism-r5-lines/answers.sqlite3'
SCHEMA = 'BEGIN IMMEDIATE;CREATE TABLE IF NOT EXISTS asked(day TEXT PRIMARY KEY, at TEXT NOT NULL, packets TEXT NOT NULL);' \
    'CREATE TABLE IF NOT EXISTS answers(day TEXT PRIMARY KEY REFERENCES asked(day), body TEXT NOT NULL, digest TEXT NOT NULL);' + ''.join(
        f"CREATE TRIGGER IF NOT EXISTS {t}_{do.lower()} BEFORE {do} ON {t} BEGIN SELECT RAISE(ABORT,'written once'); END;"
        for t in ('asked', 'answers') for do in ('UPDATE', 'DELETE'))+'COMMIT;'


def write(state, sql, values):
    file = state/FILE
    file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.close(os.open(file, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600))
    with closing(sqlite3.connect(file, timeout=10)) as db, db:
        db.executescript('PRAGMA foreign_keys=ON;PRAGMA recursive_triggers=ON;'+SCHEMA)
        db.execute(sql, values)


def claim(state, day, packets):
    """True once per day: only then may the AI be asked."""
    try:
        write(state, 'INSERT INTO asked VALUES(?,?,?)', (day, now(), digest(packets)))
    except sqlite3.IntegrityError:
        return False
    return True


def put(state, day, body):
    require(body['paperOnly'] is True and body['day'] == day)
    rows = read(state)
    require(not rows or day > max(rows))
    last = digest(rows[max(rows)]) if rows else None
    write(state, 'INSERT INTO answers VALUES(?,?,?)', (day, encode(body), digest([last, body])))


def read(state):
    """{day: body}. A changed or removed row makes all of it unusable."""
    file = state/FILE
    if not file.exists():
        return {}
    with closing(sqlite3.connect(file.as_uri()+'?mode=ro', uri=True, timeout=10)) as db:
        rows = db.execute('SELECT day,body,digest FROM answers ORDER BY day').fetchall()
    result, last = {}, None
    for day, body, saved in rows:
        body = decode(body)
        require(body['day'] == day and body['paperOnly'] is True and saved == digest([last, body]))
        result[day], last = body, digest(body)
    return result


def plan(answers, ticker, day, opened):
    """The plan for one symbol and day out of read(), or None: not asked, failed, refused by the checker, or finished after the open."""
    body = answers.get(day)
    entry = body and body['symbols'].get(ticker)
    if not entry or entry['plan'] is None or not body['completed'] < opened:
        return None
    return entry['plan']
