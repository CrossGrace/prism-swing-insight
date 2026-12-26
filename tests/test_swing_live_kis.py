"""Offline protocol fixtures only. No credentials, HTTP, account or arm files."""
from datetime import timedelta
from io import BytesIO
import json
from types import SimpleNamespace
from unittest.mock import Mock
from urllib.parse import parse_qs, urlsplit
import pytest

from tools import swing_live_kis as k

ENDED = k.ended


@pytest.fixture
def broker(monkeypatch):
    client = SimpleNamespace(app_key='fixture', app_secret='fixture', ensure_token=lambda: 'fixture',
                             _opener=Mock(),
                             _get_json=Mock(return_value=dict(rt_cd='0', output=dict(KRX_FWDG_ORD_ORGNO='1', ODNO='2'))))
    api = SimpleNamespace(client=client, ids={'CANO': 'fixture'}, get=Mock())
    monkeypatch.setattr(k.penny, 'Broker', lambda: api)
    monkeypatch.setattr(k.h, 'inquiry_ids', lambda: api.ids)
    monkeypatch.setattr(k, 'inspect_equity', lambda *a: dict(cash=9000, nextCash=9000, settlement=8000,
                                                            stock=0, total=9000, equity=8000, net=8000,
                                                            settlementProof=dict(cash=9000, nextCash=9000,
                                                                                 settlement=8000, stock=0),
                                                            available=9000, noMargin=8500, maxQty=5,
                                                            loans=0, unpaid=0, credit=0, cmaLoan=0))
    monkeypatch.setattr(k.h, 'inquire_balance', lambda *a: dict(output1=[dict(pdno=k.h.OCI, hldg_qty='3',
        loan_amt='0', ord_psbl_qty='2')], output2=[dict(tot_loan_amt='0')]))
    monkeypatch.setattr(k, 'ended', lambda day: False)      # these answers are from trading hours
    fetch, live = client._get_json, k.KisBroker(k.h.OCI)
    client._get_json = fetch        # the bare mock again. The login renewal is tested over the real client.
    return live


def row(**data):
    return dict(dict(ord_gno_brno='1', odno='2', sll_buy_dvsn_cd='02', ord_tmd='095959',
                     pdno=k.h.OCI, ord_dt='20261223', ord_qty='4', ord_unpr='2000',
                     tot_ccld_qty='1', tot_ccld_amt='1999', rmn_qty='3', cncl_cfrm_qty='0',
                     rjct_qty='0', ord_dvsn_cd='00', excg_id_dvsn_cd='KRX', psbl_qty='3'), **data)


@pytest.mark.parametrize('change', [dict(settlementProof=None), dict(nextCash=8999), dict(net=8001)])
def test_final_cash_refresh_blocks_unreconciled_buy(broker, monkeypatch, change):
    broker.authorize = lambda: True
    before = broker.funds()
    monkeypatch.setattr(k, 'inspect_equity', lambda *a: dict(before, **change))
    with pytest.raises(ValueError):
        broker.submit('buy', 2000, 1)
    broker._api.client._get_json.assert_not_called()


def test_scope_and_confirmation(broker):
    with pytest.raises(ValueError):
        k.KisBroker('000000')
    with pytest.raises(ValueError):
        broker.submit('buy', 2000, 1)
    checks = iter((True, False))
    broker.authorize = lambda: next(checks)
    with pytest.raises(ValueError):
        broker.submit('buy', 2000, 1)
    broker.authorize = lambda: True
    broker.day -= timedelta(days=1)
    with pytest.raises(ValueError):
        broker.submit('sell', 2000, 1)
    broker._api.client._get_json.assert_not_called()


@pytest.mark.parametrize('side,qty,tr', [('buy', 3, 'TTTC0012U'), ('sell', 2, 'TTTC0011U')])
def test_limit_order(broker, side, qty, tr):
    broker.authorize = lambda: True
    assert broker.submit(side, 2000, qty) == ['1', '2']
    req, = broker._api.client._get_json.call_args.args
    data = json.loads(req.data)
    assert req.get_method() == 'POST' and req.get_header('Tr_id') == tr
    assert data['PDNO'] == k.h.OCI and data['ORD_QTY'] == str(qty) and data['ORD_UNPR'] == '2000'
    assert data['EXCG_ID_DVSN_CD'] == 'KRX' and data['ORD_DVSN'] == '00'


