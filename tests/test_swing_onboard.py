from datetime import date, timedelta
from types import SimpleNamespace

import pytest

from research.swing import onboard as o

TICKER = '000660'
NAME = 'SK하이닉스'


def days():
    start = date.fromisoformat(o.r.FIRST)
    return [(start+timedelta(days=i)).isoformat() for i in range(-62,2) if i!=-25]


def test_gate_and_calendar(monkeypatch):
    assert o.period(days(),o.r.FIRST,days()[-1]) == days()
    with pytest.raises(ValueError):
        o.period(days()[1:],o.r.FIRST,days()[-1])
    with pytest.raises(ValueError):
        o.period(days(),days()[0],days()[-1])
    for code,name,role in [(TICKER,NAME,'paper'),(TICKER,NAME,'live'),(TICKER,'wrong','research'),
                           ('999999',NAME,'research')]:
        with pytest.raises(ValueError):
            o.authorize(code,name,role)
    monkeypatch.setattr(o.subprocess,'run',lambda *_a,**_k:pytest.fail())
    assert o.replay(TICKER,'R4,S1')['status']=='LOCKED_E2'
    with pytest.raises(ValueError):
        o.replay(TICKER,'OTHER')


@pytest.mark.parametrize('pdno',[TICKER,'00000A'+TICKER])
def test_kis_identity(monkeypatch,pdno):
    output = dict(pdno=pdno,prdt_abrv_name=NAME)
    quote = dict(stck_shrn_iscd=TICKER,rprs_mrkt_kor_name='KOSPI200')
    monkeypatch.setattr(o.health,'kis',lambda client,api,tr,params:dict(output=output if tr=='CTPF1002R' else quote))
    assert o.identity(None,TICKER,NAME)['market']=='KOSPI'
    for field,value in [('pdno','00000B'+TICKER),('prdt_abrv_name','different'),('pdno','')]:
        with monkeypatch.context() as m:
            m.setitem(output,field,value)
            with pytest.raises(ValueError):
                o.identity(None,TICKER,NAME)
    quote['rprs_mrkt_kor_name']='KOSDAQ'
    with pytest.raises(ValueError):
        o.identity(None,TICKER,NAME)


def test_paper_requires_explicit_current_paper_symbol(monkeypatch):
    jobs=[]
    monkeypatch.setattr(o.subprocess,'run',lambda cmd,**_:jobs.append(cmd))
    assert o.paper('005930','삼성전자')['status']=='VERIFY_REQUIRED'
    assert len(jobs)==1 and jobs[0][1:]==['add','005930','삼성전자']
    with pytest.raises(ValueError):
        o.paper(TICKER,NAME)


