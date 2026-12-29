import json
import sqlite3
from datetime import datetime

import pytest

from tools import kis_titles as k
from research.swing_news import store

DAY, PREV = '2026-12-21', '2026-12-18'
NOW = datetime.fromisoformat(DAY+'T08:33:01+09:00')


def article(i, code='010060', day='20261221', tm='083300'):
    return dict(data_dt=day, data_tm=tm, cntt_usiq_srno=str(i), iscd2=code,
                hts_pbnt_titl_cntt='OCI홀딩스 '+str(i))


def test_time_window_dedup_and_storage():
    items = [article(1), article(1), article(2, tm='083301'), article(3, day='20261218'),
             article(4, day='20261218', tm='083301'), article(5, tm=''), article(6, '005850')]
    titles = k.headlines(lambda *_: items, '010060', DAY, PREV)
    assert [r['id'] for r in titles] == ['1','4']
    packet = k.packet('010060', DAY, PREV, titles, None, (None,None))
    assert packet['quality']['nameHit'] == 2 and packet['quality']['status'] == 'THIN'
    db = sqlite3.connect(':memory:')
    store.init(db)
    k.persist(db, packet, PREV)
    assert db.execute('SELECT origin, decision_eligible FROM packets').fetchone() == ('reconstructed',0)
    with pytest.raises(sqlite3.IntegrityError):
        db.execute("UPDATE packets SET decision_eligible=1")
    with pytest.raises(ValueError):
        k.persist(db, dict(packet, origin='live'), PREV)
    with pytest.raises(ValueError):
        k.packet('010060', DAY, PREV, [dict(titles[0],publishedAt=NOW.isoformat())], None, (None,None))


def test_paging_limit_and_weak_quality():
    pages = []
    def fetch(api, tr, params):
        pages.append(params['FID_INPUT_HOUR_1'])
        return [article(i, '005850', tm='082'+str(9-len(pages))+'00')
                for i in range(len(pages)*40-1, len(pages)*40+39)]
    titles = k.headlines(fetch, '005850', DAY, PREV)
    assert pages == ['083300','082800','082700','082600','082500']
    assert k.quality('005850', titles)['status'] == 'THIN'
    assert k.quality('010060', titles)['status'] == 'OK'


class Client:
    token = ''
    calls = 0
    def ensure_token(self):
        self.calls += 1
        self.token = 'fixture'


def test_daily_isolated_retry_and_replay(tmp_path):
    calls, waits = [], []
    client = Client()
    def kis(c, api, tr, params):
        assert c is client and c.token
        code = params['FID_INPUT_ISCD']
        calls.append((code,tr))
        if tr == 'FHKST01011800':
            if code == '005850':
                raise TimeoutError
            if code == '005930' and calls.count((code,tr)) == 1:
                return dict(output=[])
            return dict(output=[article(1,code)])
        return dict(output2=[dict(stck_bsop_date='20261221',bstp_nmix_prpr='999'),
                             dict(stck_bsop_date='20261218',bstp_nmix_prpr='10',
                                  frgn_ntby_qty='-1', orgn_ntby_qty='0')])
    args = (tmp_path, PREV, client, kis, lambda: NOW, waits.append)
    assert k.daily(*args) == 1
    assert waits == [60] and client.calls == 1
    assert calls.count(('005850','FHKST01011800')) == 2
    def read(code):
        return json.loads((tmp_path/DAY/(code+'.json')).read_text())
    assert read('005850')['quality']['status'] == 'MISSING'
    assert read('005930')['quality']['titles'] == 1
    row = read('010060')
    assert row['origin'] == 'live' and not row['decisionEligible'] and row['receivedAt'] == NOW.isoformat()
    assert row['flows'] == [dict(day=PREV, foreign=-1, institution=0)]
    assert row['numbers'][0]['value'] == 10
    assert row['titles'] == k.headlines(lambda *_:[article(1)],'010060',DAY,PREV)
    with pytest.raises(FileExistsError):
        k.daily(*args)


def test_budget_and_deadline(tmp_path):
    calls = []
    def broken(*args):
        calls.append(args)
        raise TimeoutError
    assert k.daily(tmp_path, PREV, Client(), broken, lambda: NOW, lambda _: None) == 1
    assert len(calls) <= 29
    assert all(json.loads(p.read_text())['quality']['status']=='MISSING' for p in (tmp_path/DAY).glob('*.json'))
    with pytest.raises(ValueError):
        k.daily(tmp_path, PREV, Client(), broken, lambda: NOW.replace(minute=35), lambda _: None)


