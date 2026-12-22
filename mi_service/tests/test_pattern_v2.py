"""Offline-only synthetic fixtures for the explicitly requested score."""
from datetime import date, timedelta
from time import perf_counter
import os

import pytest

from test_dbv1 import A, B, D, Lab, clock, shift
from test_dbv1_pattern import PATH, SHAPE, minutes, load


def test_v2_opt_in_and_bounds(tmp_path):
    db = Lab(tmp_path/'pattern-v2')
    db.t = clock(D, '10:40')
    load(db, minutes(D, SHAPE))
    original = db.read(PATH, interval='1m')
    assert 'score' not in original
    start = perf_counter()
    result = db.read(PATH, interval='1m', score='v2')
    assert perf_counter() - start < 1
    assert result['score']['status'] == 'MISSING'
    assert result['score']['hitRate'] is None
    assert result['score']['targetPct'] == 7
    assert result['matches'] == original['matches']
    assert db.read(PATH, interval='1m') == original
    assert db.read(PATH, interval='1m', score='v2', target='3')['score']['targetPct'] == 3
    for kw in ({'score':'v1'}, {'target':'3'}, {'score':'v2','target':'4'}):
        db.read(PATH, interval='1m', code=400, **kw)
    for day in ('2026-07-13','2026-08-11','2026-09-10'):
        assert db.read(PATH, interval='1m', as_of=clock(day), score='v2',
                       code=403)['error_code'] == 'RESEARCH_LOCKED'


def seed_store(lab, symbol, length=380, halt=False, receipts=False):
    from mi_service.store import digest, encode
    days = lab.store.cal.sessions[-62:]
    raw, bars = [], []
    index = symbol == 'INDEX.KOSPI'
    basis = 'index_reported' if index else 'unadjusted'
    def put(start, end, interval, op, hi, low, close):
        if receipts:
            from mi_service.dbv1.kis_receipt import WIRE
            if interval == '1m':
                volume = (j*380+i)*7919 % 25000 + 1
                values = [op, hi, low, close, volume]
                minute = 540+i
                wire = [f'{minute//60:02}{minute%60:02}00', *values]
            else:
                values = [op, hi, low, close, 1000000]
                wire = dict(stck_bsop_date=d.date.replace('-',''),flng_cls_code='00',prtt_rate='0.00',
                            mod_yn='N',revl_issu_reas='',**dict(zip(WIRE,map(str,values),strict=True)))
            natural = encode([symbol,interval,start,end,basis])
            revision = digest([natural,wire,end])
            key = digest(['kis',revision])
            payload = encode(dict(zip(('open','high','low','close','volume'),map(str,values),strict=True)))
            raw.append((key,'kis',natural,revision,digest(wire),encode(wire),None,end,end,'receipt'))
            bars.append((key,symbol,interval,start,end,basis,revision,payload,1,end,'receipt',end))
            return
        key = symbol+interval+start
        payload = encode(dict(open=op, high=hi, low=low, close=close, volume=1))
        raw.append((key,'kis',key,'1',digest(payload),payload,None,end,end,'live'))
        bars.append((key,symbol,interval,start,end,basis,'1',payload,1,end,'live',end))
    for j,d in enumerate(days):
        if d.date != D:
            put(d.open_at,d.close_at,'1d',10000,10000,10000,10000)
        if index:
            continue
        for i in range(60 if d.date == D else length):
            start = shift(d.open_at, i*60)
            end = shift(start, 60)
            if halt and d.date == D and i == 57:
                item = dict(ticker=A,date=D,minute=597,source='KRX',wholeMinute=True,halted=True)
                raw.append(('halt','KRX',A+'/'+start,'1',digest(item),encode(item),None,end,end,'live'))
                bars.append(('halt',A,'1m',start,end,basis,'1',None,0,end,'live',end))
            else:
                if receipts:
                    k = (i*71+j*137) % 79
                    put(start, end, '1m',9400+k%5*10,10200+k%7*10,9400,9400+k*10)
                else:
                    put(start, end, '1m',9400,10200,9400,9400+(i%13)*10)
    with lab.store.write() as db:
        db.executemany("INSERT INTO db1_raw VALUES(?,?,?,?,?,?,?,?,?,?)", raw)
        db.executemany("INSERT INTO db1_bars VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", bars)


