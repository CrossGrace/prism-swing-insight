"""The saved status must name why an OCI preopen step failed. No network, model or real state."""
from datetime import datetime
from types import SimpleNamespace
import sys

import pytest

from mi_service.dbv1.reference_job import inspect_job
from mi_service.store import KST, connect, decode, encode
from swing_insight.minute_simulator import normalize_minute_session
from tools import pointb_local as pb
from tools.refresh_agent_references import EXPECTED, publish

DAY='2026-12-22'
ALL=[scope+'/'+s for scope,names in EXPECTED.items() for s in sorted(names)]


@pytest.fixture
def lab(tmp_path,monkeypatch):
    monkeypatch.setattr(pb,'ROOT',tmp_path)
    monkeypatch.setattr(pb,'STATE',tmp_path/'paper')
    (tmp_path/'local-feed').mkdir()
    with connect(tmp_path/'local-feed/reference',write=True,init='archive'):
        pass
    clock=SimpleNamespace(at=datetime(2026,12,22,8,10,tzinfo=KST),open=True)
    class Clock(datetime):
        @classmethod
        def now(cls,zone):
            return clock.at
    monkeypatch.setattr(pb,'datetime',Clock)
    days=lambda start,end: [dict(date=str(end))] if clock.open else []
    monkeypatch.setitem(sys.modules,'tools.market_intelligence_calendar',SimpleNamespace(sessions=days))
    def run(action):
        monkeypatch.setattr(sys,'argv',['pointb_local',action])
        code=pb.main()
        return code,decode((pb.STATE/'status'/str(clock.at.date())/(action+'.json')).read_bytes())
    return SimpleNamespace(root=tmp_path,clock=clock,run=run)


def store(lab,monkeypatch,kind,sections):
    at='2026-12-21T23:10:20.000000+00:00'
    for module in ('mi_service.store','tools.refresh_agent_references'):
        monkeypatch.setattr(module+'.now',lambda:at)
    parts=[dict(id=k,text='test',summary='test',sources=[dict(title='example',url='https://example.com')])
           for k in sections]
    row=dict(report_date=DAY,phase='preopen')
    if kind=='macro':
        row.update(captured_at=at,executive_summary=dict(items=parts),indicators=[])
    else:
        row.update(ticker='010060',collected_at=at,sections=parts)
    publish(lab.root/'local-feed/reference',kind,DAY,row)


def reply(lab,monkeypatch,code=200,body=None):
    """Answer with the server's own status record unless a body is given."""
    def request(port,route,**options):
        assert route=='/api/collection/reference' and decode(options['data'])['target_date']==DAY
        value=body or inspect_job(lab.root/'local-feed/reference',DAY)
        return code,'application/json',encode(value).encode()
    monkeypatch.setattr(pb,'request',request)


# 2026-12-21 lost events and 2026-12-22 lost domestic. Both citations had no dated source.
@pytest.mark.parametrize('lost',['events','domestic'])
def test_partial_collection_fails_and_names_the_lost_section(lab,monkeypatch,lost):
    store(lab,monkeypatch,'macro',EXPECTED['GLOBAL']-{lost})
    store(lab,monkeypatch,'company',EXPECTED['KR.010060'])
    reply(lab,monkeypatch)
    code,saved=lab.run('collect')
    assert code==1 and saved['status']=='FAILED'
    assert saved['reason']=='REFERENCE_PARTIAL' and saved['missing']==['GLOBAL/'+lost]
    assert set(saved['records'])==set(EXPECTED)


def test_complete_collection_passes(lab,monkeypatch):
    for kind,scope in pb.SCOPES.items():
        store(lab,monkeypatch,kind,EXPECTED[scope])
    reply(lab,monkeypatch)
    code,saved=lab.run('collect')
    assert code==0 and saved['status']=='COLLECTED' and not {'reason','missing'} & set(saved)


