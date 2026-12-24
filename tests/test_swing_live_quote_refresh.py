"""Synthetic tests for delayed reconciliation and order quote freshness."""
from datetime import datetime, timedelta
import json
from types import SimpleNamespace
import socket

import pytest

from tools import swing_health as h, swing_live_executor as live, swing_live_kis as kis


class Clock:
    def __init__(self, stamp='2026-12-23T09:00:00+09:00'):
        self.now = datetime.fromisoformat(stamp)

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += timedelta(seconds=seconds)


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    def forbidden(*args, **kwargs):
        pytest.fail('external access')
    monkeypatch.setattr(socket.socket, 'connect', forbidden)


def tick_rig(tmp_path, stamp, delay):
    clock = Clock(stamp)
    ex = live.Executor.__new__(live.Executor)
    ex.clock, ex.day, ex.mode = clock, '2026-12-23', live.LIVE
    ex.cfg = SimpleNamespace(root=tmp_path, feed_age=15)
    ex.close, ex.opened, ex.last = 930, 540, 919
    ex.ledger = SimpleNamespace(state=SimpleNamespace(session={}, ended=False))
    ex.ok, ex.notify, ex.alert = False, False, None
    seen, calls = [], []
    price = [100]
    ex.look = lambda now: None
    ex.begin = lambda now, minute: True
    ex.quote = lambda *side: dict(price=price[0], receivedAt=clock().isoformat(), readAt=clock().isoformat())

    def reconcile(now, final=False):
        calls.append((now, final))
        if len(calls) == 1:
            clock.advance(delay)
            price[0] = 200

    ex.reconcile = reconcile
    ex.watch = lambda q: seen.append(('watch', q))
    ex.trade = lambda q, now, minute: seen.append(('trade', q, now, minute))
    ex.publish = lambda q, now: seen.append(('publish', q, now))
    return ex, clock, seen, calls


def test_tick_reads_quote_and_clock_after_reconciliation(tmp_path):
    ex, clock, seen, calls = tick_rig(tmp_path, '2026-12-23T09:59:55+09:00', 20)
    assert not ex.tick()
    assert seen[0] == ('watch', dict(price=200, receivedAt=clock().isoformat(), readAt=clock().isoformat()))
    assert seen[1] == ('trade', seen[0][1], clock(), 600)
    assert seen[2][2] == clock()


def test_crossing_close_uses_current_minute(tmp_path):
    ex, clock, seen, calls = tick_rig(tmp_path, '2026-12-23T15:29:59+09:00', 3)
    ex.tick()
    trade = next(x for x in seen if x[0] == 'trade')
    assert trade[2] == clock() and trade[3] == ex.close


def test_crossing_final_boundary_reconciles_as_final_without_trading(tmp_path):
    ex, clock, seen, calls = tick_rig(tmp_path, '2026-12-23T15:31:59+09:00', 3)
    ex.tick()
    assert [final for _, final in calls] == [False]
    assert not any(x[0] == 'trade' for x in seen)
    ex.tick()
    assert [final for _, final in calls] == [False, True]
    assert not any(x[0] == 'trade' for x in seen)


def test_crossing_day_stops_without_trading(tmp_path):
    ex, clock, seen, calls = tick_rig(tmp_path, '2026-12-23T23:59:59+09:00', 3)
    assert ex.tick()
    assert not any(x[0] in ('trade', 'watch') for x in seen)


@pytest.mark.parametrize('message,expected', [
    ('KIS_TRANSPORT_FAILED', 'KIS_TRANSPORT_FAILED'),
    ('KIS_INVALID_JSON_RESPONSE', 'KIS_INVALID_JSON_RESPONSE'),
    ('KIS_INVALID_RESPONSE_SHAPE', 'KIS_INVALID_RESPONSE_SHAPE'),
    ('pagination', 'pagination'),
    ('secret account and order 123', 'OTHER'),
    ('KIS_TRANSPORT_FAILED secret', 'OTHER'),
    (None, 'OTHER'),
])
def test_value_error_reason_is_allowlisted(message, expected):
    ex = live.Executor.__new__(live.Executor)
    ex.broker = kis.KisBroker.__new__(kis.KisBroker)
    exc = ValueError(message)
    exc.operation = 'private account 123'
    data = ex.why(exc)
    assert data['valueReason'] == expected
    assert 'private account' not in repr(data) and 'secret' not in repr(data)


def test_http_error_does_not_become_value_reason():
    ex = live.Executor.__new__(live.Executor)
    ex.broker = kis.KisBroker.__new__(kis.KisBroker)
    data = ex.why(h.KISHTTPError(500, 'EGW00300'))
    assert data['httpStatus'] == 500 and data['brokerCode'] == 'EGW00300'
    assert 'valueReason' not in data


