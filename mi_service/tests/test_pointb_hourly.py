from datetime import datetime
import shutil
from types import SimpleNamespace
from pathlib import Path
from threading import Thread

import pytest

from mi_service.store import KST, encode, digest
from tools import local_luna, pointb_patterns as patterns, pointb_quotes as quotes, pointb_hourly as hourly
from tools.pointb_local import save

DAY='2026-12-21'
AT=datetime(2026,12,21,10,1,tzinfo=KST)
THREAD='dcb32f25-f7fe-48a8-8032-f6c5074d2a6e'


def data():
    return [[quotes.clock(540+i),200000,201000,188000,190000+i*10,10] for i in range(120)]


def test_cutoff_missing_and_pattern_disjointness():
    history=[('2026-12-18',data())]
    bars=data()
    x=patterns.assess(history,DAY,bars,600)
    assert x['patterns']['1m']['through']<='2026-12-21/0570'
    assert x['patterns']['5m']['n']==0
    assert x==patterns.assess(history,DAY,bars[:60],600)
    assert patterns.assess(history,DAY,bars[:59],600)['status']=='MISSING'
    assert patterns.grade(dict(x,drop=6,score=.7,recovery=1.1,rising=True),'rebound')[0]==7
    assert patterns.grade(dict(x,drop=6,score=.2,recovery=.1,rising=False),'flow')[0]==1
    assert patterns.grade(dict(x,drop=6,score=None),'pattern')[0]==3


def test_resume_requires_returned_id(tmp_path,monkeypatch):
    def run(cmd,**kw):
        assert cmd[-2:]==[THREAD,'-'] and 'resume' in cmd and '--ephemeral' not in cmd
        assert 'read-only' in cmd and 'web_search="disabled"' in cmd
        assert 'gpt-6-luna' in cmd and 'model_reasoning_effort="max"' in cmd
        messages=[dict(type='thread.started',thread_id='different'),
                  dict(type='turn.completed')]
        return SimpleNamespace(returncode=0,stdout='\n'.join(map(encode,messages)))
    monkeypatch.setattr(local_luna.subprocess,'run',run)
    with pytest.raises(ValueError):
        local_luna.decide(tmp_path/'turn',{},thread=THREAD,model='gpt-6-luna',effort='max')


def seed(root):
    answer=dict(action='ALLOW',risk='LOW',entryFactor=1,spacingFactor=1,weights=[35,25,10,10,10,10,0],
                targetFactors=[1,1,1],rationale='ok',warning='risk',evidence_ids=['PRICE'],links=[])
    history=dict(sessions=[['2026-12-18',data()]])
    start=DAY+'T08:40:00+09:00'
    end=DAY+'T08:43:00+09:00'
    path=root/'sessions'/DAY
    save(root/'status'/DAY/'decision.json',dict(date=DAY,status='PAPER_READY'))
    save(path/'plan.json',dict(date=DAY,mode='PAPER_ONLY',completed=end,answer=answer,decisionEligible=False,
         seed=dict(cash=10000000,shares=0,position=None),priorClose=200000,buys=[],sells=[],ids=['PRICE'],
         priceDigest=digest(history)))
    save(path/'request.json',dict(prompt='input',model='gpt-6-luna',effort='max',input_sha256=local_luna.sha('input')))
    save(path/'answer.json',dict(start=start,end=end,model='gpt-6-luna',effort='max',answer=answer,
         input_sha256=local_luna.sha('input'),thread=THREAD,web=True))
    return history


def test_intraday_turn_and_stale_edit(tmp_path,monkeypatch):
    history=seed(tmp_path)
    monkeypatch.setattr(hourly,'schedule',lambda at:(540,920))
    monkeypatch.setattr(hourly,'prices',lambda day:history)
    monkeypatch.setattr(hourly,'daily_context',lambda _:dict(status='MISSING'))
    calls=[]
    def api(method,body=None):
        calls.append(method)
        bars=[dict(zip(('time','open','high','low','close','volume'),b),minute=patterns.minute(b[0])) for b in data()]
        return dict(date=DAY,opening=540,book=dict(exited=False),bars=bars,edits=[],version='v',observed=AT.isoformat())
    def decide(dest,payload,*,thread,timeout,model,effort):
        assert (model,effort)==('gpt-6-luna','max')
        assert thread==THREAD and len(payload['PRICE'])==60
        return dict(keep=False,level=7,targetFactors=[1,1,1],rationale='ok')
    monkeypatch.setattr(hourly,'request',api)
    monkeypatch.setattr(hourly,'decide',decide)
    assert hourly.evaluate(tmp_path,AT,True)=='AMENDED'
    assert hourly.evaluate(tmp_path,AT,True)=='ALREADY_STARTED'
    assert calls==['POST','POST','PATCH']
    assert hourly.evaluate(tmp_path,AT.replace(hour=9),True)=='OUTSIDE'
    record=tmp_path/'sessions'/DAY/'answer.json'
    save(record,dict(quotes.read(record),start='2026-12-20T08:40:00+09:00'))
    assert hourly.evaluate(tmp_path,AT.replace(hour=11),True)=='FAILED'
    assert calls.count('PATCH')==1