def test_pipeline_resume_registration_and_quiet_outcomes(tmp_path, monkeypatch, capsys):
    import sqlite3
    from tools import watch_prices as w
    dates = days()
    monkeypatch.setattr(o.archive,'RESEARCH_ROOT',tmp_path/'minutes')
    monkeypatch.setattr(o.store,'ROOT',tmp_path/'news')
    monkeypatch.setattr(w,'HOME',tmp_path/'watch')
    w.HOME.mkdir()
    monkeypatch.setattr(o.r,'calendar',lambda:dates)
    monkeypatch.setattr(o.r,'history',lambda:{})
    monkeypatch.setattr(o.r,'us_sessions',lambda _:o.schedule(dates))
    monkeypatch.setattr(o.archive,'research_window',lambda at:None)
    cfg = w.calendar(dict(source='KRX.test',coverage={'from':o.archive.RESEARCH_START,'to':o.r.LAST},
                          sessions=[dict(date=d,open='09:00',close='15:30') for d in dates]), o.PRIMARY)
    w.initialize(w.HOME/'market',cfg,'fixture')
    calls = []
    def bars(code, day, **kw):
        calls.append(day)
        assert code == TICKER and kw == dict(opening='090000',closing='153000')
        if day == dates[2] and calls.count(day)==1:
            raise TimeoutError
        return [SimpleNamespace(time=t,open=10,high=10,low=10,close=10,volume=int(t!='090100'))
                for t in ('090000','090100','151900','153000')]
    def fetch(api,tr,params):
        if tr==o.r.titles.PROVIDER:
            return [dict(data_dt=params['FID_INPUT_DATE_1'],data_tm='083300',iscd1=TICKER,
                         cntt_usiq_srno='x',hts_pbnt_titl_cntt=NAME)]
        return [dict(stck_bsop_date=d.replace('-',''),bstp_nmix_prpr='99',
                     frgn_ntby_qty='1',orgn_ntby_qty='-1') for d in dates[-3:-1]]
    def daily_page(client,code,selected,name):
        assert code==TICKER and name==NAME
        return {d:dict(stck_bsop_date=d.replace('-',''),flng_cls_code='00',prtt_rate='0.00',
                       mod_yn='N',revl_issu_reas='',**dict.fromkeys(w.WIRE,'10')) for d in selected}
    monkeypatch.setattr(w,'daily_page',daily_page)
    client=SimpleNamespace(ensure_token=lambda:'fixture',fetch_session_minute_bars=bars)
    monkeypatch.setattr(o.r,'transport',lambda *_a,**_k:(client,fetch))
    monkeypatch.setattr(o,'identity',lambda *_a: dict(ticker=TICKER,market='KOSPI'))
    args=['add',TICKER,NAME,'--to',dates[-1]]
    assert o.main(args+['--plan'])==0
    assert not o.store.ROOT.exists() and not o.archive.RESEARCH_ROOT.exists()
    assert o.main(args+['--plan','--verify-identity'])==0
    assert not o.enrolled(TICKER) and not calls
    assert o.main(args)==1
    assert calls == dates
    assert o.enrolled(TICKER)
    assert o.main(args)==1
    assert calls==dates+[dates[2]]
    result=w.decode(capsys.readouterr().out.strip().splitlines()[-1])
    assert result['news']==dict(THIN=2)
    assert result['gaps']['NO_TRADE']==len(dates) and result['closes']==dict(MATCH=len(dates))
    assert result['indexMissing']==result['dailyMissing']==result['flowsMissing']==0
    assert result['status']=='PARTIAL' and result['replay']=='LOCKED_E2'
    assert not {'net','winRate','dd','outcomes','bars'} & result.keys()
    with sqlite3.connect(o.store.ROOT/'reconstructed.sqlite3') as db:
        assert db.execute('SELECT count(*) FROM packets').fetchone()[0]==2
    assert not (w.HOME/'symbols.json').exists()


def test_budget_and_single_client_paths(tmp_path,monkeypatch):
    from contextlib import nullcontext
    from types import SimpleNamespace
    import sqlite3
    db=sqlite3.connect(':memory:')
    o.init(db)
    monkeypatch.setattr(o.archive,'RESEARCH_ROOT',tmp_path)
    monkeypatch.setattr(o.archive,'research_window',lambda _:None)
    monkeypatch.setattr(o.archive,'shared_locks',nullcontext)
    sent=[]
    client=SimpleNamespace(_opener=lambda *args:sent.append(args))
    monkeypatch.setattr(o.w,'minute_client',lambda:client)
    client,_=o.r.transport(db,minutes=True)
    minute = SimpleNamespace(full_url='https://example.invalid/inquire-time-dailychartprice?x')
    client._opener(minute)
    assert (tmp_path/'minute-calls').stat().st_size==1
    for api in ('tokenP','search-stock-info','inquire-price','news-title'):
        client._opener(SimpleNamespace(full_url='https://example.invalid/'+api))
    assert o.r.usage(db)==dict(market=3,titles=4)
    (tmp_path/'minute-calls').write_bytes(b'1'*2200)
    assert not o.estimate(db,TICKER,days(),'research')['withinBudget']
    with pytest.raises(o.w.Fault):
        client._opener(minute)
    assert len(sent)==5
    db.close()