@pytest.mark.parametrize('side,limit,qty', [('buy', 2000, 5), ('buy', 2001, 1), ('sell', 2000, 3),
                                            ('buy', 2000, True), ('sell', 0, 1), ('bad', 2000, 1)])
def test_invalid_order_is_never_sent(broker, side, limit, qty):
    broker.authorize = lambda: True
    with pytest.raises(ValueError):
        broker.submit(side, limit, qty)
    broker._api.client._get_json.assert_not_called()


@pytest.mark.parametrize('field,value', [('unpaid', 1), ('credit', ''), ('loans', None), ('cmaLoan', 1),
                                         ('nextCash', 0), ('noMargin', 1000), ('maxQty', 0)])
def test_unsafe_funds(broker, monkeypatch, field, value):
    broker.authorize = lambda: True
    data = broker.funds()
    data[field] = value
    monkeypatch.setattr(k, 'inspect_equity', lambda *a: data)
    with pytest.raises(ValueError):
        broker.submit('buy', 2000, 1)
    broker._api.client._get_json.assert_not_called()


def test_the_word_of_the_check_comes_along(broker, monkeypatch):
    """Why an order was held back. Only fixed words leave the adapter, never another text of the error."""
    broker.authorize = lambda: True
    funds = broker.funds()

    def word(side='buy', limit=2000, qty=1, **change):
        with monkeypatch.context() as patch:
            patch.setattr(k, 'inspect_equity', lambda *a: dict(funds, **change))
            with pytest.raises(k.NotSubmitted) as stopped:
                broker.submit(side, limit, qty)
        return str(stopped.value)
    assert word(settlementProof=None) == 'settlement' and word(loans=1) == 'debt' and word(maxQty=0) == 'quantity'
    assert word(available=0) == 'insufficient_cash' and word('sell', qty=3) == 'sellable' and word(limit=2001) == 'limit_order'
    for error, shown in ((ValueError('account 12345'), 'ValueError'), (KeyError('settlement_12345'), 'KeyError'),
                         (ValueError(), 'ValueError'), (ValueError('KIS_TRANSPORT_FAILED'), 'KIS_TRANSPORT_FAILED'),
                         (ValueError(['settlement']), 'ValueError'), (k.h.BrokerRejected('APBK0001'), 'BrokerRejected')):
        with monkeypatch.context() as patch:
            patch.setattr(k, 'inspect_equity', Mock(side_effect=error))
            with pytest.raises(k.NotSubmitted) as stopped:
                broker.submit('buy', 2000, 1)
        assert str(stopped.value) == shown
    broker.day -= timedelta(days=1)
    assert word('sell') == 'day_changed'
    broker.authorize = lambda: False
    assert word() == 'not_authorized'
    broker._api.client._get_json.assert_not_called()


def test_every_word_of_the_checks_before_an_order_is_known():
    import ast
    import inspect
    from textwrap import dedent
    from tools import swing_equity
    from tools.swing_live_broker import HELD_BACK
    live = k.KisBroker
    for part in (live._validate, live.funds, live.balance, live.held, live._account, live._prepare,
                 swing_equity.inspect_equity, swing_equity.domestic_total, k.h.number):
        calls = [n for n in ast.walk(ast.parse(dedent(inspect.getsource(part))))
                 if isinstance(n, ast.Call) and getattr(n.func, 'id', None) in ('check', 'ValueError')]
        assert calls and {n.args[-1].value for n in calls} <= set(HELD_BACK)


def test_a_tick_between_the_inquiries_does_not_hold_back_a_buy(broker, monkeypatch):
    from test_swing_health import TwoInquiries
    from tools.swing_equity import inspect_equity
    monkeypatch.setattr(k, 'inspect_equity', inspect_equity)
    account = TwoInquiries(monkeypatch, (3, 60000))
    monkeypatch.setattr(k.h, 'inquire_balance', lambda client, ids: account.answer(client, None, 'TTTC8434R', None))
    broker.ids = k.h.inquiry_ids()
    broker.authorize = lambda: True
    account.gap = 300
    assert broker.submit('buy', 50000, 1) == ['1', '2']
    for gap, loan, word in ((301, '0', 'settlement'), (300, '1', 'debt')):
        account.gap, account.totals['tot_loan_amt'] = gap, loan
        with pytest.raises(k.NotSubmitted, match=f'^{word}$'):
            broker.submit('buy', 50000, 1)
    broker._api.client._get_json.assert_called_once()


