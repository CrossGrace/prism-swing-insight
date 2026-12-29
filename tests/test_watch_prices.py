"""Exercise real DB1 boundaries with offline symbol-isolated prices."""
import pytest

from tools import watch_prices as w


T = '2026-12-18T07:00:00.000000+00:00'
D = '2026-12-18'
SL = '005850'
OCI = '010060'


@pytest.fixture()
def store(tmp_path):
    cfg = w.calendar(dict(source='KRX.test', coverage={'from': '2026-07-16', 'to': '2026-12-31'},
                          sessions=[dict(date=d, open='09:00', close='15:30') for d in
                                    ('2026-07-16', '2026-07-17', '2026-12-17', D)]), [OCI, SL])
    root = tmp_path/'market'
    w.initialize(root, cfg, 'fixture')
    return w.Store(root, clock=lambda: w.shift(T, 5))


def record(price, flag='00'):
    return dict(stck_bsop_date=D.replace('-', ''), flng_cls_code=flag, mod_yn='N',
                prtt_rate='0.00', revl_issu_reas='', **dict.fromkeys(w.WIRE, str(price)))


def test_deduplicated_revision_and_quarantine(store):
    assert not store.cal.session('2026-07-17')
    assert w.append(store, SL, '1d', [(D, record(100))], T) == 1
    assert w.append(store, SL, '1d', [(D, record(100))], w.shift(T, 1)) == 0
    assert w.append(store, OCI, '1d', [(D, record(200))], T) == 1
    assert w.append(store, SL, '1d', [(D, record(110, '01'))], w.shift(T, 2)) == 1
    assert w.prices(store, SL, '1d', T) == []
    assert w.prices(store, SL, '1d', store.clock()) == []
    assert len(w.prices(store, OCI, '1d', store.clock())) == 1
    with pytest.raises(w.Fault, match='CONFLICT'):
        w.append(store, SL, '1d', [(D, record(120))], T)
    assert w.append(store, SL, '1d', [(D, record(130))], w.shift(T, 4)) == 1
    assert w.decode(w.prices(store, SL, '1d', store.clock())[0]['ohlcv'])['close'] == '130'


def test_missing_mid_session_and_scope(store):
    day = store.cal.session(D)
    labels = w.labels(day, T)
    assert len(labels) == 380 and labels[-1] == '151900'
    missing = labels.pop(32)
    bars = [(D, [label] + [100 + i % 4]*5) for i, label in enumerate(labels)]
    w.append(store, SL, '1m', bars, T)
    assert w.missing([day], T, w.inventory(store, SL, store.clock())) == {D: [missing]}
    assert w.search(store, SL, '5m', store.clock())['coverage']['complete'] == 75
    assert w.search(store, OCI, '5m', store.clock())['status'] == 'no_data'
    with pytest.raises(w.Fault):
        w.search(store, '010120', '1m', store.clock())
    w.append(store, SL, '1m', [(D, [missing] + [111.0]*5)], T)
    assert not w.missing([day], T, w.inventory(store, SL, store.clock()))
    assert w.search(store, SL, '5m', store.clock())['coverage']['complete'] == 76
    assert w.append(store, SL, '1m', [(D, [missing] + [111]*5)], T) == 0


def test_reject_bad_data_atomically(store):
    with pytest.raises(w.Fault, match='MINUTE_PHASE'):
        w.append(store, SL, '1m', [(D, ['090000'] + [101]*5), (D, ['152000'] + [101]*5)], T)
    assert not w.inventory(store, SL, store.clock())
    with pytest.raises(w.Fault, match='FUTURE'):
        w.append(store, OCI, '1d', [(D, record(222))], w.shift(T, -7200))


