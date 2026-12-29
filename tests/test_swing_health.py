from datetime import datetime
import json
import sqlite3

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


def test_the_record_tells_when_the_next_trading_day_opens(monkeypatch, tmp_path):
    monkeypatch.setattr(h, 'HOME', tmp_path)
    monkeypatch.setattr(h.watch, 'HOME', tmp_path)
    (tmp_path/'market').mkdir()

    def store(**late):
        rows = [dict(date=day, open='09:00', close='15:30') for day in ('2026-12-28', '2026-12-29', '2026-12-30', '2027-01-05')]
        rows.append(dict(dict(date='2027-01-04', open='10:00', close='15:30'), **late))
        calendar = dict(sessions=rows, coverage={'from': '2026-12-01', 'to': '2027-01-31'})
        with sqlite3.connect(tmp_path/'market/mi.sqlite3') as db:
            db.executescript('DROP TABLE IF EXISTS db1_config; CREATE TABLE db1_config(calendar)')
            db.execute('INSERT INTO db1_config VALUES(?)', (json.dumps(calendar),))

    store()
    # The first trading day of a year opens an hour late.
    assert [h.opening(day) for day in ('2026-12-30', '2027-01-04', '2027-01-05')] == ['09:00', '10:00', '09:00']
    # Nobody knows: after the last stored day, on a closed day, outside the calendar and with a broken row.
    assert [h.opening(day) for day in (None, '2027-01-01', '2027-02-01')] == [None]*3
    store(open='열 시')
    assert h.opening('2027-01-04') is None
    for name in ('services', 'dashboard', 'mcp_status', 'storage', 'market', 'archive', 'schedule', 'quality', 'research',
                 'automation', 'first_preflight', 'probe', 'early'):
        monkeypatch.setattr(h, name, lambda *args, **kwargs: h.result())
    monkeypatch.setattr('tools.swing_observation.observe', lambda *args: {})
    # A broken row of the next day is no reason to doubt today.
    report = h.collect(sample('2026-12-30', '16:05'), {})
    assert report['session'] and report['nextOpen'] is None and 'calendarUnknown' not in report
    store()
    assert [h.collect(sample(day, '11:00'), {})['nextOpen'] for day in ('2026-12-29', '2026-12-30', '2027-01-02')] == [
        '09:00', '10:00', '10:00']


def test_an_unreadable_windows_schedule_is_not_told_as_off(monkeypatch):
    def told(*enabled, date='2026-12-28'):
        rows = [dict(task=t, enabled=e) for t, e in zip(('collect', 'verify', 'decision', 'final'), enabled)]
        monkeypatch.setattr(h, 'local', lambda *a: dict(date=date, rows=rows))
        row = h.schedule('2026-12-28')
        return row['state'], row['reason']
    on, off, unknown = '켜짐', '꺼짐', '확인 불가'
    assert told(on, on, on, off) == ('ok', 'checked')
    assert told(on, unknown, on, on) == told(unknown, unknown, unknown, on) == ('warn', 'offline')
    # One that is known to be off, changed, absent or from another day is still a fault.
    for rows in ((off, unknown, on), (on, '설정 확인', on), (on, unknown), (on, on)):
        assert told(*rows) == ('error', 'schedule')
    assert told(on, unknown, on, date='2026-12-24') == ('error', 'schedule')


def test_timer_isolated_daily(monkeypatch, tmp_path):
    monkeypatch.setattr(h, 'HOME', tmp_path)
    monkeypatch.setattr(h.watch, 'HOME', tmp_path)
    monkeypatch.setattr(h, 'PAPER', tmp_path)
    monkeypatch.setattr(h.watch, 'REPLAY', tmp_path)
    monkeypatch.setattr(h, 'calendar_info', lambda at: ('2026-12-18', None if at.day == 20 else {'open':'09:00'}, None))
    from tools import swing_observation as obs
    monkeypatch.setattr(obs, 'schedule', lambda *a: {})
    monkeypatch.setattr(obs, 'running', lambda: set())
    for name in ['storage','services','market','dashboard','archive','schedule','quality']:
        monkeypatch.setattr(h, name, lambda *a: h.result())
    calls = []

    def probe(rows, at, previous, session, manual, scheduled):
        assert scheduled and not manual
        calls.append(at)
        for key in ('auth', *h.QUOTES, 'nxt'):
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
    assert missed['rows']['nxt']['state'] == 'unknown'
    assert late['rows']['nxt']==first['rows']['nxt']
    assert closed['rows']['nxt']['reason']=='closed'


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


def test_a_late_daily_close_is_a_wait_only_until_the_next_session(monkeypatch):
    d = dict(symbol='010060', decisionEligible=False, missing=['MISSING_SESSIONS'], gaps=['2026-12-24'],
             status='partial', points=[dict(day='2026-12-23', indicators={'SMA20': '100'})] * 120)
    monkeypatch.setattr(h, 'local', lambda *args, **kw: d)
    check = lambda pending: h.market(18787, '2026-12-24', sample().isoformat(), pending=pending)
    assert check(True) == h.result('wait', 'closeWait', day='2026-12-23')
    assert check(False) == h.result('warn', 'partial', day='2026-12-23')
    # The watchlist store verifies its own after-hours close, so a gap there is never expected.
    assert h.market(18790, '2026-12-24', sample().isoformat())['state'] == 'warn'
    for change in (dict(gaps=['2026-12-22', '2026-12-24']), dict(gaps=['2026-12-22']), dict(gaps=[]),
                   dict(missing=['MISSING_SESSIONS', 'QUARANTINED'])):
        monkeypatch.setattr(h, 'local', lambda *args, **kw: {**d, **change})
        assert check(True)['state'] == 'warn'


@pytest.mark.parametrize('day,time,due,pending', [
    ('2026-12-24', '15:50', '2026-12-24', True), ('2026-12-25', '09:00', '2026-12-24', True),
    ('2026-12-27', '18:00', '2026-12-24', True), ('2026-12-28', '07:20', '2026-12-24', True),
    ('2026-12-28', '07:25', '2026-12-24', False), ('2026-12-28', '15:40', '2026-12-24', False),
])
def test_only_the_db1_row_may_wait_for_the_close(monkeypatch, tmp_path, day, time, due, pending):
    monkeypatch.setattr(h, 'HOME', tmp_path)
    dates = ['2026-12-23', '2026-12-24', '2026-12-28', '2026-12-29']
    monkeypatch.setattr(h, 'calendar_info', lambda at: (
        max(d for d in dates if d < day), dict(open='09:00', close='15:30') if day in dates else None,
        min(d for d in dates if d > day)))
    for name in ('services', 'dashboard', 'mcp_status', 'storage', 'archive', 'schedule', 'quality', 'research',
                 'automation', 'first_preflight', 'probe', 'early'):
        monkeypatch.setattr(h, name, lambda *args, **kwargs: h.result())
    monkeypatch.setattr('tools.swing_observation.observe', lambda *args: {})
    seen = []
    monkeypatch.setattr(h, 'market', lambda *args, **kw: seen.append((args[:2], kw)) or h.result())
    h.collect(sample(day, time), {})
    assert seen == [((18787, due), dict(pending=pending)), ((18790, due), {})]