def test_account_changed(broker, monkeypatch):
    broker.authorize = lambda: True
    monkeypatch.setattr(k.h, 'inquiry_ids', lambda: {'CANO': 'different'})
    with pytest.raises(ValueError):
        broker.submit('buy', 2000, 1)
    broker._api.client._get_json.assert_not_called()


def test_reconciliation_and_cancel(broker):
    broker._api.get.return_value = dict(output1=[row()])
    assert broker.orders('2026-12-23') == [dict(ref=['1', '2'], time='095959', limit=2000, qty=4,
                                                 amount=1999, filled=1, remaining=3, rejected=0, side='buy')]
    assert broker.holdings() == (3, 2)
    broker._api.get.return_value = dict(output=[row()])
    broker.authorize = lambda: False  # kill still allows withdrawal of the matched resting buy
    broker.cancel(['1', '2'], 'buy', 3)
    req, = broker._api.client._get_json.call_args.args
    data = json.loads(req.data)
    assert req.get_header('Tr_id') == 'TTTC0013U'
    assert data['RVSE_CNCL_DVSN_CD'] == '02' and data['ORD_QTY'] == '3' and data['QTY_ALL_ORD_YN'] == 'Y'
    assert k.daily_order(row(rmn_qty='0', cncl_cfrm_qty='3'))['remaining'] == 0


@pytest.mark.parametrize('change', [dict(pdno='000000'), dict(odno='3'), dict(ord_gno_brno='2'),
                                    dict(psbl_qty='2'), dict(sll_buy_dvsn_cd='01'), dict(excg_id_dvsn_cd='NXT')])
def test_cancel_race_or_wrong_order(broker, change):
    broker.authorize = lambda: True
    broker._api.get.return_value = dict(output=[row(**change)])
    with pytest.raises(ValueError):
        broker.cancel(['1', '2'], 'buy', 3)
    broker._api.client._get_json.assert_not_called()


def odd(broker):
    """How many listed orders are marked as not understood. A good order beside them is listed as always."""
    listed = broker.orders('2026-12-23')
    rows = broker._api.get.return_value['output1']
    broker._api.get.return_value = dict(output1=[*rows, row(odno='77')])
    assert broker.orders('2026-12-23')[-1] == k.daily_order(row(odno='77'))
    broker._api.get.return_value = dict(output1=rows)
    return sum('odd' in o for o in listed)


@pytest.mark.parametrize('rows', [[row(rmn_qty='')], [row(ord_dt='20261222')], [row(tot_ccld_amt='0')],
                                  [row(), row()], [row(cncl_cfrm_qty='1')], [row(ord_tmd='250000')]])
def test_unusable_reconciliation(broker, rows):
    broker._api.get.return_value = dict(output1=rows)
    assert odd(broker) == len(rows)


def test_real_filled_order_response(broker):
    # Field names and values of the first real OCI fill on 2026-12-23. Identifiers are synthetic.
    real = dict(ord_dt='20261223', ord_gno_brno='1', odno='2', ord_dvsn_name='지정가', sll_buy_dvsn_cd='02',
                sll_buy_dvsn_cd_name='현금매수', pdno=k.h.OCI, ord_qty='1', ord_unpr='184200', ord_tmd='090832',
                tot_ccld_qty='1', avg_prvs='184100', cncl_yn='', tot_ccld_amt='184100', ord_dvsn_cd='00',
                cncl_cfrm_qty='0', rmn_qty='0', rjct_qty='0', excg_dvsn_cd='02', excg_id_dvsn_cd='KRX')
    broker._api.get.return_value = dict(output1=[real])
    order, = broker.orders('2026-12-23')
    assert (order['side'], order['filled'], order['amount'], order['remaining']) == ('buy', 1, 184100, 0)
    documented = {('cnc_cfrm_qty' if key == 'cncl_cfrm_qty' else key): v for key, v in real.items()}
    assert k.daily_order(documented) == order
    with pytest.raises(KeyError):
        k.daily_order({key: v for key, v in real.items() if key != 'cncl_cfrm_qty'})