def test_no_credentials_or_order_url():
    class Client:
        app_key = app_secret = 'fixture'

        def ensure_token(self):
            return 'fixture'

        def _get_json(self, request):
            assert request.get_method() == 'GET' and request.full_url.startswith(w.BASE_URL + w.DAILY)
            assert 'FID_ORG_ADJ_PRC=1' in request.full_url and 'FID_INPUT_ISCD=' + SL in request.full_url
            return {'rt_cd': '0', 'msg_cd': 'MCA00000', 'output1': {'stck_shrn_iscd': OCI}, 'output2': []}
    with pytest.raises(w.Fault, match='KIS_DAILY_RESPONSE'):
        w.daily_page(Client(), SL, [D])


def test_preopen_and_delayed_finalization(store):
    clock = lambda hhmm: w.instant(D + 'T' + hhmm + ':00+09:00')
    for t in ('08:40', '09:00', '15:20', '15:39'):
        assert w.daily_due(store, clock(t))[-1].date == '2026-12-17'
    assert w.phase(store, clock('08:40')) == 'PREOPEN'
    assert w.phase(store, clock('10:01')) == 'CONTINUOUS'
    assert w.phase(store, clock('15:39')) == 'AWAITING_CLOSE'
    assert w.phase(store, clock('15:40')) == 'CLOSED'
    assert w.daily_due(store, clock('15:40'))[-1].date == D
    assert w.phase(store, w.shift(T, 86400)) == 'CLOSED'


def test_regular_close_checks_last_auction_not_current_quote(store, monkeypatch):
    class Client:
        def ensure_token(self):
            pass

        def _minute_page(self, ticker, day, label):
            assert (ticker, day, label) == (SL, '20261218', '153000')
            return dict(output1=dict(stck_prpr='50800'), output2=[
                dict(stck_bsop_date=day, stck_cntg_hour=label, stck_prpr='50100', cntg_vol='12625')])

    monkeypatch.setattr(w, 'now', lambda: T)
    w.verify_close(store, Client(), SL, store.cal.session(D))
    row = w.close_info(store, SL, D, T, 50800)
    assert row['regularClose'] == 50100 and not row['closeVerified'] and row['closeStatus'] == 'MISMATCH'
    assert w.close_info(store, SL, D, w.shift(T, -1), 50100)['closeStatus'] == 'MISSING'
    assert w.close_info(store, SL, D, T, 50100)['closeVerified']
    assert w.close_info(store, OCI, D, T, 50100)['regularClose'] is None


def test_cooldown_has_one_retry_and_no_generic_reissue(monkeypatch):
    sleeps = []
    monkeypatch.setattr(w.time, 'sleep', sleeps.append)

    class Client:
        def __init__(self, code):
            self.code = code
            self.calls = 0

        def ensure_token(self):
            self.calls += 1
            raise w.KISHTTPError(403, self.code)

    limited = Client('EGW00133')
    with pytest.raises(w.KISHTTPError):
        w.token(limited)
    assert sleeps == [61] and limited.calls == 2
    other = Client('UNKNOWN')
    with pytest.raises(w.KISHTTPError):
        w.token(other)
    assert sleeps == [61] and other.calls == 1


def test_error_preserves_last_observed_data(tmp_path):
    saved = tmp_path/'prices.json'
    previous = dict(symbol=SL, decisionEligible=False, status='PARTIAL', as_of=T, daily={'count': 121})
    w.save(saved, previous)
    merged = w.failed(saved, SL, ValueError('sensitive payload'))
    assert merged.pop('lastAttempt')['reason'] == 'ValueError'
    assert previous == merged
    assert w.failed(saved, OCI, ValueError())['status'] == 'ERROR'


def test_calendar_overlap_and_special_hours(store):
    from datetime import date, timedelta
    cfg = store.config
    cfg['sessions'] += [dict(date=f'2026-12-{i}', sequence=i-25, open='09:00',close='15:30') for i in range(28,31)]
    rows = [dict(bass_dt=(date(2026,12,28)+timedelta(days=i)).strftime('%Y%m%d'),
                 opnd_yn='Y' if i in (0,1,2,7,8) else 'N') for i in range(9)]
    updated = w.watch_calendar.extend(cfg,rows)
    cal = w.watch_calendar.SessionCalendar(updated)
    assert cal.last=='2027-01-05' and cal.session('2027-01-01') is None
    assert cal.session('2027-01-04').open=='10:00'
    assert len(w.labels(cal.session('2027-01-04'),'2027-01-05T00:00:00+00:00'))==320
    assert cfg['coverage']['to']=='2026-12-31'
    with pytest.raises(w.Fault,match='SEQUENCE'):
        w.watch_calendar.extend(cfg,rows[:5]+rows[6:])
    rows[3]['opnd_yn']='Y'
    with pytest.raises(w.Fault,match='CONFLICT'):
        w.watch_calendar.extend(cfg,rows)