@pytest.mark.parametrize('time,close,copied,expected', [
    ('15:45', 'close', '2026-12-23', ('wait', 'wait')), ('16:55', 'close', '2026-12-23', ('wait', 'wait')),
    ('17:00', 'close', '2026-12-23', ('warn', 'warn')), ('15:45', 'incomplete', None, ('warn', 'warn')),
    ('15:45', None, '2026-12-24', ('ok', 'ok')),
])
def test_only_a_confirmed_wait_after_the_close_is_calm_and_only_until_17(monkeypatch, tmp_path, time, close, copied, expected):
    from tools import swing_alert
    monkeypatch.setattr(h, 'HOME', tmp_path)
    monkeypatch.setattr(h, 'calendar_info', lambda at: ('2026-12-23', dict(open='09:00', close='15:30'), '2026-12-28'))
    for name in ('services', 'dashboard', 'mcp_status', 'storage', 'market', 'schedule', 'research', 'automation',
                 'first_preflight', 'probe', 'early'):
        monkeypatch.setattr(h, name, lambda *args, **kwargs: h.result())
    monkeypatch.setattr('tools.swing_observation.observe', lambda *args: {})
    monkeypatch.setattr(h, 'quality', lambda *args: h.result('warn', close, price=1) if close else h.result())
    # The chart store answers for one day only: the last one that was copied, or none that is complete.
    monkeypatch.setattr(h, 'archive', lambda day, at: h.result('ok' if day == copied else 'warn', 'partial', day=copied))
    at = sample('2026-12-24', time)
    report = h.collect(at, {})
    rows = report['rows']
    assert (rows['close'+h.OCI]['state'], rows['archive']['state']) == expected and rows['close005850']['state'] == expected[0]
    if expected[0] == 'wait':
        assert rows['archive']['reason'] == rows['close'+h.OCI]['reason'] == 'settling' and rows['archive']['values']['day'] == '2026-12-23'
    # Telegram names errors only, so neither the wait nor the warning is sent. A check that breaks still is.
    h.save(tmp_path/'latest.json', report)
    assert not {'health.archive', 'health.close'+h.OCI} & swing_alert.health(at).keys()
    monkeypatch.setattr(h, 'archive', lambda day, at: 1/0)
    h.save(tmp_path/'latest.json', h.collect(at, {}))
    assert 'health.archive' in swing_alert.health(at)


def test_the_price_of_a_symbol_waits_for_the_close_until_17_unless_minutes_are_missing(tmp_path):
    from tools import swing_observation as o
    session = dict(open='09:00', close='15:30')
    (tmp_path/'005930').mkdir()

    def state(time, holes=None, **daily):
        h.save(tmp_path/'005930/prices.json', dict(symbol='005930', decisionEligible=False, as_of='2026-12-24T15:40:30+09:00',
            lastAttempt=dict(status='OK', as_of='2026-12-24T15:40:31+09:00'),
            daily=dict(dict(through='2026-12-24', gaps=[], closeVerified=False), **daily),
            minute=dict(through='2026-12-24', last='151900', gaps=0, gapDays=holes or {})))
        return o.price(tmp_path, '005930', '2026-12-24', '2026-12-24', sample('2026-12-24', time), session, set())['state']
    assert [state('15:45'), state('16:59'), state('17:00')] == ['WAIT', 'WAIT', 'CLOSE']
    assert state('15:45', {'2026-12-24': 2}) == 'PARTIAL' and state('15:45', through='2026-12-23') == 'CLOSE'
    assert state('15:45', closeVerified=True) == 'OK'


def test_a_minute_nobody_traded_in_is_no_gap_of_the_close(tmp_path, monkeypatch):
    monkeypatch.setattr(h.watch, 'HOME', tmp_path)
    (tmp_path/h.OCI).mkdir()
    day, session = '2026-12-29', dict(open='09:00', close='15:30')

    def state(asked=None, holes=1, through=day, last='151900', time='08:46'):
        h.save(tmp_path/h.OCI/'minute-attempts.json', {day: asked} if asked else {})
        h.save(tmp_path/h.OCI/'prices.json', dict(symbol=h.OCI, as_of='2026-12-30T07:30:20+09:00',
            lastAttempt=dict(status='OK'), daily=dict(through=day, sma121=100, gaps=[], closeStatus='AFTER_MATCH',
                closeVerified=True, afterMinute='195900', afterClose=100, close=100, regularClose=99),
            minute=dict(through=through, last=last, lastPrice=100, gapDays={day: holes} if holes else {})))
        return h.quality(h.OCI, day, sample('2026-12-30', time), session)['state']
    assert state(holes=0) == 'ok'
    # The collection of the evening or of the next morning asked up to the end and got nothing for that minute.
    assert state([day, '151900', 'x']) == state(['2026-12-30', '151900', 'x']) == 'ok'
    # Never asked, asked only until the afternoon, or the last minute itself is absent.
    assert {state(), state([day, '150300', 'x']), state([day, '151900', 'x'], last='151800')} == {'warn'}
    # In the next session the store has gone on.
    assert state(['2026-12-30', '151900', 'x'], through='2026-12-30', last='100300', time='10:05') == 'ok'
    assert state([day, '150300', 'x'], through='2026-12-30', last='100300', time='10:05') == 'warn'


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
    assert h.account(None, rows) == h.result(reason='balance')
    assert calls == ['trading/inquire-balance']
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


@pytest.mark.parametrize('day,manual,expected', [
    (20, True, True), (21, False, True), (22, False, True), (23, False, True),
    (24, False, False), (28, False, False)])
def test_account_probe_is_bounded_and_never_requests_oci(monkeypatch, day, manual, expected):
    from pathlib import Path
    service = (Path(h.__file__).parent/'prism-swing-health.service').read_text()
    key = 'PRISM_SWING_PENNY_DATES'
    dates = next(line.split('=', 2)[2] for line in service.splitlines() if line.startswith('Environment='+key+'='))
    monkeypatch.setenv(key, dates)
    monkeypatch.setenv('KIS_CANO', '00000000')
    monkeypatch.setenv('KIS_ACNT_PRDT_CD', '00')

    class Client:
        def ensure_token(self):
            return 'synthetic'

    monkeypatch.setattr(h, 'minute_client', Client)
    monkeypatch.setattr(h, 'quote', lambda client, code, *args: h.result(limit=100 if code in h.PENNY else 200))
    requested = []

    def inquire(client, endpoint, tr, params):
        if endpoint == 'trading/inquire-balance':
            requested.append('balance')
            return dict(output2=[dict(tot_evlu_amt='100')])
        assert (endpoint, tr) == ('trading/inquire-psbl-order', 'TTTC8908R')
        requested.append(params['PDNO'])
        return dict(output=dict(ord_psbl_cash='100', nrcvb_buy_qty='1'))

    monkeypatch.setattr(h, 'kis', inquire)
    rows = {}
    h.probe(rows, sample(f'2026-12-{day}'), '2026-12-18', not manual, manual)
    assert requested == ['balance'] + (['034830', '012800', '009270'] if expected else [])
    assert rows['account']['state'] == 'ok'
    assert rows['account']['values'] == (dict(count=3, total=3) if expected else {})
    assert rows['account']['reason'] == ('checked' if expected else 'balance')
    assert rows[h.OCI]['state'] == 'ok'