def test_server_refusal_keeps_its_code_and_what_was_saved(lab,monkeypatch):
    store(lab,monkeypatch,'company',EXPECTED['KR.010060'])
    reply(lab,monkeypatch,503,dict(error_code='CHECK_STATUS',request_id='x'))
    code,saved=lab.run('collect')
    assert code==1 and saved['reason']=='CHECK_STATUS'
    assert saved['missing']==[s for s in ALL if s.startswith('GLOBAL/')]
    # An unreadable archive is unknown, never an empty list.
    (lab.root/'local-feed/reference/mi.sqlite3').write_bytes(b'broken')
    assert lab.run('collect')[1]['missing'] is None


def test_calendar_disagreement_is_not_a_pass(lab,monkeypatch):
    reply(lab,monkeypatch,200,dict(target_date=DAY,decisionEligible=False,records={},status='CLOSED'))
    code,saved=lab.run('collect')
    assert code==1 and saved['reason']=='REFERENCE_CLOSED' and saved['missing']==ALL


def test_year_end_closure_sends_nothing(lab,monkeypatch):
    lab.clock.at=datetime(2026,12,31,8,10,tzinfo=KST)
    lab.clock.open=False
    monkeypatch.setattr(pb,'request',lambda *a,**kw: pytest.fail('request on a closed day'))
    for action in ('collect','verify','decision'):
        code,saved=lab.run(action)
        assert code==0 and saved['status']=='CLOSED'


def test_verify_names_what_the_decision_will_not_see(lab,monkeypatch):
    lab.clock.at=datetime(2026,12,22,8,35,tzinfo=KST)
    store(lab,monkeypatch,'macro',EXPECTED['GLOBAL']-{'domestic'})
    store(lab,monkeypatch,'company',EXPECTED['KR.010060'])
    monkeypatch.setattr(pb,'evidence',lambda *a:({},{'GLOBAL':'id'},dict(today=6,prior=7)))
    code,saved=lab.run('verify')
    assert code==0 and saved['status']=='PARTIAL' and saved['missing']==['GLOBAL/domestic','FRED']


def test_decision_failures_are_named_without_leaking_messages(lab,monkeypatch):
    assert lab.run('decision')[1]['reason']=='OUTSIDE_WINDOW'
    lab.clock.at=datetime(2026,12,22,8,40,tzinfo=KST)
    (pb.STATE/'sessions'/DAY).mkdir(parents=True)
    assert lab.run('decision')[1]['reason']=='SESSION_INCOMPLETE'
    for message,reason in [('INCOMPLETE_CONTINUOUS_MINUTE_SESSION',)*2,('private text','ValueError')]:
        def fail(*a):
            raise ValueError(message)
        monkeypatch.setattr(pb,'daily',fail)
        code,saved=lab.run('decision')
        assert code==1 and saved['reason']==reason and 'private' not in encode(saved)


def test_late_new_year_opening_does_not_block_the_next_decision(lab,monkeypatch):
    # The calendar package reports 09:00 for 2027-01-04, but KRX opens at 10:00.
    from swing_insight import __main__ as insight
    monkeypatch.setattr(insight,'_krx_minute_sessions',lambda start,end:[
        ('2026-12-30','090000','153000'),('2027-01-04','090000','153000')])
    def rows(opening):
        first=int(opening[:2])*60
        return [[f'{m//60:02}{m%60:02}00',10,11,9,10,5] for m in range(first,920)]
    pb.save(pb.STATE/'seed.json',dict(ticker='010060',version=1,sessions=[['2026-12-30',rows('09')]]))
    class Client:
        def fetch_session_minute_bars(self,symbol,day,*,opening,closing,strict_coverage):
            assert day=='2027-01-04'
            raw=[dict(zip(('time','open','high','low','close','volume'),r)) for r in rows('10')]
            return normalize_minute_session(raw,day,opening=opening,closing=closing,strict_coverage=strict_coverage)
    monkeypatch.setattr(pb,'minute_client',Client)
    day,bars=pb.prices('2027-01-05')['sessions'][-1]
    assert day=='2027-01-04' and len(bars)==320 and (bars[0][0],bars[-1][0])==('100000','151900')
