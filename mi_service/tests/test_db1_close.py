"""DB1 missing daily receipts. Local HTTP doubles, real archive schema and locks."""
import fcntl
from io import BytesIO

import pytest

from mi_service.dbv1.core import Fault, Store, initialize, shift
from mi_service.dbv1.market import read
from mi_service.store import decode, encode, instant
from swing_insight.kis_minutes import KISMinuteClient
from tools import db1_close as close

DAY = '2026-12-21'
T = instant(DAY+'T15:45:00+09:00')


@pytest.fixture
def source(tmp_path, monkeypatch):
    config = dict(source='KRX.test', revision='fixture', coverage={'from': DAY, 'to': '2026-12-31'},
                  symbols=['010060'], kis_receipts=[{}],
                  sessions=[dict(date=DAY, sequence=0, open='09:00', close='15:30')])
    root = tmp_path/'archive'
    initialize(root, config, 'fixture')
    store = Store(root, lambda: T)
    meta = dict(rt_cd='0', msg_cd='MCA00000', output1=dict(hts_kor_isnm='OCI홀딩스', stck_shrn_iscd='010060'))
    daily = dict(**meta, output2=[dict(stck_bsop_date='20261221', stck_oprc='100', stck_hgpr='123',
                                      stck_lwpr='90', stck_clpr='105', acml_vol='50', flng_cls_code='00',
                                      prtt_rate='0.00', mod_yn='N', revl_issu_reas='')])
    minute = dict(**meta, output2=[dict(stck_bsop_date='20261221', stck_cntg_hour='153000',
                                       stck_prpr='105', cntg_vol='2')])
    requests = []

    def open_quote(req, **kwargs):
        assert req.get_method() == 'GET' and 'FID_INPUT_ISCD=010060' in req.selector
        assert 'FID_INPUT_DATE_1=20261221' in req.selector
        requests.append(req.selector)
        if 'FID_ORG_ADJ_PRC=1' in req.selector:
            assert 'FID_INPUT_DATE_2=20261221' in req.selector
            body = daily
        else:
            assert 'FID_INPUT_HOUR_1=153000' in req.selector
            body = minute
        response = BytesIO(encode(body).encode())
        response.status = 200
        return response

    monkeypatch.setattr(close, 'open_quote', open_quote)
    monkeypatch.setattr(close, 'minute_client', lambda: KISMinuteClient(
        access_token='fixture', app_key='fixture', app_secret='fixture', request_interval=0))
    return store, daily, minute, requests


def test_delayed_close_repair_replay_and_cutoff(source, tmp_path):
    store, _, _, requests = source
    assert close.sync(store, DAY, tmp_path, False) == 'VERIFIED'
    with store.read() as db:
        assert not db.execute('SELECT 1 FROM db1_bars').fetchone()
    assert close.sync(store, DAY, tmp_path, True) == 'INSERTED'
    assert close.sync(store, DAY, tmp_path, True) == 'PRESENT'
    assert len(requests) == 4
    with store.read() as db:
        assert db.execute('SELECT count(*) FROM db1_bars').fetchone()[0] == 1
        assert db.execute('SELECT count(*) FROM db1_pages').fetchone()[0] == 2
        request = decode(db.execute('SELECT request FROM db1_runs').fetchone()[0])
        for key in ('receipt', 'auction'):
            wire = db.execute('SELECT payload FROM db1_responses WHERE sha=?',
                              (request[key]['sha256'],)).fetchone()[0]
            assert decode(wire)['rt_cd'] == '0'
        observed = read(store, db, '010060', T, 'receipt', {'bars': '1'})
        assert observed['gaps'] == []
        point = observed['points'][0]
        assert point['close'] == '105' and point['ready_at'] == point['available_at'] == T
        with pytest.raises(Fault, match='NO_DATA'):
            read(store, db, '010060', shift(T, -1), 'receipt', {'bars': '1'})


@pytest.mark.parametrize('flag', ['02', '05'])
def test_ex_dividend_day_keeps_its_close(source, flag, tmp_path):
    store, daily, _, _ = source
    daily['output2'][0]['flng_cls_code'] = flag
    assert close.sync(store, DAY, tmp_path, True) == 'INSERTED'
    assert close.sync(store, DAY, tmp_path, True) == 'PRESENT'
    with store.read() as db:
        assert read(store, db, '010060', T, 'receipt', {'bars': '1'})['points'][0]['close'] == '105'


