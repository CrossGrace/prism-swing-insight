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
    assert w.append(store, SL, '1d', [(D, record(110, '02'))], w.shift(T, 2)) == 1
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
