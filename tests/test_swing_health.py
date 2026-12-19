from datetime import datetime
import json

import pytest

from tools import swing_health as h


def sample(day='2026-12-21', time='08:30'):
    return datetime.fromisoformat(day+'T'+time+':00+09:00')


def test_read_only_quotes(monkeypatch):
    monkeypatch.setattr(h, 'daily_page', lambda c,s,dates,name: {dates[0]: {'stck_clpr': '184800'}})
    code = '010060'
    price = dict(stck_shrn_iscd=code, temp_stop_yn='N', mang_issu_cls_code='N', mrkt_warn_cls_code='00',
                 stck_prpr='184800', stck_sdpr='184800', stck_llam='129400', stck_mxpr='240000', aspr_unit='100')
    top = dict(askp1='0', bidp1='0', aspr_acpt_hour='082959')

    def call(client, endpoint, tr, params):
        assert params == {'FID_COND_MRKT_DIV_CODE': 'J', 'FID_INPUT_ISCD': code}
        assert endpoint in ('quotations/inquire-price', 'quotations/inquire-asking-price-exp-ccn')
        return dict(output=price, output1=top, output2=dict(stck_shrn_iscd=code, antc_cnpr='184700'))

    monkeypatch.setattr(h, 'kis', call)

    def check():
        return h.quote(None, code, '2026-12-18', sample(), True)

    assert check()['values']['unit'] == 100
    top['aspr_acpt_hour'] = '200000'
    assert check()['reason'] == 'staleBook'
    price['temp_stop_yn'] = 'Y'
    assert check()['reason'] == 'restricted'
    price['stck_shrn_iscd'] = '034830'
    assert check()['reason'] == 'identity'


def test_no_secrets_or_fabricated_success():
    at = sample()
    row = h.measure(lambda: 1/0, at, {})
    assert row['state'] == 'error' and row['lastOk'] is None
    row = h.measure(lambda: (_ for _ in ()).throw(TimeoutError('secret')), at, row)
    assert row['reason'] == 'timeout' and 'secret' not in json.dumps(row)
    with pytest.raises(ValueError):
        h.number('')


def test_one_failure_does_not_skip_next_symbol(monkeypatch):
    class Client:
        def ensure_token(self):
            return 'synthetic'
    monkeypatch.setattr(h, 'minute_client', Client)
    monkeypatch.delenv('KIS_CANO', raising=False)
    visited = []

    def quote(client, code, *args):
        visited.append(code)
        if code == '012800':
            raise ValueError('invalid')
        return h.result()

    monkeypatch.setattr(h, 'quote', quote)
    rows = {}
    h.probe(rows, sample(), '2026-12-18', True)
    assert visited == ['034830','012800','009270','010060']
    assert rows['012800']['state'] == 'error'
    assert rows['account']['state'] == 'unknown'


def test_timer_isolated_daily(monkeypatch, tmp_path):
    monkeypatch.setattr(h, 'HOME', tmp_path)
    monkeypatch.setattr(h.watch, 'HOME', tmp_path)
    monkeypatch.setattr(h, 'PAPER', tmp_path)
    monkeypatch.setattr(h.watch, 'REPLAY', tmp_path)
    monkeypatch.setattr(h, 'calendar', lambda at: ('2026-12-18', None if at.day == 20 else {'open':'09:00'}))
    for name in ['storage','services','market','dashboard','archive','schedule','quality']:
        monkeypatch.setattr(h, name, lambda *a: h.result())
    calls = []

    def probe(rows, at, *args):
        calls.append(at)
        for key in ('auth', *h.QUOTES):
            rows[key] = h.measure(h.result, at, {})

    monkeypatch.setattr(h, 'probe', probe)
    closed = h.collect(sample('2026-12-20'), {})
    assert not calls and closed['rows']['auth']['reason'] == 'closed'
    first = h.collect(sample(), closed)
    second = h.collect(sample(), first)
    late = h.collect(sample(time='08:56'), second)
    assert calls == [sample()] and late['rows']['final']['reason'] == 'hold'
    missed = h.collect(sample(time='08:56'), closed)
    assert missed['rows']['auth']['state'] == 'unknown'