def test_penny_inquiries_continue_after_missing_or_failed_symbol(monkeypatch):
    monkeypatch.setenv('KIS_CANO', '00000000')
    monkeypatch.setenv('KIS_ACNT_PRDT_CD', '00')
    rows = {k: h.result(limit=100) for k in h.PENNY}
    calls = []

    def inquire(client, endpoint, tr, params):
        if endpoint == 'trading/inquire-balance':
            return dict(output2=[dict(tot_evlu_amt='100')])
        calls.append(params['PDNO'])
        if params['PDNO'] == '012800':
            raise TimeoutError('private')
        qty = '0' if params['PDNO'] == '034830' else '1'
        return dict(output=dict(ord_psbl_cash='100', nrcvb_buy_qty=qty))

    monkeypatch.setattr(h, 'kis', inquire)
    rows['034830'] = h.result('warn', 'emptyBook')
    assert h.account(None, rows, penny_test=True) == h.result('error','timeout',count=1,total=3)
    assert calls == ['012800', '009270']

    calls.clear()
    rows['034830'] = h.result(limit=100)
    rows['012800'] = h.result('warn', 'emptyBook')
    assert h.account(None, rows, penny_test=True) == h.result('warn','cash',count=1,total=3)
    assert calls == ['034830', '009270']


def test_private_equity_uses_only_matching_read_only_inquiries(monkeypatch):
    from tools.swing_equity import inspect_equity
    monkeypatch.setattr(h, 'inquiry_ids', lambda: {'CANO': 'PRIVATE'})
    calls = []

    def inquire(client, endpoint, tr, params):
        calls.append((endpoint, tr))
        if tr == 'TTTC8434R':
            return dict(output1=[dict(evlu_amt='100000')],
                        output2=[dict(tot_evlu_amt='200000', dnca_tot_amt='100000', scts_evlu_amt='100000',
                                     bfdy_buy_amt='0', bfdy_sll_amt='0', bfdy_tlex_amt='0',
                                     thdt_buy_amt='0', thdt_sll_amt='0', thdt_tlex_amt='0',
                                     nass_amt='200000', nxdy_excc_amt='100000', prvs_rcdl_excc_amt='100000',
                                     tot_loan_amt='0')])
        if tr == 'CTRP6548R':
            return dict(output2=dict(tot_asst_amt='200000', tot_dncl_amt='100000', crdt_fncg_amt='0', thdt_rcvb_amt='0', cma_auto_loan_amt='0'))
        if tr == 'FHKST01010100':
            return dict(output=dict(stck_shrn_iscd='005850', temp_stop_yn='N', stck_prpr='50000'))
        assert params['PDNO'] == '005850' and params['ORD_UNPR'] == '50000'
        return dict(output=dict(ord_psbl_cash='80000', nrcvb_buy_amt='79000', nrcvb_buy_qty='1', max_buy_qty='90'))

    monkeypatch.setattr(h, 'kis', inquire)
    assert inspect_equity(None,'005850') == dict(equity=200000, cash=100000, stock=100000,
                                                price=50000, available=80000, noMargin=79000, maxQty=1,
                                                net=200000, nextCash=100000, settlement=100000, loans=0,
                                                total=200000, credit=0, unpaid=0, cmaLoan=0,
                                                settledDifference=False, settlementProof=dict(
                                                    cash=100000, nextCash=100000, settlement=100000, stock=100000))
    assert calls == [('trading/inquire-balance', 'TTTC8434R'), ('trading/inquire-account-balance', 'CTRP6548R'),
                     ('quotations/inquire-price', 'FHKST01010100'),
                     ('trading/inquire-psbl-order', 'TTTC8908R')]
    with pytest.raises(ValueError):
        inspect_equity(None, '005930')


def test_cash_trade_settlement_bridge_never_fills_unknowns(monkeypatch):
    from tools.swing_equity import inspect_equity
    monkeypatch.setattr(h, 'inquiry_ids', lambda: {'CANO':'PRIVATE'})
    totals=dict(tot_evlu_amt='99997', nass_amt='99997', scts_evlu_amt='0', dnca_tot_amt='100000',
                nxdy_excc_amt='100000',prvs_rcdl_excc_amt='99997',tot_loan_amt='0',
                bfdy_buy_amt='0',bfdy_sll_amt='0',bfdy_tlex_amt='0',
                thdt_buy_amt='993',thdt_sll_amt='991',thdt_tlex_amt='1')
    positions=[]
    assets=dict(tot_asst_amt='100000',tot_dncl_amt='100000',crdt_fncg_amt='0',thdt_rcvb_amt='0',
                cma_auto_loan_amt='0')
    def query(client,path,tr,params):
        return {'TTTC8434R':{'output1':positions,'output2':[totals]},'CTRP6548R':{'output2':assets},
                'FHKST01010100':{'output':dict(stck_shrn_iscd='005850',temp_stop_yn='N',stck_prpr='50000')},
                'TTTC8908R':{'output':dict(ord_psbl_cash='90000',nrcvb_buy_amt='89000',nrcvb_buy_qty='1')}}[tr]
    monkeypatch.setattr(h,'kis',query)
    assert inspect_equity(None,'005850')['settledDifference']
    # Yesterday: 100000 + 8 - 10 - 1 = 99997. Today: 99997 + 991 - 993 - 1 = 99994.
    totals.update(bfdy_buy_amt='10', bfdy_sll_amt='8', bfdy_tlex_amt='1', nxdy_excc_amt='99997',
                  prvs_rcdl_excc_amt='99994', tot_evlu_amt='99994', nass_amt='99994')
    assert inspect_equity(None,'005850')['settledDifference']
    positions.extend([dict(evlu_amt='450'), dict(evlu_amt='550')])
    totals.update(scts_evlu_amt='1000', tot_evlu_amt='100994', nass_amt='100994')
    assets.update(tot_asst_amt='101000')
    assert inspect_equity(None,'005850')['settledDifference']
    for record, keys in ((totals, ('bfdy_buy_amt','bfdy_sll_amt','bfdy_tlex_amt','thdt_buy_amt','thdt_sll_amt',
                                   'thdt_tlex_amt','nxdy_excc_amt','prvs_rcdl_excc_amt','nass_amt','tot_evlu_amt',
                                   'scts_evlu_amt','dnca_tot_amt')),
                         (assets, ('tot_asst_amt','tot_dncl_amt')), (positions[0], ('evlu_amt',))):
        for key in keys:
            value=record.pop(key)
            with pytest.raises(KeyError):
                inspect_equity(None,'005850')
            for invalid in ('', None, '-1', '1.0', True):
                record[key]=invalid
                with pytest.raises(ValueError):
                    inspect_equity(None,'005850')
            record[key]=str(int(value)+1)
            assert inspect_equity(None,'005850')['settlementProof'] is None
            record[key]=value
    totals['thdt_tlex_amt']='0'
    assert not inspect_equity(None,'005850')['settledDifference']
    totals['thdt_tlex_amt']=''
    with pytest.raises(ValueError): inspect_equity(None,'005850')


