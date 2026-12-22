import json
import sqlite3

import pytest

from research.swing_news import reconstruct as r
from tools import swing_minute_archive as a

DAYS = ['2026-09-10','2026-09-11','2026-09-14','2026-09-15']
US = dict(zip(DAYS[1:], DAYS))
CODE = '010060'


@pytest.fixture
def db():
    conn = sqlite3.connect(':memory:')
    r.init(conn)
    yield conn
    conn.close()


def test_range_sealed_and_pending(monkeypatch):
    monkeypatch.setattr(a, 'research_codes', lambda: ())
    with pytest.raises(ValueError):
        r.plan('000660', DAYS, DAYS[1], DAYS[-1])
    assert r.plan(CODE, DAYS, DAYS[1], DAYS[-1]) == dict(zip(DAYS[2:], DAYS[1:]))
    with pytest.raises(ValueError):
        r.plan(CODE, DAYS, DAYS[1], DAYS[1])
    with pytest.raises(ValueError):
        r.plan('005930', DAYS, '2026-07-10', DAYS[-1])


def test_cap_survives_restart(tmp_path):
    path = tmp_path/'study.sqlite'
    with sqlite3.connect(path) as db:
        r.init(db)
        assert r.usage(db) == {'titles':3,'market':0}
        r.reserve(db,'titles','fixture',maximum=4)
    with sqlite3.connect(path) as db:
        r.init(db)
        with pytest.raises(ValueError):
            r.reserve(db,'titles','fixture',maximum=4)
        assert r.usage(db)['titles'] == 4


def fake(api, tr, params):
    if api == 'news-title':
        day = params['FID_INPUT_DATE_1']
        return [dict(data_dt=day, data_tm=tm, cntt_usiq_srno=tm, iscd1=CODE, hts_pbnt_titl_cntt='OCI'+tm)
                for tm in ('083301','083300')]
    return [dict(stck_bsop_date=d.replace('-',''),frgn_ntby_qty=str(i),orgn_ntby_qty='-1',
                 bstp_nmix_prpr='99') for i,d in enumerate(DAYS)]


def test_reconstructed_pipeline(db):
    calls = []
    def fetch(*args):
        calls.append(args[0])
        return fake(*args)
    cfg = {'FRED.SP500':{'rows':[dict(date=d,value=i+10) for i,d in enumerate(DAYS)]},
           'FRED.UNRATE':{'rows':[dict(date=DAYS[1],value=1)]}}
    plan = r.plan(CODE,DAYS,DAYS[1],DAYS[-1])
    args = (db,CODE,plan,US,cfg,fetch)
    r.collect(*args,limit=1)
    r.collect(*args)
    r.collect(*args)
    assert len(calls) == 4
    a,b = [json.loads(row[0]) for row in db.execute('SELECT payload FROM packets ORDER BY day')]
    assert a['origin']=='reconstructed' and a['decisionEligible'] is False
    assert [t['id'] for t in a['titles']] == ['083300']
    assert a['flows'][0]['foreign']==1 and b['flows'][0]['foreign']==2
    values = {n['id']:n['value'] for n in a['numbers']}
    assert values['FRED.SP500']==11 and values['FRED.UNRATE'] is None
    assert values['KIS.0001']==99 and values['KIS.SECTOR'] is None
    with pytest.raises(sqlite3.IntegrityError):
        db.execute("UPDATE packets SET payload='{}'")