@pytest.fixture
def stored():
    """Weekdays from 2026-12-14 to 2027-01-08. New Year is closed and 1/4 opens late. The numbers start at 7."""
    from datetime import date, timedelta
    days = [(date(2026,12,14)+timedelta(days=i)) for i in range(26)]
    days = [d.isoformat() for d in days if d.weekday()<5 and d!=date(2027,1,1)]
    late = '2027-01-04'
    return dict(source='KRX.test', revision='watch.test', watch_prices=1, symbols=[OCI, SL], other='kept',
                coverage={'from':'2026-12-14','to':'2027-01-08'},
                continuous={late: dict(start=late+'T10:00:00+09:00',end=late+'T15:20:00+09:00')},
                sessions=[dict(date=d, sequence=7+i, open='10:00' if d==late else '09:00', close='15:30')
                          for i,d in enumerate(days)])


def change(day, opened, after='watch.test'):
    return dict(date=day, opened=opened, first=T, after=after)


@pytest.mark.parametrize('day,opened', [
    ('2026-12-14',False), ('2027-01-08',False), ('2026-12-24',False), ('2027-01-01',True)])
def test_a_stored_day_is_closed_or_opened(stored, day, opened):
    before = w.encode(stored)
    config = w.watch_calendar.correct(stored, change(day, opened))
    cal = w.watch_calendar.SessionCalendar(config)
    days = {s['date'] for s in stored['sessions']}
    assert {s.date for s in cal.sessions} == (days|{day} if opened else days-{day})
    assert [s.sequence for s in cal.sessions] == list(range(7, 7+len(cal.sessions)))
    assert not opened or (cal.session(day).open, cal.session(day).close) == ('09:00','15:30')
    assert cal.session('2027-01-04').open == '10:00' and w.encode(stored) == before
    assert {k:v for k,v in config.items() if k not in ('sessions','revision')} == {
        k:v for k,v in stored.items() if k not in ('sessions','revision')}
    assert config['revision'] == 'watch.'+w.digest(['watch.test', change(day, opened)])
    back = w.watch_calendar.correct(config, change(day, not opened, config['revision']))
    assert back['sessions'] == stored['sessions'] and back['revision'] not in (stored['revision'], config['revision'])


@pytest.mark.parametrize('page,code', [
    (change('2026-12-13',False),'COVERAGE'), (change('2027-01-11',False),'COVERAGE'),
    (change('2026-12-24',True),'UNCHANGED'), (change('2027-01-01',False),'UNCHANGED'),
    (change('2026-12-26',True),'WEEKEND'), (change('2026-12-27',True),'WEEKEND'),
    (change('2027-01-04',False),'SPECIAL'), (dict(change('2026-12-24',False),more=1),'PAGE'),
    (dict(date='2026-12-24',opened=False,first=T),'PAGE'), (change('2026-12-24',0),'PAGE')])
def test_a_correction_refuses(stored, page, code):
    with pytest.raises(w.Fault,match=code):
        w.watch_calendar.correct(stored, page)