def cancel_row(qty='3', **data):
    return row(**dict(dict(odno='9', orgn_odno='2', sll_buy_dvsn_cd_name='매수취소*', ord_qty=qty, ord_unpr='0',
                           tot_ccld_qty='0', tot_ccld_amt='0', rmn_qty='0'), **data))


def test_real_cancelled_order_response(broker):
    # Field names and values of a real cancel on 2026-12-23. Identifiers and the symbol are synthetic.
    common = dict(ord_dt='20261223', ord_gno_brno='1', ord_dvsn_name='지정가', sll_buy_dvsn_cd='02', pdno=k.h.OCI,
                  ord_qty='1', tot_ccld_qty='0', tot_ccld_amt='0', cncl_yn='', ord_dvsn_cd='00', cncl_cfrm_qty='0',
                  rmn_qty='0', rjct_qty='0', excg_id_dvsn_cd='KRX')
    original = dict(common, odno='2', orgn_odno='', sll_buy_dvsn_cd_name='현금매수', ord_unpr='155500', ord_tmd='094145')
    cancel = dict(common, odno='3', orgn_odno='2', sll_buy_dvsn_cd_name='매수취소*', ord_unpr='0', ord_tmd='094152')
    broker._api.get.return_value = dict(output1=[cancel, original])
    order, = broker.orders('2026-12-23')
    assert (order['ref'], order['filled'], order['remaining']) == (['1', '2'], 0, 0)
    broker._api.get.return_value = dict(output1=[original])
    assert odd(broker) == 1


@pytest.mark.parametrize('original,request_row', [
    (dict(), cancel_row()), (dict(cncl_cfrm_qty='3'), cancel_row()), (dict(), cancel_row(cncl_cfrm_qty='3')),
    (dict(), cancel_row('4'))])        # one share filled while all four were being withdrawn
def test_partly_filled_order_with_a_cancel_row(broker, original, request_row):
    broker._api.get.return_value = dict(output1=[request_row, row(rmn_qty='0', orgn_odno='', **original)])
    order, = broker.orders('2026-12-23')
    assert (order['ref'], order['qty'], order['filled'], order['remaining']) == (['1', '2'], 4, 1, 0)


@pytest.mark.parametrize('request_row', [cancel_row(), cancel_row(rjct_qty='3')])
def test_cancel_not_yet_effective_leaves_the_order_open(broker, request_row):
    broker._api.get.return_value = dict(output1=[row(), request_row])
    assert broker.orders('2026-12-23')[0]['remaining'] == 3


@pytest.mark.parametrize('rows', [
    [row(rmn_qty='0')],                                                 # nothing explains the missing shares
    [row(rmn_qty='0'), cancel_row('2')],                                # only part of them
    [row(rmn_qty='0'), cancel_row(rjct_qty='3')],                       # the cancel was refused
    [row(rmn_qty='1'), cancel_row()],                                   # still resting, yet shares are missing
    [row(rmn_qty='0'), cancel_row(orgn_odno='7')],                      # another order's cancel
    [row(rmn_qty='0'), cancel_row(sll_buy_dvsn_cd='01')],               # the other side
    [row(rmn_qty='0'), cancel_row(tot_ccld_qty='1')],
    [row(rmn_qty='0'), cancel_row(sll_buy_dvsn_cd_name='매수정정*', ord_unpr='2000')]])   # an amendment
def test_unexplained_cancel_rows_block(broker, rows):
    broker._api.get.return_value = dict(output1=rows)
    assert odd(broker) and 'odd' in broker.orders('2026-12-23')[0]


@pytest.mark.parametrize('now,close,usable', [
    ('2026-12-23T15:31:59', '15:30', False), ('2026-12-23T15:32:00', '15:30', True),
    ('2026-12-23T16:31:59', '16:30', False), ('2026-12-24T08:50:00', '15:30', True)])
