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


def synthetic_shadow_day(root, day):
    from mi_service.store import digest
    row = dict(date=day, sessionStartMinute=540, continuousLast=919, priorCompleteClose=10000,
               signals=[], bars=[dict(minute=919, open=9000, high=9000, low=9000, close=9000, volume=1000)])
    source = root/'prism-watchlist/010060/forward/inputs'/(day+'.json')
    plan = root/'prism-agent-db1/paper/sessions'/day/'plan.json'
    status = root/'prism-agent-db1/paper/status'/day/'decision.json'
    docs = [
        (source, dict(ticker='010060', closed=True, asOf=day+'T16:00:00+09:00', row=row, digest=digest(row))),
        (plan, dict(date=day, mode='PAPER_ONLY', decisionEligible=False, priorClose=10000,
                    completed=day+'T08:40:00+09:00', ids=['PRICE'],
                    answer=dict(action='ALLOW', risk='LOW', entryFactor=1))),
        (status, dict(date=day, status='PAPER_READY')),
    ]
    for path, body in docs:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(body))
    return source, plan, status


def shadow_harness(tmp_path, monkeypatch, days):
    from types import SimpleNamespace
    monkeypatch.setattr(cli, 'STATE', tmp_path/'state')
    monkeypatch.setattr(cli, 'session_days', lambda at: [d for d in days if d <= at.date().isoformat()])
    calls = []
    def engine(**kw):
        dates = [row['date'] for row in kw['days']]
        calls.append(dates)
        return dict(date=dates[-1], dates=dates)
    monkeypatch.setattr(cli, 'engine', engine)
    store = tmp_path/'policy'
    with transaction(store) as db:
        register(db, packet(), compute, False)
    args = SimpleNamespace(command='shadow', operation='run')
    def run(day):
        return cli.dispatch(args, datetime.fromisoformat(day+'T16:30:00+09:00'), store)
    def records():
        with transaction(store) as db:
            return db.execute('SELECT day,id,body FROM shadow ORDER BY day,id').fetchall()
    return run, records, calls


@pytest.mark.parametrize('missing_file', [0, 1, 2])
def test_shadow_skips_missing_day_and_preserves_existing_hashes(tmp_path, monkeypatch, missing_file):
    days = ['2026-12-23', '2026-12-24', '2026-12-28', '2026-12-29']
    run, records, calls = shadow_harness(tmp_path, monkeypatch, days)
    synthetic_shadow_day(cli.STATE, days[0])
    missing_paths = synthetic_shadow_day(cli.STATE, days[1])
    missing_paths[missing_file].unlink()
    synthetic_shadow_day(cli.STATE, days[2])
    synthetic_shadow_day(cli.STATE, days[3])
    assert run(days[0])['date'] == days[0]
    original = records()[0]
    result = run(days[2])
    assert result['start'] == days[2] and result['dates'] == [days[2]]
    saved = records()
    gap = json.loads(saved[1][2])
    assert gap['date'] == days[1] and gap['status'] == 'GAP'
    assert gap['reason'] == ('CLOSE_INPUT_MISSING', 'PLAN_MISSING', 'STATUS_MISSING')[missing_file]
    assert saved[0] == original
    # Late arrival never backfills or rewrites a recorded gap.
    synthetic_shadow_day(cli.STATE, days[1])
    assert run(days[2])['duplicate'] is True
    assert records() == saved
    result = run(days[3])
    assert result['start'] == days[2] and result['dates'] == days[2:]
    assert records()[:3] == saved
    assert calls == [[days[0]], [days[2]], days[2:]]


@pytest.mark.parametrize('change', ['delete', 'alter', 'invalid', 'symlink'])
def test_shadow_existing_input_missing_or_tampered_is_fatal(tmp_path, monkeypatch, change):
    days = ['2026-12-23', '2026-12-24']
    run, records, _ = shadow_harness(tmp_path, monkeypatch, days)
    source, _, _ = synthetic_shadow_day(cli.STATE, days[0])
    synthetic_shadow_day(cli.STATE, days[1])
    run(days[0])
    before = records()
    if change == 'delete':
        source.unlink()
    elif change == 'symlink':
        source.unlink()
        source.symlink_to(tmp_path/'absent')
    elif change == 'invalid':
        source.write_text('{')
    else:
        item = json.loads(source.read_text())
        item['row']['priorCompleteClose'] += 1
        from mi_service.store import digest
        item['digest'] = digest(item['row'])
        source.write_text(json.dumps(item))
    with pytest.raises((Failure, OSError, ValueError)) as exc:
        run(days[1])
    if isinstance(exc.value, Failure):
        assert exc.value.code == 6
    assert records() == before