def test_a_day_with_other_hours_is_not_corrected(stored, monkeypatch):
    row = next(s for s in stored['sessions'] if s['date']=='2026-12-24')
    row['close'] = '12:00'                                      # not in SPECIAL and without a phase of its own
    with pytest.raises(w.Fault,match='SPECIAL'):
        w.watch_calendar.correct(stored, change('2026-12-24',False))
    del stored['continuous']['2027-01-04']
    with pytest.raises(w.Fault,match='SPECIAL'):
        w.watch_calendar.correct(stored, change('2027-01-04',False))
    monkeypatch.setattr(w.watch_calendar,'SPECIAL',{})
    stored['continuous']['2026-12-31'] = dict(start='2026-12-31T09:00:00+09:00',end='2026-12-31T15:20:00+09:00')
    with pytest.raises(w.Fault,match='SPECIAL'):
        w.watch_calendar.correct(stored, change('2026-12-31',False))


def test_an_extension_over_a_corrected_day(stored):
    from datetime import date, timedelta
    step = w.watch_calendar.step
    rows = [dict(bass_dt=(date(2027,1,5)+timedelta(days=i)).strftime('%Y%m%d'),
                 opnd_yn='Y' if i in (0,1,3,6,7) else 'N') for i in range(8)]       # Thursday 1/7 is closed now
    with pytest.raises(w.Fault,match='CONFLICT'):
        step(stored, rows)
    closed = step(stored, change('2027-01-07',False))
    longer = step(closed, rows)
    cal = w.watch_calendar.SessionCalendar(longer)
    assert cal.last=='2027-01-12' and not cal.session('2027-01-07') and cal.session('2027-01-12')
    again = step(longer, change('2027-01-11',False,longer['revision']))
    assert [s['sequence'] for s in again['sessions']] == list(range(7, 7+len(again['sessions'])))
    assert again['coverage']['to']=='2027-01-12' and again['sessions'][-1]['date']=='2027-01-12'


def test_local_reader_only_registered_receipts(store):
    from http.client import HTTPConnection
    from threading import Thread
    from urllib.parse import urlencode
    from tools.watch_server import reader
    from mi_service.dbv1.core import check
    w.append(store, SL, '1d', [(D,record(100))], T)
    w.verify_close(store,None,SL,store.cal.session(D))
    def allowed(s):
        check(s==SL,'UNREGISTERED',404)
        return store
    with reader('fixture',0) as server:
        server.watch=allowed
        worker=Thread(target=server.serve_forever,daemon=True)
        worker.start()
        try:
            def call(endpoint='market/read',method='GET',auth=True,**params):
                q=dict(symbol=SL,as_of=store.clock(),interval='1d',origin='receipt')
                q.update(params)
                conn=HTTPConnection(*server.server_address,timeout=4)
                conn.request(method,'/api/'+endpoint+'?'+urlencode(q),
                             headers={'Authorization':'Bearer fixture'} if auth else {})
                res=conn.getresponse()
                data=w.decode(res.read())
                conn.close()
                return res.status,data
            status,data=call()
            assert status==200 and data['decisionEligible'] is False
            assert data['closeCheck']['closeStatus']=='MISSING'
            assert data['closeCheck']['dailyClose']==100
            assert call('pattern/search')[0]==200
            assert call(auth=False)[0]==403
            assert call(method='POST')[0]==403
            assert call('collection/run',method='POST')[0]==403
            assert call('intelligence/read')[0]==403
            assert call(symbol=OCI)[0]==404
            assert call(origin='live')[0]==403
            assert call(as_of=w.shift(T,6))[0]==400
        finally:
            server.shutdown()
            worker.join(2)


def test_enroll_checks_real_name_before_registry():
    class Client:
        app_key=app_secret='fixture'
        def ensure_token(self):
            return 'fixture'
        def _get_json(self,request):
            return dict(rt_cd='0',msg_cd='MCA00000',output1=dict(stck_shrn_iscd=SL,hts_kor_isnm='에스엘'),
                        output2=[record(100)])
    assert D in w.daily_page(Client(),SL,[D],'에스엘')
    with pytest.raises(w.Fault,match='ISSUER_MISMATCH'):
        w.daily_page(Client(),SL,[D],'OCI홀딩스')