def test_overseas_holding_is_outside_the_domestic_settlement(monkeypatch):
    """KIS adds overseas stock to the asset total. It is neither cash nor a domestic position."""
    from tools.swing_equity import inspect_equity, settlement_matches
    monkeypatch.setattr(h, 'inquiry_ids', lambda: {'CANO':'PRIVATE'})
    totals=dict(tot_evlu_amt='100000', nass_amt='100000', scts_evlu_amt='0', dnca_tot_amt='100000',
                nxdy_excc_amt='100000', prvs_rcdl_excc_amt='100000', tot_loan_amt='0',
                **{p+k:'0' for p in ('bfdy','thdt') for k in ('_buy_amt','_sll_amt','_tlex_amt')})
    assets=dict(tot_asst_amt='100990', tot_dncl_amt='100000', crdt_fncg_amt='0', thdt_rcvb_amt='0',
                cma_auto_loan_amt='0', ovrs_stck_evlu_amt1='990.000000')
    def query(client,path,tr,params):
        return {'TTTC8434R':{'output1':[],'output2':[totals]},'CTRP6548R':{'output2':assets},
                'FHKST01010100':{'output':dict(stck_shrn_iscd='005850',temp_stop_yn='N',stck_prpr='50000')},
                'TTTC8908R':{'output':dict(ord_psbl_cash='90000',nrcvb_buy_amt='89000',nrcvb_buy_qty='1')}}[tr]
    monkeypatch.setattr(h,'kis',query)
    money = inspect_equity(None,'005850')
    assert settlement_matches(money) and money['total'] == money['equity'] == 100000
    assert not money['settledDifference']
    # Totals are whole won while the overseas valuation can carry decimals.
    for value in ('989.400000', '990.600000'):
        assets['ovrs_stck_evlu_amt1'] = value
        assert settlement_matches(inspect_equity(None,'005850'))
    # An unexplained or partly explained difference still blocks spending.
    for value in ('0.000000', '988.900000', '991.100000', '1980.000000'):
        assets['ovrs_stck_evlu_amt1'] = value
        assert inspect_equity(None,'005850')['settlementProof'] is None
    del assets['ovrs_stck_evlu_amt1']
    assert inspect_equity(None,'005850')['settlementProof'] is None
    for invalid in ('', None, '-990', 'nan', '1e3', '990.', True):
        assets['ovrs_stck_evlu_amt1'] = invalid
        with pytest.raises(ValueError):
            inspect_equity(None,'005850')
    # No overseas holding must keep the previous result.
    assets.update(ovrs_stck_evlu_amt1='0.000000', tot_asst_amt='100000')
    assert settlement_matches(inspect_equity(None,'005850'))


class TwoInquiries:
    """A made-up account whose prices can move between the balance and the total."""

    def __init__(self, monkeypatch, *held, cash=1_000_000, overseas='0'):
        self.held, self.cash, self.overseas, self.gap = held, cash, overseas, 0
        self.rows = [dict(hldg_qty=str(q), prpr=str(p), evlu_amt=str(q*p)) for q, p in held]
        self.stock = sum(q*p for q, p in held)
        both = str(cash+self.stock)
        self.totals = dict(tot_evlu_amt=both, nass_amt=both, scts_evlu_amt=str(self.stock), tot_loan_amt='0',
                           **dict.fromkeys(('dnca_tot_amt', 'nxdy_excc_amt', 'prvs_rcdl_excc_amt'), str(cash)),
                           **{p+k: '0' for p in ('bfdy', 'thdt') for k in ('_buy_amt', '_sll_amt', '_tlex_amt')})
        monkeypatch.setattr(h, 'inquiry_ids', lambda: {'CANO': 'PRIVATE'})
        monkeypatch.setattr(h, 'kis', self.answer)

    def answer(self, client, path, tr, params):
        if tr == 'TTTC8434R':
            return dict(output1=self.rows, output2=[self.totals])
        if tr == 'CTRP6548R':
            return dict(output2=dict(tot_asst_amt=str(self.cash+self.stock+self.gap), tot_dncl_amt=str(self.cash),
                                     crdt_fncg_amt='0', thdt_rcvb_amt='0', cma_auto_loan_amt='0',
                                     ovrs_stck_evlu_amt1=self.overseas))
        if tr == 'FHKST01010100':
            return dict(output=dict(stck_shrn_iscd=params['FID_INPUT_ISCD'], temp_stop_yn='N', stck_prpr='50000'))
        return dict(output=dict(ord_psbl_cash='1000000', nrcvb_buy_amt='1000000', nrcvb_buy_qty='20'))

    def look(self, gap=0):
        from tools.swing_equity import inspect_equity
        self.gap = gap
        return inspect_equity(None, '005850')

    def explained(self, gap):
        from tools.swing_equity import settlement_matches
        money = self.look(gap)
        if settlement_matches(money):
            assert money == self.look(0 if self.overseas == '0' else round(float(self.overseas)))
            assert money['total'] == self.cash+self.stock
            return True
        assert money['settlementProof'] is None and money['total'] == self.cash+self.stock+gap
        return False


@pytest.mark.parametrize('held,overseas,gap', [
    ([(3, 60000)], '0', 300), ([(3, 60000)], '0', -300), ([(3, 60000)], '0', 1500),
    ([(3, 60000), (7, 180000)], '0', 3*200-7*100), ([(3, 60000), (7, 180000), (2, 9000)], '0', 3*100-7*300+2*10),
    # The tick changes at 200,000 and 2,000 won: 199,900 -> 200,500 -> 201,000 and 2,005 -> 1,999.
    ([(3, 199900)], '0', 3*600), ([(3, 199900)], '0', 3*1100), ([(4, 2005)], '0', -4*6), ([(3, 200000)], '0', -3*100),
    ([(3, 60000)], '990.400000', 990+300), ([(3, 60000)], '990.400000', 991-300), ([(3, 60000)], '990.000000', 990-300),
])
def test_a_price_that_moved_between_the_inquiries_is_explained(monkeypatch, held, overseas, gap):
    account = TwoInquiries(monkeypatch, *held, overseas=overseas)
    before = set(account.look())
    assert account.explained(gap) and set(account.look(gap)) == before


@pytest.mark.parametrize('held,overseas,gap', [
    ([(3, 60000)], '0', 1), ([(3, 60000)], '0', 301), ([(3, 60000)], '0', 100),     # not to the won, not a whole tick
    ([(3, 60000)], '0', 3*700), ([(3, 60000)], '0', -3*700),                        # further than 1%
    ([(3, 199900)], '0', 3*200),                                                    # 200,100 is no price
    ([], '0', 100), ([(0, 60000)], '0', 100),                                       # nothing held
    ([(1, 60000)]*4, '0', 100),                                                     # too many
    ([(3, 60050)], '0', 150), ([(3, 60050)], '0', 300),                             # not on its tick
    ([(1, 20_000_000)], '0', 1000),
    ([(3, 60000)], '990.000000', 991+300), ([(3, 60000)], '990.400000', 992+300), ([(3, 60000)], '990.400000', 989),
])
def test_any_other_gap_still_blocks(monkeypatch, held, overseas, gap):
    assert not TwoInquiries(monkeypatch, *held, overseas=overseas).explained(gap)


