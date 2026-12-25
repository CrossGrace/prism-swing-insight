"""The small form of the bar stores answers, writes and refuses like the large form, and a kill never costs a store."""
from contextlib import closing
import fcntl
import json
import os
from pathlib import Path
import shutil
import signal
import sqlite3
import subprocess
import sys
from types import SimpleNamespace

import pytest

from mi_service.dbv1 import market
from mi_service.locate import locate
from tests.test_db1 import DAY, OCI, SEALED_DAY, SEEN, SL, WRITER, bar, chart, closes, quiet, state, switch_on  # noqa: F401
from tools import db1, db1_compact, swing_minute_archive, watch_prices as w, watchlist

LATER = '2026-12-20T00:00:00.000000+00:00'
WATCH = 'prism-watchlist/market'


@pytest.fixture
def large(state):  # noqa: F811
    """DB1 in use: minutes with a revision, a repeated answer, an excluded day and one row of indicators."""
    switch_on(state)
    store = w.Store(state/WATCH)
    minutes(store, 100)
    minutes(store, 100, LATER)                              # The same answer again adds nothing.
    minutes(store, 103, LATER, labels=('090300', '090100'))
    w.append(store, SL, '1d', [(DAY, dict(bar(50), stck_bsop_date=DAY.replace('-', ''), flng_cls_code='01'))], LATER)
    with store.write() as db:
        ids = [r[0] for r in db.execute("SELECT id FROM db1_bars WHERE interval='1m' ORDER BY rowid")]
        sets(db, 'one', ids[:3]+ids[5:2:-1])
        db.execute("""CREATE TABLE research_closes(bar_id TEXT PRIMARY KEY REFERENCES db1_bars(id), price INTEGER)""")
        db.execute('INSERT INTO research_closes VALUES(?,1)', (ids[0],))
        db.execute("INSERT INTO db1_responses VALUES('page','x')")
    return state


def minutes(store, price, seen=SEEN, labels=('090000', '090100', '090200', '090300', '090400', '090500')):
    # Saved minutes hold whole numbers from one collector and numbers with .0 from another.
    return w.append(store, OCI, '1m', [(DAY, [t, price, price+2, price-1, price+n % 2, 7+n] if n % 3 else
                                       [t, *map(float, (price, price+2, price-1, price, 7))]) for n, t in enumerate(labels)], seen)


def sets(db, key, ids, version='v1'):
    db.execute('INSERT INTO db1_sets VALUES(?,?,?,?,?,?,?)', (key, ids[-1], json.dumps(ids, separators=(',', ':')), version, '{"SMA5":1}', '{}', LATER))


def file(state, name='watch'):  # noqa: F811
    return state/'prism-agent-db1/stores'/name/'mi.sqlite3'


def tables(path):
    with closing(db1.reader(path)) as db:
        db1.sound(db, 'watch')
        return db1.content(db)['tables']


def convert(state, action, *names, apply=True, out=quiet, versions=lambda known: []):  # noqa: F811
    db1_compact.convert(state, action, names, apply, out, versions)


def test_there_and_back_every_row_and_statement_is_equal(large):
    before = {name: db1.content(db1.reader(file(large, name))) for name in db1_compact.LOCKS}
    said = []
    convert(large, 'compact', apply=False, out=lambda *a: said.append(a))
    assert [line[:3] for line in said] == [('watch', 'large form', 11), ('minutes', 'large form', 2), ('research', 'large form', 1)]
    assert not (large/'prism-agent-db1/stores/before').exists()
    convert(large, 'compact')
    for name, old in before.items():
        with closing(db1.reader(file(large, name))) as db:
            assert market.small(db) and db1.content(db)['tables'] == old['tables']
            assert file(large, name).stat().st_mode & 0o777 == 0o600
    kept = sorted((large/'prism-agent-db1/stores/before').iterdir())
    assert [k.name.rsplit('-', 2)[0] for k in kept] == ['minutes', 'research', 'watch']
    assert tables(kept[2]/'mi.sqlite3') == before['watch']['tables']
    said.clear()
    convert(large, 'compact', out=lambda *a: said.append(a))
    assert said == [(name, 'already done') for name in db1_compact.LOCKS]
    convert(large, 'expand')
    assert {name: db1.content(db1.reader(file(large, name))) for name in before} == before