def test_rollover_missing_entire_day_is_not_previous_match(store):
    before='2026-12-17'
    bars=[(before,[t]+[100+i%3]*5) for i,t in enumerate(w.labels(store.cal.session(before),T))]
    w.append(store,SL,'1m',bars,T)
    assert w.search(store,SL,'1m',store.clock())['status']=='stale'
    w.append(store,SL,'1m',[(D,['151900']+[104]*5)],T)
    with store.read() as db:
        view=w.market.read(store,db,SL,store.clock(),w.ORIGIN,dict(interval='1m',bars='1'))
        assert not view['gaps'] and view['points'][0]['day']==D


def test_after_market_requires_matching_final_minute(store, monkeypatch):
    at = '2026-12-18T11:03:00.000000+00:00'
    monkeypatch.setattr(w, 'now', lambda: at)
    class Client:
        def ensure_token(self):
            pass
        def _minute_page(self, ticker, day, label):
            is_regular = label == '153000'
            return dict(output2=[dict(stck_bsop_date=day, stck_cntg_hour='153000' if is_regular else '195900',
                                      stck_prpr='50100' if is_regular else '50800', cntg_vol='5')])
    w.verify_close(store, Client(), SL, store.cal.session(D))
    verified = w.close_info(store, SL, D, at, 50800)
    assert verified['closeStatus'] == 'AFTER_MATCH' and verified['closeVerified']
    assert (verified['regularClose'], verified['afterClose']) == (50100, 50800)
    assert not w.close_info(store, SL, D, at, 50700)['closeVerified']
    assert not w.close_info(store, SL, D, T, 50800)['closeVerified']
    assert not w.close_info(store, OCI, D, at, 50800)['closeVerified']


def test_chart_import_rejects_gaps_and_skips_current(store, monkeypatch):
    from tools import swing_archive_sync as sync
    values = [(D, [t]+[100]*5) for t in w.labels(store.cal.session(D), T)]
    w.append(store, OCI, '1m', values[1:], T)
    source = type('Source', (), dict(config=store.config, lane='archive', cal=store.cal))
    prices = w.prices
    monkeypatch.setattr(w, 'prices', lambda _, *args: prices(store, *args))
    with pytest.raises(ValueError):
        sync.recent(source, '2026-12-17', store.clock())
    w.append(store, OCI, '1m', values[:1], T)
    assert sync.recent(source, '2026-12-17', store.clock()) == [[D, [v for _, v in values]]]
    assert not sync.recent(source, D, store.clock())


def test_chart_import_takes_a_day_with_a_quiet_minute_on_the_next_date(store, monkeypatch):
    """An interruption stops trading for two minutes, so one minute never comes."""
    from tools import swing_archive_sync as sync
    values = [(D, [t]+[100]*5) for t in w.labels(store.cal.session(D), T)]
    quiet = [v for v in values if v[1][0] != '115500']
    assert len(quiet) == len(values)-1
    w.append(store, OCI, '1m', quiet, T)
    source = type('Source', (), dict(config=store.config, lane='archive', cal=store.cal))
    prices = w.prices
    monkeypatch.setattr(w, 'prices', lambda _, *args: prices(store, *args))
    at = store.clock()
    assert sync.recent(source, '2026-12-17', at) == []
    later = '2026-12-19T00:00:00.000000+00:00'
    monkeypatch.setattr(w, 'prices', lambda _, ticker, interval, later: prices(store, ticker, interval, at))
    assert sync.recent(source, '2026-12-17', later) == [[D, [v for _, v in quiet]]]
    # Without the last minute the day has not ended, whatever the date is.
    monkeypatch.setattr(w, 'prices', lambda _, ticker, interval, later: prices(store, ticker, interval, at)[:-1])
    with pytest.raises(ValueError):
        sync.recent(source, '2026-12-17', later)