def test_calls_count_token_and_both_attempts(tmp_path):
    calls, waits = [], []
    client = Client()
    def pages(c, api, tr, params):
        calls.append(api)
        if tr != k.PROVIDER:
            raise TimeoutError
        cursor = int(params['FID_INPUT_HOUR_1']) - 100
        return dict(output=[article(i, 'unrelated', tm=f'{cursor:06d}') for i in range(40)])
    assert k.daily(tmp_path, PREV, client, pages, lambda: NOW, waits.append) == 1
    assert len(calls) + client.calls == k.CALLS + k.EXTRA_CALLS == 48
    assert waits == [60]


def answered(root):
    return json.loads((root/'answered'/(DAY+'.json')).read_text())['answered']


def test_only_fully_answered_queries_are_recorded(tmp_path):
    def kis(client, api, tr, params):
        code = params['FID_INPUT_ISCD']
        if tr != k.PROVIDER:
            return dict(output2=[])
        if code in ('005850', '009830'):
            raise TimeoutError
        if code in ('005930', '012330'):            # The page limit ends the query before the start of the window.
            tm = str(int(params['FID_INPUT_HOUR_1'])-100).zfill(6)
            return dict(output=[article(i, 'unrelated', tm=tm) for i in range(40)])
        if code == '000660':                        # A full page that goes back to the start of the window is enough.
            return dict(output=[article(0, code), *(article(i, 'unrelated', day='20261218') for i in range(1, 40))])
        return dict(output=[])
    assert k.daily(tmp_path, PREV, Client(), kis, lambda: NOW, lambda _: None) == 1
    packets = {p.stem: json.loads(p.read_text()) for p in (tmp_path/DAY).iterdir()}
    assert {code: len(body['titles']) for code, body in packets.items()} == {
        '010060': 0, '005850': 0, '005930': 0, '000660': 1, '012330': 0}
    assert answered(tmp_path) == {code: packets[code]['inputHash'] for code in ('010060', '000660')}


@pytest.mark.parametrize('fail,code', [((), 0), (('005850',), 1)])
def test_a_failed_record_changes_neither_packets_nor_exit_code(tmp_path, capsys, fail, code):
    good, bad = tmp_path/'good', tmp_path/'bad'
    bad.mkdir()
    (bad/'answered').write_text('')     # The folder of the records cannot be created.
    for root in (good, bad):
        assert k.daily(root, PREV, Client(), provider([], fail), lambda: NOW, lambda _: None) == code
    assert 'answered '+DAY in capsys.readouterr().out and (bad/'answered').read_text() == ''
    assert ({p.name: p.read_bytes() for p in (good/DAY).iterdir()} == {p.name: p.read_bytes() for p in (bad/DAY).iterdir()} != {})


def provider(log, fail=()):
    def kis(client, api, tr, params):
        code = params['FID_INPUT_ISCD']
        log.append(code)
        if code in fail:
            raise TimeoutError
        if tr == k.PROVIDER:
            return dict(output=[article(1, code)])
        return dict(output2=[dict(stck_bsop_date='20261218', bstp_nmix_prpr='10',
                                  frgn_ntby_qty='-1', orgn_ntby_qty='0')])
    return kis


def test_extra_symbols_follow_saved_primary_packets(tmp_path, monkeypatch):
    from research.swing import universe
    assert k.DAILY is universe.PRIMARY and k.EXTRA is universe.TARGETS
    assert k.DAILY[0] == '010060' and len(k.DAILY + k.EXTRA) == 6
    from tools import pointb_local
    log, waits = [], []
    real = pointb_local.save
    monkeypatch.setattr(pointb_local, 'save', lambda path, body: (log.append(path.stem+'.json'), real(path, body)))
    assert k.daily(tmp_path, PREV, Client(), provider(log), lambda: NOW, waits.append) == 0
    files = [c+'.json' for c in k.DAILY]
    first = min(log.index(c) for c in k.EXTRA)
    assert log[first-3:first] == files and waits == []
    assert log[-1] == DAY+'.json'       # The record of the answered queries comes after all packets.
    assert set(log[:first]) <= {*k.DAILY, *files, '0001'}
    for code in (*k.DAILY, *k.EXTRA):
        row = json.loads((tmp_path/DAY/(code+'.json')).read_text())
        assert row['ticker'] == code and row['origin'] == 'live' and not row['decisionEligible']
        assert row['receivedAt'] == NOW.isoformat() and row['numbers'][0]['value'] == 10
        assert row['flows'] == [dict(day=PREV, foreign=-1, institution=0)]


