"""Moving the stores into DB1 and back, on small synthetic stores in a temporary state folder."""
from contextlib import closing
import fcntl
import json
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

from mi_service.locate import locate, setting, symbols
from mi_service.store import connect, put
from tools import db1, db1_feed, swing_feed_flow, watch_prices as w, watchlist

DAY, SEALED_DAY = '2026-12-18', '2026-08-14'
SEEN = '2026-12-19T00:00:00.000000+00:00'
OCI, SL, HYNIX = '010060', '005850', '000660'


def bar(price):
    return dict(flng_cls_code='00', mod_yn='N', prtt_rate='0.00', revl_issu_reas='', **dict.fromkeys(w.WIRE, str(price)))


def add(root, code, day, price, seen=SEEN):
    w.append(w.Store(root), code, '1d', [(day, dict(bar(price), stck_bsop_date=day.replace('-', '')))], seen)


@pytest.fixture
def state(tmp_path):
    state = tmp_path/'state'
    source = dict(source='KRX.test', coverage={'from': '2026-08-01', 'to': '2027-12-31'},
                  sessions=[dict(date=d, open='09:00', close='15:30') for d in (SEALED_DAY, DAY)])
    for name, codes, extra in (('prism-watchlist', [OCI, SL], {}), ('prism-minute-archive', [OCI, SL], dict(minute_research=1)),
                               ('prism-minute-archive-research', [HYNIX], dict(minute_research=1, research_only=1))):
        (state/name).mkdir(parents=True, mode=0o700)
        w.initialize(state/name/'market', dict(w.calendar(source, codes), **extra), 'archive')
        for lock in ('run.lock', 'watch-prices.lock', 'registry.lock'):
            (state/name/lock).touch()
    (state/'prism-agent-db1/local-feed').mkdir(parents=True, mode=0o700)
    w.initialize(state/'prism-agent-db1/archive', dict(w.calendar(source, [OCI]), kis_receipts=1), 'archive')
    (state/'prism-charts').mkdir(mode=0o700)
    for root in (state/'prism-charts/archive', state/'prism-agent-db1/local-feed/reference'):
        with connect(root, write=True, init='archive') as db, db:
            put(db, 'series', 'KR.010060', DAY, 'TEST', 'v1', 'late', SEEN, SEEN, dict(close=1), slot='1d')
    (state/'prism-feed').mkdir(mode=0o700)
    flows = swing_feed_flow.Store(state/'prism-feed/flows.sqlite3')
    flows.add(OCI, 'program_live', [(DAY, '09:00', dict(netQty=1))], w.datetime.fromisoformat(SEEN), 'derived')
    (state/'prism-watchlist/symbols.json').write_text(json.dumps({OCI: 'OCI홀딩스', SL: '에스엘'}))
    add(state/'prism-watchlist/market', OCI, DAY, 100)
    add(state/'prism-watchlist/market', SL, DAY, 50)
    add(state/'prism-minute-archive/market', OCI, DAY, 101)
    add(state/'prism-minute-archive/market', OCI, SEALED_DAY, 777)
    add(state/'prism-minute-archive-research/market', HYNIX, DAY, 888)
    return state


CHART = 'prism-charts/archive'


def chart(state):
    return state/CHART


def quiet(*_):
    pass


def files(state):
    return {p.relative_to(state).as_posix(): p.read_bytes() for p in state.rglob('*')
            if p.is_file() and 'prism-agent-db1' not in p.parts and p.suffix not in ('.lock',)
            and not p.name.endswith(('-wal', '-shm'))}


def switch_on(state):
    db1.copy(state, chart(state), True, quiet)
    db1.on(state, chart(state), True, quiet, versions=list)


def closes(state, code=OCI):
    return [json.loads(r['ohlcv'])['close'] for r in w.prices(w.Store(state/'prism-watchlist/market'), code, '1d', w.now())]


def test_dry_run_writes_nothing_and_the_copy_is_equal_and_repeatable(state):
    before, said = files(state), []
    db1.copy(state, chart(state), False, lambda *a: said.append(a))
    assert len(said) == 5 and not (state/'prism-agent-db1/stores').exists()
    db1.copy(state, chart(state), True, quiet)
    assert files(state) == before
    for name, (old, new) in db1.places(state, chart(state)).items():
        with closing(db1.reader(old)) as a, closing(db1.reader(new)) as b:
            assert db1.content(a) == db1.content(db1.base_view(b, name)), name
    said.clear()
    db1.copy(state, chart(state), True, lambda *a: said.append(a))
    assert all('already copied' in line for line in said)
    # Nothing uses DB1 until it is switched on.
    assert setting(state/'x') is None and locate(state/'prism-watchlist/market') == state/'prism-watchlist/market'


