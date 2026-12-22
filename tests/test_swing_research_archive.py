from types import SimpleNamespace

import pytest

from tools import swing_minute_archive as a
from tools import watch_prices as w


def test_registry_fail_closed(tmp_path, monkeypatch):
    monkeypatch.setattr(a, 'RESEARCH_ROOT', tmp_path)
    assert a.TICKERS == ('010060','005850','005930')
    assert a.research_codes() == ()
    assert set(a.TARGETS) == {'000660','009830','012330'}
    with pytest.raises(w.Fault):
        a.research('collect', None)


def test_separate_archive_identity(tmp_path):
    cfg = w.calendar(dict(source='KRX.test', coverage={'from':'2026-05-13','to':'2026-12-31'},
                          sessions=[dict(date='2026-05-13',open='09:00',close='15:30')]), a.TICKERS)
    source = SimpleNamespace(config=cfg)
    store = a.open_archive(tmp_path, source, research=True)
    assert store.config['symbols'] == sorted(a.TARGETS)
    with pytest.raises(w.Fault):
        a.open_archive(tmp_path, source)


def test_budget_persists_and_checks_each_request(tmp_path):
    now = lambda hm: w.instant('2026-12-22T'+hm+':00+09:00')
    for hm in ('07:00','16:29','19:20','20:25'):
        with pytest.raises(w.Fault):
            a.reserve(tmp_path, now(hm))
    a.reserve(tmp_path, now('16:30'), maximum=1)
    with pytest.raises(w.Fault):
        a.reserve(tmp_path, now('06:59'), maximum=1)


def test_enrolled_only_collects_bounded_minutes(tmp_path, monkeypatch):
    root = tmp_path/'research'
    original = tmp_path/'original'
    watch = tmp_path/'watch'
    for d in (root, original, watch):
        d.mkdir(mode=0o700)
    monkeypatch.setattr(a, 'ROOT', original)
    monkeypatch.setattr(a, 'EVENING_ROOT', watch)
    monkeypatch.setenv('PRISM_CHART_ARCHIVE', str(watch))
    locks = [watch/'writer.lock', watch/'run.lock', original/'run.lock']
    for lock in locks:
        lock.touch()
    for lock in locks:
        with lock.open('rb') as h:
            a.fcntl.flock(h, a.fcntl.LOCK_EX)
            with pytest.raises(w.Fault):
                with a.shared_locks():
                    pytest.fail()
    monkeypatch.setattr(a, 'RESEARCH_ROOT', root)
    monkeypatch.setattr(w, 'HOME', watch)
    monkeypatch.setattr(w, 'now', lambda: w.instant('2026-12-22T17:45:00+09:00'))
    dates = ['2026-05-12','2026-05-13','2026-12-22','2026-12-23']
    cfg = w.calendar(dict(source='KRX.test', coverage={'from':dates[0],'to':dates[-1]},
                          sessions=[dict(date=d,open='09:00',close='15:30') for d in dates]), a.TICKERS)
    w.initialize(watch/'market', cfg, 'fixture')
    code = a.TARGETS[0]
    record = dict(version=1, ticker=code, role='research', decisionEligible=False, registryHash=a.REGISTRY_HASH)
    path = root/'enrolled'/(code+'.json')
    w.save(path, dict(record,role='live'))
    with pytest.raises(w.Fault):
        a.research('collect', None)
    w.save(path, record)
    calls = []
    client = SimpleNamespace(ensure_token=lambda:'fixture',_opener=lambda *args: calls.append(args))
    def fetch(symbol, day, **kwargs):
        client._opener(symbol,day)
        return [SimpleNamespace(time='090000', open=10, high=10, low=10, close=10, volume=1)]
    client.fetch_session_minute_bars = fetch
    monkeypatch.setattr(w, 'minute_client', lambda:client)
    assert a.research('collect', None) == 1
    assert calls == [(code,dates[1]),(code,dates[2])]
    assert (root/'minute-calls').stat().st_size == 2
    result = w.decode((root/'coverage.json').read_bytes())
    assert set(result['symbols']) == {code} and not result['decisionEligible']
    assert not (original/'market').exists()


def test_actual_zero_receipt_excludes_execution_and_requires_integrity(tmp_path):
    import subprocess
    cfg = w.calendar(dict(source='KRX.test',coverage={'from':'2026-01-01','to':'2026-12-31'},
                          sessions=[dict(date='2026-05-13',open='09:00',close='15:30')]), a.TICKERS)
    store = a.open_archive(tmp_path, SimpleNamespace(config=cfg))
    w.append(store, '010060', '1m', [('2026-05-13',['090000',10.,10.,10.,10.,0.])],
             w.instant('2026-05-14T17:45:00+09:00'))
    subprocess.run(['node','--no-warnings','--input-type=module','-e',"""
        import { bars } from './research/swing/archive.mjs';
        import { DatabaseSync } from 'node:sqlite';
        import assert from 'node:assert/strict';
        const db = new DatabaseSync(process.argv[1]);
        for (const expected of [1,0]) {
          const zeros = new Map();
          assert.equal(bars(db,'010060','1m','2026-05-13','2026-05-13',new Date(),zeros).size,0);
          assert.equal(zeros.size,expected);
          db.exec("UPDATE db1_raw SET hash='invalid'");
        }
    """,str(tmp_path/'market/mi.sqlite3')],check=True)


@pytest.mark.parametrize('failures,mismatch,expected', [(1,0,10),(1,1,1),(0,0,0)])
def test_partial_cli_only_after_audit(tmp_path, monkeypatch, failures, mismatch, expected):
    import sys
    monkeypatch.setattr(sys,'argv',['archive','collect'])
    monkeypatch.setattr(a,'ROOT',tmp_path)
    monkeypatch.setattr(w,'Store',lambda *_:None)
    monkeypatch.setattr(w,'minute_client',lambda:None)
    monkeypatch.setattr(w,'daily_due',lambda *_:[])
    monkeypatch.setattr(a,'open_archive',lambda *_:None)
    store = SimpleNamespace(cal=SimpleNamespace(covers=lambda _:True))
    monkeypatch.setattr(a,'roll_calendar',lambda *_:store)
    monkeypatch.setattr(a,'collect',lambda *args,**kw:failures)
    row = dict(days={},daily=0,complete=0,compared=1,mismatches=mismatch)
    monkeypatch.setattr(a,'audit',lambda *_:dict(symbols={'005850':row}))
    assert a.main()==expected
    assert (tmp_path/'coverage.json').exists()
