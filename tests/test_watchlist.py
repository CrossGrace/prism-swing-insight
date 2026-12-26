import json
import sqlite3
import pytest

from tools import watchlist as w


def test_registry_rejects_partial_and_mismatch(monkeypatch,tmp_path):
    monkeypatch.setattr(w,'HOME',tmp_path)
    monkeypatch.setattr(w,'REGISTRY',tmp_path/'symbols.json')
    monkeypatch.setattr(w,'diagnose',lambda t: None)
    calls=[]
    monkeypatch.setattr(w,'sync',lambda tickers,issuer: calls.append((tickers,issuer)))
    w.add('005850','SL')
    with pytest.raises(ValueError):
        w.add('005850','OCI')
    with pytest.raises(ValueError):
        w.add('..','bad')
    assert w.active()=={'005850':'SL'} and calls==[(['005850'],'SL')]


def test_restore_includes_wal(tmp_path):
    db=sqlite3.connect(tmp_path/'source')
    db.execute('pragma journal_mode=wal')
    db.execute('create table t(x)')
    db.execute('insert into t values (1)')
    db.commit()
    w.verify_copy(tmp_path/'source',tmp_path/'copy')
    with sqlite3.connect(tmp_path/'copy') as cp:
        assert cp.execute('select x from t').fetchall()==[(1,)]
    db.close()
    assert not (tmp_path/'copy-shm').exists()
    assert not (tmp_path/'copy-wal').exists()


def test_regular_close_mismatch_is_not_ready(tmp_path,monkeypatch):
    monkeypatch.setattr(w,'HOME',tmp_path)
    monkeypatch.setattr(w,'ROOT',tmp_path)
    (tmp_path/'market').mkdir()
    with sqlite3.connect(tmp_path/'market/mi.sqlite3') as db:
        db.execute('create table db1_config(calendar)')
        db.execute('insert into db1_config values(?)',(json.dumps(dict(sessions=[
            dict(date='2026-12-18'),dict(date='2026-12-21')])),))
    w.save(tmp_path/'010060/prices.json',dict(daily=dict(closeVerified=False)))
    at=w.datetime(2026,12,21,8,55,tzinfo=w.KST)
    result=w.preopen(at)
    assert result['status']=='HOLD' and not result['checks']['regular_close']


