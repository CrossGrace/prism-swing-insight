"""Use a temporary ledger and the actual offline R4 engine."""
from datetime import datetime
from pathlib import Path
from shutil import which

import pytest

from tools import oci_r4 as r4


def session(day):
    return (day, '090000', '153000')


def preopen(day):
    return datetime.fromisoformat(day+'T08:52:00+09:00')


def failed(root, day):
    r4.save(root/'status'/day/'decision.json', dict(date=day, status='FAILED'))


def ready(root, day, action='ALLOW'):
    r4.save(root/'status'/day/'decision.json', dict(date=day, status='PAPER_READY'))
    answer = dict(risk='HIGH' if action=='AVOID' else 'LOW', action=action, entryFactor=1,
                  spacingFactor=1, weights=[35,25,10,10,10,10,0], targetFactors=[1,1,1],
                  rationale='fixture', warning='risk', evidence_ids=['PRICE'], links=[])
    r4.save(root/'sessions'/day/'plan.json', dict(date=day, mode='PAPER_ONLY', decisionEligible=False,
            priorClose=200000, ids=['PRICE','FRED'], answer=answer, completed=day+'T08:45:00+09:00'))


first, second, third = r4.FIRST, '2026-12-22', '2026-12-23'


@pytest.fixture(autouse=True)
def node(monkeypatch):
    monkeypatch.setattr(r4, 'NODE', Path(which('node')))


def test_failed_day_has_no_equity_and_no_synthetic_plan(tmp_path):
    failed(tmp_path, first)
    out = r4.report(tmp_path, [session(first)], preopen(first), persist_start=True)
    assert out['status']=='MISSING' and out['missingBeforeStart']==[first]
    assert out['startedOn'] is None and 'equity' not in out and 'buys' not in out
    assert not (tmp_path/'sessions').exists() and not (tmp_path/'r4/start.json').exists()


@pytest.mark.parametrize('action,count', [('ALLOW',6),('AVOID',0)])
def test_first_valid_day_starts_once_and_cannot_move(tmp_path, action, count):
    failed(tmp_path, first)
    ready(tmp_path, second, action)
    days = [session(first),session(second)]
    out = r4.report(tmp_path, days, preopen(second), persist_start=True)
    assert out['startedOn']==second and out['missingBeforeStart']==[first]
    assert out['status']=='PREOPEN' and out['equity']==10000000 and len(out['buys'])==count
    assert out['mode']=='PAPER_ONLY' and not out['decisionEligible']
    assert out==r4.report(tmp_path, days, preopen(second), persist_start=True)
    ready(tmp_path, first)
    with pytest.raises(ValueError):
        r4.report(tmp_path, days, preopen(second))


def test_no_reset_after_start_or_damaged_success(tmp_path):
    ready(tmp_path, first)
    r4.report(tmp_path,[session(first)],preopen(first),persist_start=True)
    (tmp_path/'sessions'/first/'plan.json').unlink()
    ready(tmp_path, second)
    days=[session(first),session(second)]
    with pytest.raises(ValueError):
        r4.report(tmp_path,days,preopen(second))
    failed(tmp_path, first)
    with pytest.raises(ValueError):
        r4.report(tmp_path,days,preopen(second))


def test_unknown_day_stays_missing_but_never_skip_a_book(tmp_path):
    failed(tmp_path, first)
    ready(tmp_path, third)
    days=list(map(session, (first,second,third)))
    assert r4.report(tmp_path,days,preopen(third))['missingBeforeStart']==[first,second]
    r4.save(tmp_path/'intraday'/second/'book.json', {})
    with pytest.raises(ValueError):
        r4.report(tmp_path,days,preopen(third))


def test_delayed_book_carries_shares_and_requires_all_later_data(tmp_path):
    failed(tmp_path, first)
    ready(tmp_path, second)
    ready(tmp_path, third)
    src=r4.morning(tmp_path,second)
    path=tmp_path/'intraday'/second
    bars=[dict(minute=i, open=185000, high=185000, low=179000 if i==540 else 185000,
               close=185000, volume=10) for i in range(540,920)]
    r4.save(path/'book.json',dict(source=r4.digest(src),opening=540,bars=bars,
                                observed=second+'T15:21:00+09:00'))
    for slot in range(600,920,60):
        r4.save(path/r4.clock(slot)/'status.json',dict(date=second,status='MISSING',
                                                     signal=dict(at=slot,status='MISSING')))
    r4.save(path/'152000/status.json',dict(status='MARKED'))
    days=list(map(session,(first,second,third)))
    marked=r4.report(tmp_path,days[:2],datetime.fromisoformat(second+'T15:35:00+09:00'),persist_start=True)
    assert marked['startedOn']==second and marked['status']=='MARKED' and marked['shares']==5
    next_day=r4.report(tmp_path,days,preopen(third))
    assert next_day['shares']==5 and next_day['cash']==marked['cash'] and next_day['fills']==[]
    (path/'book.json').unlink()
    with pytest.raises(FileNotFoundError):
        r4.report(tmp_path,days,preopen(third))


def test_late_plan_cannot_start_ledger(tmp_path):
    failed(tmp_path,first)
    ready(tmp_path,second)
    file=tmp_path/'sessions'/second/'plan.json'
    r4.save(file,dict(r4.read(file),completed=second+'T08:50:00+09:00'))
    with pytest.raises(ValueError):
        r4.report(tmp_path,[session(first),session(second)],preopen(second),persist_start=True)
    assert not (tmp_path/'r4/start.json').exists()