@pytest.mark.parametrize('case', ['fail', 'late', 'save'])
def test_extra_failure_never_changes_the_primary_result(tmp_path, monkeypatch, case):
    from datetime import timedelta
    from tools import pointb_local
    base, log, waits, real = [], [], [], pointb_local.save
    clock = [NOW]
    monkeypatch.setattr(k, 'EXTRA', ())
    assert k.daily(tmp_path/'base', PREV, Client(), provider(base), lambda: NOW, waits.append) == 0
    monkeypatch.setattr(k, 'EXTRA', ('000660', '009830', '012330'))

    def save(path, body):
        if path.stem in k.EXTRA:
            raise OSError
        real(path, body)
        if case == 'late' and path.stem == k.DAILY[-1]:
            clock[0] = NOW + timedelta(seconds=104)

    if case != 'fail':
        monkeypatch.setattr(pointb_local, 'save', save)
    fail = k.EXTRA if case == 'fail' else ()
    assert k.daily(tmp_path/'full', PREV, Client(), provider(log, fail), lambda: clock[0], waits.append) == 0
    assert waits == [] and log[:len(base)] == base
    # A missing answer leaves no packet instead of a live record without a receipt.
    assert sorted(p.stem for p in (tmp_path/'full'/DAY).glob('*.json')) == sorted(k.DAILY)
    for code in k.DAILY:
        assert (tmp_path/'full'/DAY/(code+'.json')).read_bytes() == (tmp_path/'base'/DAY/(code+'.json')).read_bytes()
    if case == 'late':
        assert log == base


def test_primary_failure_status_survives_extra_success(tmp_path):
    log = []
    assert k.daily(tmp_path, PREV, Client(), provider(log, ('005850',)), lambda: NOW, lambda _: None) == 1
    assert all((tmp_path/DAY/(c+'.json')).exists() for c in k.EXTRA)


def test_one_extra_failure_keeps_the_others_and_unknown_flow(tmp_path):
    base = provider([], ('009830',))
    def kis(client, api, tr, params):
        if params['FID_INPUT_ISCD'] == '012330' and tr != k.PROVIDER:
            raise ValueError
        return base(client, api, tr, params)
    assert k.daily(tmp_path, PREV, Client(), kis, lambda: NOW, lambda _: None) == 0
    assert (tmp_path/DAY/'000660.json').exists() and not (tmp_path/DAY/'009830.json').exists()
    row = json.loads((tmp_path/DAY/'012330.json').read_text())
    assert row['flows'] == [dict(day=PREV, foreign=None, institution=None)] and row['quality']['tagged'] == 1


def broken_extra(log, error, times, code='009830'):
    base = provider([])
    def kis(client, api, tr, params):
        log.append((params['FID_INPUT_ISCD'], tr))
        if log[-1] == (code, k.PROVIDER) and log.count(log[-1]) <= times:
            raise error
        return base(client, api, tr, params)
    return kis


@pytest.mark.parametrize('times,saved', [(1, True), (9, False)])
def test_an_extra_symbol_lost_on_the_network_is_asked_once_more_at_the_end(tmp_path, times, saved):
    log, waits, lost = [], [], ('009830', k.PROVIDER)
    kis = broken_extra(log, ValueError('KIS_TRANSPORT_FAILED'), times)
    assert k.daily(tmp_path, PREV, Client(), kis, lambda: NOW, waits.append) == 0
    assert log.count(lost) == 2 and waits == []
    assert log.index(('012330', 'FHPTJ04160001')) < len(log)-1-log[::-1].index(lost)     # after the normal pass
    assert (tmp_path/DAY/'009830.json').exists() is saved and ('009830' in answered(tmp_path)) is saved