def write_everything(state):  # noqa: F811
    """The collectors' writes and the mistakes a store must refuse. Returns what the writer saw."""
    store, said, seen, last = w.Store(state/WATCH), [], '2026-12-21T00:00:00.000000+00:00', '2026-12-22T00:00:00.000000+00:00'
    times = iter(f'2026-12-23T00:00:{n:02}.000000+00:00' for n in range(60))
    store.clock = lambda: next(times)

    def copy(table, **change):
        """INSERT a changed copy of a stored row."""
        def write(db):
            row = dict(db.execute(f'SELECT * FROM {table} ORDER BY id LIMIT 1').fetchone(), **change)
            db.execute(f"INSERT INTO {table} VALUES({','.join('?'*len(row))})", (*row.values(),))
        return write

    def attempt(name, write):
        try:
            with store.write() as db:
                said.append((name, write(db)))
        except (sqlite3.Error, w.Fault) as exc:
            said.append((name, type(exc).__name__, getattr(exc, 'code', '')))
    said.append(('new and revised', minutes(store, 104, seen), minutes(store, 104, seen)))
    said.append(('a later copy of the same answer', minutes(store, 104, last)))
    w.append(store, OCI, '1d', [(SEALED_DAY, dict(bar(70), stck_bsop_date=SEALED_DAY.replace('-', '')))], seen)
    for name, price, at in (('older than the last', 99, SEEN), ('damaged', 104.5, last)):
        try:
            said.append((name, minutes(store, price, at)))
        except w.Fault as exc:
            said.append((name, exc.code))
    for table in ('db1_raw', 'db1_bars', 'db1_sets'):
        attempt('again '+table, copy(table))
    attempt('bar without its source record', copy('db1_bars', id='f'*64))
    attempt('indicators of an unknown bar', copy('db1_sets', id='x', bar='f'*64, inputs='["'+'f'*64+'"]'))
    # An error after a good row takes the whole transaction back.
    with pytest.raises(ZeroDivisionError), store.write() as db:
        copy('db1_raw', id='e'*64, revision='e'*64, seen=last, available=last)(db)
        said.append(('rows', db.execute('SELECT count(*) FROM db1_raw').fetchone()[0]))
        1/0
    with store.write() as db:
        ids = [r[0] for r in db.execute("SELECT id FROM db1_bars WHERE interval='1m' ORDER BY rowid")]
        sets(db, 'two', ids[4:]+ids[:2])
        said.append(('two', db.execute("SELECT count(*) FROM db1_sets WHERE id='two'").fetchone()[0]))
        other = subprocess.run([sys.executable, '-B', '-c', WRITER, str(state/WATCH), SL, SEALED_DAY, '9'], input='\n',
                               capture_output=True, text=True, cwd=Path(__file__).parents[1])
        said.append(('second writer', other.stdout.split(), other.stderr))
    return said


def test_new_revised_repeated_and_refused_rows_are_the_same_in_both_forms(large, tmp_path):
    small = tmp_path/'small'
    shutil.copytree(large, small)
    convert(small, 'compact')
    one, two = write_everything(large), write_everything(small)
    assert one == two
    assert ('second writer', ['ready', 'refused'], '') in one and sum('IntegrityError' in a for a in one) == 5
    assert tables(file(large)) == tables(file(small)) and closes(large) == closes(small)
    convert(small, 'expand')
    assert db1.content(db1.reader(file(large))) == db1.content(db1.reader(file(small)))


def test_rows_of_another_kind_are_refused_and_nothing_changes(large):
    before = tables(file(large))
    with w.Store(large/WATCH).write() as db:
        db.execute("INSERT INTO db1_raw SELECT 'd',source,replace(natural_key,'0060','0061'),'dd',hash,body,published,seen,available,'derived' FROM db1_raw LIMIT 1")
    with pytest.raises(sqlite3.IntegrityError, match='DB1_FORM'):
        convert(large, 'compact', 'watch')
    assert tables(file(large)).keys() == before.keys() and tables(file(large))['db1_raw'][0] == before['db1_raw'][0]+1
    assert not list((large/'prism-agent-db1/stores').glob('.new-*'))
    convert(large, 'compact', 'minutes')


