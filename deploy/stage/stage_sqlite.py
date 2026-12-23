"""Stage only: run a module with WAL databases readable on a read-only mount.

Same rule as stage-sqlite.mjs: when a mode=ro open fails because -wal and -shm are gone,
the main file is complete and is read as it is. Every other open stays untouched.
usage: stage_sqlite.py <module> [arguments]   (run from the checkout)
"""
import os
import runpy
import sqlite3
import sys
from urllib.parse import unquote, urlsplit

original = sqlite3.connect


def connect(database, *args, **kwargs):
    db = original(database, *args, **kwargs)
    if not kwargs.get("uri") or not str(database).endswith("?mode=ro"):
        return db
    try:
        # SQLite opens the WAL files at the first statement. After it, they cannot be removed under us.
        db.execute("SELECT 1 FROM sqlite_schema LIMIT 1").fetchall()
        return db
    except sqlite3.OperationalError as error:
        path = unquote(urlsplit(str(database)).path)
        db.close()
        # CANTOPEN: read-only mount. READONLY: folder without write permission.
        if (error.sqlite_errorcode & 255 not in (sqlite3.SQLITE_CANTOPEN, sqlite3.SQLITE_READONLY)
                or not os.path.exists(path) or os.path.exists(path + "-wal")):
            raise
        return original(str(database) + "&immutable=1", *args, **kwargs)


if __name__ == "__main__":
    sqlite3.connect = connect
    sys.path[0] = os.getcwd()
    sys.argv = sys.argv[1:]
    runpy.run_module(sys.argv[0], run_name="__main__", alter_sys=True)
