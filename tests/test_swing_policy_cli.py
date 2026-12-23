"""Synthetic policy tests. No service, credentials or historical database."""
from copy import deepcopy
from datetime import datetime
import json
import shutil
import sqlite3
import subprocess
import sys

import pytest

from tools.swing_policy import __main__ as cli
from tools.swing_policy.contract import COSTS, R4, Failure, read_submission, verify
from tools.swing_policy.store import choose, lookup, register, selection, shadow, transaction


def packet():
    stats = dict(trades=2, wins=1, avgWin=2, avgLoss=-3, payoff=.6667, net=-1, maxDrawdown=3)
    return dict(contract='swing-policy-v1', id='R4', parent=None, ticker='010060',
                createdAt='2026-12-23T16:00:00+09:00', tool=dict(name='test', version='1.0'),
                rules=deepcopy(R4), note='개발용입니다.', evidence=dict(
                    period={'from':'2025-12-23','to':'2026-07-10','role':'selection'}, sessions=132,
                    ai=False, costs=COSTS.copy(), dataHash='a'*64, result=stats, doubleCost=stats.copy(),
                    variantsTried=1, sealedDataOpened=False))


def proof():
    evidence = packet()['evidence']
    return dict(evidence, **evidence['period'])


def compute(p):
    return verify(p, proof()), proof()


def submit(tmp_path, data):
    path = tmp_path/'test.json'
    path.write_text(json.dumps(data))
    return read_submission(path)


@pytest.mark.parametrize('field,value', [('note','/tmp/x'), ('note','curl example.com'), ('note','$(cmd)'),
    ('id','../x'), ('rules',{}), ('createdAt','invalid'), ('unknown',0), ('ticker','009830')])
def test_reject_free_form_fields(tmp_path, field, value):
    with pytest.raises(Failure, match='정책'):
        submit(tmp_path, dict(packet(), **{field:value}))


@pytest.mark.parametrize('key,value', [('firstDip', float('nan')), ('targets',[2,1]), ('weights',[20]*6),
    ('gap',0), ('dips',[1,2,3,4,5,6]), ('pattern',1), ('stopAfterSix',-1), ('maxHoldDays',True)])
def test_ranges(tmp_path, key, value):
    p = dict(packet(), id='candidate')
    p['rules'][key] = value
    with pytest.raises(Failure):
        submit(tmp_path, p)


def test_file_boundary(tmp_path):
    assert submit(tmp_path, packet()) == packet()
    path = tmp_path/'test.json'
    link = tmp_path/'link'
    link.symlink_to(path)
    with pytest.raises(Failure):
        read_submission(link)
    for raw in (' '*65537, '{"a":null,"a":1}', 'NaN', '[]'):
        path.write_text(raw)
        with pytest.raises(Failure):
            read_submission(path)


@pytest.mark.parametrize('key', ['dataHash','sessions','result','doubleCost'])
def test_falsified_evidence_rejected(key):
    p = packet()
    if key in ('result','doubleCost'):
        p['evidence'][key]['avgLoss'] += .02
    else:
        p['evidence'][key] = 0
    with pytest.raises(Failure) as exc:
        verify(p, proof())
    assert exc.value.code == 3


def test_sealed_or_confirmation_never_opens_archive(monkeypatch):
    monkeypatch.setattr(cli, 'engine', lambda **kw: pytest.fail('archive'))
    p = packet()
    p['evidence']['period']['role'] = 'confirm'
    with pytest.raises(Failure) as exc:
        cli.compute(p)
    assert exc.value.code == 6


def test_transaction_and_selection(tmp_path):
    root = tmp_path/'db'
    with transaction(root) as db:
        assert register(db, packet(), compute, True)['grade'] == '대기'
        assert register(db, packet(), compute, False)['grade'] == '탈락'
        assert register(db, packet(), compute, False)['duplicate']
        with pytest.raises(Failure):
            register(db, dict(packet(), note='different'), compute, False)
        other = dict(packet(), id='S8', parent='R4')
        other['rules']['emergencyStop'] = 8
        assert register(db, other, compute, False)['grade'] == '보호 변경'
        unsupported = dict(other, id='X', rules=dict(R4, maxHoldDays=4))
        assert register(db, unsupported, compute, False)['grade'] == '엔진 미지원'
        with pytest.raises(Failure) as exc:
            choose(db, 'X', 0)
        assert exc.value.code == 4
        assert choose(db, 'S8', 0)['revision'] == 1
        with pytest.raises(Failure) as exc:
            choose(db, 'R4', 0)
        assert exc.value.code == 5
        day = '2026-12-23'
        shadow(db, day, lambda rules: dict(date=day))
        assert shadow(db, day, lambda _: pytest.fail('duplicate'))['duplicate']
        assert db.execute('SELECT count(*) FROM shadow').fetchone() == (1,)
        assert choose(db, None, 1)['id'] == 'R4'
        with pytest.raises(Failure) as exc:
            with transaction(root):
                pytest.fail('second writer')
        assert exc.value.code == 5
    assert root.stat().st_mode & 0o777 == 0o700
    assert (root/'policy.sqlite3').stat().st_mode & 0o777 == 0o600
    with pytest.raises(sqlite3.OperationalError):
        with transaction(root) as db:
            choose(db, 'S8', 2)
            db.execute('PRAGMA max_page_count=1')
            db.execute("INSERT INTO events VALUES('time',1,'test',zeroblob(400000))")
    with transaction(root) as db:
        assert selection(db)[:2] == (2,'R4')
        assert db.execute('PRAGMA integrity_check').fetchone() == ('ok',)