@pytest.mark.parametrize('error', ['missing', 'conflict', 'issuer', 'date', 'flag', 'double', 'volume'])
def test_reject_ambiguous_or_unconfirmed(source, error, tmp_path):
    store, day, auction, _ = source
    if error == 'missing':
        auction['output2'][0]['stck_cntg_hour'] = '151900'
    if error == 'conflict':
        auction['output2'][0]['stck_prpr'] = '104'
    if error == 'issuer':
        day['output1']['stck_shrn_iscd'] = '005850'
    if error == 'date':
        day['output2'][0]['stck_bsop_date'] = '20261218'
    if error == 'flag':
        day['output2'][0]['flng_cls_code'] = '01'
    if error == 'double':
        auction['output2'] *= 2
    if error == 'volume':
        auction['output2'][0]['cntg_vol'] = '0'
    with pytest.raises(Fault):
        close.sync(store, DAY, tmp_path, True)
    with store.read() as db:
        assert not db.execute('SELECT 1 FROM db1_runs').fetchone()


def test_bounds_and_writers(source, tmp_path):
    store, _, _, requests = source
    assert close.due(store) == [DAY]
    store.clock = lambda: shift(T, -1)
    assert not close.due(store)
    with pytest.raises(Fault):
        close.sync(store, DAY, tmp_path, True)
    assert not requests
    store.clock = lambda: T
    with (store.root/'writer.lock').open() as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        with pytest.raises(BlockingIOError):
            close.sync(store, DAY, tmp_path, True)
    with store.read() as db:
        assert not db.execute('SELECT 1 FROM db1_bars').fetchone()


def test_next_morning_changed_volume_creates_one_revision(source, tmp_path):
    store, day, _, _ = source
    assert close.sync(store, DAY, tmp_path, True) == 'INSERTED'
    store.clock = lambda: shift(T, 86400)
    day['output2'][0]['acml_vol'] = '53'
    assert close.sync(store, DAY, tmp_path, True) == 'REVISED'
    assert close.sync(store, DAY, tmp_path, True) == 'PRESENT'
    with store.read() as db:
        assert db.execute('SELECT count(*) FROM db1_bars').fetchone()[0] == 2
        for t, volume in [(T, '50'), (store.clock(), '53')]:
            point = read(store, db, '010060', t, 'receipt', {'bars': '1'})['points'][0]
            assert point['volume'] == volume


def test_verified_calendar_extension_preserves_pins_and_hours(source, tmp_path):
    from datetime import date, timedelta
    from mi_service.store import digest
    from tools import watch_calendar

    store, _, _, requests = source
    base = dict(store.config, watch_prices=1)
    del base['kis_receipts']
    start = date(2026, 12, 28)
    rows = [dict(bass_dt=(start+timedelta(days=i)).strftime('%Y%m%d'),
                 opnd_yn='Y' if i == 7 else 'N') for i in range(8)]
    extended = watch_calendar.extend(base, rows)
    root = tmp_path/'market'
    initialize(root, extended, 'fixture')
    watch = Store(root, store.clock)
    with watch.write() as db:
        db.execute('CREATE TABLE watch_calendar(revision TEXT PRIMARY KEY, received TEXT, page TEXT)')
        db.execute('INSERT INTO watch_calendar VALUES (?,?,?)', (watch.rev, T, encode(rows)))
        db.execute('CREATE TABLE watch_versions(revision TEXT PRIMARY KEY, config TEXT)')
        db.execute('INSERT INTO watch_versions VALUES (?,?)', (digest(base), encode(base)))
    with watch.write() as db:
        db.execute('UPDATE watch_calendar SET received=?', (shift(T, 1),))
    with pytest.raises(Fault):
        close.extend_calendar(store, watch, tmp_path, True)
    with watch.write() as db:
        db.execute('UPDATE watch_calendar SET received=?, page=?', (T, encode(rows[:-1])))
    with pytest.raises(Fault):
        close.extend_calendar(store, watch, tmp_path, True)
    with watch.write() as db:
        db.execute('UPDATE watch_calendar SET page=?', (encode(rows),))
    assert close.extend_calendar(store, watch, tmp_path, False) == 'VERIFIED'
    assert Store(store.root).rev == store.rev
    assert close.extend_calendar(store, watch, tmp_path, True) == 'EXTENDED'
    current = Store(store.root, store.clock)
    assert close.extend_calendar(current, watch, tmp_path, True) == 'PRESENT'
    assert not requests and current.config['kis_receipts'] == store.config['kis_receipts']
    assert current.cal.session('2027-01-04').open == '10:00'
    assert current.cal.last == '2027-01-04' and not current.cal.session('2027-01-01')