def test_api_with_verified_index_and_proven_halt(tmp_path, monkeypatch):
    from mi_service.store import digest, encode
    idx = Lab(tmp_path/'index')
    cfg = dict(idx.store.config, symbols=['INDEX.KOSPI'])
    with idx.store.write() as db:
        db.execute("UPDATE db1_config SET calendar=?,revision=?", (encode(cfg),digest(cfg)))
    seed_store(idx, 'INDEX.KOSPI')
    monkeypatch.setenv('PRISM_PATTERN_KOSPI_ROOT', str(idx.root))
    db = Lab(tmp_path/'bars')
    db.t = clock(D, '10:00')
    seed_store(db, A)
    start = perf_counter()
    score = db.read(PATH, score='v2')['score']
    elapsed = perf_counter()-start
    print('62 sessions HTTP', elapsed)
    if os.environ.get('PRISM_PATTERN_BENCHMARK') == '1':
        assert elapsed < 1
    assert score['status'] == 'OK' and score['hitRate'] == 1 and score['days'] == 10
    assert score['pool'] == [A] and score['expectedNet'] > 0
    monkeypatch.delenv('PRISM_PATTERN_KOSPI_ROOT')
    assert db.read(PATH, score='v2')['score']['missing'] == ['KOSPI']
    db = Lab(tmp_path/'halt')
    db.t = clock(D, '10:00')
    seed_store(db, A, length=1, halt=True)
    assert db.read(PATH, score='v2')['score']['status'] == 'HALT_RECOVERY'
    with db.store.write() as conn:
        conn.execute("UPDATE db1_bars SET written=? WHERE id='halt'", (shift(db.t,1),))
    assert db.read(PATH, score='v2')['score']['status'] == 'MISSING'


def session(offset, *, gaps=None, change=None, length=70):
    from mi_service.dbv1.pattern_v2 import Session
    day = str(date(2026,1,1) + timedelta(days=offset))
    gap_rows = gaps or {}
    bars = [dict(minute=m, open=9400, high=9400, low=9400, close=9400, volume=5)
            for m in range(540,540+length) if m not in gap_rows]
    for b in bars:
        b.update((change or {}).get(b['minute'], {}))
    return Session(dict(date=day, sessionStartMinute=540, continuousLast=539+length,
                        priorCompleteClose=10000, bars=bars,
                        gaps=[dict(minute=m,reason=r) for m,r in gap_rows.items()]))


@pytest.mark.parametrize('reason', ['HALT','NO_TRADE','UNKNOWN','COLLECT_FAIL'])
def test_missing_minutes_do_not_imply_a_halt_or_a_fill(reason):
    from mi_service.dbv1.pattern_v2 import observe, outcome
    d = session(0, gaps={595:reason})
    assert outcome([d],0,594,3,'2026-02-01') is None
    assert observe(A,[d],0,595,{})['status'] == ('HALT_RECOVERY' if reason == 'HALT' else 'MISSING')
    if reason == 'HALT':
        assert observe(A,[d],0,599,{})['status'] == 'HALT_RECOVERY'
        assert observe(A,[d],0,600,{})['status'] == 'INSUFFICIENT'
    path = [d,session(1),session(2)]
    label = outcome(path,0,590,7,'2026-02-01')
    assert (label and label['kind']) == ('TIME' if reason in ('HALT','NO_TRADE') else None)


def test_next_open_same_bar_loss_priority_and_third_close():
    from mi_service.dbv1.pattern_v2 import outcome
    # Signal bar cannot trigger its own label. Entry uses the next open, never the signal close.
    d = session(0,change={599:dict(high=12000),600:dict(open=9600,high=10000)})
    assert outcome([d],0,599,7,'2026-02-01') is None
    assert outcome([d],0,599,3,'2026-02-01')['kind'] == 'TARGET'
    d = session(0,change={600:dict(open=9600,high=12000,low=9000)})
    assert outcome([d],0,599,7,'2026-02-01')['kind'] == 'STOP'
    d = session(0,change={599:dict(high=12000)})
    path = [d,session(1),session(2),session(3,change={540:dict(high=12000)})]
    assert outcome(path,0,599,7,'2026-01-03') is None
    result = outcome(path,0,599,7,'2026-01-04')
    assert result['kind'] == 'TIME' and result['net'] == pytest.approx(100*(.995/1.003-1))
    path[2] = session(2,gaps={609:'HALT'})
    assert outcome(path,0,599,7,'2026-02-01') is None


def test_features_only_use_elapsed_bars_and_prior_kospi():
    from mi_service.dbv1.pattern_v2 import observe
    days = [session(i, change={602:dict(high=10000)}) for i in range(21)]
    index = {days[-3].date:2500, days[-2].date:2525, days[-1].date:12345}
    row = observe(A, days, 20, 599, index)
    assert row['features']['kospi'] == pytest.approx(-1/6)
    assert row['features']['drop'] == 1
    assert row['features']['volume'] == 0
    assert row['features']['time'] == pytest.approx(1/6)
    assert row['status'] == 'OK' and row['entryMinute'] == 600
    days[-1] = session(20,gaps={600:'UNKNOWN'})
    index.pop(days[-1].date)
    assert observe(A, days, 20, 599, index) == row
    index.clear()
    missing = observe(A, days, 20, 599, index)
    assert missing['status'] == 'MISSING' and missing['features']['kospi'] is None
    assert missing['features']['drop'] == 1


