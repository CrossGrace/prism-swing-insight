"""Synthetic reconciliation checks. No broker, credentials, network or live orders."""
from datetime import datetime, timedelta
from types import SimpleNamespace
import socket
import json

import pytest

from tools import swing_health as h, swing_live_executor as live, swing_live_kis as kis


class Clock:
    def __init__(self):
        self.now = datetime.fromisoformat('2026-12-23T09:00:00+09:00')

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += timedelta(seconds=seconds)


class Book:
    def __init__(self, qty=0):
        self.state = SimpleNamespace(qty=qty, unresolved=False, open=lambda *args: [])
        self.events = []

    def log(self, kind, **data):
        self.events.append(dict(type=kind, **data))


@pytest.fixture
def rig(tmp_path, monkeypatch):
    def forbidden(*args, **kwargs):
        pytest.fail('external access')

    monkeypatch.setattr(socket.socket, 'connect', forbidden)
    clock = Clock()
    broker = kis.KisBroker.__new__(kis.KisBroker)
    broker.ticker = h.OCI
    broker.ids = {'synthetic': 'account'}
    broker._api = SimpleNamespace(client=object(), get=forbidden)
    broker._hurry = False
    monkeypatch.setattr(broker, '_account', lambda: None)
    ex = live.Executor.__new__(live.Executor)
    ex.cfg = SimpleNamespace(feed=tmp_path/'feed'/'latest.json', reconcile_every=30, mismatch_wait=15)
    ex.mode, ex.broker, ex.clock, ex.day = live.LIVE, broker, clock, '2026-12-23'
    ex.ledger, ex.notes = Book(), {}
    ex.feed_seq = ex.checked = ex.suspect = ex.ok = None
    ex.unknown_since = None
    ex.sellable, ex.close = 0, 15*60+30
    monkeypatch.setattr(live, 'control', lambda path: None)
    monkeypatch.setattr(live, 'match_orders', lambda *args: [])
    # Keep subprocess polling on wall time. Only executor retry delays advance this clock.
    monkeypatch.setattr(live, 'time', SimpleNamespace(sleep=clock.advance))
    calls, replies = [], {}

    def query(client, api, tr, params):
        calls.append(api)
        queue = replies.get(api, [])
        if queue:
            response = queue.pop(0)
            if isinstance(response, Exception):
                raise response
            return response
        if api == 'trading/inquire-balance':
            return dict(output1=[], output2=[dict(tot_loan_amt='0')])
        assert api == 'trading/inquire-daily-ccld'
        return dict(output1=[])

    monkeypatch.setattr(h, 'kis', query)
    return ex, clock, calls, replies


ORDERS = 'trading/inquire-daily-ccld'
BALANCE = 'trading/inquire-balance'


def test_only_failed_get_is_retried_once_and_records_safe_code(rig):
    ex, clock, calls, replies = rig
    replies[ORDERS] = [h.KISHTTPError(500, 'EGW00300')]
    ex.reconcile(clock())
    assert calls == [ORDERS, ORDERS, BALANCE, ORDERS]
    assert ex.ok is True
    error = next(e for e in ex.ledger.events if e['type'] == 'reconcile_read_error')
    assert error['httpStatus'] == 500 and error['brokerCode'] == 'EGW00300'
    assert error['operation'] == 'inquire-daily-ccld'
    recovered = [e for e in ex.ledger.events if e['type'] == 'reconcile_read_recovered']
    assert [e['operation'] for e in recovered] == ['inquire-daily-ccld']
    assert clock().second == 0 and clock().microsecond == 350000


@pytest.mark.parametrize('failure', [
    lambda: h.KISHTTPError(500, 'EGW00300'),
    lambda: h.BrokerRejected('sensitive broker message'),
    lambda: ValueError('KIS_TRANSPORT_FAILED'),
])
def test_second_failure_blocks_and_never_retries_other_gets(rig, failure):
    ex, clock, calls, replies = rig
    replies[BALANCE] = [failure(), failure()]
    ex.reconcile(clock())
    assert calls == [ORDERS, BALANCE, BALANCE]
    assert ex.ok is None
    event = [e for e in ex.ledger.events if e['type'] == 'reconcile'][-1]
    assert event['ok'] is None
    errors = [e for e in ex.ledger.events if e['type'] == 'reconcile_read_error']
    assert [e['attempt'] for e in errors] == [1, 2]
    assert 'sensitive' not in repr(ex.ledger.events)