def test_a_rest_may_disappear_without_a_reason_only_after_the_close(broker, monkeypatch, now, close, usable):
    clock = Mock(wraps=k.datetime)
    clock.now.return_value = k.datetime.fromisoformat(now+'+09:00')
    monkeypatch.setattr(k, 'datetime', clock)
    monkeypatch.setattr(k, 'ended', ENDED)
    monkeypatch.setattr(k.h, 'calendar_info', lambda at: (None, dict(close=close), None))
    broker._api.get.return_value = dict(output1=[row(rmn_qty='0')])
    if usable:
        order, = broker.orders('2026-12-23')
        assert (order['filled'], order['remaining'], 'odd' in order) == (1, 0, False)
    else:
        assert odd(broker) == 1
    broker._api.get.return_value = dict(output1=[row(rmn_qty='1')])     # part of it still rests
    assert odd(broker) == 1


@pytest.mark.parametrize('answer,refused', [
    (dict(tot_ccld_qty='0', tot_ccld_amt='0', rmn_qty='0', rjct_qty='4'), 4),
    (dict(rmn_qty='0', rjct_qty='3'), 3),                               # one share was filled before
    (dict(rmn_qty='3', rjct_qty='3'), None),                            # refused and still resting
    (dict(rmn_qty='1', rjct_qty='2'), None),
    (dict(rmn_qty='0', rjct_qty='3', cncl_cfrm_qty='3'), None),         # counted twice
    (dict(rmn_qty='0', rjct_qty='2', cncl_cfrm_qty='1'), None),
    (dict(rmn_qty='0', rjct_qty='4'), None)])
def test_a_refused_order_is_reported_only_when_the_quantities_add_up(broker, answer, refused):
    # Synthetic: no refused order has been seen in a real answer yet.
    broker._api.get.return_value = dict(output1=[row(**answer)])
    if refused is None:
        assert odd(broker) == 1
    else:
        order, = broker.orders('2026-12-23')
        assert (order['rejected'], order['remaining'], order['filled']) == (refused, 0, 4-refused)


def test_post_is_never_retried(broker):
    broker.authorize = lambda: True
    send = broker._api.client._get_json
    send.side_effect = [TimeoutError(), {'rt_cd': '1'}, {'rt_cd': '0', 'output': {}},
                        {'rt_cd': '1', 'msg_cd': 'ABCD1234', 'msg1': 'private'}]
    for count, error in enumerate((TimeoutError, ValueError, KeyError, k.h.BrokerRejected), 1):
        with pytest.raises(error) as caught:
            broker.submit('buy', 2000, 1)
        assert isinstance(caught.value, k.h.BrokerRejected) == (count == 4)
        assert send.call_count == count and 'private' not in str(broker.diagnosis(caught.value))


@pytest.mark.parametrize('change,seen', [
    (dict(excg_id_dvsn_cd='NXT'), dict(limit=2000, remaining=3)),
    (dict(ord_dvsn_cd='01', ord_unpr='0'), dict(limit=0, remaining=3)),
    (dict(odno='x'), dict(ref=None, side='buy')),
    (dict(rmn_qty='?'), dict(ref=['1', '2'], remaining=None))])
def test_an_order_placed_by_hand_hides_no_other(broker, change, seen):
    broker._api.get.return_value = dict(output1=[row(**change), row(odno='3')])
    strange, ours = broker.orders('2026-12-23')
    assert strange['odd'] and {k: strange[k] for k in seen} == seen
    assert ours == k.daily_order(row(odno='3'))


def test_another_symbol_is_left_out_and_an_unreadable_one_is_kept(broker):
    broker._api.get.return_value = dict(output1=[row(pdno='000001'), row(odno='3', pdno=None)])
    order, = broker.orders('2026-12-23')
    assert order['ref'] == ['1', '3'] and order['odd']