def test_a_store_that_moved_on_is_copied_again_before_the_switch(state):
    db1.copy(state, chart(state), True, quiet)
    add(state/'prism-watchlist/market', SL, DAY, 51, '2026-12-20T00:00:00.000000+00:00')
    with pytest.raises(db1.Refused, match='COPY_AGAIN watch'):
        db1.on(state, chart(state), True, quiet, versions=list)
    assert setting(state/'x') is None
    switch_on(state)
    assert closes(state, SL) == ['51']


def test_interrupted_copy_leaves_no_half_store_and_resumes(state, monkeypatch):
    real, seen = db1.sound, []

    def stop(db, name):
        seen.append(name)
        if name == 'research':
            raise KeyboardInterrupt
        return real(db, name)
    monkeypatch.setattr(db1, 'sound', stop)
    with pytest.raises(KeyboardInterrupt):
        db1.copy(state, chart(state), True, quiet)
    stores = state/'prism-agent-db1/stores'
    assert set(db1.receipts(state)) == {'watch', 'minutes'}
    assert sorted(p.name for p in stores.iterdir() if p.is_dir()) == ['minutes', 'watch']
    with pytest.raises(db1.Refused, match='NOT_COPIED research'):
        db1.on(state, chart(state), True, quiet, versions=list)
    # A killed process cannot clean up. The next run removes only its own unfinished copy.
    (stores/'.part-research').mkdir()
    (stores/'.part-research/mi.sqlite3').write_bytes(b'half')
    monkeypatch.setattr(db1, 'sound', real)
    said = []
    db1.copy(state, chart(state), True, lambda *a: said.append(a[:2]))
    assert said[:3] == [('watch', 'already copied'), ('minutes', 'already copied'), ('research', 'copied and equal')]
    assert not list(stores.glob('.part-*'))


def test_missing_store_and_disk_errors_change_nothing(state, monkeypatch, capsys):
    before = files(state)
    monkeypatch.setattr(db1.shutil, 'disk_usage', lambda _: type('U', (), dict(free=1)))
    with pytest.raises(db1.Refused, match='DISK_SPACE'):
        db1.copy(state, chart(state), True, quiet)
    monkeypatch.undo()

    class Full(sqlite3.Connection):
        def execute(self, sql, *args):
            if 'journal_mode' in sql:
                raise sqlite3.OperationalError('database or disk is full')
            return super().execute(sql, *args)
    real = sqlite3.connect
    monkeypatch.setattr(db1.sqlite3, 'connect', lambda *a, **k: real(*a, **k, factory=Full))
    assert db1.main(['copy', '--apply', '--state', str(state), '--chart', CHART]) == 1
    assert 'disk is full' in capsys.readouterr().err
    monkeypatch.undo()
    assert files(state) == before and not db1.receipts(state)
    assert not [p for p in (state/'prism-agent-db1/stores').iterdir() if p.is_dir()]
    (state/'prism-minute-archive-research/market/mi.sqlite3').unlink()
    assert db1.main(['copy', '--apply', '--state', str(state), '--chart', CHART]) == 2
    assert 'MISSING_STORE research' in capsys.readouterr().err