def test_a_running_collector_an_old_service_or_a_full_disk_stops_the_change(large, monkeypatch):
    before = tables(file(large))
    for lock in ('prism-watchlist/watch-prices.lock', 'prism-watchlist/registry.lock', 'prism-agent-db1/stores/watch/writer.lock'):
        with open(large/lock, 'a') as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            with pytest.raises(db1.Refused, match='BUSY '+lock.rsplit('/', 2)[-2]):
                convert(large, 'compact', 'watch')
    with pytest.raises(db1.Refused, match='OLD_VERSIONS'):
        convert(large, 'compact', versions=lambda known: ['prism-watch@sync'] if known.endswith('compact.sql') else [])
    with pytest.raises(db1.Refused, match='STORES'):
        convert(large, 'compact', 'feed')
    monkeypatch.setattr(db1_compact.shutil, 'disk_usage', lambda _: type('U', (), dict(free=1)))
    with pytest.raises(db1.Refused, match='DISK_SPACE'):
        convert(large, 'compact')
    monkeypatch.undo()
    monkeypatch.setattr(db1_compact, 'exchange', lambda *_: (_ for _ in ()).throw(OSError(5, 'broken')))
    with pytest.raises(OSError):
        convert(large, 'compact')
    assert tables(file(large)) == before and sorted(p.name for p in (large/'prism-agent-db1/stores').iterdir() if p.is_dir()) == [
        'chart', 'feed', 'minutes', 'research', 'watch']


def test_readers_during_the_change_see_one_whole_store(large):
    before, old = tables(file(large)), db1.reader(file(large))
    count = old.execute('SELECT count(*) FROM db1_bars').fetchone()[0]
    convert(large, 'compact', 'watch')
    minutes(w.Store(large/WATCH), 109, '2026-12-21T00:00:00.000000+00:00')
    assert old.execute('SELECT count(*) FROM db1_bars').fetchone()[0] == count
    old.close()                                             # Closing the kept store leaves the new one alone.
    assert tables(file(large))['db1_bars'][0] == before['db1_bars'][0]+6
    assert closes(large) == ['100']


def test_a_kill_anywhere_leaves_a_whole_store_and_the_next_run_finishes(large, tmp_path):
    """A child process is killed at one line after the other."""
    wanted = tables(file(large))
    stores = large/'prism-agent-db1/stores'
    fresh = tmp_path/'fresh'
    shutil.copytree(stores, fresh)

    def child(action, stop):
        pid = os.fork()
        if pid:
            return os.WTERMSIG(os.waitpid(pid, 0)[1])
        lines = 0

        def trace(frame, event, arg):
            nonlocal lines
            if frame.f_code.co_filename != db1_compact.__file__:
                return None
            lines += event == 'line'
            if lines == stop:
                os.kill(os.getpid(), signal.SIGKILL)
            return trace
        try:
            sys.settrace(trace)
            convert(large, action, 'watch')
        finally:
            os._exit(0)

    for action in ('compact', 'expand'):
        stop, killed, swapped = 1, 0, 0
        start = fresh if action == 'compact' else tmp_path/'small'
        while child(action, stop) == signal.SIGKILL:
            killed += 1
            assert tables(file(large)) == wanted
            with closing(db1.reader(file(large))) as db:
                swapped += market.small(db) == (action == 'compact')
            assert minutes(w.Store(large/WATCH), 100, LATER, labels=('090000',)) == 0     # The collector still works.
            convert(large, action, 'watch')
            assert tables(file(large)) == wanted and not list(stores.glob('.new-*'))
            kept = list((stores/'before').iterdir()) if (stores/'before').exists() else []
            assert kept and all(tables(k/'mi.sqlite3') == wanted for k in kept)
            shutil.rmtree(stores)
            shutil.copytree(start, stores)
            stop += 3 if swapped else 40
        assert killed > 20 and swapped > 5
        if action == 'compact':
            convert(large, 'compact', 'watch')
            shutil.rmtree(stores/'before')
            shutil.copytree(stores, tmp_path/'small')