def test_a_long_list_is_read_to_its_end(monkeypatch):
    """A thin market can make more than 100 orders and cancels in one day."""
    from swing_insight.kis_minutes import KISMinuteClient
    pages = {'': ('M', ' key1 '), ' key1 ': ('M', 'key2'), 'key2': ('D', 'key2')}
    asked = []

    class Opener:
        def open(self, req, timeout):
            query = {key: v[0] for key, v in parse_qs(urlsplit(req.full_url).query, keep_blank_values=True).items()}
            cursor = query['CTX_AREA_NK100']
            asked.append((req.get_header('Tr_cont'), cursor))
            more, following = pages[cursor]
            body = dict(rt_cd='0', output1=[row(odno=str(len(asked)))], ctx_area_fk100='', ctx_area_nk100=following)
            reply = BytesIO(json.dumps(body).encode())
            reply.headers = {'tr_cont': more}
            return reply

    monkeypatch.setattr(k.h, 'build_opener', lambda *a: Opener())
    monkeypatch.setattr(k.h, 'inquiry_ids', lambda: {'CANO': 'fixture'})
    monkeypatch.setattr(k.h, 'minute_client', lambda: KISMinuteClient(app_key='a', app_secret='b', access_token='c'))
    monkeypatch.setattr(k.penny, 'token', lambda client: None)
    monkeypatch.setattr(k, 'ended', lambda day: False)
    live = k.KisBroker(k.h.OCI)
    for read in (live.orders_once, live.orders):
        asked.clear()
        assert [o['ref'][1] for o in read('2026-12-23')] == ['1', '2', '3']
        assert asked == [(None, ''), ('N', ' key1 '), ('N', 'key2')]
    pages['key2'] = ('M', 'key2')               # no end: half a list is no list
    with pytest.raises(ValueError, match='pagination'):
        live.orders('2026-12-23')
    with pytest.raises(ValueError, match='pagination'):     # every other inquiry still refuses a second page
        live._get_once('inquire-daily-ccld', 'X', CTX_AREA_NK100='')


@pytest.mark.parametrize("ok", [False, True])
def test_final_guard_proves_no_order_dispatched(broker, ok):
    checks = iter((ok, False))
    broker.authorize = lambda: next(checks)
    with pytest.raises(k.NotSubmitted):
        broker.submit("sell", 2000, 1)
    broker._api.client._get_json.assert_not_called()


def test_watchdog_during_slow_six_stage_orders(broker, monkeypatch):
    from tools import swing_session
    elapsed, beats = [0], []

    def slow(req):
        elapsed[0] += 20
        return dict(rt_cd='0', output=dict(KRX_FWDG_ORD_ORGNO='1', ODNO=str(elapsed[0])))

    broker._api.client._get_json = slow
    monkeypatch.setattr(swing_session, 'watchdog', lambda: beats.append(elapsed[0]))
    broker.enable_watchdog()
    broker.authorize = lambda: True
    for _ in range(6):
        broker.submit('buy', 2000, 1)
    assert beats == list(range(20, 121, 20))


def test_only_a_repeatable_inquiry_gives_up_early(broker):
    waits = []
    send = broker._limited(lambda req, timeout: waits.append((req.get_method(), timeout)))
    get, post = k.Request('https://example.invalid/a'), k.Request('https://example.invalid/b', data=b'{}', method='POST')
    send(get, timeout=20)
    with pytest.raises(RuntimeError), broker.hurry():
        send(get, timeout=20)
        send(get, timeout=1)
        send(post, timeout=20)      # an order never gets the short wait
        raise RuntimeError
    send(get, timeout=20)
    assert waits == [('GET', 20), ('GET', k.FIRST_WAIT), ('GET', 1), ('POST', 20), ('GET', 20)]


def test_the_limit_reaches_the_real_client_connection(monkeypatch):
    """The production client chain: minute client -> this limit -> no-redirect opener."""
    from swing_insight.kis_minutes import KISMinuteClient
    from tools import swing_health as h, swing_penny_check as penny
    seen = []

    class Opener:
        def open(self, req, timeout):
            seen.append(timeout)
            raise TimeoutError

    monkeypatch.setattr(h, 'build_opener', lambda *a: Opener())
    monkeypatch.setattr(h, 'inquiry_ids', lambda: {'CANO': 'fixture'})
    monkeypatch.setattr(h, 'minute_client', lambda: KISMinuteClient(app_key='a', app_secret='b', access_token='c'))
    monkeypatch.setattr(penny, 'token', lambda client: None)
    live = k.KisBroker(k.h.OCI)
    for hurried in (True, False):
        with pytest.raises(ValueError, match='KIS_TRANSPORT_FAILED'):
            if hurried:
                with live.hurry():
                    live._api.client._get_json(k.Request('https://example.invalid/a'))
            else:
                live._api.client._get_json(k.Request('https://example.invalid/a'))
    assert seen == [k.FIRST_WAIT, 5]