def test_shadow_latest_missing_records_gap_then_next_session_resumes(tmp_path, monkeypatch):
    days = ['2026-12-23', '2026-12-28', '2026-12-29']
    run, records, calls = shadow_harness(tmp_path, monkeypatch, days)
    synthetic_shadow_day(cli.STATE, days[0])
    synthetic_shadow_day(cli.STATE, days[2])
    run(days[0])
    gap = run(days[1])
    assert gap['status'] == 'GAP' and gap['date'] == days[1]
    assert run(days[1])['duplicate'] is True
    result = run(days[2])
    assert result['start'] == days[2] and result['dates'] == [days[2]]
    assert [r[0] for r in records()] == days
    assert calls == [[days[0]], [days[2]]]


def test_shadow_never_treats_holidays_as_missing(tmp_path, monkeypatch):
    days = ['2026-12-23', '2026-12-28', '2026-12-29']
    run, records, _ = shadow_harness(tmp_path, monkeypatch, days)
    for day in days:
        synthetic_shadow_day(cli.STATE, day)
    run(days[0])
    result = run(days[-1])
    assert result['start'] == days[0] and result['dates'] == days
    assert all(json.loads(body).get('status') != 'GAP' for _, _, body in records())


@pytest.mark.parametrize('change', ['body', 'gap_reason'])
def test_shadow_record_tampering_never_rewrites_history(tmp_path, monkeypatch, change):
    days = ['2026-12-23', '2026-12-24', '2026-12-28', '2026-12-29']
    run, records, _ = shadow_harness(tmp_path, monkeypatch, days)
    for day in (days[0], days[2], days[3]):
        synthetic_shadow_day(cli.STATE, day)
    run(days[0])
    run(days[2])
    with transaction(tmp_path/'policy') as db:
        day = days[0] if change == 'body' else days[1]
        body = json.loads(db.execute('SELECT body FROM shadow WHERE day=?', (day,)).fetchone()[0])
        body['start' if change == 'body' else 'reason'] = 'changed'
        db.execute('UPDATE shadow SET body=? WHERE day=?', (json.dumps(body), day))
    before = records()
    with pytest.raises(Failure) as exc:
        run(days[3])
    assert exc.value.code == 6
    assert records() == before


@pytest.mark.parametrize('change', ['invalid_json', 'symlink', 'bad_digest'])
def test_unrecorded_invalid_input_is_not_a_gap(tmp_path, monkeypatch, change):
    days = ['2026-12-23', '2026-12-24', '2026-12-28']
    run, records, _ = shadow_harness(tmp_path, monkeypatch, days)
    synthetic_shadow_day(cli.STATE, days[0])
    source, _, _ = synthetic_shadow_day(cli.STATE, days[1])
    synthetic_shadow_day(cli.STATE, days[2])
    run(days[0])
    before = records()
    if change == 'invalid_json':
        source.write_text('{')
    elif change == 'symlink':
        source.unlink()
        source.symlink_to(tmp_path/'absent')
    else:
        item = json.loads(source.read_text())
        item['digest'] = '0'*64
        source.write_text(json.dumps(item))
    with pytest.raises((Failure, OSError, ValueError)):
        run(days[2])
    assert records() == before


def test_calendar_ignores_consecutive_closures(tmp_path, monkeypatch):
    monkeypatch.setattr(cli, 'STATE', tmp_path)
    folder = tmp_path/'prism-watchlist/market'
    folder.mkdir(parents=True)
    days = ['2026-12-23', '2026-12-24', '2026-12-28', '2026-12-29']
    calendar = dict(coverage={'from':days[0], 'to':days[-1]},
                    sessions=[dict(date=d, sequence=i, close='15:30') for i, d in enumerate(days)])
    with sqlite3.connect(folder/'mi.sqlite3') as db:
        db.execute('CREATE TABLE db1_config(calendar TEXT)')
        db.execute('INSERT INTO db1_config VALUES(?)', (json.dumps(calendar),))
    assert cli.session_days(datetime.fromisoformat('2026-12-27T18:00:00+09:00')) == days[:2]
    assert cli.session_days(datetime.fromisoformat('2026-12-28T18:00:00+09:00')) == days[:3]


def test_shadow_cli_reports_gap_and_returns_six(tmp_path, monkeypatch, capsys):
    days = ['2026-12-23']
    run, records, _ = shadow_harness(tmp_path, monkeypatch, days)
    monkeypatch.setattr(cli, 'ROOT', tmp_path/'policy')
    class Frozen(datetime):
        @classmethod
        def now(cls, tz):
            return cls.fromisoformat('2026-12-23T16:30:00+09:00')
    monkeypatch.setattr(cli, 'datetime', Frozen)
    monkeypatch.setattr('sys.argv', ['prism-swing','policy','shadow','run','--json'])
    assert cli.main() == 6
    output = json.loads(capsys.readouterr().out)
    assert output['status'] == 'GAP' and output['reason'] == 'CLOSE_INPUT_MISSING'
    before = records()
    assert cli.main() == 6
    assert records() == before
