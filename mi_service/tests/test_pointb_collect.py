"""The saved status must name why an OCI preopen step failed. No network, model or real state."""
from datetime import date, datetime
from types import SimpleNamespace
import sys

import pytest

from mi_service.dbv1.core import Store, initialize
from mi_service.dbv1.reference_job import inspect_job
from mi_service.store import KST, connect, decode, encode
from swing_insight.minute_simulator import normalize_minute_session
from tools import pointb_local as pb, pointb_quotes, pointb_status, watch_calendar
from tools.refresh_agent_references import EXPECTED, publish

DAY='2026-12-22'
ALL=[scope+'/'+s for scope,names in EXPECTED.items() for s in sorted(names)]
OPEN=['2026-12-18','2026-12-21','2026-12-22','2026-12-23','2026-12-24','2026-12-28','2026-12-29','2026-12-30','2027-01-04','2027-01-05']


def close(root,day):
    """Take one day out of the stored calendar as the daily collection does it."""
    store=Store(root/'market')
    store.lane='archive'
    watch_calendar.write(store,dict(date=day,opened=False,first='2026-12-01T00:00:00.000000+00:00',after=store.config['revision']))


@pytest.fixture
def lab(tmp_path,monkeypatch):
    monkeypatch.setattr(pb,'ROOT',tmp_path)
    monkeypatch.setattr(pb,'STATE',tmp_path/'paper')
    monkeypatch.setattr(pb,'WATCH_ROOT',tmp_path)
    initialize(tmp_path/'market',dict(source='KRX.test',revision='fixture',coverage={'from':'2026-09-11','to':'2027-01-08'},
        symbols=['010060'],watch_prices=1,sessions=[dict(date=d,sequence=n,open='10:00' if d=='2027-01-04' else '09:00',close='15:30')
                                                    for n,d in enumerate(OPEN)]),'fixture')
    (tmp_path/'local-feed').mkdir()
    with connect(tmp_path/'local-feed/reference',write=True,init='archive'):
        pass
    clock=SimpleNamespace(at=datetime(2026,12,22,8,10,tzinfo=KST))
    class Clock(datetime):
        @classmethod
        def now(cls,zone):
            return clock.at
    monkeypatch.setattr(pb,'datetime',Clock)
    # The calendar library calls every day open. Only its American session is used.
    days=lambda start,end: [dict(date=str(end),usSession='2026-12-21')]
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
def test_a_collection_without_an_optional_section_is_partial_and_names_it(lab,monkeypatch,capsys,lost):
    store(lab,monkeypatch,'macro',EXPECTED['GLOBAL']-{lost})
    store(lab,monkeypatch,'company',EXPECTED['KR.010060'])
    reply(lab,monkeypatch)
    code,saved=lab.run('collect')
    assert code==0 and saved['status']=='PARTIAL' and 'reason' not in saved
    assert saved['missing']==['GLOBAL/'+lost] and set(saved['records'])==set(EXPECTED)
    # The page of the jobs reads this line.
    assert capsys.readouterr().out==f'{DAY} collect PARTIAL  GLOBAL/{lost}\n'
    # A second start in time may still get the part. A late one keeps the record.
    lab.clock.at=lab.clock.at.replace(minute=31)
    assert lab.run('collect')==(None,saved)
    lab.clock.at=lab.clock.at.replace(minute=20)
    reply(lab,monkeypatch,200,dict(target_date=DAY,decisionEligible=False,records={},status='COLLECTED'))
    assert lab.run('collect')[1]['status']=='COLLECTED'


@pytest.mark.parametrize('lost',[{'GLOBAL':{'domestic'},'KR.010060':{'policy'}},{'KR.010060':{'company'}}])
def test_a_collection_without_a_required_section_fails(lab,monkeypatch,lost):
    for kind,scope in pb.SCOPES.items():
        store(lab,monkeypatch,kind,EXPECTED[scope]-lost.get(scope,set()))
    reply(lab,monkeypatch)
    code,saved=lab.run('collect')
    assert code==1 and (saved['status'],saved['reason'])==('FAILED','REFERENCE_PARTIAL')
    assert saved['missing']==[s for s in ALL if s.split('/')[1] in lost.get(s.split('/')[0],())]


@pytest.mark.parametrize('missing',[None,[]])
def test_a_partial_collection_with_an_unknown_gap_fails(lab,monkeypatch,missing):
    reply(lab,monkeypatch,200,dict(target_date=DAY,decisionEligible=False,records={},status='PARTIAL'))
    monkeypatch.setattr(pb,'missing_sections',lambda target:missing)
    code,saved=lab.run('collect')
    assert code==1 and (saved['status'],saved['reason'],saved['missing'])==('FAILED','REFERENCE_PARTIAL',missing)