def test_cli_pipeline_with_fake_transport_and_locks(tmp_path, monkeypatch):
    import io
    from urllib.parse import parse_qs,urlsplit
    from swing_insight.kis_minutes import KISMinuteClient
    from research.swing_news import store

    monkeypatch.setattr(store,'ROOT',tmp_path/'news')
    monkeypatch.setattr(a,'RESEARCH_ROOT',tmp_path/'minutes')
    monkeypatch.setattr(a,'ROOT',tmp_path/'original')
    monkeypatch.setattr(a,'EVENING_ROOT',tmp_path/'evening')
    monkeypatch.setenv('PRISM_CHART_ARCHIVE', str(tmp_path))
    monkeypatch.setenv('PRISM_DISPLAY_FRED_ROOT', str(tmp_path))
    (tmp_path/'history.json').write_text(json.dumps(dict(version=1,series={
        'FRED.SP500':dict(rows=[dict(date='2026-09-01',value=1)])})))
    for root in (a.ROOT,a.EVENING_ROOT):
        root.mkdir()
        (root/'run.lock').touch()
    (tmp_path/'writer.lock').touch()
    monkeypatch.setattr(r,'calendar',lambda: DAYS)
    monkeypatch.setattr(r.w,'now',lambda:r.w.instant('2026-12-23T17:00:00+09:00'))
    calls = []
    def opener(req, timeout):
        route = urlsplit(req.full_url)
        api = route.path.split('/')[-1]
        calls.append(api)
        if req.data:
            return io.BytesIO(b'{"access_token":"fixture"}')
        params = {k:v[0] for k,v in parse_qs(route.query).items()}
        rows = fake(api,None,params)
        return io.BytesIO(json.dumps(dict(rt_cd='0',output=rows,output2=rows)).encode())
    monkeypatch.setattr(r.w,'minute_client',lambda: KISMinuteClient(
        app_key='fixture',app_secret='fixture',access_token='',opener=opener,request_interval=0))
    assert r.run('status',CODE)['pending']==2
    assert not store.ROOT.exists()
    assert r.run('collect',CODE,limit=1)['pending']==1
    assert r.run('collect',CODE)['pending']==0
    assert r.run('collect',CODE)['usage']==dict(market=4,titles=5)
    assert len(calls)==6
    assert r.us_sessions(['2026-09-14'])['2026-09-14']=='2026-09-11'


def test_daily_only_after_enrollment_and_missing_flag_is_not_zero(db,monkeypatch):
    calls = []
    def page(client,code,days,name):
        calls.append(days)
        return {d:dict(stck_bsop_date=d.replace('-',''),flng_cls_code='00' if d==days[0] else '02',
                       prtt_rate='0.00',mod_yn='N',revl_issu_reas='',**dict.fromkeys(r.w.WIRE,'10')) for d in days}
    monkeypatch.setattr(r.w,'daily_page',page)
    monkeypatch.setattr(a,'research_codes',lambda:('000660',))
    with pytest.raises(ValueError):
        r.daily(db,None,'010060',DAYS)
    r.daily(db,None,'000660',DAYS)
    r.daily(db,None,'000660',DAYS)
    assert calls == [DAYS]
    assert db.execute('SELECT day FROM daily_bars').fetchall()==[(DAYS[0],)]


def test_packet_blocks_future_market_date(db):
    packet = r.titles.packet(CODE,DAYS[-1],DAYS[-2],[],None,(None,None))
    with pytest.raises(ValueError):
        r.titles.extend_numbers(packet,r.numbers({},DAYS[-1],DAYS[-2]))
    with pytest.raises(ValueError):
        r.collect(db,CODE,{DAYS[1]:DAYS[0]},US,{},lambda *_:pytest.fail())


def test_multi_page_range_and_duplicate_rejection(db):
    from datetime import date,timedelta
    days = [(date(2026,9,11)+timedelta(days=i)).isoformat() for i in range(62)]
    cursors = []
    def page(_api,_tr,params):
        cursor = params['FID_INPUT_DATE_1']
        cursors.append(cursor)
        return [dict(stck_bsop_date=cursor, frgn_ntby_qty='', orgn_ntby_qty='0')]
    rows = r.market(db,page,days,CODE)
    assert len(cursors)==3 and rows[days[29]]==[None,0]
    with pytest.raises(ValueError):
        r.market(db,lambda *args: page(*args)*2,days[:1],CODE)


def test_failed_title_is_not_a_packet_or_replayed_market_query(db):
    schedule = r.plan(CODE,DAYS,DAYS[1],DAYS[-1])
    calls = []
    def partial(*args):
        calls.append(args[0])
        if args[0]=='news-title':
            raise TimeoutError
        return fake(*args)
    with pytest.raises(TimeoutError):
        r.collect(db,CODE,schedule,US,{},partial)
    assert r.pending(db,CODE,schedule)==list(schedule)
    def replay(*args):
        assert args[0]=='news-title'
        return fake(*args)
    r.collect(db,CODE,schedule,US,{},replay)
    assert not r.pending(db,CODE,schedule)