def refusals():
    from swing_insight.kis_minutes import KISHTTPError
    from tools.swing_health import BrokerRejected
    return [KISHTTPError(403, 'EGW00123'), KISHTTPError(429, 'UNKNOWN'), KISHTTPError(500, 'EGW00201'),
            BrokerRejected('EGW00201'), ValueError('KIS_INVALID_JSON_RESPONSE'), TimeoutError()]


@pytest.mark.parametrize('number', range(6))
def test_a_refusal_a_rate_limit_and_an_invalid_answer_are_not_asked_again(tmp_path, number):
    log = []
    assert k.daily(tmp_path, PREV, Client(), broken_extra(log, refusals()[number], 1), lambda: NOW, lambda _: None) == 0
    assert log.count(('009830', k.PROVIDER)) == 1 and not (tmp_path/DAY/'009830.json').exists()


@pytest.mark.parametrize('case,asked', [('room', 2), ('full', 1), ('late', 1)])
def test_the_repeated_request_counts_and_stays_within_the_limits(tmp_path, monkeypatch, case, asked):
    from datetime import timedelta
    log, clock, client = [], [NOW], Client()
    base = broken_extra(log, ValueError('KIS_TRANSPORT_FAILED'), 9)
    def kis(*args):
        if case == 'late' and args[3]['FID_INPUT_ISCD'] == '012330' and args[2] != k.PROVIDER:
            clock[0] = NOW+timedelta(seconds=104)
        return base(*args)
    # The normal pass takes 13 calls: the token, seven for the primary symbols, five for the extra ones.
    monkeypatch.setattr(k, 'CALLS', 8)
    monkeypatch.setattr(k, 'EXTRA_CALLS', 5+(case != 'full'))
    k.daily(tmp_path, PREV, client, kis, lambda: clock[0], lambda _: None)
    assert log.count(('009830', k.PROVIDER)) == asked
    assert len(log)+client.calls == 13+(case == 'room') <= k.CALLS+k.EXTRA_CALLS


def test_sealed_before_fetch():
    with pytest.raises(ValueError, match='SEALED'):
        k.headlines(lambda *_: pytest.fail(), '005850', '2026-09-10', '2026-09-09')


def test_failed_token_only_retried_once(tmp_path):
    class FailedClient(Client):
        def ensure_token(self):
            self.calls += 1
            raise TimeoutError
    client = FailedClient()
    waits = []
    assert k.daily(tmp_path, PREV, client, lambda *_: pytest.fail(), lambda: NOW, waits.append) == 1
    assert waits == [60] and client.calls == 2
    assert json.loads((tmp_path/DAY/'010060.json').read_text())['receivedAt'] is None
    assert answered(tmp_path) == {}


def test_cli_pipeline_shared_transport(tmp_path, monkeypatch):
    import io
    import os
    import signal
    from urllib.parse import parse_qs, urlparse
    from swing_insight.kis_minutes import KISMinuteClient
    from tools import swing_health as health

    class Clock(datetime):
        @classmethod
        def now(cls, tz):
            return NOW

    routes = []
    def opener(req, timeout):
        url = urlparse(req.full_url)
        routes.append(url.path.split('/')[-1])
        if req.data:
            return io.BytesIO(b'{"access_token":"fixture"}')
        code = parse_qs(url.query)['FID_INPUT_ISCD'][0]
        row = dict(stck_bsop_date='20261218', bstp_nmix_prpr='10', frgn_ntby_qty='2', orgn_ntby_qty='3')
        return io.BytesIO(json.dumps(dict(rt_cd='0', output=[article(1, code)], output2=[row])).encode())

    client = KISMinuteClient(app_key='fixture', app_secret='fixture', access_token='',
                             opener=opener, request_interval=0)
    monkeypatch.setenv('PRISM_KIS_TITLES_ROOT', str(tmp_path/'references'))
    monkeypatch.setattr(k, 'datetime', Clock)
    monkeypatch.setattr(health, 'calendar', lambda _: (PREV, {'date':DAY}))
    monkeypatch.setattr(health, 'minute_client', lambda: client)
    mask, handler = os.umask(0o077), signal.getsignal(signal.SIGALRM)
    try:
        assert k.main() == 0
    finally:
        os.umask(mask)
        signal.signal(signal.SIGALRM, handler)
    assert routes == ['tokenP'] + ['news-title']*3 + ['investor-trade-by-stock-daily']*3 + [
        'inquire-daily-indexchartprice'] + ['news-title', 'investor-trade-by-stock-daily']*3
    assert len(list((tmp_path/'references'/DAY).glob('*.json'))) == 6