def test_socket_and_book(tmp_path,monkeypatch):
    seed(tmp_path)
    monkeypatch.setattr(quotes,'schedule',lambda at:(540,920))
    monkeypatch.setattr(quotes,'datetime',SimpleNamespace(now=lambda tz:AT))
    node=shutil.which('node')
    if not node or int(quotes.subprocess.check_output([node,'-p','process.versions.node.split(".")[0]']))<22:
        pytest.skip('Node 22 required by the local ledger')
    monkeypatch.setattr(quotes,'NODE',Path(node))
    def fetch(*args,**kw):
        return [SimpleNamespace(time=t,open=o,high=h,low=l,close=c,volume=v) for t,o,h,l,c,v in data()[:61]]
    sock=tmp_path/'p.sock'
    with quotes.UnixStreamServer(str(sock),quotes.Handler) as server:
        server.root=tmp_path
        server.provider=lambda:SimpleNamespace(fetch_session_minute_bars=fetch)
        worker=Thread(target=server.serve_forever,daemon=True)
        worker.start()
        try:
            original=quotes.request(path=sock)
            assert original['book']['buys'][0]['limit']==184000
            first=quotes.request('POST',path=sock)
            change=dict(date=DAY,version=first['version'],level=7,targetFactors=[.9,1,1],rationale='ok')
            edited=quotes.request('PATCH',change,path=sock)
            assert edited['book']['buys'][0]['limit']==188000
            assert edited['edits'][0]['minute']==602
            assert edited['original']==first['original']
            assert quotes.request(path=sock)==edited
            with pytest.raises(ValueError):
                quotes.request('PATCH',change,path=sock)
        finally:
            server.shutdown()


def test_r4_saved_inputs_only(tmp_path):
    from tools.oci_r4 import collect, report
    sessions = [(DAY, '090000', '153000')]
    assert report(tmp_path, [], AT.replace(day=20))['status'] == 'PENDING'
    seed(tmp_path)
    plan_path = tmp_path/'sessions'/DAY/'plan.json'
    source = dict(quotes.read(plan_path), ids=['PRICE','FRED'])
    save(plan_path, source)
    assert not collect(tmp_path, sessions, AT.replace(hour=8,minute=52))[0]['bars']
    path = tmp_path/'intraday'/DAY
    bars = [dict(minute=540+i, open=190000, high=191000, low=189000, close=190000, volume=1)
            for i in range(61)]
    book = dict(source=digest(source), opening=540, observed=AT.isoformat(), bars=bars)
    save(path/'book.json', book)
    with pytest.raises(FileNotFoundError):
        collect(tmp_path, sessions, AT)
    signal = dict(at=600, status='OK', close=190000, drop=5, recovery=0, rising=False, score=.65)
    signal['methods'] = {method:list(patterns.grade(signal, method)) for method in patterns.METHODS}
    save(path/'100000'/'status.json', dict(date=DAY, status='KEPT', signal=signal))
    assert collect(tmp_path, sessions, AT)[0]['signals'] == [signal]
    bars[59]['close'] = 189500
    save(path/'book.json', book)
    with pytest.raises(ValueError):
        collect(tmp_path, sessions, AT)
    save(path/'book.json', dict(book, source='unrelated'))
    with pytest.raises(ValueError):
        collect(tmp_path, sessions, AT)


def test_no_summary_morning_can_resume_and_feed_r4(tmp_path,monkeypatch):
    from tools import oci_r4, selected_paper
    seed(tmp_path)
    folder=tmp_path/'sessions'/DAY
    original=quotes.read(folder/'plan.json')
    original['inputs']=dict(mode='PRICE_ONLY')
    save(folder/'plan.json',original)
    save(folder/'request.json',dict(quotes.read(folder/'request.json'),paper_morning=True))
    reply=dict(quotes.read(folder/'answer.json'),web=False,web_searches=0,paper_morning=True)
    save(folder/'answer.json',reply)
    assert hourly.session(tmp_path,DAY,original)==(THREAD,dict(model='gpt-6-luna',effort='max',revision=0))
    save(folder/'answer.json',dict(reply,web_searches=1))
    with pytest.raises(ValueError):
        hourly.session(tmp_path,DAY,original)
    monkeypatch.setattr(selected_paper,'STATE',tmp_path)
    assert selected_paper.opinion(tmp_path,'010060',DAY,AT)==original
    monkeypatch.setattr(oci_r4,'NODE',Path(shutil.which('node')))
    assert oci_r4.report(tmp_path,[(DAY,'090000','153000')],AT.replace(hour=8,minute=52))['status']=='PREOPEN'


def test_resume_pins_the_verified_morning_model(tmp_path):
    seed(tmp_path)
    base = tmp_path/'sessions'/DAY
    profile = dict(model='gpt-6.3-astra',effort='low',revision=1)
    plan = dict(quotes.read(base/'plan.json'),decisionModel=profile)
    with pytest.raises(ValueError):
        hourly.session(tmp_path,DAY,plan)
    for name in ['request','answer']:
        path = base/(name+'.json')
        save(path,dict(quotes.read(path),model=profile['model'],effort=profile['effort']))
    assert hourly.session(tmp_path,DAY,plan)==(THREAD,profile)
    with pytest.raises(ValueError):
        hourly.session(tmp_path,DAY,dict(plan,decisionModel=dict(profile,effort='max')))