def order_rig(tmp_path):
    clock = Clock()
    ex = live.Executor.__new__(live.Executor)
    ex.clock, ex.day, ex.mode = clock, '2026-12-23', live.PRACTICE
    ex.cfg = SimpleNamespace(root=tmp_path, feed_age=15)
    ex.session, ex.opened, ex.close, ex.last, ex.ok, ex.sellable = {}, 540, 930, 919, True, 1
    ex.watch, ex.buy_blocks = lambda q: None, lambda minute: []
    ex.ledger = SimpleNamespace(state=SimpleNamespace(
        session={'binding': 'synthetic'}, ended=False, halt=None, qty=1, open=lambda *a: []))
    q = dict(receivedAt=clock().isoformat(), readAt=clock().isoformat(), price=1000, bid1=999, ask1=1001,
             vi=False, halted=False)
    ex.quote = lambda *side: q
    ex.order_quote = q
    return ex, clock, q


@pytest.mark.parametrize('side', [live.BUY, live.SELL])
def test_order_quote_age_is_checked_again_before_submission(tmp_path, side):
    ex, clock, q = order_rig(tmp_path)
    ex.cfg.feed_age = 60
    clock.advance(15)
    assert ex.authorized(side)
    clock.advance(.001)
    assert ex.authorized(side) is (side == live.SELL)


def test_fresh_feed_does_not_refresh_an_old_decision_quote(tmp_path):
    ex, clock, q = order_rig(tmp_path)
    clock.advance(16)
    ex.quote = lambda *side: dict(q, receivedAt=clock().isoformat(), readAt=clock().isoformat())
    assert not ex.authorized(live.BUY)
    assert ex.authorized(live.SELL)
    ex.order_quote = ex.quote()
    assert ex.authorized(live.BUY)


def test_close_prevents_sell_after_slow_check(tmp_path):
    ex, clock, q = order_rig(tmp_path)
    clock.now = clock.now.replace(hour=15, minute=30)
    q['receivedAt'] = q['readAt'] = clock().isoformat()
    assert not ex.authorized(live.SELL)


def test_slow_snapshot_still_reaches_exit_logic(tmp_path):
    ex, clock, seen, calls = tick_rig(tmp_path, '2026-12-23T09:00:00+09:00', 20)
    stale = dict(price=200, receivedAt=clock().isoformat(), readAt=clock().isoformat())
    ex.quote = lambda *side: stale
    ex.tick()
    assert seen[0] == ('watch', stale)
    assert seen[1] == ('trade', stale, clock(), 540)


def test_exchange_trade_age_allowance_is_preserved(tmp_path):
    ex, clock, q = order_rig(tmp_path)
    path = tmp_path/'feed.json'
    ex.cfg = SimpleNamespace(root=tmp_path, feed=path, feed_age=15, quote_age=60, ticker=h.OCI)
    q.update(price=1000, bid1=999, ask1=1001, bidQty1=1, askQty1=1,
             tradeAt=(clock()-timedelta(seconds=59)).isoformat())
    data = dict(version=1, connected=True, at=clock().isoformat(), symbols={h.OCI:q})
    path.write_text(json.dumps(data))
    fresh = live.Executor.quote(ex)
    assert fresh is not None
    ex.quote = lambda *side: fresh
    ex.order_quote = fresh
    assert ex.authorized(live.SELL)
    clock.advance(16)
    data['at'] = clock().isoformat()
    path.write_text(json.dumps(data))
    assert live.Executor.quote(ex) is None  # The exchange trade itself is now over 60 seconds old.


def test_cancel_does_not_require_a_fresh_quote(tmp_path):
    ex, clock, q = order_rig(tmp_path)
    clock.advance(30)
    sent, events = [], []
    ex.quote = lambda *side: pytest.fail('cancel should not require a quote')
    ex.ledger.ref = lambda order: ['1', '2']
    ex.ledger.log = lambda kind, **data: events.append(kind)
    ex.broker = SimpleNamespace(cancel=lambda *args: sent.append(args))
    order = SimpleNamespace(id='synthetic', side=live.BUY, rest=1, unresolved=False,
                            cancel=None, cancel_at=None)
    ex.cancel(order, clock())
    assert sent == [(['1', '2'], live.BUY, 1)]
    assert events == ['cancel_intent', 'cancel_accepted']


@pytest.mark.parametrize('operation', [
    'inquire-psbl-order', 'inquire-account-balance', 'price', 'book',
])
def test_known_operations_remain_visible(operation):
    ex = live.Executor.__new__(live.Executor)
    ex.broker = kis.KisBroker.__new__(kis.KisBroker)
    exc = ValueError('private response')
    exc.operation = operation
    detail = ex.why(exc)
    assert detail['operation'] == operation
    assert detail['valueReason'] == 'OTHER'
    assert 'private response' not in repr(detail)