def test_a_tick_never_covers_another_difference(monkeypatch):
    account = TwoInquiries(monkeypatch, (3, 60000), (2, 9000))
    assert account.explained(300)
    for key in ('nxdy_excc_amt', 'prvs_rcdl_excc_amt', 'nass_amt', 'tot_evlu_amt', 'scts_evlu_amt', 'dnca_tot_amt',
                'thdt_buy_amt', 'bfdy_sll_amt'):
        value = account.totals[key]
        account.totals[key] = str(int(value)+1)
        assert account.look(300)['settlementProof'] is None
        account.totals[key] = value
    for key, values in dict(evlu_amt=('179999',), prpr=('60100', '', None), hldg_qty=('2', '', None)).items():
        value = account.rows[0].pop(key)
        for wrong in values:
            account.rows[0][key] = wrong
            assert not account.explained(300)
        del account.rows[0][key]
        if key != 'evlu_amt':       # that one has always been needed
            assert not account.explained(300)
        account.rows[0][key] = value
    assert account.explained(300)
    account.totals['tot_loan_amt'] = '1'
    assert account.look(300)['loans'] == 1      # the caller refuses it, as before


def test_random_accounts_with_moved_prices(monkeypatch):
    from itertools import product
    import random

    def walk(price):
        """Step by step along the ticks, up and down, as far as 1% goes."""
        found, up, down = [price], price+h.tick(price), price-h.tick(price-1)
        while (up-price)*100 <= price:
            found.append(up)
            up += h.tick(up)
        while (price-down)*100 <= price:
            found.append(down)
            down -= h.tick(down-1)
        return found

    rnd, wrong = random.Random(7), 0
    for _ in range(2000):
        edge = rnd.choice((2000, 5000, 20000, 50000, 200000, 500000))
        held = []
        for _ in range(rnd.choice((1, 1, 2, 2, 2, 3))):
            price = rnd.choice((rnd.randrange(1000, 700000), edge+rnd.randrange(-edge//100, edge//100)))
            held.append((rnd.randint(1, 60), price-price % h.tick(price)))
        overseas = rnd.choice(('0', f'{rnd.randrange(1, 900000)/100:.6f}'))
        extra = float(overseas)
        account = TwoInquiries(monkeypatch, *held, overseas=overseas)
        moves = [[q*(new-p) for new in walk(p)] for q, p in held]
        gap = sum(map(rnd.choice, moves))+int(extra)+(extra % 1 > 0 and rnd.randint(0, 1))
        assert account.explained(gap)
        found = any(abs(gap+1-extra-total) < 1-1e-6 or total == gap+1 for total in map(sum, product(*moves)))
        assert account.explained(gap+1) == found
        wrong += not found
    assert wrong > 500


def test_connector_health_requires_serve_and_local_mcp_only(monkeypatch, tmp_path):
    from types import SimpleNamespace
    monkeypatch.setattr(h, "HOME", tmp_path)
    calls = []

    def active(cmd, **kwargs):
        units = cmd[3:]
        calls.append(units)
        return SimpleNamespace(stdout="active\n" * len(units))

    monkeypatch.setattr(h.subprocess, "run", active)
    assert h.services()["state"] == "ok"
    assert "prism-quick-access" not in calls[-1]
    (tmp_path/"quick.json").write_text("{}")
    assert h.services()["state"] == "ok"
    assert "prism-private-release-proxy" in calls[-1]
    assert "prism-quick-access" not in calls[-1]
    assert "prism-tailscale-web" in calls[-1]
    assert "prism-status-mcp" in calls[-1]
    assert "prism-private-cloudflared" not in calls[-1]


def test_scheduled_evidence_must_match_all_three_files(tmp_path):
    from tools import swing_observation as o
    from tools import selected_paper as p
    code='005850'
    folder=tmp_path/code/'forward'
    day='2026-12-21'
    at=sample(time='08:56')
    choice=dict(ticker=code,mode='PAPER_ONLY',decisionEligible=False,revision=1,policy='r4',
                updated=day+'T08:00:00+09:00')
    p.save(folder/'selection.json',choice)
    record=dict(choice,updated=day+'T08:52:00+09:00',automatic=True,date=day,
                asOf=day+'T07:30:12+09:00',status='PREOPEN')
    book=dict(record,mark=30,equity=50,cash=20,shares=1)
    p.save(folder/'scheduled.json',record)
    p.save(folder/'r4-status.json',record)
    p.save(folder/'r4.json',book)
    def state():
        return o.ledger(tmp_path,code,day,at,'08:52',set())['state']
    assert state()=='PREOPEN'
    for diff in [dict(automatic=False),dict(revision=2),dict(date='2026-12-18'),dict(equity=51),
                 dict(updated=day+'T08:55:00+09:00'),dict(status='MARKED')]:
        p.save(folder/'r4.json',dict(book,**diff))
        assert state()=='UNVERIFIED'
    p.save(folder/'scheduled.json',dict(choice,automatic=True,updated=record['updated'],status='MISSING',reason='NO_PLAN'))
    assert state()=='NO_PLAN'
    p.save(folder/'selection.json',dict(choice,revision=2))
    assert state()=='UNKNOWN'


def test_order_receipts_are_not_fills(tmp_path):
    from tools import swing_observation as o
    log=tmp_path/'events.jsonl'
    def check(events,hm):
        log.write_text('\n'.join(json.dumps(dict(state=k,side=side,at='2026-12-22T09:00:05+09:00',order='private'))
                                 for k,side in events))
        record={}
        o.events(record,log,sample(o.ORDER_DAY,hm))
        assert 'private' not in json.dumps(record)
        return record['state']
    partial=[('claimed',None),('submit_accepted','02')]
    assert check(partial,'09:01')=='RUNNING'
    assert check(partial,'09:05')=='REVIEW'
    end=[('ROUND_TRIP_CONFIRMED',None)]
    assert check(partial+end,'09:05')=='REVIEW'
    assert check(partial+[('confirmed','02'),('confirmed','01')]+end,'09:05')=='ROUND_TRIP_CONFIRMED'
    assert o.schedule(sample('2026-12-23'),tmp_path)['state']=='EXPIRED'


def test_checkpoints_preserve_hold_and_late_completion(tmp_path,monkeypatch):
    from tools import swing_observation as o
    monkeypatch.setattr(o,'running',set)
    monkeypatch.setattr(o,'plan',lambda *a:dict(state='OK'))
    monkeypatch.setattr(o,'oci',lambda *a:dict(final='HOLD'))
    monkeypatch.setattr(o,'ledger',lambda *a:dict(state='RUNNING'))
    def observe(time,old,session):
        return o.observe(tmp_path,tmp_path,sample(time=time),'2026-12-18',session,'2026-12-22',{},old)
    regular=dict(open='09:00',close='15:30')
    d=observe('08:55',{},regular)
    assert d['checkpoints']['preopen']['state']=='RUNNING'
    monkeypatch.setattr(o,'ledger',lambda *a:dict(policy='r4',revision=1,state='PREOPEN'))
    next_obs=observe('08:56',dict(date='2026-12-21',observation=d),regular)
    assert next_obs['checkpoints']['preopen']['recoveredAt'].endswith('08:56:00+09:00')
    assert next_obs['checkpoints']['final']['state']=='HOLD'
    assert observe('08:57',{},None)['phase']=='CLOSED'
    late=dict(open='10:00',close='15:30')
    assert observe('09:15',{},late)['phase']=='PREOPEN'
    assert observe('10:15',{},late)['phase']=='INTRADAY'


def test_order_task_requires_one_specific_trigger():
    from tools.swing_observation import task_enabled
    raw=b"""<Task><Settings/><Triggers><TimeTrigger><StartBoundary>2026-12-22T08:58:45+09:00</StartBoundary>
    </TimeTrigger></Triggers><Actions><Exec><Command>wsl.exe</Command>
    <Arguments>-- systemctl --user start prism-penny-check.service</Arguments></Exec></Actions></Task>"""
    assert task_enabled(raw)
    for invalid in [raw.replace(b'22T',b'23T'),raw.replace(b'<Settings/>',b'<Settings><Enabled>false</Enabled></Settings>'),
                    raw.replace(b'</TimeTrigger>',b'<Repetition/></TimeTrigger>'),raw.replace(b'check.service',b'other.service')]:
        assert not task_enabled(invalid)


def test_nxt_preopen_book(monkeypatch):
    q = dict(stck_shrn_iscd=h.NXT, temp_stop_yn='N', mang_issu_cls_code='N', mrkt_warn_cls_code='00',
             stck_prpr='2810', stck_llam='2000', stck_mxpr='3710', aspr_unit='5')
    top = dict(askp1='2815', bidp1='2805', askp_rsqn1='10', bidp_rsqn1='20', aspr_acpt_hour='082959')
    identity = dict(stck_shrn_iscd=h.NXT)

    def call(client, endpoint, tr, params):
        assert params == dict(FID_COND_MRKT_DIV_CODE='NX', FID_INPUT_ISCD='424870')
        if endpoint == 'quotations/inquire-price':
            return dict(output=q)
        assert endpoint == 'quotations/inquire-asking-price-exp-ccn'
        return dict(output1=top, output2=identity)

    monkeypatch.setattr(h, 'kis', call)
    def read():
        return h.nxt_quote(None, sample())
    assert read() == h.result(reason='nxtQuote', price=2810, bid=2805, ask=2815)
    for obj, key, val, reason in [(top,'aspr_acpt_hour','082659','staleBook'),
                                  (top,'aspr_acpt_hour','083006','staleBook'),
                                  (identity,'stck_shrn_iscd','005930','identity'),
                                  (q,'temp_stop_yn','Y','restricted'), (top,'askp1','2805','emptyBook'),
                                  (top,'bidp_rsqn1','0','emptyBook'), (top,'bidp1','2804','price')]:
        with monkeypatch.context() as m:
            m.setitem(obj,key,val)
            assert read()['reason'] == reason
    del top['bidp1']
    assert h.measure(read, sample(), {})['state'] == 'error'


def test_nxt_does_not_enable_account_orders_or_replace_scheduled_result(monkeypatch):
    from types import SimpleNamespace
    monkeypatch.setattr(h,'minute_client',lambda: SimpleNamespace(ensure_token=lambda: 'test'))
    monkeypatch.setattr(h,'quote',lambda *a: h.result())
    monkeypatch.setattr(h,'account',lambda *a, **kw: h.result())
    calls = []
    def unavailable(*args):
        calls.append(True)
        raise TimeoutError
    monkeypatch.setattr(h,'nxt_quote',unavailable)
    rows = {key:h.result() for key in h.EARLY}
    h.probe(rows,sample(),'2026-12-18',{'open':'09:00'},scheduled=True)
    assert rows['nxt']['reason']=='timeout' and h.early(rows)['state']=='warn'
    assert all(rows[code]['state']=='ok' for code in h.QUOTES)
    h.probe(rows,sample(time='10:30'),'2026-12-18',{'open':'09:00'},manual=True)
    assert calls==[True] and rows['nxt']['reason']=='timeout'


def test_first_nxt_probe_is_once_and_balance_only(monkeypatch, tmp_path):
    from types import SimpleNamespace
    from tools import swing_observation as obs
    day = '2026-12-23'
    calls = []
    monkeypatch.setattr(h, 'HOME', tmp_path)
    monkeypatch.setattr(h.watch, 'HOME', tmp_path)
    monkeypatch.setattr(h, 'PAPER', tmp_path)
    monkeypatch.setattr(h.watch, 'REPLAY', tmp_path)
    monkeypatch.setattr(h, 'calendar_info', lambda at: ('2026-12-22', {'open':'09:00'}, None))
    monkeypatch.setattr(obs, 'schedule', lambda *a: {})
    monkeypatch.setattr(obs, 'running', lambda: set())
    for name in ['storage','services','market','dashboard','archive','schedule','quality','mcp_status']:
        monkeypatch.setattr(h, name, lambda *a: h.result())
    monkeypatch.setattr(h, 'minute_client', lambda:SimpleNamespace(ensure_token=lambda:calls.append('auth')))
    monkeypatch.setattr(h, 'inquiry_ids', lambda:{'CANO':'fixture'})
    monkeypatch.setattr(h, 'quote', lambda *a:pytest.fail('unexpected KRX inquiry'))
    def read(client, api, tr, params):
        calls.append(tr)
        if tr == 'TTTC8434R':
            return {'output2':[{'tot_evlu_amt':'7654321'}]}
        assert params == dict(FID_COND_MRKT_DIV_CODE='NX',FID_INPUT_ISCD='424870')
        return {'output':dict(stck_shrn_iscd='424870',temp_stop_yn='N',mang_issu_cls_code='N',
                            mrkt_warn_cls_code='00',stck_prpr='2810',stck_llam='2000',stck_mxpr='3710',aspr_unit='5'),
                'output1':dict(askp1='2815', bidp1='2805', askp_rsqn1='10', bidp_rsqn1='20', aspr_acpt_hour='080510'),
                'output2':dict(stck_shrn_iscd='424870')}
    monkeypatch.setattr(h,'kis',read)
    class Clock(datetime):
        @classmethod
        def now(cls,tz):
            return sample(day,'08:05').replace(second=21)
    monkeypatch.setattr(h,'datetime',Clock)
    monkeypatch.setenv('PRISM_SWING_PENNY_DATES',day)
    before=h.collect(sample(day,'08:00'),{})
    assert not calls and before['observation']['nextCheck'][11:16]=='08:06'
    first=h.collect(sample(day,'08:05'),before)
    again=h.collect(sample(day,'08:05'),first)
    later=h.collect(sample(day,'08:10'),again)
    assert calls==['auth','FHKST01010100','FHKST01010200','TTTC8434R']
    for key in ('firstAuth','firstNxt','firstBalance'):
        assert first['rows'][key]['state']=='ok'
        assert later['rows'][key]==first['rows'][key]
    assert '7654321' not in json.dumps(first)
    assert not first['probed'] and first['rows']['account']['state']=='wait'
    def regular(rows,at,*args):
        for k in ('auth','nxt','account'):
            rows[k]=h.measure(lambda:h.result('error','timeout'),at,{})
    monkeypatch.setattr(h,'probe',regular)
    regular_result=h.collect(sample(day,'08:30'),later)
    assert regular_result['rows']['nxt']['state']=='error'
    assert regular_result['rows']['firstNxt']==first['rows']['firstNxt']
    assert h.collect(sample(day,'08:10'),{})['rows']['firstBalance']['reason']=='missing'
    for session in (None,{'open':'10:00'}):
        monkeypatch.setattr(h,'calendar_info',lambda at:('2026-12-22',session,None))
        assert 'firstNxt' not in h.collect(sample(day,'08:05'),{})['rows']
    assert len(calls)==4


@pytest.mark.parametrize('failure',['auth','nxt','balance'])
def test_first_preflight_isolates_failures(monkeypatch,failure):
    from types import SimpleNamespace
    def check(kind):
        if kind==failure:
            raise TimeoutError('secret')
        return h.result()
    monkeypatch.setattr(h,'minute_client',lambda:SimpleNamespace(ensure_token=lambda:check('auth')))
    monkeypatch.setattr(h,'nxt_quote',lambda *args:check('nxt'))
    monkeypatch.setattr(h,'account',lambda *args,**kwargs:check('balance'))
    at=sample(time='08:05')
    rows={}
    h.first_preflight(rows,{},at,False)
    assert 'secret' not in json.dumps(rows)
    for key,step in zip(h.FIRST_NXT,['auth','nxt','balance']):
        assert rows[key]['state']==('error' if failure==step else 'unknown' if failure=='auth' else 'ok')
    later={}
    h.first_preflight(later,rows,sample(time='08:30'),False)
    assert rows==later
    manual={}
    h.first_preflight(manual,{},at,True)
    assert all(row['state']=='wait' for row in manual.values())


@pytest.mark.parametrize('linux,windows,state', [
    (800, 23, 'ok'), (800, 15, 'ok'), (800, 14, 'warn'), (800, 5, 'warn'), (800, 4, 'error'), (9, 700, 'warn'),
    (800, None, 'ok'), (3, None, 'error'), (800, OSError(), 'ok')])
def test_free_space_counts_the_windows_drive_that_holds_this_disk(monkeypatch, linux, windows, state):
    def usage(path):
        free = windows if path == h.WINDOWS_DRIVE else linux
        if isinstance(free, OSError):
            raise free
        return type('Usage', (), dict(free=free*2**30+1))
    monkeypatch.setattr(h.os.path, 'ismount', lambda path: path == h.WINDOWS_DRIVE and windows is not None)
    monkeypatch.setattr(h.shutil, 'disk_usage', usage)
    row = h.disk()
    assert row['state'] == state and row['values'] == dict(free=min(v for v in (linux, windows) if isinstance(v, int)))


def test_first_balance_failure_keeps_safe_diagnostics(monkeypatch):
    from types import SimpleNamespace
    monkeypatch.setattr(h,'minute_client',lambda:SimpleNamespace(ensure_token=lambda:'test'))
    monkeypatch.setattr(h,'nxt_quote',lambda *args:h.result(reason='nxtQuote'))
    def fail(client,rows,*,penny_test):
        assert not penny_test
        raise h.KISHTTPError(503,'EGW00201')
    monkeypatch.setattr(h,'account',fail)
    rows={}
    h.first_preflight(rows,{},sample(time='08:05'),False)
    assert rows['firstBalance']['brokerCode']=='EGW00201'
    assert rows['firstBalance']['httpStatus']==503
    assert rows['firstBalance']['values']=={}
    assert rows['firstNxt']['state']=='ok'


def test_empty_book_is_expected_only_before_the_open(monkeypatch):
    monkeypatch.setattr(h, 'daily_page', lambda c,s,dates,name: {dates[0]: {'stck_clpr': '991'}})
    code = '034830'
    price = dict(stck_shrn_iscd=code, temp_stop_yn='N', mang_issu_cls_code='N', mrkt_warn_cls_code='00',
                 stck_prpr='991', stck_sdpr='991', stck_llam='694', stck_mxpr='1288', aspr_unit='1')
    empty = dict(askp1='0', bidp1='0', aspr_acpt_hour='000000')
    monkeypatch.setattr(h, 'kis', lambda *a: dict(output=price, output1=empty,
                                                  output2=dict(stck_shrn_iscd=code, antc_cnpr='0')))

    def check(time, session):
        return h.quote(None, code, '2026-12-21', sample('2026-12-22', time), session)
    regular, late = {'open':'09:00'}, {'open':'10:00'}
    assert (check('08:30', regular)['state'], check('08:30', regular)['reason']) == ('wait','emptyBook')
    assert check('09:30', late)['state'] == 'wait'
    for time, session in [('09:00',regular), ('09:01',regular), ('10:00',late)]:
        assert check(time, session)['state'] == 'warn'
    price['temp_stop_yn'] = 'Y'
    assert check('08:30', regular)['reason'] == 'restricted'


def test_waiting_books_do_not_hide_other_faults(monkeypatch):
    monkeypatch.setenv('KIS_CANO', '00000000')
    monkeypatch.setenv('KIS_ACNT_PRDT_CD', '00')
    monkeypatch.setattr(h, 'kis', lambda *a: dict(output2=[dict(tot_evlu_amt='100')]))
    rows = {k: h.result('wait', 'emptyBook') for k in h.QUOTES}
    assert h.account(None, rows, penny_test=True) == h.result('wait', 'emptyBook', count=0, total=3)
    rows['012800'] = h.result('error', 'timeout')
    assert h.account(None, rows, penny_test=True)['state'] == 'warn'
    rows.update({k: h.result() for k in h.EARLY if k not in h.QUOTES})
    rows['012800'] = h.result('wait', 'emptyBook')
    assert h.early(rows) == h.result(count=len(h.EARLY)-4, total=len(h.EARLY)-4)
    rows['collect'] = h.result('error', 'missing')
    assert h.early(rows)['state'] == 'warn'


@pytest.mark.parametrize('status,time,expected', [
    ('FAILED','08:20','wait'), ('FAILED','08:30','error'), ('RUNNING','08:30','warn'), ('COLLECTED','08:30','ok'),
    ('PARTIAL','08:12','warn'), ('PARTIAL','08:30','warn')])
def test_recorded_failure_is_a_fault(monkeypatch, tmp_path, status, time, expected):
    monkeypatch.setattr(h, 'PAPER', tmp_path)
    monkeypatch.setattr(h.watch, 'HOME', tmp_path)
    monkeypatch.setattr(h.watch, 'REPLAY', tmp_path)
    folder = tmp_path/'status/2026-12-22'
    folder.mkdir(parents=True)
    (folder/'collect.json').write_text(json.dumps(dict(date='2026-12-22', status=status, missing=['GLOBAL/domestic'])))
    rows = {}
    h.automation(sample('2026-12-22', time), {'open':'09:00','close':'15:30'},
                 lambda key, fn: rows.update({key: h.measure(fn, sample(), {})}))
    assert rows['collect']['state'] == expected
    if status == 'PARTIAL':
        assert rows['collect']['reason'] == 'partial' and rows['collect']['values'] == dict(missing=['GLOBAL/domestic'])
    # Nothing recorded stays unverified, never a fault or a pass.
    assert rows['verify']['state'] == 'wait'


def test_storage_proves_single_previous_minute_gap(monkeypatch):
    entry = dict(dailyGaps=[], previousMinuteGaps=['112500'], lastDue='2026-12-18', publishedMatches=True)
    data = dict(integrity=True, foreignKeys=True, uniqueRevisions=True, calendarCovers=True,
                checksumVerified=True, backup='20261221-070000', storage='CHECK', symbols={'005850': entry})
    monkeypatch.setattr(h.watch, 'audit', lambda at: data)
    assert h.storage(sample())['values'] == {'minuteGapSymbol': '005850', 'day': '2026-12-18'}
    data['symbols']['010060'] = dict(entry, previousMinuteGaps=[], publishedMatches=False)
    assert 'minuteGapSymbol' not in h.storage(sample())['values']


def test_storage_asks_for_the_ledger_of_every_live_stock(monkeypatch):
    data = dict(integrity=True, foreignKeys=True, uniqueRevisions=True, calendarCovers=True,
                checksumVerified=True, backup='20261221-070000', storage='CHECK', symbols={})
    monkeypatch.setattr(h.watch, 'audit', lambda at: data)
    monkeypatch.setattr(h.watch, 'ledger_missing', lambda name: name == '20261221-070000')
    assert (h.storage(sample())['state'], h.storage(sample())['reason']) == ('error', 'backup')


def test_recheck_preserves_first_observation(monkeypatch):
    from types import SimpleNamespace
    at = sample(time='08:05')
    def fail():
        raise ValueError('KIS_TRANSPORT_FAILED')
    monkeypatch.setattr(h,'minute_client',lambda:SimpleNamespace(ensure_token=fail))
    rows = {}
    h.first_preflight(rows,{},at,False)
    assert rows['firstAuth']['failureKind']=='TRANSPORT'
    first = json.dumps(rows)
    monkeypatch.setattr(h,'minute_client',lambda:SimpleNamespace(ensure_token=lambda:None))
    monkeypatch.setattr(h,'nxt_quote',lambda *a:h.result(reason='nxtQuote'))
    monkeypatch.setattr(h,'account',lambda *a,**kw:h.result(reason='balance'))
    later = sample(time='08:06').replace(second=30)
    retry = h.retry_first(rows,at,lambda:later)
    assert all(retry[k]['state']=='ok' and retry[k]['at']==later.isoformat() for k in h.FIRST_NXT)
    assert json.dumps(rows)==first
    assert h.retry_first(rows,at,lambda:at)=={}
    assert h.retry_first(rows,at,lambda:sample(time='08:30'))=={}


def test_token_rejection_is_redacted():
    def deny():
        raise ValueError('KIS_TOKEN_REJECTED_secret-value')
    result=h.measure(deny,sample(),{})
    assert result['failureKind']=='REJECTED' and result['brokerCode']=='UNKNOWN'
    assert 'secret' not in json.dumps(result)


def test_first_retry_saved_separately(tmp_path,monkeypatch):
    from types import SimpleNamespace
    import sys
    first=sample(time='08:05').replace(second=15)
    later=first.replace(minute=6,second=19)
    times=iter([first,later,later])
    monkeypatch.setattr(h,'datetime',SimpleNamespace(now=lambda tz:next(times)))
    monkeypatch.setattr(h,'HOME',tmp_path)
    monkeypatch.setattr(sys,'argv',['health'])
    waits=[]
    monkeypatch.setattr(h,'sleep',waits.append)
    monkeypatch.setattr(h,'collect',lambda *args:dict(session=True,date='2026-12-21',at=first.isoformat(),
        rows={'firstAuth':dict(state='error',at=first.isoformat())}))
    monkeypatch.setattr(h,'minute_client',lambda:SimpleNamespace(ensure_token=lambda:None))
    monkeypatch.setattr(h,'nxt_quote',lambda *a:h.result(reason='nxtQuote'))
    monkeypatch.setattr(h,'account',lambda *a,**kw:h.result(reason='balance'))
    import os
    old=os.umask(0o077)
    try:
        h.main()
    finally:
        os.umask(old)
    original=h.read(tmp_path/'2026-12-21/080515.json')
    latest=h.read(tmp_path/'latest.json')
    assert waits==[61] and 'firstRetry' not in original and original['rows']==latest['rows']
    assert latest['firstRetry']['firstAuth']['at']==later.isoformat()


def test_a_wait_for_bars_is_no_failed_job_and_a_retry_does_not_hide_one(monkeypatch, tmp_path):
    from types import SimpleNamespace
    home = tmp_path/'prism-watchlist'
    policy = tmp_path/'prism-swing-policy'
    policy.mkdir()
    monkeypatch.setattr(h.watch, 'HOME', home)
    monkeypatch.setattr(h.Path, 'home', lambda: tmp_path)
    for name in ('policy-lab', 'offsite-backup'):
        timer = tmp_path/f'.config/systemd/user/prism-{name}.timer'
        timer.parent.mkdir(parents=True, exist_ok=True)
        timer.touch()
    now = dict(states={}, code=6, sub='dead')

    def run(cmd, **_):
        if cmd[2] == 'show':
            return SimpleNamespace(stdout=f"SubState={now['sub']}\nExecMainStatus={now['code']}\nExecMainStartTimestamp=@1798361280\n")
        return SimpleNamespace(stdout=''.join(
            now['states'].get(u, 'inactive' if u.endswith('.service') else 'active')+'\n' for u in cmd[3:]))
    monkeypatch.setattr(h.subprocess, 'run', run)
    start = datetime.fromtimestamp(1798361280, h.timezone.utc)

    def lab(*rows, at=start, code=6):
        (policy/'policy.sqlite3').unlink(missing_ok=True)
        with sqlite3.connect(policy/'policy.sqlite3') as db:
            db.execute('CREATE TABLE lab_runs(at,ticker,through,waiting,reason,added,revised)')
            db.executemany('INSERT INTO lab_runs VALUES(?,?,NULL,?,?,0,0)',
                           [(at.isoformat(timespec='microseconds'), str(i), *row) for i, row in enumerate(rows)])
        now.update(states={'prism-policy-lab.service': 'failed'}, code=code)
        row = h.services()
        return row['state'], row['values'].get('failedJobs', []), row['values'].get('waitingJobs')
    waits = ('2026-12-28', None)
    assert lab((None, None), waits) == ('ok', [], ['policy-lab'])
    red = ('error', ['policy-lab'], None)
    assert lab(waits, (None, 'ValueError')) == red and lab((None, None)) == red and lab() == red
    # Rows of an earlier run say nothing about this one, and neither does another exit code.
    assert lab(waits, at=start-h.timedelta(days=1)) == red and lab(waits, code=1) == red
    (policy/'policy.sqlite3').unlink()
    assert h.services()['values']['failedJobs'] == ['policy-lab']

    now.update(states={'prism-offsite-backup.service': 'activating'}, code=1, sub='auto-restart')
    assert h.services()['values']['failedJobs'] == ['offsite-backup']
    now['sub'] = 'start'
    assert h.services()['state'] == 'ok'