def test_malformed_response_is_not_retried_or_logged_as_text(rig):
    ex, clock, calls, replies = rig
    replies[ORDERS] = [ValueError('secret response content')]
    ex.reconcile(clock())
    assert calls == [ORDERS]
    assert ex.ok is None
    assert 'secret response content' not in repr(ex.ledger.events)


def test_second_order_snapshot_is_still_required(rig):
    ex, clock, calls, replies = rig
    order = dict(pdno=h.OCI, ord_dt='20261223', excg_id_dvsn_cd='KRX',
                 ord_gno_brno='12345', odno='0000000001', sll_buy_dvsn_cd='02',
                 ord_qty='1', ord_unpr='1000', tot_ccld_qty='0', tot_ccld_amt='0',
                 rmn_qty='1', cncl_cfrm_qty='0', rjct_qty='0', ord_dvsn_cd='00', ord_tmd='090000')
    replies[ORDERS] = [dict(output1=[]), dict(output1=[order])]
    ex.reconcile(clock())
    assert calls == [ORDERS, BALANCE, ORDERS]
    assert ex.ok is None
    assert ex.ledger.events[-1]['problems'] == ['ORDERS_CHANGED']


def test_real_mismatch_waits_fifteen_seconds(rig):
    ex, clock, calls, replies = rig
    ex.ledger.state.qty = 1
    halted = []
    ex.halt = halted.append
    ex.reconcile(clock())
    assert ex.ok is False and not halted
    clock.advance(14)
    ex.reconcile(clock(), final=True)
    assert ex.ok is False and not halted
    clock.advance(1)
    ex.reconcile(clock(), final=True)
    assert halted == ['MISMATCH']


def test_unknown_since_resets_on_each_confirmed_snapshot(rig):
    ex, clock, calls, replies = rig
    replies[ORDERS] = [ValueError('invalid')]
    ex.reconcile(clock())
    first = ex.unknown_since
    assert first == clock()
    clock.advance(8)
    replies[ORDERS] = [ValueError('invalid')]
    ex.reconcile(clock())
    assert ex.unknown_since == first
    clock.advance(2)
    ex.reconcile(clock())
    assert ex.ok is True and ex.unknown_since is None
    clock.advance(2)
    replies[ORDERS] = [ValueError('invalid')]
    ex.reconcile(clock(), final=True)
    assert ex.unknown_since == clock() and ex.unknown_since != first


def test_failed_second_snapshot_retries_only_that_snapshot(rig):
    ex, clock, calls, replies = rig
    replies[ORDERS] = [dict(output1=[]), h.KISHTTPError(500, 'EGW00300')]
    ex.reconcile(clock())
    assert calls == [ORDERS, BALANCE, ORDERS, ORDERS]
    assert ex.ok is True


def test_first_inquiry_is_short_and_its_repeat_has_the_full_wait(rig, monkeypatch):
    ex, clock, calls, replies = rig
    waits = []
    inner = h.kis

    def query(client, api, tr, params):
        waits.append((api, ex.broker._hurry))
        clock.advance(2 if len(waits) == 1 else .1)
        return inner(client, api, tr, params)

    monkeypatch.setattr(h, 'kis', query)
    replies[ORDERS] = [ValueError('KIS_TRANSPORT_FAILED')]
    ex.reconcile(clock())
    assert ex.ok is True
    assert waits == [(ORDERS, True), (ORDERS, False), (BALANCE, True), (ORDERS, True)]
    assert next(e for e in ex.ledger.events if e['type'] == 'reconcile_read_error')['seconds'] == 2


def test_a_late_answer_is_recorded_without_blocking(rig, monkeypatch):
    ex, clock, calls, replies = rig
    inner, delays = h.kis, [.1, 3.2, 1.4]

    def query(*args):
        clock.advance(delays.pop(0))
        return inner(*args)

    monkeypatch.setattr(h, 'kis', query)
    ex.reconcile(clock())
    assert ex.ok is True
    assert [(e['attempt'], e['seconds']) for e in ex.ledger.events if e['type'] == 'reconcile_read_slow'] == [(1, 3.2)]


