"""The small form of the bar stores: tools.db1 compact and tools.db1 expand.

In the large form (mi_service/dbv1/schema.sql) one bar is written in two tables and four indexes, and one
row of indicators repeats the names of up to 121 bars. The small form (compact.sql) writes every fact once.
db1_raw, db1_bars and db1_sets keep their names, columns and bytes, so readers and writers do not change.

Both directions build a new store beside the one in use, compare every row, and then exchange the two
folders in one step of the file system. A reader sees the old or the new store, never a mixture. The old
folder is kept in stores/before. Nothing is ever deleted except an unfinished new store of this program.
"""
from contextlib import ExitStack, closing, contextmanager
import ctypes
from datetime import datetime
import errno
import fcntl
import os
from pathlib import Path
import re
import shutil
import sqlite3
from time import monotonic

from mi_service.dbv1.market import small
from mi_service.locate import DB1, setting
from tools.db1 import INNER, STORES, VIEWS, Refused, content, need, reader, sound

FORM = Path(__file__).resolve().parents[1]/'mi_service/dbv1/compact.sql'
FILE = 'mi.sqlite3'
UNFINISHED = 'unfinished'
# The bar stores and the locks their collectors hold from start to end. ai also has rows of other kinds.
LOCKS = {'watch': ('prism-watchlist/watch-prices.lock', 'prism-watchlist/registry.lock'),
         'minutes': ('prism-minute-archive/run.lock',), 'research': ('prism-minute-archive-research/run.lock',)}
OWN = re.compile(r'\s+REFERENCES db1_(raw|bars)(\(id\))?')          # A view cannot be the target of a link.


@contextmanager
def quiet(state, name):
    """No collector of this store is running and none can start to write."""
    files = [state/lock for lock in LOCKS[name]]+[state/DB1/STORES[name][1]/'writer.lock']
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


def exchange(one, two):
    """Swap two folders in one step. There is no moment without a store."""
    if ctypes.CDLL(None, use_errno=True).renameat2(-100, os.fsencode(one), -100, os.fsencode(two), 2):
        code = ctypes.get_errno()
        if code in (errno.EINVAL, errno.ENOSYS):
            raise Refused('NO_EXCHANGE: this disk cannot swap two folders in one step')
        raise OSError(code, os.strerror(code))


def settle(path):
    handle = os.open(path, os.O_RDONLY)
    try:
        os.fsync(handle)
    finally:
        os.close(handle)


def discard(part):
    """Remove an unfinished new store. The database goes first, so that the rest is never taken for a store."""
    (part/FILE).unlink(missing_ok=True)
    shutil.rmtree(part)


def build(source, file, action):
    """Write the other form of the store file `source` into the new file `file`."""
    with closing(sqlite3.connect(file.as_uri(), uri=True, isolation_level=None)) as db:
        db.execute('PRAGMA journal_mode=OFF')               # An unfinished file is thrown away.
        db.execute('PRAGMA synchronous=OFF')
        db.execute('ATTACH ? AS old', (source.as_uri()+'?mode=ro',))
        # Tables first: an index or a view needs its table.
        objects = db.execute("""SELECT type,name,tbl_name,sql FROM old.sqlite_schema WHERE sql IS NOT NULL
                                ORDER BY type!='table',rowid""").fetchall()
        if action == 'compact':
            db.executescript(FORM.read_text())
            db.execute('BEGIN')
            for kind, name, table, sql in objects:
                changed = OWN.sub('', sql)
                if table in VIEWS or changed != sql:
                    db.execute('INSERT INTO large_schema(name,sql) VALUES(?,?)', (name, sql))
                if table not in VIEWS:
                    db.execute(changed)
        else:
            db.execute('BEGIN')
            first = db.execute('SELECT name,sql FROM old.large_schema ORDER BY n').fetchall()
            done = INNER | VIEWS.keys() | {'db1_received'} | {name for name, _ in first}
            for sql in [sql for _, sql in first]+[sql for _, name, table, sql in objects
                                                 if name not in done and table not in INNER | VIEWS.keys()]:
                db.execute(sql)
        # Bars refer to their source record and indicators to their bars.
        for table in ('db1_raw', 'db1_bars', 'db1_sets'):
            db.execute(f'INSERT INTO main.{table} SELECT * FROM old.{table} ORDER BY rowid' if action == 'compact' else
                       f'INSERT INTO main.{table} SELECT t.* FROM old.{VIEWS[table]} n CROSS JOIN old.{table} t ON t.id=n.id ORDER BY n.n')
        for kind, table, _, _ in objects:
            if kind == 'table' and table not in INNER | VIEWS.keys():
                names = columns(db, table)
                db.execute(f'INSERT INTO main."{table}"({names}) SELECT {names} FROM old."{table}" ORDER BY rowid')
        db.execute('COMMIT')
        for pragma in ('application_id', 'user_version'):
            db.execute(f"PRAGMA main.{pragma}={db.execute(f'PRAGMA old.{pragma}').fetchone()[0]}")
        db.execute('DETACH old')
        db.execute('PRAGMA journal_mode=WAL')