def test_interrupted_writer(tmp_path):
    root = tmp_path/'db'
    with transaction(root) as db:
        register(db, packet(), compute, False)
    script = """import os,sys
from pathlib import Path
from tools.swing_policy.store import transaction
with transaction(Path(sys.argv[1])) as db:
    db.execute("INSERT INTO events VALUES('time',1,'partial','X')")
    os._exit(44)
"""
    result = subprocess.run([sys.executable,'-B','-c',script,str(root)])
    assert result.returncode == 44
    with transaction(root) as db:
        assert lookup(db, 'R4') and db.execute('SELECT count(*) FROM events').fetchone() == (1,)


def test_cli_live_closed_market_queued(tmp_path, monkeypatch, capsys):
    root = tmp_path/'db'
    monkeypatch.setattr(cli, 'ROOT', root)
    monkeypatch.setattr(cli, 'compute', lambda _: pytest.fail('intraday'))
    assert cli.main(['policy','select','010060','R4','--live','--json']) == 4
    assert not root.exists()
    submit(tmp_path, packet())
    class Morning(datetime):
        @classmethod
        def now(cls, tz):
            return cls(2026,12,23,8,30,tzinfo=tz)
    monkeypatch.setattr(cli, 'datetime', Morning)
    assert cli.main(['policy','register',str(tmp_path/'test.json'),'--json']) == 0
    assert cli.main(['policy','show','R4','--json']) == 0
    assert cli.main(['policy','shadow','run','--json']) == 6
    assert '대기' in capsys.readouterr().out


@pytest.mark.skipif(not shutil.which('node'), reason='Node 22 required')
def test_no_protection_by_default_and_emergency_on_gap():
    day = dict(date='2026-12-23', sessionStartMinute=540, continuousLast=919, priorCompleteClose=10000,
               signals=[], bars=[dict(minute=540, open=9000, high=9000, low=8950, close=9000, volume=1000),
                                dict(minute=541, open=8050, high=8200, low=8000, close=8100, volume=1000)])
    base = dict(R4, gap=15)
    result = cli.engine(days=[day], base=base, rules=dict(base, emergencyStop=8))
    assert result['baseline']['shares'] > 0 and result['candidate']['shares'] == 0


@pytest.mark.skipif(not shutil.which('node'), reason='Node 22 required')
@pytest.mark.parametrize('action', ['WAIT', 'AVOID'])
def test_shadow_matches_r4_action_mapping(action):
    day = dict(date='2026-12-23', sessionStartMinute=540, continuousLast=919, priorCompleteClose=10000,
               ids=['PRICE'], answer=dict(action=action, risk='LOW', entryFactor=1, spacingFactor=1,
                   weights=[35,25,10,10,10,10,0], targetFactors=[1,1,1], rationale='test', warning='test',
                   evidence_ids=['PRICE'], links=[]),
               signals=[dict(status='OK', at=540, close=8900, methods={'pattern':[6]})],
               bars=[dict(minute=540, open=9000, high=9000, low=8950, close=9000, volume=1000),
                     dict(minute=541, open=8000, high=8200, low=7900, close=8100, volume=1000)])
    result = cli.engine(days=[day], base=R4, rules=dict(R4, emergencyStop=8))
    if action == 'AVOID':
        assert result['baseline']['shares'] == result['candidate']['shares'] == 0
        assert result['baseline']['result']['trades'] == result['candidate']['result']['trades'] == 0
    else:
        assert result['baseline']['shares'] > 0


def test_missing_latest_close_never_uses_previous_input(tmp_path, monkeypatch):
    monkeypatch.setattr(cli, 'STATE', tmp_path)
    folder = tmp_path/'prism-watchlist/market'
    folder.mkdir(parents=True)
    calendar = dict(coverage={'from':'2026-12-23','to':'2026-12-25'}, sessions=[
        dict(date='2026-12-23', sequence=1, close='15:30'),dict(date='2026-12-24', sequence=2, close='15:30')])
    with sqlite3.connect(folder/'mi.sqlite3') as db:
        db.execute('CREATE TABLE db1_config(calendar TEXT)')
        db.execute('INSERT INTO db1_config VALUES(?)', (json.dumps(calendar),))
    at = datetime.fromisoformat('2026-12-24T18:00:00+09:00')
    assert cli.session_days(at)[-1] == '2026-12-24'
    with pytest.raises(Failure) as exc:
        cli.saved_day(cli.session_days(at)[-1], at)
    assert exc.value.code == 6


@pytest.mark.skipif(not shutil.which('node'), reason='Node 22 required')
def test_shadow_retains_inventory_until_third_session():
    def day(date):
        return dict(date=date, sessionStartMinute=540, continuousLast=919, priorCompleteClose=10000,
                    signals=[], bars=[dict(minute=540, open=9000, high=9000, low=8950, close=9000, volume=1000),
                                      dict(minute=919, open=9000, high=9000, low=9000, close=9000, volume=1000)])
    days = [day(d) for d in ('2026-12-23','2026-12-24','2026-12-28')]
    result = cli.engine(days=days, base=R4, rules=dict(R4, emergencyStop=8))
    assert result['baseline']['result']['trades'] == 1 and result['candidate']['shares'] == 0