def test_new_issuer_registered_once_replayed_and_refreshed_without_paid_data(tmp_path,monkeypatch):
    from datetime import date,timedelta
    import sys
    from swing_insight.minute_simulator import MinuteBar
    from tools import watchlist as registry
    ticker='123456'
    days=[(date(2026,12,18)-timedelta(days=i)) for i in reversed(range(205))]
    dates=[d.isoformat() for d in days if d.weekday()<5 and d.isoformat()!='2026-07-17']
    cfg=w.calendar(dict(source='KRX.test',coverage={'from':dates[0],'to':'2026-12-31'},
        sessions=[dict(date=d,open='09:00',close='15:30') for d in dates]),[ticker])
    w.initialize(tmp_path/'market',cfg,'fixture')
    fixture=w.Store(tmp_path/'market',clock=lambda:T)
    for mod in (w,registry):
        monkeypatch.setattr(mod,'HOME',tmp_path)
        monkeypatch.setattr(mod,'now',lambda:T)
    monkeypatch.setattr(registry,'REGISTRY',tmp_path/'symbols.json')
    monkeypatch.setattr(w,'open_store',lambda home,tickers:fixture)
    monkeypatch.setattr(w.watch_calendar,'maintain',lambda store,*args:store)
    requests=[]
    class Client:
        def ensure_token(self):
            return 'fixture'

        def _minute_page(self, code, day, label):
            return dict(output2=[dict(stck_bsop_date=day,stck_cntg_hour=label,stck_prpr='100',cntg_vol='1')])

        def fetch_session_minute_bars(self,code,day,**kwargs):
            requests.append(day)
            return [MinuteBar(day,label,100,100,100,100,1) for label in w.labels(fixture.cal.session(day),T)]

    def page(client,code,days,name=None):
        assert code==ticker and name in (None,'신규')
        return {day:dict(record(100,'02' if day==dates[-2] else '00'),stck_bsop_date=day.replace('-','')) for day in days}

    def sync(symbols,issuer=None):
        monkeypatch.setattr(sys,'argv',['watch_prices','sync',*symbols]+(['--issuer',issuer] if issuer else []))
        w.main()

    monkeypatch.setattr(w,'daily_page',page)
    monkeypatch.setattr(w,'minute_client',Client)
    monkeypatch.setattr(registry,'sync',sync)
    registry.add(ticker,'신규')
    assert registry.active()=={ticker:'신규'}
    folder=tmp_path/ticker
    daily=registry.read(folder/'daily-replay.json')
    report=registry.read(folder/'prices.json')
    assert daily['as_of']==report['as_of']==T and daily['days']==121
    assert daily['status']=='COMPLETE' and daily['trades']==[]
    assert set(report['patterns'])=={'1m','5m','1d','1w'}
    assert report['daily']['gaps']==[] and report['daily']['sma121']==100      # the ex-dividend day counts
    assert registry.read(folder/'diagnostic.json')['dates']==dates[-2:]
    assert not (folder/'company.enabled').exists()
    sync([ticker])
    assert sorted(requests)==dates[-2:]
    assert len(w.prices(fixture,ticker,'1d',T))==121
    assert len(w.prices(fixture,ticker,'1m',T))==760


@pytest.mark.parametrize('flag', ['02', '05'])
@pytest.mark.parametrize('change', [dict(prtt_rate='1.00'), dict(revl_issu_reas='01'), dict(acml_vol='0'),
                                    dict(flng_cls_code='06'), dict(flng_cls_code='07')])
def test_unadjusted_ex_dividend_day_restores_only_traded_bars(store, change, flag):
    raw = record(272500, flag)
    assert w.append(store, SL, '1d', [(D, dict(raw, mod_yn='Y'))], T) == 1
    assert not w.prices(store, SL, '1d', store.clock())
    assert w.append(store, SL, '1d', [(D, raw)], w.shift(T, 1)) == 1
    assert w.append(store, SL, '1d', [(D, raw)], w.shift(T, 2)) == 0
    assert w.decode(w.prices(store, SL, '1d', store.clock())[0]['ohlcv'])['close'] == '272500'
    with store.read() as db:
        assert db.execute("SELECT count(*) FROM db1_raw").fetchone()[0] == 2
    w.append(store, SL, '1d', [(D, dict(raw, **change))], w.shift(T, 3))
    assert not w.prices(store, SL, '1d', store.clock())