def columns(db, table):
    """The columns of a table, with its row numbers unless a column is the row number."""
    rows = db.execute(f'PRAGMA old.table_info("{table}")').fetchall()
    key = [r[2].upper() for r in rows if r[5]]
    return ','.join((['rowid'] if key != ['INTEGER'] else [])+[f'"{r[1]}"' for r in rows])


def put_aside(part, name):
    """A folder without the mark is a complete store: keep it. The rest is an unfinished new store."""
    if not (part/FILE).exists() or (part/UNFINISHED).exists():
        discard(part)
        return None
    kept = part.with_name('before')/(name+'-'+datetime.now().strftime('%Y%m%d-%H%M%S%f'))
    kept.parent.mkdir(mode=0o700, exist_ok=True)
    part.rename(kept)
    settle(kept.parent)
    settle(part.parent)
    return kept


def convert(state, action, names, apply, out=print, versions=lambda known: []):
    need(setting(state/'x'), 'DB1_NOT_IN_USE')
    need(set(names) <= LOCKS.keys(), 'STORES: '+' '.join(LOCKS))
    behind = versions('mi_service/dbv1/compact.sql') if action == 'compact' else []
    if behind:
        out('services that cannot read the small form:', *behind)
    need(not behind or not apply, 'OLD_VERSIONS')
    for name in names or LOCKS:
        folder = state/DB1/STORES[name][1]
        if apply:
            with quiet(state, name):
                change(folder, name, action, out)
            continue
        with closing(reader(folder/FILE)) as db:
            rows = db.execute('SELECT count(*) FROM db1_bars').fetchone()[0]
            out(name, 'small form' if small(db) else 'large form', rows, 'bars', (folder/FILE).stat().st_size//1024**2, 'MB')


def change(folder, name, action, out):
    started, live, part = monotonic(), folder/FILE, folder.with_name('.new-'+name)
    if part.exists() and (kept := put_aside(part, name)):       # Stopped right after the exchange.
        out(name, 'the store of an interrupted change is kept as', kept.relative_to(folder.parent))
    with closing(reader(live)) as db:
        if small(db) == (action == 'compact'):
            out(name, 'already done')
            return
    # A reader that opens the store during the exchange may find the new folder's empty log. Its file must be complete.
    with closing(sqlite3.connect(live.as_uri()+'?mode=rw', uri=True, timeout=5)) as db:
        need(db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0] == 0, 'READERS '+name)
    size = live.stat().st_size
    need(shutil.disk_usage(folder).free > size*(1 if action == 'compact' else 6)+256*1024**2, 'DISK_SPACE')
    part.mkdir(mode=0o700)
    try:
        (part/UNFINISHED).touch(mode=0o600)
        new = part/FILE
        build(live, new, action)
        new.chmod(0o600)
        with closing(reader(live)) as a, closing(reader(new)) as b:
            sound(b, name)
            wanted = content(a)['tables']
            need(content(b)['tables'] == wanted, 'COPY_DIFFERS '+name)
        for extra in ('-wal', '-shm'):
            new.with_name(FILE+extra).unlink(missing_ok=True)
        (part/'writer.lock').touch(mode=0o600)
        for path in (new, part):
            settle(path)
        (part/UNFINISHED).unlink()
        settle(part)
    except BaseException:
        if (part/UNFINISHED).exists():
            discard(part)
        raise
    try:
        exchange(part, folder)
    except (Refused, OSError):
        discard(part)                       # Nothing was swapped: this is still the new store.
        raise
    settle(part.parent)
    kept = put_aside(part, name)
    out(name, 'changed and equal', sum(n for n, _ in wanted.values()), 'rows', size//1024**2, '->', live.stat().st_size//1024**2,
        'MB', round(monotonic()-started), 's, previous store kept as', kept.relative_to(folder.parent))