def test_enroll_checks_local_and_private_dashboard(monkeypatch,tmp_path,capsys):
    ticker='123456'
    name='신규'
    monkeypatch.setattr(w,'HOME',tmp_path)
    monkeypatch.setattr(w,'active',lambda:{ticker:name})
    monkeypatch.setattr(w.sys,'argv',['prism-watch','add',ticker,name])
    added=[]
    monkeypatch.setattr(w,'add',lambda *args:added.append(args))
    folder=tmp_path/ticker
    folder.mkdir()
    bars={'through':'2026-12-18','count':1}
    prices=dict(as_of='a',daily=bars,minute=bars,patterns={i:{'status':'no_match'} for i in ['1m','5m','1d','1w']})
    diagnostic=dict(status='INSUFFICIENT',dates=[])
    (folder/'prices.json').write_text(json.dumps(prices))
    (folder/'diagnostic.json').write_text(json.dumps(diagnostic))
    item=dict(ticker=ticker,name=name)
    watch=dict(**item,decisionEligible=False,diagnostic=diagnostic,prices=dict(**prices,asOf='a',status='PARTIAL'),
               charts={i:[dict(day=bars['through'])] for i in ['1m','1d']})
    (folder/'daily-replay.json').write_text(json.dumps(dict(status='COMPLETE',days=32,as_of='a',trades=[],position=None)))
    run=dict(id='daily',prices=[dict(date=d) for d in ('2026-12-17','2026-12-18')],count=0,fills=[],
             curve=[dict(date=d,net=0) for d in ('2026-12-17','2026-12-18')],net=0,held=0,observed=32,
             winRate=None,wins=0,losses=0,payoff=None,avgWin=None,avgLoss=None,drawdown=0)
    watch.update(asOf='a',dailyStatus='COMPLETE',runs=[run])
    monkeypatch.setattr(w,'verify_render',lambda _:True)
    private_ok,lab=False,'missing'
    daily=['2026-12-17','2026-12-18']
    def get(host,path):
        if path=='watchlist':
            return dict(items=[item])
        if host==w.DASHBOARDS['private'] and not private_ok and path=='/gui/watch-view.mjs':
            raise ConnectionError()
        if path in w.ASSETS:
            return
        if path=='symbol-chart?ticker='+ticker:
            return dict(**item,daily=dict(rows=[[day,1,1,1,1,1] for day in daily]))
        if path=='policy-lab?ticker='+ticker:
            return dict(**item,state=lab)
        return dict(view=path.split('=')[1].split('&')[0],ticker=ticker,watch=watch)
    monkeypatch.setattr(w,'dashboard_get',get)
    assert w.main()==1
    report=json.loads(capsys.readouterr().out)
    assert report['status']=='DASHBOARD_PENDING' and report['checks']['private']=='/gui/watch-view.mjs'
    private_ok=True
    w.sys.argv[1:]=['verify',ticker]
    assert w.main()==0 and 'VISIBLE' in capsys.readouterr().out
    monkeypatch.setattr(w,'verify_render',lambda _:False)
    assert w.main()==1 and 'CHARTS' in capsys.readouterr().out
    monkeypatch.setattr(w,'verify_render',lambda _:True)
    last=daily.pop()
    assert w.main()==1 and '"local": "symbol-chart"' in capsys.readouterr().out
    daily.append(last)
    lab='invalid'
    assert w.main()==1 and '"local": "policy-lab"' in capsys.readouterr().out
    lab='ok'
    watch['dailyStatus']='GAP'
    assert w.main()==1 and 'PAPER_PENDING' in capsys.readouterr().out
    watch['dailyStatus']='COMPLETE'
    curve=run.pop('curve')
    assert w.main()==1
    run['curve']=curve
    watch['name']='타사'
    assert w.main()==1
    watch['name']=name
    (folder/'company.json').write_text('{}')
    assert w.main()==1
    assert added==[(ticker,name)]


def test_daily_paper_uses_only_observed_history():
    from tools.watch_paper import daily_replay
    from datetime import date,timedelta
    dates=[str(date(2026,1,1)+timedelta(days=i)) for i in range(40)]
    rows={day:dict(open=100,high=101,low=99,close=100,volume=1) for day in dates}
    assert daily_replay('123456',dates,rows)['trades']==[]
    assert daily_replay('123456',dates,dict(list(rows.items())[:18]))['status']=='INSUFFICIENT'
    assert daily_replay('123456',dates,dict(list(rows.items())[13:]))['status']=='INSUFFICIENT'
    for i,price in enumerate([92,90,91],28):
        rows[dates[i]]=dict(open=price,high=price,low=price,close=price,volume=100)
    rows[dates[31]]=dict(open=90,high=100,low=84,close=91,volume=100)
    report=daily_replay('123456',dates,rows)
    trade=report['trades'][0]
    assert trade['signal_date']==dates[30] and trade['entry_date']==dates[31]
    assert trade['exit_date']==dates[31] and trade['net_return_pct']<0
    assert report['decisionEligible'] is False
    del rows[dates[29]]
    assert daily_replay('123456',dates,rows)['status']=='GAP'