@pytest.fixture(params=[False, True], ids=['plain', 'watchdog'])
def wire(request, monkeypatch):
    """The production client over canned answers: a body, a (status, code) or an exception. The login is called old."""
    from urllib.error import HTTPError
    from swing_insight.kis_minutes import KISMinuteClient
    from tools import swing_session
    state = SimpleNamespace(answers={}, sent=[], now=1000.0)

    class Opener:
        def open(self, req, timeout):
            kind = 'login' if req.full_url.endswith('/tokenP') else req.get_method()
            state.sent.append((kind, req.get_header('Authorization')))
            answer = state.answers[kind]
            if isinstance(answer, Exception):
                raise answer
            if isinstance(answer, tuple):
                raise HTTPError(req.full_url, answer[0], '', None, BytesIO(json.dumps(dict(msg_cd=answer[1])).encode()))
            reply = BytesIO(json.dumps(answer).encode())
            reply.headers = {}
            return reply

    monkeypatch.setattr(k.h, 'build_opener', lambda *a: Opener())
    monkeypatch.setattr(k.h, 'inquiry_ids', lambda: {'CANO': 'fixture'})
    monkeypatch.setattr(k.h, 'minute_client', lambda: KISMinuteClient(
        app_key='a', app_secret='b', access_token='old', sleeper=lambda _: None))
    monkeypatch.setattr(k.penny, 'token', lambda client: None)
    monkeypatch.setattr(k, 'monotonic', lambda: state.now, raising=False)
    monkeypatch.setattr(swing_session, 'watchdog', lambda: None)
    state.live = k.KisBroker(k.h.OCI)
    if request.param:
        state.live.enable_watchdog()

    def ask():
        state.sent.clear()
        try:
            return state.live._get_once('inquire-balance', 'X')
        except ValueError as exc:
            assert 'old' not in str(exc) and 'new' not in str(exc)
            return exc

    state.ask = ask
    return state


@pytest.mark.parametrize('answer', [(500, 'EGW00123'), (401, 'EGW00122'), dict(rt_cd='1', msg_cd='EGW00121')])
def test_an_ended_login_is_renewed_for_the_next_inquiry(wire, answer):
    wire.answers = dict(GET=answer, login=dict(access_token='new'))
    exc = wire.ask()
    assert exc.code == (answer['msg_cd'] if isinstance(answer, dict) else answer[1])
    assert wire.sent == [('GET', 'Bearer old'), ('login', None)]        # the inquiry itself is not repeated here
    wire.answers['GET'] = dict(rt_cd='0')
    assert wire.ask() == dict(rt_cd='0') and wire.sent == [('GET', 'Bearer new')]


@pytest.mark.parametrize('refusal', [(403, 'EGW00133'), TimeoutError(), dict(msg_cd='EGW00133')])
def test_a_failed_login_keeps_the_old_one_and_waits_a_minute(wire, refusal):
    wire.answers = dict(GET=(500, 'EGW00123'), login=refusal)
    for seconds, logins in ((0, 1), (60, 0), (1, 1), (60.9, 0)):
        wire.now += seconds
        assert wire.ask().code == 'EGW00123'
        assert wire.sent == [('GET', 'Bearer old')]+[('login', None)]*logins
        assert wire.live._api.client.token == 'old'


@pytest.mark.parametrize('answer', [(500, 'EGW00123'), dict(rt_cd='1', msg_cd='EGW00121')])
def test_an_order_never_logs_in_or_goes_out_twice(wire, monkeypatch, answer):
    wire.answers = dict(POST=answer, login=dict(access_token='new'))
    monkeypatch.setattr(wire.live, '_validate', lambda *_: None)
    wire.live.authorize = lambda: True
    with pytest.raises(ValueError):
        wire.live.submit('sell', 2000, 1)
    assert wire.sent == [('POST', 'Bearer old')]


@pytest.mark.parametrize('answer', [(500, 'EGW00300'), (403, None), ConnectionResetError(),
                                    dict(rt_cd='1', msg_cd='OPSQ0002')])
def test_other_failures_do_not_log_in(wire, answer):
    wire.answers = dict(GET=answer, login=dict(access_token='new'))
    assert isinstance(wire.ask(), ValueError)
    assert wire.sent == [('GET', 'Bearer old')]
