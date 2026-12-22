"""Isolated retrospective records. No broker, dashboard or operational state."""
from datetime import date, datetime, time, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import sqlite3

from mi_service.store import KST
from research.swing.universe import PRIMARY as CODES

ROOT = Path.home()/'.local/state/prism-swing-news-reconstructed'


def before_open(day):
    return datetime.combine(date.fromisoformat(day), time(8, 40), KST)


def utc():
    return datetime.now(timezone.utc).isoformat()


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'))


def digest(value):
    return sha256(canonical(value).encode()).hexdigest()


def store():
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    if ROOT.resolve() != ROOT or ROOT.stat().st_uid != os.getuid() or ROOT.stat().st_mode & 0o077:
        raise ValueError('PRIVATE_DIRECTORY_REQUIRED')
    path = ROOT/'reconstructed.sqlite3'
    if path.is_symlink():
        raise ValueError('INVALID_DATABASE')
    db = sqlite3.connect(path)
    init(db)
    return db


def init(db):
    db.executescript("""
        CREATE TABLE IF NOT EXISTS requests(
          provider TEXT, day TEXT, reserved TEXT NOT NULL, request_hash TEXT NOT NULL,
          result TEXT, received TEXT, payload TEXT, payload_hash TEXT,
          PRIMARY KEY(provider, day));
        CREATE TABLE IF NOT EXISTS evidence(
          day TEXT, provider TEXT, identity TEXT, published TEXT, received TEXT,
          headline TEXT, source_hash TEXT, origin TEXT DEFAULT 'reconstructed' CHECK(origin='reconstructed'),
          decision_eligible INTEGER DEFAULT 0 CHECK(decision_eligible=0),
          PRIMARY KEY(day,provider,identity));
    """)


def reserve(db, provider, day, request):
    # A committed reservation survives a timeout, failed submission or process crash.
    with db:
        db.execute('INSERT INTO requests(provider,day,reserved,request_hash) VALUES(?,?,?,?)',
                   (provider, day, utc(), digest(request)))


def finish(db, provider, day, result, payload, records):
    received = utc()
    with db:
        update = db.execute('''UPDATE requests SET result=?, received=?, payload=?, payload_hash=?
                             WHERE provider=? AND day=? AND result IS NULL''',
                            (canonical(result), received, canonical(payload), digest(payload), provider, day))
        if update.rowcount != 1:
            raise ValueError('RESERVATION_REQUIRED')
        for identity, published, headline, original in records:
            if published >= before_open(day):
                raise ValueError('FUTURE_MATERIAL')
            db.execute('''INSERT INTO evidence(day,provider,identity,published,received,headline,source_hash)
                          VALUES(?,?,?,?,?,?,?)''',
                       (day, provider, identity, published.isoformat(), received, headline, digest(original)))