@pytest.fixture
def backup_inputs(tmp_path, monkeypatch):
    state = tmp_path/'state'
    root = state/'prism-agent-db1'
    home = state/'prism-watchlist'
    ledger = state/'prism-live-oci'
    day = ledger/'2026-12-21'
    for folder in (root/'archive', root/'local-feed/reference', home/'market',
                   state/'prism-feed', state/'prism-minute-archive/market', day):
        folder.mkdir(parents=True, mode=0o700)
    ledger.chmod(0o700)
    monkeypatch.setattr(w, 'HOME', home)
    monkeypatch.setattr(w, 'ROOT', root)
    monkeypatch.setattr(w, 'REPLAY', state/'loops')
    monkeypatch.setattr(w, 'NIGHT', tmp_path/'night')
    monkeypatch.setattr(w, 'REGISTRY', home/'symbols.json')
    w.save(w.REGISTRY, {'005850': 'SL'})
    for folder in (root/'archive', root/'local-feed/reference', home/'market',
                   state/'prism-minute-archive/market'):
        with sqlite3.connect(folder/'mi.sqlite3') as db:
            db.execute('CREATE TABLE db1_bars(id)')
            db.execute("INSERT INTO db1_bars VALUES ('fixture')")
            db.execute('CREATE TABLE db1_config(calendar)')
            db.execute('INSERT INTO db1_config VALUES (?)', (json.dumps({'minute_research': 1}),))
    with sqlite3.connect(state/'prism-feed/flows.sqlite3') as db:
        db.execute('PRAGMA application_id=0x50464c57')
        db.execute('CREATE TABLE observations(id)')
        db.execute('INSERT INTO observations VALUES (1)')
    for name in ('run.lock', 'preflight.lock'):
        (ledger/name).touch()
    for path in (day/'arm.json', ledger/'system-ready.json', ledger/'practice-broker.json',
                 day/'status.json', day/'preflight.json'):
        w.save(path, {'fixture': True})
    (day/'events.jsonl').write_bytes(b'{"seq":1}\ntruncated\x18\n{"seq":2}\n')
    (day/'order-refs.jsonl').write_bytes(b'{"id":1}\n{"id":2}\n')
    return state


@pytest.mark.parametrize('name', w.EXTRA)
def test_backup_takes_a_store_outside_db1_when_it_exists(backup_inputs, tmp_path, name):
    file = backup_inputs/w.EXTRA[name]
    file.parent.mkdir(mode=0o700)
    with sqlite3.connect(file) as db:
        db.execute('CREATE TABLE lab(id)')
        db.execute("INSERT INTO lab VALUES ('R5F')")
    root = tmp_path/'private'
    w.backup(root)
    snapshot, = root.iterdir()
    assert w.verified_backup(snapshot) and set(w.read(snapshot/'manifest.json')) == w.BACKUP_FILES | {name+'.sqlite'}
    with sqlite3.connect(snapshot/(name+'.sqlite')) as db:
        assert db.execute('SELECT * FROM lab').fetchall() == [('R5F',)]


def test_extended_backup_round_trip(backup_inputs, tmp_path):
    state = backup_inputs
    root = tmp_path/'private'
    w.backup(root)
    snapshot, = root.iterdir()
    assert not (w.HOME/'backups').exists()
    assert w.verified_backup(snapshot)
    assert set(w.read(snapshot/'manifest.json')) == {
        'ledger.tar.gz', 'flows.sqlite', 'minutes.sqlite', 'records.tar.gz',
        'prices.sqlite', 'legacy.sqlite', 'reference.sqlite'}
    for db_name, table in [('flows', 'observations'), ('minutes', 'db1_bars')]:
        target = tmp_path/db_name
        w.verify_copy(snapshot/(db_name+'.sqlite'), target)
        with sqlite3.connect(target) as db:
            assert db.execute('SELECT count(*) FROM '+table).fetchone()[0] == 1
    with w.tarfile.open(snapshot/'ledger.tar.gz') as archive:
        assert set(archive.getnames()) == {'practice-broker.json', '2026-12-21/events.jsonl',
            '2026-12-21/order-refs.jsonl', '2026-12-21/status.json', '2026-12-21/preflight.json'}
        for item in archive:
            assert item.mode == 0o600
            assert archive.extractfile(item).read() == (state/'prism-live-oci'/item.name).read_bytes()
    (snapshot/'ledger.tar.gz').write_bytes(b'broken')
    assert not w.verified_backup(snapshot)


def missing(snapshot):
    """What the health check asks of the set in the usual place."""
    place = w.HOME/'backups'/snapshot.name
    place.mkdir(parents=True)
    w.save(place/'manifest.json', w.read(snapshot/'manifest.json'))
    return w.ledger_missing(snapshot.name)


def other_stock(state, day='2026-12-21'):
    """The live folder of a second stock, with one finished day."""
    folder = state/'prism-live-005850'/day
    folder.parent.mkdir(mode=0o700, exist_ok=True)
    folder.mkdir(mode=0o700)
    for name in ('run.lock', 'preflight.lock'):
        (folder.parent/name).touch()
    (folder/'events.jsonl').write_bytes(b'{"seq":1,"stock":"005850"}\n')
    w.save(folder/'status.json', {'fixture': True})
    return folder