@pytest.mark.parametrize('case,code', [
    ('empty', 'CLOSE_DAILY_RESPONSE'),
    ('duplicate', 'CLOSE_DAILY_RESPONSE'),
    ('flag', 'CLOSE_DAILY_RESPONSE'),
    ('missing_flag', 'CLOSE_DAILY_RESPONSE'),
    ('price', 'CLOSE_PRICE_MISMATCH'),
    ('volume', 'CLOSE_VOLUME_MISMATCH'),
    ('invalid_volume', 'CLOSE_VOLUME_MISMATCH'),
])
def test_close_failure_reasons_remain_strict(source, tmp_path, case, code):
    store, daily, auction, _ = source
    rows = daily['output2']
    if case == 'empty':
        rows.clear()
    elif case == 'duplicate':
        rows.append(dict(rows[0]))
    elif case == 'flag':
        rows[0]['flng_cls_code'] = '01'
    elif case == 'missing_flag':
        del rows[0]['flng_cls_code']
    elif case == 'price':
        rows[0]['stck_clpr'] = '104'
    elif case == 'volume':
        rows[0]['acml_vol'] = '1'
    elif case == 'invalid_volume':
        rows[0]['acml_vol'] = 'invalid'
    with pytest.raises(Fault) as failure:
        close.sync(store, DAY, tmp_path, False)
    assert failure.value.code == code
    with store.read() as db:
        assert not db.execute('SELECT 1 FROM db1_runs').fetchone()


@pytest.fixture
def holiday(source):
    """Friday 25 December is closed and the market opens again on Monday the 28th."""
    store, *rest = source
    with store.write() as db:
        cfg = dict(store.config, sessions=[
            dict(date=d, sequence=i, open='09:00', close='15:30')
            for i, d in enumerate(('2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-28'))])
        db.execute('UPDATE db1_config SET calendar=?, revision=?', (encode(cfg), close.digest(cfg)))
    return store.root, *rest


def test_an_after_hours_price_waits_that_evening_and_fails_the_next_session(holiday, tmp_path):
    root, daily, _, _ = holiday
    evening = Store(root, lambda: T)
    morning = Store(root, lambda: instant('2026-12-22T07:18:00+09:00'))
    row = daily['output2'][0]
    row['stck_clpr'] = '104'
    assert close.attempt(evening, DAY, tmp_path, True) == 'WAITING_NEXT_SESSION'
    with pytest.raises(Fault, match='CLOSE_PRICE_MISMATCH'):
        close.attempt(morning, DAY, tmp_path, True)
    with evening.read() as db:
        assert not db.execute('SELECT 1 FROM db1_runs').fetchone()
    row['acml_vol'] = '1'
    row['stck_clpr'] = '105'
    with pytest.raises(Fault, match='CLOSE_VOLUME_MISMATCH'):
        close.attempt(evening, DAY, tmp_path, True)
    row['acml_vol'] = '50'
    assert close.attempt(morning, DAY, tmp_path, True) == 'INSERTED'


@pytest.mark.parametrize('at,waits', [
    ('2026-12-24T17:12:00+09:00', True), ('2026-12-25T07:18:00+09:00', True),
    ('2026-12-25T17:12:00+09:00', True), ('2026-12-27T12:00:00+09:00', True),
    ('2026-12-28T07:18:00+09:00', False), ('2026-12-28T16:12:00+09:00', False),
])
def test_the_wait_lasts_until_the_next_session_not_the_next_day(holiday, tmp_path, monkeypatch, at, waits):
    store = Store(holiday[0], lambda: instant(at))
    assert '2026-12-24' in close.due(store)

    def refuse(*args, **kwargs):
        raise Fault('CLOSE_PRICE_MISMATCH')
    monkeypatch.setattr(close, 'sync', refuse)
    if waits:
        assert close.attempt(store, '2026-12-24', tmp_path, True) == 'WAITING_NEXT_SESSION'
        # An older day had its next session already.
        with pytest.raises(Fault, match='CLOSE_PRICE_MISMATCH'):
            close.attempt(store, '2026-12-23', tmp_path, True)
    else:
        with pytest.raises(Fault, match='CLOSE_PRICE_MISMATCH'):
            close.attempt(store, '2026-12-24', tmp_path, True)


def test_close_volume_equal_to_auction_is_valid(source, tmp_path):
    store, daily, auction, _ = source
    daily['output2'][0]['acml_vol'] = auction['output2'][0]['cntg_vol']
    assert close.sync(store, DAY, tmp_path, False) == 'VERIFIED'
    with store.read() as db:
        assert not db.execute('SELECT 1 FROM db1_runs').fetchone()
