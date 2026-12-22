from datetime import datetime
from types import SimpleNamespace

import pytest

from mi_service.dbv1.read import reference
from mi_service.store import KST, connect, decode, encode
from tools import pointb_local as pb, local_luna, pointb_blind, pointb_status, decision_model
from tools.refresh_agent_references import publish, EXPECTED


@pytest.mark.parametrize('partial',[False,True])
def test_snapshot_uses_matching_source_ids(tmp_path,monkeypatch,partial):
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
    prior='2026-12-17'
    for kind,scope in pb.SCOPES.items():
        row=dict(report_date=target,phase='preopen')
        parts=[dict(id=k,text='test',summary='test',sources=[dict(title='example',url='https://example.com')])
               for k in EXPECTED[scope] if not (partial and k=='events')]
        if kind=='macro':
            row.update(captured_at=captured,executive_summary=dict(items=parts),
                       indicators=[dict(id='SP500',value=5,observationDate='2026-12-17')])
        else:
            row.update(ticker='010060',collected_at=captured,sections=parts)
        (jobs/f'{target}-{kind}.json').write_text(encode(row))
        publish(root/'reference',kind,target,row)
        publish(root/'reference',kind,prior,dict(row,report_date=prior,phase='reconstructed'))
    store=SimpleNamespace(config={},lane='archive')
    data=reference(store,root/'reference','010060',asof,{'from':prior})
    data.update(symbol='010060',as_of=asof,origin='reference',lane='archive')
    def request(port,path,query):
        assert query['from']==prior and query['track']=='both' and query['as_of']==asof
        if query.get('format')=='markdown':
            return 200,'text/markdown',pb.reference_markdown(data)
        return 200,'application/json',encode(data).encode()
    monkeypatch.setattr(pb,'request',request)
    packet,ids,info=pb.evidence(tmp_path,target,prior,asof)
    assert len(ids)==4 and set(packet)=={'FRED','REFERENCE'}
    assert target in packet['REFERENCE'] and prior in packet['REFERENCE']
    assert info['prior']==info['today']==(6 if partial else 7)
    data['blocks'][0]['id']='unrelated'
    data['blocks'][1]['inserted_at']='2026-12-18T10:00:00+00:00'
    packet,ids,info=pb.evidence(tmp_path,target,prior,asof)
    assert info['today']==0 and info['prior']>0 and 'FRED' not in packet
    assert len(ids)==2
    data['symbol']='005850'
    assert pb.evidence(tmp_path,target,prior,asof)[0]=={}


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
    local_luna.decide(dest,packet,model=pointb_blind.MODEL,effort=pointb_blind.EFFORT)
    with pytest.raises(FileExistsError):
        local_luna.decide(dest,packet,model=pointb_blind.MODEL,effort=pointb_blind.EFFORT)


def test_clock_and_stale_board(tmp_path):
    at=datetime(2026,12,21,8,40,tzinfo=KST)
    assert pb.decision_window(at) and not pb.decision_window(at.replace(minute=50))
    board=pointb_status.summary(tmp_path,at,lambda _: '꺼짐')
    assert board['rows'][0]['status']=='OVERDUE'
    assert not board['plan']
    html = pointb_status.page(board)
    assert '이 화면은 조회 전용입니다.' in html
    assert '실주문 없음' not in html
    assert pointb_status.summary(tmp_path,at.replace(day=19),lambda _: '꺼짐')['rows'][0]['status']=='CLOSED'


