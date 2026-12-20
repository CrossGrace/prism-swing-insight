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
    monkeypatch.delenv('KIS_ACNT_PRDT_CD', raising=False)
    monkeypatch.setattr(h, 'ACCOUNT', h.HOME/'nonexistent-test-file')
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


def test_warmup_only_in_old_history(monkeypatch):
    d = dict(symbol='010060', decisionEligible=False, missing=['WARMUP'], gaps=[], status='partial',
             points=[dict(day='2026-12-17', indicators={'SMA20': None})] +
                 [dict(day='2026-12-17', indicators={'SMA20': '100'}) for _ in range(118)] + [
                     dict(day='2026-12-18', indicators={'SMA20': '100'})])
    monkeypatch.setattr(h, 'local', lambda *args, **kw: d)
    check = lambda: h.market(18790, '2026-12-18', sample().isoformat())
    assert check()['state'] == 'ok'
    d['points'][-1]['indicators']['SMA20'] = None
    assert check()['state'] == 'warn'
    d['gaps'] = ['2026-12-16']
    assert check()['state'] != 'ok'


def test_before_decision_guard_is_advisory():
    rows = {k: h.result() for k in h.EARLY}
    assert h.early(rows)['state'] == 'ok'
    rows['verify'] = h.result('wait', 'waiting')
    assert h.early(rows)['state'] == 'warn'
    rows['verify'] = h.result()
    rows['account'] = h.result('unknown', 'unconfigured')
    assert h.early(rows)['state'] == 'ok'


def test_account_uses_private_inquiry_file_only(monkeypatch, tmp_path):
    for key in ('KIS_CANO', 'KIS_ACNT_PRDT_CD'):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr(h, 'ACCOUNT', tmp_path/'account')
    assert h.account(None, {})['reason'] == 'unconfigured'
    h.ACCOUNT.write_text(json.dumps(h.account_ids('00000000', '00')))
    h.ACCOUNT.chmod(0o644)
    with pytest.raises(ValueError):
        h.account(None, {})
    h.ACCOUNT.chmod(0o600)
    calls = []

    def inquire(client, api, tr, params):
        calls.append(api)
        if api == 'trading/inquire-balance':
            return dict(output2=[dict(tot_evlu_amt='500')])
        assert api == 'trading/inquire-psbl-order'
        return dict(output=dict(ord_psbl_cash='100', nrcvb_buy_qty='1'))

    monkeypatch.setattr(h, 'kis', inquire)
    rows = {code: h.result(limit=100) for code in h.QUOTES}
    assert h.account(None, rows) == h.result()
    assert len(calls) == 5
    monkeypatch.setenv('KIS_CANO', '00000000')
    with pytest.raises(ValueError):
        h.account(None, rows)


def test_partial_archive_needs_complete_session(monkeypatch):
    from types import SimpleNamespace
    from tools import watch_prices as w
    day = '2026-12-18'
    bar = dict(first='090000', last='151900', minutes=380, close=100)
    item = dict(entity='KR.010060', day=day, slot='1d', source='sessions.v1',
                quality='partial', origin='reconstructed', payload=bar)
    snap = dict(decisionEligible=False, status='partial', revisionIssues=[], chart=[item])
    monkeypatch.setattr(h, 'local', lambda p, path, **kw: snap if path.endswith('asof') else dict(items=[item]))
    session = SimpleNamespace(open_at=w.instant(day+'T09:00:00+09:00'), close_at=w.instant(day+'T15:30:00+09:00'))
    monkeypatch.setattr(w, 'Store', lambda _: SimpleNamespace(cal=SimpleNamespace(session=lambda _: session)))
    monkeypatch.setattr(w, 'now', lambda: sample().isoformat())
    assert h.archive(day, sample())['reason'] == 'archiveChart'
    bar['minutes'] = 379
    assert h.archive(day, sample())['state'] == 'warn'
    bar['minutes'] = 380
    snap['revisionIssues'].append('invalid')
    assert h.archive(day, sample())['state'] == 'warn'