def test_busy_or_linked_lock_blocks_before_ddl(tmp_path, monkeypatch):
    lock_dir = tmp_path/'minutes'
    lock_dir.mkdir(mode=0o700)
    monkeypatch.setattr(a,'RESEARCH_ROOT',lock_dir)
    monkeypatch.setattr(r.store,'ROOT',tmp_path/'news')
    monkeypatch.setattr(r.w,'now',lambda:r.w.instant('2026-12-23T17:00:00+09:00'))
    monkeypatch.setattr(r,'history',lambda:pytest.fail())
    monkeypatch.setattr(r,'calendar',lambda:pytest.fail())
    with (lock_dir/'run.lock').open('a') as held:
        r.fcntl.flock(held, r.fcntl.LOCK_EX)
        with pytest.raises(BlockingIOError):
            r.run('collect',CODE)
    other = tmp_path/'other'
    other.mkdir(mode=0o700)
    monkeypatch.setattr(a,'RESEARCH_ROOT',other)
    (other/'run.lock').symlink_to(lock_dir/'run.lock')
    with pytest.raises(ValueError):
        r.run('collect',CODE)
    assert not r.store.ROOT.exists()


@pytest.mark.parametrize('action',['status','collect'])
def test_missing_or_empty_history_prevents_immutable_writes(action,tmp_path,monkeypatch):
    monkeypatch.setattr(a,'RESEARCH_ROOT',tmp_path/'minutes')
    monkeypatch.setattr(r.store,'ROOT',tmp_path/'news')
    monkeypatch.setattr(r.w,'now',lambda:r.w.instant('2026-12-23T17:00:00+09:00'))
    monkeypatch.setattr(r,'calendar',lambda:pytest.fail())
    monkeypatch.delenv('PRISM_DISPLAY_FRED_ROOT',raising=False)
    with pytest.raises(ValueError):
        r.run(action,CODE)
    monkeypatch.setenv('PRISM_DISPLAY_FRED_ROOT',str(tmp_path))
    with pytest.raises(ValueError):
        r.run(action,CODE)
    (tmp_path/'history.json').write_text('{"version":1,"series":{}}')
    with pytest.raises(ValueError):
        r.run(action,CODE)
    assert not r.store.ROOT.exists()


def test_kospi_fifty_session_cap(db):
    from datetime import date, timedelta
    dates = [(date(2026,9,11)+timedelta(days=i)).isoformat() for i in range(68)]
    calls = []
    def capped(api,tr,params):
        assert tr=='FHKUP03500100'
        requested = [d.replace('-','') for d in dates
                     if params['FID_INPUT_DATE_1'] <= d.replace('-','') <= params['FID_INPUT_DATE_2']]
        calls.append(len(requested))
        return [dict(stck_bsop_date=d,bstp_nmix_prpr='100') for d in requested[-50:]]
    assert len(r.market(db,capped,dates)) == 68
    assert calls == [50,18]
    assert len(r.market(db,capped,dates)) == 68 and calls == [50,18]


def test_append_only_index_repair(db):
    schedule = r.plan(CODE,DAYS,DAYS[1],DAYS[-1])
    for i, (day, prior) in enumerate(schedule.items()):
        row = r.titles.packet(CODE,day,prior,[],None if not i else 42.,(-2,3))
        r.titles.persist(db,row,prior)
    before = db.execute('SELECT payload FROM packets ORDER BY day').fetchall()
    calls=[]
    def fetch(api,tr,params):
        assert tr=='FHKUP03500100'
        assert params['FID_INPUT_DATE_1']==params['FID_INPUT_DATE_2']=='20260911'
        calls.append(params)
        return fake(api,tr,params)
    assert r.repair_index(db,CODE,schedule,fetch)==1
    assert r.repair_index(db,CODE,schedule,fetch)==0 and len(calls)==1
    assert db.execute('SELECT payload FROM packets ORDER BY day').fetchall()==before
    record = r.read_packet(db,CODE,DAYS[2],DAYS[1])
    original = json.loads(before[0][0])
    assert record['numbers'][0]['value']==99
    assert r.read_packet(db,CODE,DAYS[3],DAYS[2])['numbers'][0]['value']==42
    old,new = db.execute('SELECT original_hash,repaired_hash FROM index_repairs').fetchone()
    assert old==original['inputHash'] and new==record.pop('inputHash')==r.store.digest(record) and old!=new
    with pytest.raises(sqlite3.IntegrityError):
        db.execute('DELETE FROM index_repairs')
    with pytest.raises(sqlite3.IntegrityError):
        db.execute("UPDATE index_repairs SET repaired_hash='changed'")
    with pytest.raises(ValueError):
        r.read_packet(db,CODE,DAYS[2],DAYS[0])
    with pytest.raises(ValueError):
        r.repair_index(db,CODE,{DAYS[1]:DAYS[0]},lambda *_:pytest.fail())