def test_costed_development_only_replay(tmp_path,monkeypatch):
    import sqlite3
    w=o.w
    monkeypatch.setattr(o.archive,'ROOT',tmp_path)
    folder=tmp_path/'market'
    folder.mkdir()
    dates=[(date(2025,12,22)+timedelta(days=i)).isoformat() for i in range(63)]
    cfg=w.calendar(dict(source='KRX.test',coverage={'from':'2024-02-01','to':'2099-01-01'},
                        sessions=[dict(date=d,open='09:00',close='15:30') for d in ['2025-12-19']+dates]),o.PRIMARY)
    cfg['minute_research']=1
    with sqlite3.connect(folder/'mi.sqlite3') as db:
        db.executescript("""CREATE TABLE db1_config(calendar);
           CREATE TABLE db1_bars(symbol, interval, start, available, confirmed, ohlcv, origin, basis);""")
        db.execute('INSERT INTO db1_config VALUES(?)',(w.encode(cfg),))
        def bar(interval,d,i,price):
            t=(i//60,i%60)
            item=dict(open=price,high=price,low=price,close=price,volume=10000)
            db.execute("INSERT INTO db1_bars VALUES('005930',?,?,?,1,?,'receipt','unadjusted')",
                       (interval,d+'T%02d:%02d:00.000000+00:00'%t,d,w.encode(item)))
        for day in dates[-3:]:
            bar('1d',day,0,100000)
        for day in dates[-2:]:
            for i in range(380):
                bar('1m',day,i,89000 if 10<=i<=40 else 100000)
        db.execute("INSERT INTO db1_bars VALUES('005930','1m','2026-07-13','x',1,'INVALID','receipt','unadjusted')")
    result=o.replay('005930','R4,S1')
    assert result['status']=='DEVELOPMENT_ONLY' and result['decisionEligible'] is False
    assert result['buyCostPct']==0.3 and result['sellCostPct']==0.5
    path,=result['paths']
    assert path['from']==dates[61] and set(path['policies'])=={'R4','S1'}
    assert all(v['assessment']=='INSUFFICIENT_TRADES' for v in path['policies'].values())


def test_failure_before_minutes_is_accounted(tmp_path,monkeypatch):
    import sqlite3
    db=sqlite3.connect(':memory:')
    o.init(db)
    monkeypatch.setattr(o.w,'inventory',lambda *_:{})
    monkeypatch.setattr(o.w,'labels',lambda *_:['090000'])
    def fail():
        raise ValueError('fixture')
    result=o.archive.collect(None,SimpleNamespace(ensure_token=fail),
        [SimpleNamespace(date=o.r.FIRST,close='15:30')],o.w.instant('2026-12-23T17:00:00+09:00'),
        limit=1,codes=(TICKER,),observe=lambda *args:o.observe(db,*args))
    assert result==1
    assert db.execute('SELECT ticker,day FROM onboard_failures').fetchall()==[(TICKER,o.r.FIRST)]
    assert db.execute('SELECT count(*) FROM onboard_minutes').fetchone()[0]==0
    db.close()


@pytest.mark.parametrize('change',['resume','price','volume','zero'])
def test_committed_day_and_later_revision(tmp_path,monkeypatch,change):
    import sqlite3
    w=o.w
    db=sqlite3.connect(':memory:')
    o.init(db)
    monkeypatch.setattr(o.archive,'RESEARCH_ROOT',tmp_path)
    o.register(TICKER)
    day=o.r.FIRST
    cfg=w.calendar(dict(source='KRX.test',coverage={'from':o.archive.RESEARCH_START,'to':o.r.LAST},
                        sessions=[dict(date=day,open='09:00',close='15:30')]),o.PRIMARY)
    data=o.archive.open_archive(tmp_path,SimpleNamespace(config=cfg),research=True)
    session=data.cal.session(day)
    labels=w.labels(session,w.now())
    # Simulate a crash after committing DB1 but before the completion record.
    batch=[(day,[t,10,10,10,10,1]) for t in labels]
    w.append(data,TICKER,'1m',batch,w.now())
    db.execute('INSERT INTO daily_bars(ticker,day,payload) VALUES (?,?,?)',(TICKER,day,'{"close":10}'))
    if change=='resume':
        labels.pop(1)
    rows=[SimpleNamespace(time=t,open=10,high=10,low=10,close=10,volume=1) for t in [*labels,'153000']]
    client=SimpleNamespace(ensure_token=lambda:'mock',fetch_session_minute_bars=lambda *a,**k:rows)
    o.archive.collect(data,client,[session],w.now(),limit=1,codes=(TICKER,),observe=lambda *a:o.observe(db,*a))
    if change=='resume':
        assert o.status(db,TICKER,[day])['status']=='COLLECTED'
        assert o.minute_rows(db,TICKER,[day])[day][1]==380
    else:
        price=99 if change=='price' else 10
        volume={'zero':0,'volume':2,'price':1}[change]
        w.append(data,TICKER,'1m',[(day,['090000',price,price,price,price,volume])],w.now())
        with pytest.raises(o.OnboardError,match='MINUTE_RECEIPT_CHANGED'):
            o.status(db,TICKER,[day])
    db.close()


@pytest.mark.parametrize('code',o.TARGETS)
def test_direct_watchlist_rejects_research_before_collection(tmp_path,monkeypatch,code):
    from tools import watchlist
    monkeypatch.setattr(watchlist,'HOME',tmp_path)
    monkeypatch.setattr(watchlist,'REGISTRY',tmp_path/'symbols.json')
    monkeypatch.setattr(watchlist,'sync',lambda *a,**kw:pytest.fail('unexpected sync'))
    with pytest.raises(ValueError,match='RESEARCH_ONLY'):
        watchlist.add(code,o.NAMES[code])
    assert not list(tmp_path.iterdir())
