"""Append-only daily and chart vintages. Only the offline writer takes flock."""
import fcntl
import hashlib
import json
import math
import re
import sqlite3
from contextlib import contextmanager, closing, nullcontext
from datetime import date, datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

KST = ZoneInfo("Asia/Seoul")
TABLES = ("market", "sector", "stock", "summary", "series")
VERSION = 1
APP = 0x4D493031


def require(condition):
    if not condition:
        raise ValueError("invalid input")


def day(value):
    require(date.fromisoformat(value).isoformat() == value)
    return value


def instant(value):
    require(re.fullmatch(r"\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d(?::[0-5]\d)?)", value))
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return dt.astimezone(timezone.utc).isoformat(timespec="microseconds")


def now():
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def local_day(at):
    return datetime.fromisoformat(at).astimezone(KST).date().isoformat()


def token(value):
    require(re.fullmatch(r"[A-Za-z0-9_.:-]{1,96}", value))
    return value


def encode(obj):
    return json.dumps(obj, allow_nan=False, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def decode(raw):
    def unique(pairs):
        obj = dict(pairs)
        require(len(obj) == len(pairs))
        return obj

    def invalid(_):
        raise ValueError("non-finite number")

    return json.loads(raw, object_pairs_hook=unique, parse_constant=invalid)


def unsigned(value):
    require(type(value) is int or (isinstance(value, str) and value.isascii() and value.isdecimal()))
    require(int(value) >= 0)
    return int(value)


def digest(obj):
    return hashlib.sha256(encode(obj).encode()).hexdigest()


def migrate(db, lane):
    require(lane in ("fixture", "archive"))
    db.execute("BEGIN IMMEDIATE")
    db.execute(f"PRAGMA application_id={APP}")
    db.execute("CREATE TABLE config(lane TEXT NOT NULL)")
    db.execute("INSERT INTO config VALUES (?)", (lane,))
    db.execute("""CREATE TABLE receipts(
        seq INTEGER PRIMARY KEY, job TEXT, source TEXT, target TEXT, day TEXT,
        vintage TEXT, at TEXT, status TEXT, reason TEXT, units INTEGER)""")
    db.execute("CREATE INDEX jobs ON receipts(job,seq)")
    for table in TABLES:
        db.execute(f"""CREATE TABLE {table}(
            id TEXT PRIMARY KEY, entity TEXT, day TEXT, slot TEXT, source TEXT,
            vintage TEXT, origin TEXT, quality TEXT, captured TEXT, available TEXT,
            inserted TEXT, payload TEXT,
            UNIQUE(entity,day,slot,source,vintage,origin))""")
        db.execute(f"CREATE INDEX {table}_lookup ON {table}(entity,day,slot,available)")
    db.execute("CREATE VIEW records AS " + " UNION ALL ".join(
        f"SELECT '{table}' AS kind,* FROM {table}" for table in TABLES))
    db.execute(f"PRAGMA user_version={VERSION}")
    db.commit()


@contextmanager
def connect(root, *, write=False, init=None):
    root = Path(root)
    if init:
        root.mkdir(mode=0o700, exist_ok=False)
    require(root.is_dir() and not root.is_symlink() and not root.stat().st_mode & 0o077)
    path = root / "mi.sqlite3"
    require(not path.is_symlink())
    with (root / "writer.lock").open("a") if write else nullcontext() as lock:
        if write:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        mode = "rwc" if init else "rw" if write else "ro"
        with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=" + mode,
                                     uri=True, timeout=0.35)) as db:
            db.row_factory = sqlite3.Row
            if init:
                require(write)
                require(db.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal")
                migrate(db, init)
            require(db.execute("PRAGMA application_id").fetchone()[0] == APP)
            version = db.execute("PRAGMA user_version").fetchone()[0]
            # WS0017 adds an indicator table. Never enable a v1 writer on v2.
            if not write and VERSION == 1 and version == 2:
                require(db.execute("SELECT 1 FROM sqlite_master WHERE type='table' "
                                   "AND name='daily_indicator_points'").fetchone())
            else:
                require(version == VERSION)
            if not write:
                db.execute("PRAGMA query_only=ON")
                db.execute("BEGIN")
            yield db


def lane(db):
    return db.execute("SELECT lane FROM config").fetchone()[0]


def backup(root, destination):
    with connect(root) as db:
        dest = Path(destination)
        dest.mkdir(mode=0o700, exist_ok=False)
        with closing(sqlite3.connect(dest / "mi.sqlite3")) as copy:
            db.backup(copy)
            require(copy.execute("PRAGMA integrity_check").fetchone()[0] == "ok")


def minute_event(date_key, slot):
    require(re.fullmatch(r"1m:[0-9]{4}00", slot))
    return instant(f"{date_key}T{slot[3:5]}:{slot[5:7]}:00+09:00")


def bar(values):
    require(len(values) == 5 and all(type(v) in (int, float) and math.isfinite(v) for v in values))
    o, h, low, c, volume = values
    require(0 < low <= min(o, c) <= max(o, c) <= h and volume >= 0)
    return dict(zip(("open", "high", "low", "close", "volume"), values))


def put(db, kind, entity, date_key, source, vintage, origin, captured, available,
        payload, slot="daily", quality="complete"):
    require(kind in TABLES and origin in ("fixture", "late", "reconstructed", "observed"))
    require((lane(db) == "fixture") == (origin == "fixture"))
    require(quality in ("complete", "partial", "missing", "error"))
    key = (token(entity), day(date_key), token(slot), token(source), token(vintage), origin)
    captured, available = instant(captured), instant(available)
    require(captured <= available and date_key <= local_day(available))
    if kind == "series" and slot.startswith("1m"):
        require(minute_event(date_key, slot) <= captured)
    body = encode(payload)
    require(len(body.encode()) <= 32768)
    ident = digest([kind, key, quality, payload])
    # A repeated import keeps its first receipt. Conflicting content under the
    # same release key aborts the transaction instead of mutating history.
    return db.execute(f"""INSERT INTO {kind} VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO NOTHING""",
        (ident, *key, quality, captured, available, now(), body)).rowcount