def test_a_partial_reply_for_another_day_fails(lab,monkeypatch):
    store(lab,monkeypatch,'macro',EXPECTED['GLOBAL']-{'domestic'})
    store(lab,monkeypatch,'company',EXPECTED['KR.010060'])
    reply(lab,monkeypatch,200,dict(target_date='2026-12-21',decisionEligible=False,records={},status='PARTIAL'))
    assert lab.run('collect')[1]['reason']=='UNEXPECTED_REPLY'


def test_the_local_board_shows_a_partial_collection_as_a_warning(tmp_path):
    for task in ('collect','verify'):
        pb.save(tmp_path/'status'/DAY/(task+'.json'),dict(date=DAY,status='PARTIAL',missing=['GLOBAL/domestic']))
    board=pointb_status.summary(tmp_path,datetime(2026,12,22,8,36,tzinfo=KST),lambda _:'켜짐')
    assert board['rows'][0]['missing']==['GLOBAL/domestic'] and 'missing' not in board['rows'][1]
    html=pointb_status.page(board)
    assert html.count('<b class="bad">자료 일부 누락</b>')==1 and html.count('<b class="">요약 일부 확인</b>')==1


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


@pytest.mark.parametrize('day',['2026-12-31',DAY])
def test_a_closed_day_sends_nothing(lab,monkeypatch,day):
    """Also when the exchange closes a day that was open and the calendar library knows nothing of it."""
    lab.clock.at=datetime.fromisoformat(day+'T08:10:00+09:00')
    if day==DAY:
        close(lab.root,day)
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


def test_the_day_before_is_the_last_one_that_was_open(lab,monkeypatch):
    lab.clock.at=datetime(2026,12,22,8,35,tzinfo=KST)
    asked=[]
    monkeypatch.setattr(pb,'evidence',lambda root,target,prior,at: asked.append(prior) or ({},{},dict(today=0,prior=0)))
    pb.perform('verify',DAY,{})
    close(lab.root,'2026-12-21')
    pb.perform('verify',DAY,{})
    assert asked==['2026-12-21','2026-12-18']


@pytest.mark.parametrize('known',[True,False])
def test_the_american_session_is_missing_when_the_library_calls_the_day_closed(lab,monkeypatch,known):
    if not known:
        monkeypatch.setitem(sys.modules,'tools.market_intelligence_calendar',SimpleNamespace(sessions=lambda *_: []))
    asked=[]
    monkeypatch.setattr(pb,'daily',lambda target,result,us: asked.append((target,us)) or 'PAPER_READY')
    assert lab.run('decision')[1]['status']=='PAPER_READY' and asked==[(DAY,'2026-12-21' if known else None)]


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


@pytest.mark.parametrize('closed',[None,'2026-12-30'])
def test_the_next_decision_gets_every_day_that_was_open(lab,monkeypatch,closed):
    """With the late opening of 2027-01-04, and without a day that the exchange closed later. It has no minute at all."""
    def rows(opening):
        first=int(opening[:2])*60
        return [[f'{m//60:02}{m%60:02}00',10,11,9,10,5] for m in range(first,920)]
    pb.save(pb.STATE/'seed.json',dict(ticker='010060',version=1,sessions=[[d,rows('09')] for d in OPEN[:-3]]))
    if closed:
        close(lab.root,closed)
    else:
        pb.save(pb.STATE/'prices/2026-12-30.json',rows('09'))
    class Client:
        def fetch_session_minute_bars(self,symbol,day,*,opening,closing,strict_coverage):
            assert day=='2027-01-04'
            raw=[dict(zip(('time','open','high','low','close','volume'),r)) for r in rows('10')]
            return normalize_minute_session(raw,day,opening=opening,closing=closing,strict_coverage=strict_coverage)
    monkeypatch.setattr(pb,'minute_client',Client)
    sessions=pb.prices('2027-01-05')['sessions']
    assert [d for d,_ in sessions]==[d for d in OPEN[:-1] if d!=closed]
    bars=sessions[-1][1]
    assert len(bars)==320 and (bars[0][0],bars[-1][0])==('100000','151900')


def test_the_quotes_know_the_hours_of_the_day(lab):
    pointb_quotes.bounds_for.cache_clear()
    try:
        assert [pointb_quotes.bounds_for(date.fromisoformat(d)) for d in ('2026-12-30','2026-12-31','2027-01-04')]==[
            (540,920),None,(600,920)]
    finally:
        pointb_quotes.bounds_for.cache_clear()
