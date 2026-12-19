from datetime import datetime
import pytest

from mi_service.store import KST, connect
from tools.refresh_agent_references import publish, window, check_reply


def test_local_summary_never_predates_storage(tmp_path, monkeypatch):
    for module in ('mi_service.store', 'tools.refresh_agent_references'):
        monkeypatch.setattr(module+'.now',lambda:'2026-12-19T02:00:00.000000+00:00')
    root = tmp_path/'archive'
    with connect(root, write=True, init='archive'):
        pass
    row = dict(ticker='010060',report_date='2026-12-18',phase='reconstructed',
               collected_at='2026-12-19T01:00:00Z',sections=[
                   dict(id='company',summary='Public information',sources=[
                       dict(title='Report',date='2026-12-18',url='https://example.com/report')])])
    assert publish(root,'company','2026-12-18',row)==1
    assert publish(root,'company','2026-12-18',row)==0
    with connect(root) as db:
        record = db.execute('SELECT * FROM summary').fetchone()
        assert record['origin']=='reconstructed' and record['quality']=='partial'
        assert record['available']>=record['captured'] and record['inserted']>=record['available']
    with pytest.raises(ValueError):
        publish(root,'company','2026-12-18',dict(row,ticker='111111'))
    with pytest.raises(ValueError):
        publish(root,'company','2026-12-18',dict(row,token='bad'))
    with pytest.raises(ValueError):
        publish(root,'company','2026-12-18',dict(row,collected_at='2099-12-18T01:00:00Z'))


def test_window_and_missing():
    def kst(m):
        return datetime(2026,12,21,8,m,tzinfo=KST)
    assert window('collect',kst(10)) and not window('collect',kst(35))
    assert window('verify',kst(35)) and not window('verify',kst(40))
    packet = dict(origin='reference',decisionEligible=False,blocks=[
        dict(market_date='2026-12-17',scope='GLOBAL',id='old',items=[dict(section='overnight')])])
    with pytest.raises(ValueError):
        check_reply(packet,'2026-12-18',{'GLOBAL':'old'})


def test_paid_dispatch_is_not_retried(tmp_path, monkeypatch):
    from tools.refresh_agent_references import collect
    with connect(tmp_path/'reference', write=True, init='archive'):
        pass
    jobs = tmp_path/'jobs'
    jobs.mkdir(mode=0o700)
    (jobs/'2026-12-18-company.claim').touch()
    (jobs/'2026-12-18-macro.response').touch()
    monkeypatch.setattr('subprocess.run',lambda *a, **kw: pytest.fail('attempted paid retry'))
    monkeypatch.setenv('FRED_API_KEY','test')
    monkeypatch.setenv('PERPLEXITY_API_KEY','test')
    with pytest.raises(ValueError):
        collect(tmp_path,dict(date='2026-12-18'),'node')