def test_backup_takes_the_ledger_of_every_live_stock(backup_inputs, tmp_path):
    root = tmp_path/'private'
    other_stock(backup_inputs)
    (backup_inputs/'prism-live-005930').mkdir()                      # never traded
    (backup_inputs/'prism-live-notes/2026-12-21').mkdir(parents=True)
    (backup_inputs/'prism-live-notes/2026-12-21/events.jsonl').touch()
    w.backup(root)
    snapshot, = root.iterdir()
    assert w.verified_backup(snapshot) and not missing(snapshot)
    assert {name for name in w.read(snapshot/'manifest.json') if 'ledger' in name} == {
        'ledger.tar.gz', 'ledger-005850.tar.gz'}
    for name, source in (('ledger.tar.gz', 'prism-live-oci'), ('ledger-005850.tar.gz', 'prism-live-005850')):
        with w.tarfile.open(snapshot/name) as archive:
            assert '2026-12-21/events.jsonl' in archive.getnames()
            for item in archive:
                assert archive.extractfile(item).read() == (backup_inputs/source/item.name).read_bytes()
    whole = (snapshot/'ledger-005850.tar.gz').read_bytes()
    (snapshot/'ledger-005850.tar.gz').write_bytes(b'broken')
    assert not w.verified_backup(snapshot)
    (snapshot/'ledger-005850.tar.gz').write_bytes(whole)
    (snapshot/'ledger-5850.tar.gz').write_bytes(b'')
    w.save(snapshot/'manifest.json', {f.name: w.checksum(f) for f in snapshot.iterdir() if f.name != 'manifest.json'})
    assert not w.verified_backup(snapshot)                            # not a name of ours


@pytest.mark.parametrize('damaged,kept', [('prism-live-005850', 'ledger.tar.gz'),
                                          ('prism-live-oci', 'ledger-005850.tar.gz')])
def test_a_damaged_ledger_costs_only_its_own_copy(backup_inputs, tmp_path, capsys, damaged, kept):
    root = tmp_path/'private'
    other_stock(backup_inputs)
    (backup_inputs/damaged/'2026-12-21/events.jsonl').write_bytes(b'{"seq":')
    with pytest.raises(ValueError, match='LEDGER_INCOMPLETE'):        # the job fails, so that somebody is told
        w.backup(root)
    snapshot, = root.iterdir()
    assert w.verified_backup(snapshot) and missing(snapshot)
    assert {name for name in w.read(snapshot/'manifest.json') if 'ledger' in name} == {kept}
    assert 'LEDGER_NOT_COPIED ' in capsys.readouterr().out
    (snapshot/kept).unlink()
    w.save(snapshot/'manifest.json', {f.name: w.checksum(f) for f in snapshot.iterdir() if f.name != 'manifest.json'})
    assert not w.verified_backup(snapshot)                            # never without any ledger


def test_no_ledger_can_be_read(backup_inputs, tmp_path):
    other_stock(backup_inputs)
    for name in ('oci', '005850'):
        (backup_inputs/f'prism-live-{name}/2026-12-21/events.jsonl').write_bytes(b'{"seq":')
    with pytest.raises(ValueError, match='LEDGER_INCOMPLETE'):
        w.backup(tmp_path/'private')
    assert not list((tmp_path/'private').glob('????????-??????'))


def test_a_set_from_before_the_second_stock_is_not_missing_its_ledger(backup_inputs):
    w.backup(w.HOME/'backups')
    name, = [f.name for f in (w.HOME/'backups').iterdir()]
    assert not w.ledger_missing(name)
    today = f'{name[:4]}-{name[4:6]}-{name[6:8]}'
    other_stock(backup_inputs, today)
    assert not w.ledger_missing(name)
    other_stock(backup_inputs)
    assert w.ledger_missing(name)