@pytest.mark.parametrize('hour,minute', [(13,3), (8,32), (8,35)])
def test_slot_is_fixed(tmp_path, hour, minute):
    with pytest.raises(ValueError, match='OUTSIDE_SLOT'):
        k.daily(tmp_path, PREV, Client(), lambda *_: pytest.fail(),
                lambda: NOW.replace(hour=hour, minute=minute), lambda _: pytest.fail())


@pytest.mark.parametrize('code', ['010060', '005850'])
def test_sealed_previous_session(code):
    with pytest.raises(ValueError, match='SEALED'):
        k.headlines(lambda *_: pytest.fail(), code, '2026-09-11', '2026-09-10')


@pytest.mark.parametrize('bad', [None, {}, {'tagged':False}, {'id':''}, {'title':'   '},
                                  {'publishedAt':'2026-12-21T08:31:01'}, {'extra':'ignored'}])
def test_direct_packet_rejects_malformed_and_duplicate(bad):
    row = dict(id='x',title='title',tagged=True,publishedAt=DAY+'T08:31:00+09:00')
    with pytest.raises(ValueError):
        k.packet('010060', DAY, PREV, [bad if bad is None else dict(row,**bad), row], None, (None,None))


def test_no_eligible_titles_is_not_a_transport_failure(tmp_path, capsys):
    def kis(client, api, tr, params):
        if tr == k.PROVIDER:
            code = params['FID_INPUT_ISCD']
            return dict(output=[] if code == '005850' else [article(1,'005930')])
        return dict(output2=[dict(stck_bsop_date='20261218', bstp_nmix_prpr='10',
                                  frgn_ntby_qty='1', orgn_ntby_qty='0')])
    waits = []
    assert k.daily(tmp_path, PREV, Client(), kis, lambda: NOW, waits.append) == 0
    assert waits == [60]
    log = capsys.readouterr().out
    assert 'NO_MATCH' in log and 'EMPTY' in log
    assert json.loads((tmp_path/DAY/'010060.json').read_text())['quality']['status']=='MISSING'


@pytest.mark.parametrize('mode', ['timeout','invalid'])
def test_empty_then_failure_is_still_a_failure(tmp_path, capsys, mode):
    count = 0
    def fetch(client, api, tr, params):
        nonlocal count
        if tr != k.PROVIDER:
            return dict(output2=[dict(stck_bsop_date='20261218', bstp_nmix_prpr='10',
                                      frgn_ntby_qty='1', orgn_ntby_qty='0')])
        code = params['FID_INPUT_ISCD']
        if code != '010060':
            return dict(output=[article(1,code)])
        count += 1
        if count == 1:
            return dict(output=[])
        if mode == 'timeout':
            raise TimeoutError('sensitive')
        return dict(output=[article(1,tm='880099')])
    assert k.daily(tmp_path, PREV, Client(), fetch, lambda: NOW, lambda _:None)==1
    log = capsys.readouterr().out
    assert ('TIMEOUT' if mode=='timeout' else 'INVALID_RESPONSE') in log
    assert 'sensitive' not in log and count == 2
    assert '010060' not in answered(tmp_path) and '005850' in answered(tmp_path)


@pytest.mark.parametrize('scenario', ['budget','deadline','timestamp'])
def test_empty_recheck_limits(tmp_path, scenario, capsys):
    now = NOW
    def wait(seconds):
        nonlocal now
        if scenario == 'deadline':
            now = NOW.replace(minute=35)
    def fetch(client, api, tr, params):
        if tr != k.PROVIDER:
            return dict(output2=[dict(stck_bsop_date='20261218', bstp_nmix_prpr='10',
                                      frgn_ntby_qty='1', orgn_ntby_qty='0')])
        if scenario == 'timestamp':
            return dict(output=[article(1, day='2026122', tm='1083300')])
        tm = str(int(params['FID_INPUT_HOUR_1'])-100).zfill(6)
        return dict(output=[article(i,'999999',tm=tm) for i in range(40)])
    assert k.daily(tmp_path, PREV, Client(), fetch, lambda:now, wait)==int(scenario=='timestamp')
    assert 'TIMEOUT' not in capsys.readouterr().out