def test_offline_legacy_68_session_page_and_18_cached_recovery(tmp_path, monkeypatch):
    from datetime import date, timedelta
    dates = [(date(2026,9,11)+timedelta(days=i)).isoformat() for i in range(69)]
    monkeypatch.setattr(r.store,'ROOT',tmp_path/'news')
    monkeypatch.setattr(a,'RESEARCH_ROOT',tmp_path/'minutes')
    monkeypatch.setattr(r,'calendar',lambda:dates)
    monkeypatch.setattr(r.w,'now',lambda:r.w.instant('2026-12-23T08:30:00+09:00'))
    monkeypatch.setattr(r,'transport',lambda *_:pytest.fail())
    monkeypatch.delenv('PRISM_DISPLAY_FRED_ROOT',raising=False)
    with r.store.store() as db:
        r.init(db)
        for i, day in enumerate(dates[1:31]):
            record = r.titles.packet(CODE,day,dates[i],[],None if i<18 else 10.,(0,0))
            r.titles.persist(db,record,dates[i])
        r.cached(db,['market',None,dates[:-1]],lambda:{d:10. for d in dates[18:-1]})
    with pytest.raises(ValueError):
        r.run('repair-index',CODE,offline=True)
    with r.store.store() as db:
        assert db.execute('SELECT count(*) FROM index_repairs').fetchone()[0]==0
        r.cached(db,['market',None,dates[:18]],lambda:{d:20. for d in dates[:18]})
        assert len(r.market(db,lambda *_:pytest.fail(),dates[:-1]))==68
    result = r.run('repair-index',CODE,offline=True)
    assert result['indexMissing']==0 and result['repaired']==18 and result['pending']==38
    assert result['usage']==r.INITIAL
    assert r.run('repair-index',CODE,offline=True)['repaired']==0
    with pytest.raises(ValueError):
        r.run('collect',CODE,offline=True)


def test_repair_subset_resumes_without_fetch_or_cache_mutation(db):
    schedule = r.plan(CODE,DAYS,DAYS[1],DAYS[-1])
    for day, prior in schedule.items():
        r.titles.persist(db,r.titles.packet(CODE, day, prior, [], None, (None,1)),prior)
    dates = list(schedule.values())
    r.cached(db,['market',None,dates],lambda:dict(zip(dates,[11.,12.])))
    r.cached(db,['market',CODE,dates],lambda:dict(zip(dates,[100.,101.])))
    pages = db.execute('SELECT * FROM market_pages').fetchall()
    assert r.repair_index(db,CODE,schedule,None,limit=1)==1
    assert r.repair_index(db,CODE,schedule,None,limit=1)==1
    assert r.repair_index(db,CODE,schedule,None)==0
    assert [r.read_packet(db,CODE,d,p)['numbers'][0]['value'] for d,p in schedule.items()]==[11.,12.]
    assert db.execute('SELECT * FROM market_pages').fetchall()==pages
    assert r.usage(db)==r.INITIAL


def test_repair_conflicting_verified_pages_blocks_entire_batch(db):
    schedule = r.plan(CODE,DAYS,DAYS[1],DAYS[-1])
    for day, prior in schedule.items():
        r.titles.persist(db,r.titles.packet(CODE,day,prior,[],None,(None,1)),prior)
    dates = list(schedule.values())
    r.cached(db,['market',None,dates],lambda:dict(zip(dates,[11.,12.])))
    r.cached(db,['market',None,dates[-1:]],lambda:{dates[-1]:13.})
    with pytest.raises(ValueError):
        r.repair_index(db,CODE,schedule,None)
    assert db.execute('SELECT count(*) FROM index_repairs').fetchone()==(0,)