@pytest.mark.parametrize('name', ['company', 'summary', 'gathered'])
def test_backup_takes_the_later_stores_when_they_exist(backup_inputs, tmp_path, name):
    file = backup_inputs/'prism-agent-db1'/w.BORN[name]
    file.parent.mkdir(parents=True, mode=0o700)
    with sqlite3.connect(file) as db:
        db.execute('CREATE TABLE filings(receipt)')
        db.execute("INSERT INTO filings VALUES ('20261116001175')")
    root = tmp_path/'private'
    w.backup(root)
    snapshot, = root.iterdir()
    assert w.verified_backup(snapshot) and name+'.sqlite' in w.read(snapshot/'manifest.json')
    with sqlite3.connect(snapshot/(name+'.sqlite')) as db:
        assert db.execute('SELECT * FROM filings').fetchall() == [('20261116001175',)]


def test_backup_takes_the_text_files_of_other_jobs_unchanged(backup_inputs, tmp_path):
    texts = {backup_inputs/'prism-r5/010060/2026-12-24/h/answer.json': '{"answer":1}',
             backup_inputs/'prism-kis-titles/2026-12-24/010060.json': '{"titles":["제목"]}',
             backup_inputs/'prism-display-fred/history.json': '{ half written',         # It must not stop the backup.
             tmp_path/'night/results/N1224-1/result.md': '# 결과', tmp_path/'night/cards/N1224-1.md': '# 카드'}
    others = [backup_inputs/'prism-r5/010060/2026-12-24/session.lock', tmp_path/'night/raw/session.json',
              backup_inputs/'prism-live-oci/2026-12-21/arm.json']
    for path, text in {**texts, **dict.fromkeys(others, '{}')}.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    (tmp_path/'night/results/link.md').symlink_to(others[1])
    w.backup(tmp_path/'private')
    snapshot, = (tmp_path/'private').iterdir()
    assert w.verified_backup(snapshot)
    with w.tarfile.open(snapshot/'records.tar.gz') as archive:
        saved = {name: archive.extractfile(name).read().decode() for name in archive.getnames() if name[:6] in ('state/', 'night/')}
    assert saved == {('night/' if path.is_relative_to(tmp_path/'night') else 'state/')
                     + str(path.relative_to(tmp_path/'night' if path.is_relative_to(tmp_path/'night') else backup_inputs)): text
                     for path, text in texts.items()}


@pytest.mark.parametrize('mode', ['missing', 'symlink', 'torn', 'busy', 'wrongdb', 'incomplete'])
def test_unsafe_backup_never_published(backup_inputs, tmp_path, mode):
    root = tmp_path/'private'
    ledger = backup_inputs/'prism-live-oci'
    day = ledger/'2026-12-21'
    with (ledger/'run.lock').open() as lock:
        if mode == 'missing':
            (backup_inputs/'prism-feed/flows.sqlite3').rename(tmp_path/'other')
        elif mode == 'symlink':
            (day/'events.jsonl').rename(tmp_path/'other')
            (day/'events.jsonl').symlink_to(tmp_path/'other')
        elif mode == 'wrongdb':
            with sqlite3.connect(backup_inputs/'prism-minute-archive/market/mi.sqlite3') as db:
                db.execute("UPDATE db1_config SET calendar='{}'")
        elif mode == 'incomplete':
            (day/'events.jsonl').rename(tmp_path/'other')
        elif mode == 'torn':
            (day/'events.jsonl').write_bytes(b'{"seq":')
        else:
            w.fcntl.flock(lock, w.fcntl.LOCK_EX)
        with pytest.raises((OSError, ValueError, sqlite3.Error)):
            w.backup(root)
        assert not list(root.glob('????????-??????'))


def test_retire_only_verified_backups(tmp_path):
    root = tmp_path/'private'
    for i in range(11):
        folder = root/f'20261221-1234{i:02}'
        folder.mkdir(parents=True)
        names = w.LEGACY_FILES if i % 2 == 0 else w.BACKUP_FILES
        for name in names:
            (folder/name).write_bytes(b'backup')
        w.save(folder/'manifest.json', {name: w.checksum(folder/name) for name in names})
        assert w.verified_backup(folder)
        if i == 0:
            (folder/'extra').touch()
        if i == 1:
            (folder/'flows.sqlite').write_bytes(b'broken')
    w.retire_backups(root)
    assert sorted(d.name for d in (root/'retired').iterdir()) == ['20261221-123402', '20261221-123403']
    assert len(list(root.glob('????????-??????'))) == 9
    assert all(w.verified_backup(d) for d in (root/'retired').iterdir())