def test_pool_dedup_month_boundary_prior_and_shrinkage():
    from mi_service.dbv1.pattern_v2 import Case, score
    from research.swing.universe import PRIMARY, TARGETS
    symbols = PRIMARY + TARGETS
    query = dict(ticker=A,date='2026-10-15',at=599,status='OK',bucket=5,features={'drop':1})
    def make(i,k,through='2026-09-30'):
        return Case(k, '2026-09-'+str(i).zfill(2),599,5,(1,),
                    dict(through=through,kind='STOP' if k == A else 'TARGET',net=-1 if k == A else 5))
    rows = [make(i,A if i <= 3 else symbols[(i-4)%5+1]) for i in range(1,11)]
    assert score(query,rows[:9]*6,7)['status'] == 'INSUFFICIENT'
    assert score(query,[make(1,B),*rows[1:]],7)['status'] == 'INSUFFICIENT'
    assert score(query,rows[:9]+[make(10,B,'2026-10-01')],7)['status'] == 'INSUFFICIENT'
    actual = score(query,rows,7)
    assert actual['days'] == 10 and actual['baseDays'] == 3
    assert actual['pool'] == sorted(symbols)
    assert actual['hitRate'] == actual['lift'] == .35
    assert actual['expectedNet'] == 1.1 and actual['edge'] is True
    assert 0 < actual['lower'] < .7
    assert score(query, rows+[make(1,A,'2026-11-01')],7) == actual


def test_python_export_also_rejects_locked_or_future_rows():
    from tools.pointb_patterns import scan_v2
    from mi_service.store import encode
    for k,d in ((A,'2026-07-13'),(B,'2026-07-09'),('000660','2026-05-13'),(A,'2026-08-11')):
        with pytest.raises(ValueError):
            scan_v2(encode(dict(version='swing-pattern-input-v2',stage='development',through=d,
                                decisionEligible=False,tapes={k:[dict(date=d)]},kospi={})).encode())


def test_api_clamps_legacy_and_v2_queries_before_sql(tmp_path, monkeypatch):
    from mi_service.dbv1 import market, pattern
    db = Lab(tmp_path/'bounds')
    db.t = clock(D, '10:00')
    calls = []
    original = market.prices
    def watch(conn, s, interval, t, origin, **kw):
        calls.append((s, interval))
        assert kw['since'] >= clock('2026-09-11','09:00')
        assert kw['end_cap'] <= t
        return original(conn,s,interval,t,origin,**kw)
    monkeypatch.setattr(market,'prices',watch)
    with db.store.read() as conn:
        result = pattern.read(db.store,conn,A,db.t,'live',dict(score='v2',context='1d,1w'))
    assert result['score']['status'] == 'MISSING'
    assert {i for _, i in calls} == {'1m','1d'}
    assert db.store.cal.sessions[0].date < '2026-07-13'
    calls.clear()
    db.read(PATH,as_of=clock('2026-07-13'),score='v2',code=403)
    assert not calls


def test_watch_daily_score_never_calls_unbounded_close_reader(tmp_path):
    lab = Lab(tmp_path/'watch')
    lab.t = clock(D,'10:00')
    lab.store.config['watch_prices'] = 1
    lab.server.watch = lambda symbol: lab.store
    reads = []
    def latest(*args):
        reads.append(True)
        return {}
    lab.server.latest_close = latest
    lab.read(PATH,interval='1d',origin='receipt',code=404,score='v2')
    assert not reads
    lab.read(PATH,interval='1d',origin='receipt',code=404)
    assert reads == [True]


def use_watch(lab, symbols):
    lab.store.config.update(watch_prices=1,symbols=symbols)
    lab.server.watch = lambda symbol: lab.store
    with lab.store.write() as db:
        db.execute("UPDATE db1_bars SET origin='receipt'")
        db.execute("UPDATE db1_raw SET origin='receipt'")


