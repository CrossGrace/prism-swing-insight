from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

import pytest

from mi_service.store import KST, connect, decode, encode
from tools import pointb_local as pb, local_luna, pointb_blind, pointb_status
from tools.refresh_agent_references import publish, EXPECTED


def test_snapshot_uses_matching_source_ids(tmp_path,monkeypatch):
    root=tmp_path/'local-feed'
    jobs=root/'jobs'
    jobs.mkdir(parents=True)
    with connect(root/'reference',write=True,init='archive'):
        pass
    target='2026-12-18'
    asof='2026-12-17T23:40:00.000000+00:00'
    captured='2026-12-17T23:10:00.000000+00:00'
    for mod in ('mi_service.store','tools.refresh_agent_references'):
        monkeypatch.setattr(mod+'.now',lambda:'2026-12-17T23:12:00.000000+00:00')
    blocks=[]
    for kind,scope in pb.SCOPES.items():
        row=dict(report_date=target,phase='preopen')
        parts=[dict(id=k,text='test',summary='test',sources=[dict(title='example',url='https://example.com')])
               for k in EXPECTED[scope]]
        if kind=='macro':
            row.update(captured_at=captured,executive_summary=dict(items=parts),
                       indicators=[dict(id='SP500',value=5,observationDate='2026-12-17')])
        else:
            row.update(ticker='010060',collected_at=captured,sections=parts)
        (jobs/f'{target}-{kind}.json').write_text(encode(row))
        publish(root/'reference',kind,target,row)
        with connect(root/'reference') as db:
            key=db.execute('SELECT id FROM summary WHERE entity=?',(scope,)).fetchone()[0]
        blocks.append(dict(scope=scope,market_date=target,id=key,origin='late',
                           items=[dict(section=k,text='text') for k in EXPECTED[scope]]))
    monkeypatch.setattr(pb,'reader',lambda *a,**kw:dict(blocks=blocks,symbol='010060',as_of=asof,
        missing_today=[],origin='reference',decisionEligible=False))
    packet,ids=pb.evidence(tmp_path,target,asof)
    assert len(ids)==2 and set(packet)=={'FRED','GLOBAL','KR.010060'}
    blocks[0]['id']='unrelated'
    with pytest.raises(ValueError):
        pb.evidence(tmp_path,target,asof)


def test_mask_and_dispatch(tmp_path,monkeypatch):
    prices=[[1,2,1,2,100],[2,3,1,2,200]]
    packet=pointb_blind.packet(prices)
    assert packet['PRICE'][0][:4]==[50,100,50,100]
    monkeypatch.setenv('PRISM_DB_READER','private')
    def execute(cmd, **kw):
        assert 'resume' not in cmd and 'gpt-6-luna' in cmd and 'model_reasoning_effort="max"' in cmd
        assert 'web_search="disabled"' in cmd and 'PRISM_DB_READER' not in kw['env']
        assert '010060' not in kw['input'].decode()
        events=[dict(type='thread.started',thread_id='sample'),
                dict(type='item.completed',item=dict(type='agent_message',text='{}')),
                dict(type='turn.completed')]
        return SimpleNamespace(returncode=0,stdout='\n'.join(map(encode,events)).encode())
    monkeypatch.setattr(local_luna.subprocess,'run',execute)
    dest=tmp_path/'sample'
    local_luna.decide(dest,packet)
    with pytest.raises(FileExistsError):
        local_luna.decide(dest,packet)


def test_clock_and_stale_board(tmp_path):
    at=datetime(2026,12,21,8,40,tzinfo=KST)
    assert pb.decision_window(at) and not pb.decision_window(at.replace(minute=50))
    board=pointb_status.summary(tmp_path,at,lambda _: '꺼짐')
    assert board['rows'][0]['status']=='OVERDUE'
    assert not board['plan']
    assert '실주문 없음' in pointb_status.page(board)
    assert pointb_status.summary(tmp_path,at.replace(day=19),lambda _: '꺼짐')['rows'][0]['status']=='CLOSED'


def test_paper_session_denies_missing_verification_and_never_resumes(tmp_path,monkeypatch):
    monkeypatch.setattr(pb,'STATE',tmp_path)
    class Morning:
        def __getattr__(self,key):
            return getattr(datetime,key)
        @staticmethod
        def now(zone):
            return datetime(2026,12,21,8,40,tzinfo=zone)
    monkeypatch.setattr(pb,'datetime',Morning())
    target='2026-12-21'
    with pytest.raises(FileNotFoundError):
        pb.daily(target)
    pb.save(tmp_path/'status'/target/'verify.json',dict(status='VERIFIED',date=target,records={'x':'ok'}))
    monkeypatch.setattr(pb,'prices',lambda d:dict(sessions=[['2026-12-18',[['151900',1,2,1,2,1]]]]))
    monkeypatch.setattr(pb,'preview',lambda *a:dict(decisionEligible=False,mode='PAPER_ONLY'))
    monkeypatch.setattr(pb,'evidence',lambda *a:({'FRED':[]},{'x':'wrong'}))
    with pytest.raises(ValueError):
        pb.daily(target)
    monkeypatch.setattr(pb,'evidence',lambda *a:({'FRED':[]},{'x':'ok'}))
    def opinion(folder,inputs,web,timeout):
        assert web and inputs['PRICE'][0]['date']<target and timeout>0
        folder.mkdir(parents=True)
        return {'action':'WAIT'}
    monkeypatch.setattr(pb,'decide',opinion)
    assert pb.daily(target)=='PAPER_READY'
    assert pb.daily(target)=='ALREADY_SAVED'


def test_board_previous_decisions_are_dated_and_separate_from_failed_attempts(tmp_path):
    t=datetime(2026,12,21,10,5,tzinfo=KST)
    for day in ['2026-12-18','2026-12-21','2026-12-22']:
        pb.save(tmp_path/'status'/day/'decision.json',dict(date=day,status='FAILED' if day==t.date().isoformat() else 'PAPER_READY',
                end=day+'T08:44:00+09:00',error='private'))
        pb.save(tmp_path/'status'/day/'verify.json',dict(date=day,status='FAILED'))
        if day!='2026-12-21':
            pb.save(tmp_path/'sessions'/day/'plan.json',dict(mode='PAPER_ONLY',decisionEligible=False,date=day,
                completed=day+'T08:43:00+09:00',answer=dict(action='WAIT',risk='MEDIUM',warning='risk',
                    rationale='review',links=['private']),records={'private':'private'}))
    board=pointb_status.summary(tmp_path,t,lambda _: 'test')
    log=board['history']
    assert [x['date'] for x in log]==['2026-12-21','2026-12-18']
    assert log[0]['status']=='FAILED' and log[0]['reason']=='VERIFY_FAILED' and 'action' not in log[0]
    assert log[1]['action']=='WAIT' and log[1]['rationale']=='review'
    assert 'private' not in str(log)
    pb.save(tmp_path/'sessions/2026-12-18/plan.json',dict(date='2026-12-18',mode='LIVE'))
    assert 'action' not in pointb_status.summary(tmp_path,t,lambda _: 'test')['history'][1]