def write_feed(path, clock, *, price=1000, file_age=2, trade_age=40):
    q = dict(price=price, bid1=price-1, ask1=price+1, bidQty1=100, askQty1=100,
             vi=False, halted=False,
             receivedAt=(clock()-timedelta(seconds=trade_age)).isoformat(),
             tradeAt=(clock()-timedelta(seconds=trade_age)).isoformat())
    path.write_text(json.dumps(dict(version=1, connected=True,
                                    at=(clock()-timedelta(seconds=file_age)).isoformat(),
                                    symbols={h.OCI:q})))


@pytest.mark.parametrize('side', [live.BUY, live.SELL])
def test_recent_file_with_forty_second_trade_allows_order(tmp_path, side):
    ex, clock, _ = order_rig(tmp_path)
    del ex.quote
    ex.cfg = SimpleNamespace(root=tmp_path, feed=tmp_path/'feed.json', ticker=h.OCI,
                             feed_age=15, quote_age=60)
    write_feed(ex.cfg.feed, clock)
    q = ex.quote()
    assert q is not None
    ex.order_quote = q
    assert ex.authorized(side)
    assert q['readAt'] == clock().isoformat()


@pytest.mark.parametrize('file_age,trade_age', [(20, 40), (2, 61)])
def test_file_and_exchange_age_limits_remain_distinct(tmp_path, file_age, trade_age):
    ex, clock, _ = order_rig(tmp_path)
    del ex.quote
    ex.cfg = SimpleNamespace(root=tmp_path, feed=tmp_path/'feed.json', ticker=h.OCI,
                             feed_age=15, quote_age=60)
    write_feed(ex.cfg.feed, clock, file_age=file_age, trade_age=trade_age)
    assert ex.quote() is None
    assert not ex.authorized(live.BUY) and not ex.authorized(live.SELL)


@pytest.mark.parametrize('side', [live.BUY, live.SELL])
def test_read_to_send_delay_is_bounded_even_after_feed_refresh(tmp_path, side):
    ex, clock, _ = order_rig(tmp_path)
    del ex.quote
    ex.cfg = SimpleNamespace(root=tmp_path, feed=tmp_path/'feed.json', ticker=h.OCI,
                             feed_age=15, quote_age=60)
    write_feed(ex.cfg.feed, clock)
    ex.order_quote = ex.quote()
    clock.advance(15)
    write_feed(ex.cfg.feed, clock, price=1100)
    assert ex.authorized(side)
    clock.advance(.001)
    write_feed(ex.cfg.feed, clock, price=1200)
    assert ex.authorized(side) is (side == live.SELL)


@pytest.mark.parametrize('side', [live.BUY, live.SELL])
def test_forty_second_trade_through_practice_order_path(tmp_path, monkeypatch, side):
    clock = Clock()
    cfg = live.Config(root=tmp_path, feed=tmp_path/'feed.json')

    def calendar(now):
        day = now.date().isoformat()
        return day, dict(date=day, open='09:00', close='15:30'), None

    def decision(cfg, now, session):
        return dict(date=session['date'], priorCompleteClose=182600, sessionStartMinute=540,
                    continuousLast=919, signals=[], bars=[], ids=['PRICE'], answer=dict(
                        risk='LOW', action='ALLOW', entryFactor=1, spacingFactor=1,
                        weights=[35,25,10,10,10,10,0], targetFactors=[1,1,1],
                        rationale='example', warning='risk', evidence_ids=['PRICE'], links=[]))

    def feed(price, age):
        q = dict(price=price, bid1=price-100, ask1=price+100, bidQty1=100, askQty1=100,
                 vi=False, halted=False, receivedAt=(clock()-timedelta(seconds=age)).isoformat(),
                 tradeAt=(clock()-timedelta(seconds=age)).isoformat())
        cfg.feed.write_text(json.dumps(dict(version=1, connected=True,
                                             at=(clock()-timedelta(seconds=2)).isoformat(),
                                             symbols={cfg.ticker:q})))

    feed(182600, 40 if side == live.BUY else 0)
    ex = live.practice_executor(cfg, 7000000, clock, calendar=calendar, decide=decision)
    ex.tick()
    assert ex.s.open(live.BUY)
    if side == live.SELL:
        clock.advance(2)
        feed(158000, 0)
        ex.tick()
        assert ex.s.qty > 0
        clock.advance(2)
        feed(148000, 40)
        ex.tick()
        assert ex.s.open(live.SELL)


def test_slow_watch_keeps_the_original_decision_quote(tmp_path):
    ex, clock, seen, calls = tick_rig(tmp_path, '2026-12-23T09:00:00+09:00', 0)

    def watch(q):
        seen.append(('watch', q))
        clock.advance(16)

    ex.watch = watch
    ex.tick()
    trade = next(x for x in seen if x[0] == 'trade')
    assert trade[1] == seen[0][1] and not ex.order_quote_fresh(trade[1], clock())