def test_the_switch_needs_current_code_and_quiet_collectors(state):
    db1.copy(state, chart(state), True, quiet)
    with pytest.raises(db1.Refused, match='OLD_VERSIONS'):
        db1.on(state, chart(state), True, quiet, versions=lambda: ['prism-watch-reader'])
    with (state/'prism-watchlist/watch-prices.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        with pytest.raises(db1.Refused, match='BUSY prism-watchlist/watch-prices.lock'):
            db1.on(state, chart(state), True, quiet, versions=list)
    assert setting(state/'x') is None


def test_readers_and_writers_move_together_and_return_with_the_new_rows(state, monkeypatch):
    before = files(state)
    switch_on(state)
    assert closes(state) == ['100']
    # A collector that knows only the old path writes to DB1 now. The old file stays as it was.
    add(state/'prism-watchlist/market', OCI, DAY, 105, '2026-12-21T00:00:00.000000+00:00')
    with connect(chart(state), write=True) as db, db:
        put(db, 'series', 'KR.010060', DAY, 'TEST', 'v2', 'late', SEEN, SEEN, dict(close=2), slot='1d')
    assert closes(state) == ['105'] and files(state) == before
    monkeypatch.setattr(watchlist, 'REGISTRY', state/'prism-watchlist/symbols.json')
    assert watchlist.active() == {OCI: 'OCI홀딩스', SL: '에스엘'}
    assert db1.status(state, chart(state), quiet) == 0

    db1.off(state, chart(state), False, quiet)
    assert setting(state/'x') and files(state) == before
    db1.off(state, chart(state), True, quiet)
    assert setting(state/'x') is None and closes(state) == ['105']
    with connect(chart(state)) as db:
        assert db.execute('SELECT count(*) FROM series').fetchone()[0] == 2
    kept = sorted(p.name.split('-')[0] for p in (state/'prism-agent-db1/stores/returned').iterdir())
    assert kept == ['chart', 'watch']
    # Forward again works from the returned state.
    switch_on(state)
    assert closes(state) == ['105']


def test_return_refuses_an_old_store_that_was_written_after_the_switch(state):
    switch_on(state)
    old = state/'prism-watchlist/market/mi.sqlite3'
    with closing(sqlite3.connect(old)) as db, db:
        db.execute("INSERT INTO db1_responses VALUES('late','x')")
    assert db1.status(state, chart(state), quiet) == 1
    before = old.read_bytes()
    with pytest.raises(db1.Refused, match='NOT_A_CONTINUATION watch'):
        db1.off(state, chart(state), True, quiet)
    assert setting(state/'x') and old.read_bytes() == before


WRITER = """
import sys
from tools import watch_prices as w
sys.path.insert(0, 'tests')
from test_db1 import add
from pathlib import Path
print('ready', flush=True); sys.stdin.readline()
try: add(Path(sys.argv[1]), sys.argv[2], sys.argv[3], int(sys.argv[4])); print('written')
except BlockingIOError: print('refused')
"""


def test_company_filings_join_the_other_stores_once_collected(state):
    switch_on(state)
    with db1.connect(state) as db:
        assert 'company' not in {row[1] for row in db.execute('PRAGMA database_list')}
    file = state/'prism-agent-db1'/db1.COMPANY
    file.parent.mkdir(parents=True)
    with closing(sqlite3.connect(file)) as db, db:
        db.execute('CREATE TABLE filings(receipt)')
        db.execute("INSERT INTO filings VALUES('1')")
    with db1.connect(state) as db:
        assert db.execute('SELECT count(*) FROM company.filings').fetchone()[0] == 1
    assert db1.status(state, chart(state), quiet) == 0


def test_two_collectors_write_at_the_same_time_and_one_store_has_one_writer(state):
    switch_on(state)
    with w.Store(state/'prism-watchlist/market').write() as db:
        db.execute("INSERT INTO db1_responses VALUES('open','x')")
        # The watch collector is in the middle of a transaction.
        for root, code, expected in (('prism-minute-archive/market', SL, 'written'), ('prism-watchlist/market', SL, 'refused')):
            run = subprocess.run([sys.executable, '-B', '-c', WRITER, str(state/root), code, SEALED_DAY, '9'],
                                 input='\n', capture_output=True, text=True, cwd=Path(__file__).parents[1])
            assert run.stdout.split() == ['ready', expected], run.stderr
    with db1.connect(state) as db:
        assert db.execute("SELECT 1 FROM watch.db1_responses WHERE sha='open'").fetchone()
        assert db.execute('SELECT count(*) FROM minutes.db1_bars').fetchone()[0] == 3


def test_a_damaged_store_does_not_take_the_others_with_it(state):
    switch_on(state)
    broken = locate(state/'prism-minute-archive/market')/'mi.sqlite3'
    broken.write_bytes(b'not a database'*1000)
    for extra in ('-wal', '-shm'):
        broken.with_name(broken.name+extra).unlink(missing_ok=True)
    assert closes(state) == ['100']
    with pytest.raises(w.Fault, match='STORAGE'):
        w.Store(state/'prism-minute-archive/market')


def test_one_answer_per_bar_conflicts_stay_visible_and_sealed_days_stay_closed(state, capsys):
    switch_on(state)
    with db1.connect(state) as db:
        row, = db1.bars(db, OCI, '1d', w.now())
        assert (row['store'], json.loads(row['ohlcv'])['close'], row['available']) == ('watch', '100', SEEN)
        assert db.execute("SELECT count(*) FROM bars WHERE symbol=?", (OCI,)).fetchone()[0] == 2
        conflict, = db1.conflicts(db, w.now())
        assert conflict[:5] == (OCI, '1d', row['end'], 'watch', 'minutes') and conflict[6] == 'value'
        # The sealed day is stored but no view returns it.
        assert db.execute("SELECT count(*) FROM minutes.db1_bars WHERE symbol=?", (OCI,)).fetchone()[0] == 2
        assert db.execute("SELECT count(*) FROM symbols WHERE role='research'").fetchone()[0] == 4
        with pytest.raises(sqlite3.OperationalError):
            db.execute("DELETE FROM watch.db1_bars")
    assert db1.main(['conflicts', '--state', str(state)]) == 0
    text = capsys.readouterr().out
    assert 'watch minutes' in text and '101' not in text.split() and '100' not in text.split()


def test_an_excluded_bar_is_not_brought_back_by_a_lower_store(state):
    switch_on(state)
    w.append(w.Store(state/'prism-watchlist/market'), OCI, '1d',
             [(DAY, dict(bar(100), stck_bsop_date=DAY.replace('-', ''), flng_cls_code='01'))], '2026-12-21T00:00:00.000000+00:00')
    with db1.connect(state) as db:
        assert db1.bars(db, OCI, '1d', w.now()) == []
        assert len(db1.bars(db, OCI, '1d', SEEN)) == 0      # Written later than this moment.


def test_an_unreadable_setting_stops_instead_of_guessing(state):
    switch_on(state)
    (state/db1.SWITCH).write_text('{"version":1,"stores":{"prism-watchlist/market":"../elsewhere"}}')
    with pytest.raises(ValueError, match='INVALID_DB1_SETTING'):
        locate(state/'prism-watchlist/market')
    for text in ('[]', '{}', '{"version":1,"stores":[]}', '{"version":1,"stores":{}}', '{"version":1,"stores":{"a":1}}'):
        (state/db1.SWITCH).write_text(text)
        with pytest.raises(ValueError, match='INVALID_DB1_SETTING'):
            locate(state/'prism-watchlist/market')
    (state/db1.SWITCH).write_text('{')
    with pytest.raises(w.Fault, match='STORAGE'):
        w.Store(state/'prism-watchlist/market')
    # The realtime price path does not depend on the setting.
    assert 'locate' not in (Path(db1.__file__).with_name('swing_feed.py')).read_text()
    assert 'locate' not in (Path(db1.__file__).with_name('swing_live_executor.py')).read_text()


def test_registry_keeps_research_symbols_off_the_dashboard(state, monkeypatch):
    switch_on(state)
    path = state/'prism-watchlist/symbols.json'
    assert HYNIX not in symbols(path)
    watchlist.register(path, {OCI: 'OCI홀딩스', '123456': '새 기업'})
    assert symbols(path)['123456'] == '새 기업'
    with pytest.raises(ValueError, match='IDENTITY_CONFLICT'):
        watchlist.register(path, {HYNIX: 'SK하이닉스'})


def latest(price, volume, received=SEEN):
    row = dict(price=price, volume=volume, tradeAt='2026-12-23T10:00:00+09:00', receivedAt=received, bid1=price)
    return json.dumps(dict(version=1, at=SEEN, symbols={OCI: row}))


def test_feed_is_recorded_beside_the_order_path(state):
    switch_on(state)
    root, target = state/'prism-feed', locate(state/'prism-feed/flows.sqlite3')
    assert target != root/'flows.sqlite3'
    before = (root/'flows.sqlite3').read_bytes()
    steps = iter([latest(100, 1), latest(100, 1), '{half', latest(101, 2), latest(102, 3, None)])
    left = [5]

    def running():
        left[0] -= 1
        (root/'latest.json').write_text(next(steps))
        return left[0] > 0
    swing_feed_flow.Store(root/'flows.sqlite3').add(OCI, 'program_live', [(DAY, '09:01', dict(netQty=2))],
                                                    w.datetime.fromisoformat(SEEN), 'derived')
    before = (root/'flows.sqlite3').read_bytes()
    assert db1_feed.record(root, target, running, pause=lambda _: None) == [2, 1]
    assert (root/'flows.sqlite3').read_bytes() == before
    with db1.connect(state) as db:
        assert [r['price'] for r in db.execute('SELECT price FROM prices ORDER BY volume')] == [100, 101]
        assert db.execute('SELECT count(*) FROM flows').fetchone()[0] == 2
    # A restart adds nothing twice.
    (root/'latest.json').write_text(latest(101, 2))
    assert db1_feed.record(root, target, lambda: False)[1] == 0
    with db1.connect(state) as db:
        assert db.execute('SELECT count(*) FROM prices').fetchone()[0] == 2


def test_the_recorder_rests_on_a_closed_day_and_leaves_a_running_one_alone(state, monkeypatch, capsys):
    switch_on(state)
    root, seen = state/'prism-feed', []
    monkeypatch.setattr(db1_feed, 'ROOT', root)
    monkeypatch.setattr(db1_feed, 'record', lambda *a: seen.append(a) or [0, 0])

    def start(session):
        monkeypatch.setattr(db1_feed, 'calendar_info', session)
        return db1_feed.main(), len(seen), capsys.readouterr().out
    code, runs, text = start(lambda at: ('2026-12-24', None, '2026-12-28'))
    assert (code, runs) == (0, 0) and text.endswith(' KRX closed\n')
    # A calendar that does not know the day records as before.
    def unknown(at):
        raise ValueError('calendar')
    assert start(unknown)[:2] == (0, 1)
    assert start(lambda at: ('2026-12-24', dict(open='09:00', close='15:30'), None))[:2] == (0, 2)
    # The start of 08:47 finds the one that came up with the PC.
    with (locate(root/'flows.sqlite3').parent/'recorder.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        assert start(lambda at: ('2026-12-24', dict(open='09:00', close='15:30'), None)) == (0, 2, 'already recording\n')
    assert 'OnStartupSec=90' in (Path(db1.__file__).parent/'prism-db1-feed.timer').read_text()


def test_the_recorder_stops_when_the_two_flow_stores_differ(state):
    switch_on(state)
    with closing(sqlite3.connect(state/'prism-feed/flows.sqlite3')) as db, db:
        db.execute("UPDATE observations SET figures='{}'")
    (state/'prism-feed/latest.json').write_text(latest(100, 1))
    with pytest.raises(ValueError, match='flow stores differ'):
        db1_feed.record(state/'prism-feed', locate(state/'prism-feed/flows.sqlite3'), lambda: False)


NODE = """
import {locate,symbols,setting} from './tools/db1_locate.mjs';
const [registry,...paths]=process.argv.slice(1);
const all=paths.map(path=>{ try { return locate(path); } catch(error) { return 'refused'; } });
let names; try { names=await symbols(registry,()=>null); } catch(error) { names='refused'; }
console.log(JSON.stringify([all,names]));
"""


def test_the_dashboard_applies_the_same_rule_as_the_collectors(state):
    root = Path(db1.__file__).parents[1]
    registry = state/'prism-watchlist/symbols.json'
    paths = [state/'prism-watchlist/market', state/'prism-watchlist/market/mi.sqlite3', state/'prism-watchlist/market2',
             state/'prism-watchlist', state/'prism-feed/flows.sqlite3', state/'prism-feed/latest.json', chart(state),
             state/'prism-agent-db1/archive', Path('/nowhere/prism-watchlist/market')]

    def node():
        run = subprocess.run(['node', '--input-type=module', '-e', NODE, str(registry), *map(str, paths)],
                             capture_output=True, text=True, check=True, cwd=root)
        return json.loads(run.stdout)
    assert node() == [[str(p) for p in paths], None]
    switch_on(state)
    moved, names = node()
    assert moved == [str(locate(p)) for p in paths] and moved[0] == str(state/'prism-agent-db1/stores/watch')
    assert [p == q for p, q in zip(moved, map(str, paths))] == [False, False, True, True, False, True, False, True, True]
    assert list(names.items()) == list(symbols(registry).items())
    (state/db1.SWITCH).write_text('{"version":1,"stores":{"prism-watchlist/market":"../elsewhere"}}')
    assert node() == [['refused']*8+[str(paths[8])], 'refused']


def test_status_still_answers_after_an_old_store_was_put_away(state):
    switch_on(state)
    (state/'prism-watchlist/market/mi.sqlite3').rename(state/'put-away')
    assert db1.status(state, chart(state), quiet) == 0
    with pytest.raises(db1.Refused, match='MISSING_STORE watch'):
        db1.off(state, chart(state), True, quiet)
    assert setting(state/'x')


def test_an_interrupted_return_keeps_db1_in_use_and_can_be_repeated(state, monkeypatch):
    switch_on(state)
    later = '2026-12-21T00:00:00.000000+00:00'
    add(state/'prism-watchlist/market', OCI, DAY, 105, later)
    add(state/'prism-minute-archive/market', OCI, DAY, 106, later)
    real = db1.sound

    def stop(db, name):
        if name == 'minutes':
            raise sqlite3.OperationalError('disk I/O error')
        return real(db, name)
    monkeypatch.setattr(db1, 'sound', stop)
    with pytest.raises(sqlite3.OperationalError):
        db1.off(state, chart(state), True, quiet)
    assert setting(state/'x')
    monkeypatch.undo()
    add(state/'prism-watchlist/market', OCI, DAY, 107, '2026-12-22T00:00:00.000000+00:00')
    db1.off(state, chart(state), True, quiet)
    assert setting(state/'x') is None and closes(state) == ['107']