FULL = [ORDERS, BALANCE, ORDERS]


def resting(ex, **changes):
    order = SimpleNamespace(**dict(dict(side=live.BUY, state='accepted', cancel_at=None, rest=0), **changes))
    ex.ledger.state.open = lambda *side: [order]
    return order


def look(ex, clock, calls, wait=2, **options):
    calls.clear()
    clock.advance(wait)
    ex.reconcile(clock(), **options)
    return calls


def test_an_unchanged_order_list_stands_for_the_balance_for_ten_seconds(rig):
    ex, clock, calls, replies = rig
    resting(ex)
    assert look(ex, clock, calls) == FULL
    for _ in range(4):
        assert look(ex, clock, calls) == [ORDERS] and ex.ok is True and ex.checked == clock()
    assert look(ex, clock, calls) == FULL       # ten seconds after the last complete check
    assert look(ex, clock, calls) == [ORDERS]


def test_any_doubt_or_holding_needs_the_complete_check(rig, monkeypatch):
    ex, clock, calls, replies = rig
    order = resting(ex)
    row = dict(pdno=h.OCI, ord_dt='20261223', excg_id_dvsn_cd='KRX', ord_gno_brno='12345', odno='0000000001',
               sll_buy_dvsn_cd='02', ord_qty='1', ord_unpr='1000', tot_ccld_qty='0', tot_ccld_amt='0', rmn_qty='1',
               cncl_cfrm_qty='0', rjct_qty='0', ord_dvsn_cd='00', ord_tmd='090000')

    def settle():
        look(ex, clock, calls, wait=11)
        assert calls == FULL and ex.ok is True

    settle()
    replies[ORDERS] = [dict(output1=[row]), dict(output1=[row])]        # a new or filled order
    assert look(ex, clock, calls) == FULL
    settle()
    order.cancel_at = clock()
    assert look(ex, clock, calls) == FULL
    order.cancel_at = None
    settle()
    order.side = live.SELL
    assert look(ex, clock, calls) == FULL
    order.side = live.BUY
    settle()
    ex.ledger.state.unresolved = True
    assert look(ex, clock, calls) == FULL
    ex.ledger.state.unresolved = False
    settle()
    monkeypatch.setattr(live, 'control', lambda path: dict(seq=7))      # the feed asks for a check
    assert look(ex, clock, calls) == FULL
    settle()
    ex.ledger.state.open = lambda *args: []
    assert look(ex, clock, calls, final=True) == FULL
    resting(ex)
    settle()
    replies[ORDERS] = [ValueError('invalid')]
    assert look(ex, clock, calls) == [ORDERS] and ex.ok is None
    assert look(ex, clock, calls) == FULL and ex.ok is True
    ex.ledger.state.qty = 1
    replies[BALANCE] = [dict(output1=[dict(pdno=h.OCI, loan_amt='0', hldg_qty='1', ord_psbl_qty='1')],
                             output2=[dict(tot_loan_amt='0')]) for _ in range(2)]
    for _ in range(2):      # with shares the balance is read on every tick, because it decides a sale
        assert look(ex, clock, calls) == FULL and ex.ok is True