@pytest.mark.parametrize('verify', [None,'FAILED','VERIFIED'])
def test_price_only_still_decides_once_with_previous_log(tmp_path,monkeypatch,verify):
    monkeypatch.setattr(pb,'STATE',tmp_path)
    monkeypatch.setattr(pb,'WATCH_ROOT',tmp_path)
    expected = dict(model='gpt-6.3-astra',effort='low',revision=0)
    if verify=='VERIFIED':
        expected = decision_model.change(tmp_path,dict(model='gpt-6-luna',effort='max',revision=0),'010060')
    class Morning(datetime):
        @classmethod
        def now(cls,zone):
            return datetime(2026,12,21,8,40,tzinfo=zone)
    monkeypatch.setattr(pb,'datetime',Morning)
    target='2026-12-21'
    prior='2026-12-18'
    if verify:
        pb.save(tmp_path/'status'/target/'verify.json',dict(status=verify,date=target,records={'stale':'id'}))
    for day in ('2026-12-17',prior):
        pb.save(tmp_path/'status'/day/'decision.json',dict(date=day,status='PAPER_READY'))
        pb.save(tmp_path/'sessions'/day/'plan.json',dict(mode='PAPER_ONLY',decisionEligible=False,date=day,
            ids=['PRICE'],completed=day+('T08:45:00+09:00' if day==prior else 'T09:00:00+09:00'),
            answer=dict(action='WAIT',risk='LOW',rationale='prior',warning='risk',links=['private'])))
    monkeypatch.setattr(pb,'now',lambda:pb.instant(target+'T08:40:00+09:00'))
    monkeypatch.setattr(pb,'prices',lambda d:dict(sessions=[[day,[['151900',1,2,1,2,11]]] for day in ('2026-12-17',prior)]))
    monkeypatch.setattr(pb,'preview',lambda *a:dict(decisionEligible=False,mode='PAPER_ONLY'))
    def unavailable(*a,**kw):
        raise ConnectionRefusedError
    monkeypatch.setattr(pb,'request',unavailable)
    def opinion(folder,inputs,web,timeout,model,effort):
        assert (model,effort)==(expected['model'],expected['effort'])
        assert not web and inputs['PRICE'][-1]['volume']==11 and timeout>0
        assert 'FRED' not in inputs and 'private' not in str(inputs)
        assert [p['date'] for p in inputs['PREVIOUS_DECISIONS']]==[prior]
        assert inputs['PREVIOUS_DECISIONS'][0]['rationale']=='prior'
        folder.mkdir(parents=True)
        return {'action':'ALLOW','links':[]}
    monkeypatch.setattr(pb,'decide',opinion)
    assert pb.daily(target)=='PAPER_READY'
    saved=decode((tmp_path/'sessions'/target/'plan.json').read_bytes())
    assert saved['decisionModel']==expected
    assert saved['ids']==['PRICE'] and saved['inputs']['mode']=='PRICE_ONLY'
    assert saved['inputs']['history']==1 and saved['inputs']['issue']=='ConnectionRefusedError'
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
                    rationale='review',links=['private']),
                    decisionModel=dict(model='gpt-6.3-astra',effort='low',revision=0),
                    inputs=dict(mode='PRICE_ONLY',today=0,prior=0,history=1,issue='private'),records={'private':'private'}))
    board=pointb_status.summary(tmp_path,t,lambda _: 'test')
    log=board['history']
    assert [x['date'] for x in log]==['2026-12-21','2026-12-18']
    assert log[0]['status']=='FAILED' and log[0]['reason']=='VERIFY_FAILED' and 'action' not in log[0]
    assert log[1]['action']=='WAIT' and log[1]['rationale']=='review'
    assert log[1]['model']=='gpt-6.3-astra' and log[1]['effort']=='low'
    assert 'model' not in pointb_status.history_row(tmp_path,tmp_path/'status'/'2026-12-18',t)
    assert log[1]['inputs']==dict(mode='PRICE_ONLY',today=0,prior=0,history=1)
    assert 'private' not in str(log)
    pb.save(tmp_path/'sessions/2026-12-18/plan.json',dict(date='2026-12-18',mode='LIVE'))
    assert 'action' not in pointb_status.summary(tmp_path,t,lambda _: 'test')['history'][1]


def test_no_reference_is_explicit_and_local_price_session_persists(tmp_path,monkeypatch):
    def missing(*a,**kw):
        return 404,'application/json',b'{"error_code":"NO_DATA"}'
    monkeypatch.setattr(pb,'request',missing)
    packet,ids,info=pb.evidence(tmp_path,'2026-12-21','2026-12-18',pb.instant('2026-12-21T08:40:00+09:00'))
    assert not packet and not ids and info['issue']=='NO_DATA'
    def execute(cmd,**kw):
        assert 'web_search="disabled"' in cmd and '--ephemeral' not in cmd and 'resume' not in cmd
        assert 'gpt-6.3-astra' in cmd and 'model_reasoning_effort="low"' in cmd
        prompt=kw['input'].decode()
        assert '블라인드' not in prompt and 'PREVIOUS_DECISIONS' in prompt
        with open(cmd[cmd.index('--output-schema')+1]) as f:
            assert decode(f.read())['properties']['evidence_ids']['items']['enum']==['PRICE']
        events=[dict(type='thread.started',thread_id='sample'),
                dict(type='item.completed',item=dict(type='agent_message',text='{}')),
                dict(type='turn.completed')]
        return SimpleNamespace(returncode=0,stdout='\n'.join(map(encode,events)).encode())
    monkeypatch.setattr(local_luna.subprocess,'run',execute)
    local_luna.decide(tmp_path/'session',dict(PRICE=[dict(last=100,volume=20)],PREVIOUS_DECISIONS=[]),
                      model='gpt-6.3-astra',effort='low')
    assert decode((tmp_path/'session/answer.json').read_bytes())['paper_morning']