def test_the_way_back_to_the_old_places_needs_the_large_form(large):
    minutes(w.Store(large/WATCH), 107, '2026-12-21T00:00:00.000000+00:00')
    wanted = tables(file(large))
    convert(large, 'compact')
    said = []
    assert db1.status(large, chart(large), lambda *a: said.append(a)) == 0
    assert sum('small form' in str(line) for line in said) == 3
    with pytest.raises(db1.Refused, match='SMALL_FORM watch: run expand --apply first'):
        db1.off(large, chart(large), True, quiet)
    convert(large, 'expand')
    db1.off(large, chart(large), True, quiet)
    assert locate(large/WATCH) == large/WATCH and tables(large/WATCH/'mi.sqlite3') == wanted


def test_the_research_reader_proves_a_minute_without_trades_in_both_forms(tmp_path):
    """Without the source record a minute of zero volume is a gap, and the development study stops."""
    day = '2026-05-13'
    cfg = w.calendar(dict(source='KRX.test', coverage={'from': '2026-01-01', 'to': '2026-12-31'},
                          sessions=[dict(date=day, open='09:00', close='15:30')]), swing_minute_archive.TICKERS)
    store = swing_minute_archive.open_archive(tmp_path, SimpleNamespace(config=cfg))
    w.append(store, OCI, '1m', [(day, ['090000', 10., 12., 9., 11., 5.]), (day, ['090100', 11., 11., 11., 11., 0.]),
                                (day, ['090200', 11, 12, 10, 12, 7])], w.instant('2026-05-14T17:45:00+09:00'))
    large = tmp_path/'market/mi.sqlite3'
    (tmp_path/'small').mkdir()
    db1_compact.build(large, tmp_path/'small/mi.sqlite3', 'compact')
    answers = [subprocess.run(['node', '--no-warnings', '--input-type=module', '-e', """
        import {bars} from './research/swing/archive.mjs';
        import {DatabaseSync} from 'node:sqlite';
        const db = new DatabaseSync(process.argv[1], {readOnly: true}), day = process.argv[2];
        const sessions = new Map([[day, {date: day, open: '09:00', close: '15:30'}]]);
        for (const calendar of [undefined, sessions]) {
          const zeros = new Map(), found = bars(db, '010060', '1m', day, day, new Date(), zeros, calendar);
          console.log(JSON.stringify([[...found], [...zeros]]));
        }
    """, path, day], check=True, capture_output=True, text=True).stdout.splitlines() for path in (large, tmp_path/'small/mi.sqlite3')]
    assert answers[0] == answers[1] and len(answers[0]) == 2
    for line in answers[1]:
        found, zeros = json.loads(line)
        assert [b['minute'] for b in found[0][1]] == [540, 542] and [z['minute'] for _, z in zeros] == [541]


def test_the_nightly_copy_restores_and_reads(large, tmp_path):
    convert(large, 'compact')
    watchlist.verify_copy(file(large), tmp_path/'prices.sqlite3', kind='prices')
    assert tables(tmp_path/'prices.sqlite3') == tables(file(large))


def test_both_forms_through_db1_and_the_command_line(large, capsys):
    for place in db1.BORN.values():                         # With them DB1 has the ten files SQLite can open at once.
        (large/'prism-agent-db1'/place).parent.mkdir(parents=True)
        (large/'prism-agent-db1'/place).touch()

    def answers():
        with db1.connect(large) as db:
            assert len({row[1] for row in db.execute('PRAGMA database_list')} - {'main', 'temp'}) == 10
            return ([dict(r) for i in ('1d', '1m') for r in db1.bars(db, OCI, i, w.now())], db1.conflicts(db, w.now()),
                    [tuple(r) for r in db.execute('SELECT * FROM bars ORDER BY symbol,end,store')])
    before = answers()
    assert len(before[0]) == 7
    args = ['--state', str(large)]
    assert db1.main(['compact', '--apply', 'watch', *args]) == 0
    assert db1.main(['compact', 'minutes', *args]) == 0
    assert 'Nothing was changed.' in capsys.readouterr().out
    assert answers() == before
    assert db1.main(['compact', 'watch', '--apply', *args]) == 0 and 'already done' in capsys.readouterr().out
    assert db1.main(['status', *args]) == 0 and 'gathered' in capsys.readouterr().out
    assert db1.main(['status', 'watch', *args]) == 2
    assert db1.main(['expand', '--apply', *args]) == 0 and answers() == before