def test_holding_recovers_and_exits_without_duplicate_submission(tmp_path, monkeypatch):
    def forbidden(*args, **kwargs):
        pytest.fail('external access')

    monkeypatch.setattr(socket.socket, 'connect', forbidden)
    clock = Clock()
    # Keep subprocess polling on wall time. Only executor retry delays advance this clock.
    monkeypatch.setattr(live, 'time', SimpleNamespace(sleep=clock.advance))
    cfg = live.Config(root=tmp_path, feed=tmp_path/'feed'/'latest.json')

    def calendar(now):
        day = now.date().isoformat()
        return day, dict(date=day, open='09:00', close='15:30'), None

    def decision(cfg, now, session):
        return dict(date=session['date'], priorCompleteClose=182600, sessionStartMinute=540,
                    continuousLast=919, signals=[], bars=[], ids=['PRICE'], answer=dict(
                        risk='LOW', action='ALLOW', entryFactor=1, spacingFactor=1,
                        weights=[35,25,10,10,10,10,0], targetFactors=[1,1,1],
                        rationale='example', warning='risk', evidence_ids=['PRICE'], links=[]))

    def quote(price):
        at = clock().isoformat()
        q = dict(price=price, bid1=price-100, ask1=price+100, bidQty1=100, askQty1=100,
                 halted=False, vi=False, receivedAt=at, tradeAt=at)
        live.save(cfg.feed, dict(version=1, connected=True, at=at, symbols={cfg.ticker:q}))

    quote(182600)
    ex = live.practice_executor(cfg, 7000000, clock, calendar=calendar, decide=decision)
    ex.tick()
    clock.advance(2)
    quote(158000)
    ex.tick()
    assert ex.s.qty == 41

    # Continue through the live reconciliation and exit path using the local practice broker.
    ex.mode = live.LIVE
    monkeypatch.setattr(ex, 'live_gate', lambda *args: [])
    monkeypatch.setattr(live, 'binding', lambda *args: ex.s.session['binding'])
    submit, orders = ex.broker.submit, ex.broker.orders
    sent, failures = [], [True, True]

    def read_orders(day):
        if failures:
            failures.pop()
            exc = h.KISHTTPError(500, 'EGW00300')
            exc.operation = 'inquire-daily-ccld'
            raise exc
        return orders(day)

    def capture(side, limit, qty):
        sent.append((clock(), side, qty))
        return submit(side, limit, qty)

    monkeypatch.setattr(ex.broker, 'orders', read_orders)
    monkeypatch.setattr(ex.broker, 'submit', capture)
    clock.advance(2)
    quote(148000)
    started = clock()
    ex.tick()
    assert ex.ok is None and not sent
    status = json.loads((ex.folder/'status.json').read_text())
    assert status['lastReconcile']['since'] == ex.unknown_since.isoformat()
    assert status['lastReconcile']['since'] <= status['lastReconcile']['at']
    clock.advance(2)
    quote(148000)
    ex.tick()
    assert ex.ok is True
    status = json.loads((ex.folder/'status.json').read_text())
    assert status['lastReconcile']['since'] is None
    assert len(sent) == 1 and sent[0][1] == live.SELL and sent[0][2] == 41
    assert (sent[0][0]-started).total_seconds() <= 3
    clock.advance(2)
    quote(148000)
    ex.tick()
    assert not ex.s.qty and len(sent) == 1


def test_one_hour_synthetic_inquiry_failure_comparison(rig):
    ex, clock, calls, replies = rig
    started = clock()
    baseline_failures = recovered_failures = 0
    for tick in range(1800):
        clock.now = started + timedelta(seconds=2*tick)
        failures = 2 if tick % 300 == 1 else 1 if tick % 30 == 0 else 0
        baseline_failures += bool(failures)
        replies[ORDERS] = [h.KISHTTPError(500, 'EGW00300') for _ in range(failures)]
        calls.clear()
        ex.reconcile(clock(), final=True)
        recovered_failures += ex.ok is not True
        assert len(calls) <= 4
        assert set(calls) <= {ORDERS, BALANCE}
    assert baseline_failures == 66 and recovered_failures == 6


def test_order_post_is_never_replayed(monkeypatch):
    broker = kis.KisBroker.__new__(kis.KisBroker)
    calls = []

    def post(request):
        calls.append(request)
        raise h.KISHTTPError(500, 'EGW00300')

    broker._api = SimpleNamespace(client=SimpleNamespace(_get_json=post))
    monkeypatch.setattr(broker, '_prepare', lambda *args: object())
    with pytest.raises(h.KISHTTPError):
        broker._post('order-cash', 'synthetic')
    assert len(calls) == 1


def test_repeated_identical_failures_are_each_recorded(rig):
    ex, clock, calls, replies = rig
    for _ in range(2):
        replies[ORDERS] = [h.KISHTTPError(500, 'EGW00300') for _ in range(2)]
        ex.reconcile(clock(), final=True)
    errors = [e for e in ex.ledger.events if e['type'] == 'reconcile_read_error']
    assert [e['attempt'] for e in errors] == [1, 2, 1, 2]
    assert all(e['httpStatus'] == 500 and e['brokerCode'] == 'EGW00300' for e in errors)


def test_no_unknown_start_before_any_reconciliation(rig):
    ex, clock, calls, replies = rig
    ex.mark_reconcile(None)
    assert ex.unknown_since is None