def test_watch_three_symbols_with_index_cold(tmp_path, monkeypatch):
    from mi_service.store import digest, encode
    idx = Lab(tmp_path/'index')
    cfg = dict(idx.store.config, symbols=['INDEX.KOSPI'])
    with idx.store.write() as conn:
        conn.execute("UPDATE db1_config SET calendar=?,revision=?", (encode(cfg),digest(cfg)))
    seed_store(idx, 'INDEX.KOSPI')
    monkeypatch.setenv('PRISM_PATTERN_KOSPI_ROOT', str(idx.root))
    lab = Lab(tmp_path/'three')
    lab.t = clock(D, '10:00')
    codes = [A, B, '005850']
    for code in codes:
        seed_store(lab, code, receipts=True)
    lab.store.config.update(watch_prices=1,symbols=codes)
    lab.server.watch = lambda symbol: lab.store
    start = perf_counter()
    result = lab.read(PATH,interval='1m',score='v2',origin='receipt')
    elapsed = perf_counter()-start
    print('3 symbols / 62 sessions HTTP', elapsed)
    if os.environ.get('PRISM_PATTERN_BENCHMARK') == '1':
        assert elapsed < 1
    s = result['score']
    assert s['status'] == 'OK' and s['days'] == 10 and s['hitRate'] == 1
    assert s['pool'] == ['005850'] and s['baseDays'] == 28
    with lab.store.write() as db:
        db.execute("UPDATE db1_bars SET confirmed=0 WHERE symbol='005850' AND interval='1m'")
    changed = lab.read(PATH,interval='1m',score='v2',origin='receipt')
    assert changed['score']['pool'] == [B] and changed['version'] != result['version']


def test_watch_stream_matches_legacy_revisions_and_conflicts(tmp_path):
    from mi_service.dbv1 import market
    lab = Lab(tmp_path/'revision')
    lab.t = clock(D, '10:01')
    seed_store(lab,A,length=1)
    use_watch(lab,[A])
    with lab.store.write() as db:
        for m, field in enumerate(('source','published','available','origin','seen')):
            db.execute(f"UPDATE db1_raw SET {field}='bad' WHERE id=?",(A+'1m'+shift(clock(D,'09:00'),m*60),))
        for m, field in enumerate(('basis','start','ohlcv','confirmed')):
            db.execute(f"UPDATE db1_bars SET {field}='bad' WHERE id=?",(A+'1m'+shift(clock(D,'09:05'),m*60),))
        for m, seen, written, confirmed in [(10,0,0,1),(11,1,1,0),(12,1,2,1),(13,1,9999,0)]:
            old = A+'1m'+shift(clock(D,'09:00'),m*60)
            key = old+'-duplicate'
            stamp = shift(clock(D,'09:01'),m*60)
            db.execute("""INSERT INTO db1_raw SELECT ?,source,?,'2',hash,body,published,?,?,origin
                FROM db1_raw WHERE id=?""",(key,key,shift(stamp,seen),shift(stamp,seen),old))
            db.execute("""INSERT INTO db1_bars SELECT ?,symbol,interval,start,end,basis,'2',ohlcv,
                ?,?,origin,? FROM db1_bars WHERE id=?""",(key,confirmed,shift(stamp,seen),shift(stamp,written),old))
    with lab.store.read() as db:
        orig, meta = market.series(lab.store,db,A,lab.t,'1m','receipt')
        current, fast = market.series(lab.store,db,A,lab.t,'1m','receipt',minute_values=[])
        ids = lambda runs: [[b['ids'] for b in run] for run in runs]
        assert fast == meta and ids(current) == ids(orig)
        assert fast['coverage']['invalid'] >= 9


def test_validation_requires_all_61_warmup_sessions():
    from mi_service.store import encode
    from tools.pointb_patterns import scan_v2
    rows = [dict(date=str(date(2026,6,15)+timedelta(days=i)),sessionStartMinute=540,
                 continuousLast=600,priorCompleteClose=10000,bars=[]) for i in range(58)]
    body = dict(version='swing-pattern-input-v2',stage='validation',through=rows[-1]['date'],
                decisionEligible=False,tapes={'000660':rows},kospi={r['date']:2000 for r in rows})
    with pytest.raises(ValueError):
        scan_v2(encode(body).encode())


@pytest.mark.parametrize('strings', [False, True])
def test_receipt_decoder_matches_general_validation(strings):
    from mi_service.dbv1 import market
    from mi_service.store import encode
    record = dict(open=1230, high=1250, low=1190, close=1210, volume=47)
    for change in ({}, {'volume':10**20-1}, {'volume':10**20}, {'volume':0}, {'close':1300},
                   {'high':1}, {'low':-1}, {'open':0}, {'volume':'0.1'}, {'volume':'NaN'}):
        fields = record | change
        if strings:
            fields = {k:str(v) for k,v in fields.items()}
        raw = encode(fields)
        verified = market._ohlcv(raw)
        parsed = market._receipt_ohlcv(raw)
        assert parsed == (None if verified is None else {k:int(v) for k,v in verified.items()})
    for bad in ('{"low":1,'+encode(record)[1:], encode(record)+'extra', '{"volume":NaN}'):
        with pytest.raises(ValueError):
            market._receipt_ohlcv(bad)
