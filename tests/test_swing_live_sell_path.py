"""What must not hold back a sale that was already decided."""
from datetime import timedelta

import pytest

from tests.test_swing_live_executor import fake_live, market, restart, silence  # noqa: F401
from tools import swing_live_executor as live
from tools.swing_live_broker import NotSubmitted
from tools.swing_live_ledger import BUY, SELL, control
from tools.swing_live_policy import R4


def holding(market, monkeypatch):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    market.tick(ex, 158000)
    assert ex.s.qty == 41
    return ex


def sales(ex):
    return [o for o in ex.s.orders.values() if o.side == SELL]


def refuse(ex, side, times):
    for _ in range(times):
        name = f'{side}-{len(ex.s.orders)+1}'
        ex.ledger.log('intent', id=name, side=side, stage=1, qty=1, limit=150000, plan=0, reason=None)
        ex.ledger.log('closed', id=name, state='rejected', brokerCode='ABCD1234')


def fail(error):
    def submit(*args):
        raise error
    return submit


# Rejections

def test_three_refused_buys_stop_buys_for_the_day_and_not_the_sale(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    refuse(ex, BUY, 2)
    assert 'BUY_REJECTED' not in ex.buy_blocks(600)
    refuse(ex, BUY, 1)
    ex = restart(market, ex)
    market.tick(ex, 158000)
    assert 'BUY_REJECTED' in control(ex.folder/'status.json')['buyBlocks']
    assert not ex.s.halt and not ex.authorized(BUY) and not ex.send(BUY, 1, 157000, 1)
    market.tick(ex, 148000)
    assert [(o.reason, o.state) for o in sales(ex)] == [('STOP', 'accepted')]


def test_a_refused_buy_really_stops_after_three(market, monkeypatch):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    monkeypatch.setattr(ex.broker, 'submit', fail(live.h.BrokerRejected('ABCD1234')))
    market.tick(ex)
    for stage in (2, 3, 4):
        market.now += timedelta(seconds=11)
        market.quote()
        ex.reconcile(market.now)
        assert not ex.send(BUY, stage, 157000, 1)
    assert [o.state for o in ex.s.orders.values()] == ['rejected']*3
    assert not ex.s.halt


def test_three_refused_sales_still_halt_at_the_old_pace(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    refuse(ex, BUY, 2)
    monkeypatch.setattr(ex.broker, 'submit', fail(live.h.BrokerRejected('ABCD1234')))
    began = market.now
    while not ex.s.halt:
        market.tick(ex, 148000)
        assert (market.now-began).total_seconds() < 60
    assert ex.s.halt['reason'] == 'ORDER_REJECTED' and len(sales(ex)) == 3
    assert (market.now-began).total_seconds() >= 20


# Quiet market

def unsent_stop(market, monkeypatch):  # noqa: F811
    """The stop was decided on a fresh trade but its order did not go out."""
    ex = holding(market, monkeypatch)
    with monkeypatch.context() as patch:
        patch.setattr(ex, 'send', lambda *a, **k: False)
        market.tick(ex, 148000)
    assert ex.s.exit == 'STOP' and not sales(ex)
    return ex


def quiet_tick(market, ex, **changes):  # noqa: F811
    old = (market.now-timedelta(seconds=90)).isoformat()
    book = (market.now+timedelta(seconds=2)).isoformat()
    market.tick(ex, 148000, **{**dict(tradeAt=old, receivedAt=old, bookAt=book), **changes})


def test_a_sale_uses_the_last_trade_while_the_book_moves(market, monkeypatch):  # noqa: F811
    ex = unsent_stop(market, monkeypatch)
    quiet_tick(market, ex)
    assert [(o.reason, o.limit) for o in sales(ex)] == [('STOP', 146400)]
    assert ex.quote() is None and not ex.authorized(BUY)


@pytest.mark.parametrize('fault', [
    dict(bookAt=None), dict(bookAt='2026-12-23T09:00:00+09:00'), dict(vi=True), dict(vi=None), dict(halted=True),
    dict(halted=None), dict(receivedAt=None)])     # no trade yet on this connection: some may have been missed
def test_an_old_trade_alone_never_sells(market, monkeypatch, fault):  # noqa: F811
    ex = unsent_stop(market, monkeypatch)
    market.now += timedelta(minutes=3)
    quiet_tick(market, ex, **fault)
    assert not sales(ex)


def test_the_rule_ends_with_continuous_trading(market, monkeypatch):  # noqa: F811
    ex = unsent_stop(market, monkeypatch)
    market.now = market.now.replace(hour=15, minute=20, second=30)
    quiet_tick(market, ex)
    assert not sales(ex)


def test_an_old_trade_still_starts_no_buy_and_keeps_the_resting_ones(market, monkeypatch):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    market.tick(ex, 164200)
    before = list(ex.s.orders)
    assert ex.s.qty and ex.s.open(BUY)
    resting = [o.id for o in ex.s.open(BUY)]
    silence(market, ex, 300, price=164200)
    assert list(ex.s.orders) == before and [o.id for o in ex.s.open(BUY)] == resting


# An order that was never sent

def test_an_unsent_sale_goes_out_on_the_next_clean_check(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    with monkeypatch.context() as patch:
        patch.setattr(ex.broker, 'submit', fail(NotSubmitted('test')))
        market.tick(ex, 148000)
    with monkeypatch.context() as patch:
        patch.setattr(ex.broker, 'holdings', lambda: 1/0)
        market.tick(ex, 148000)
        assert [o.state for o in sales(ex)] == ['not_submitted']
    market.tick(ex, 148000)
    assert [o.state for o in sales(ex)] == ['not_submitted', 'accepted']
    assert len([o for o in ex.broker.orders(ex.day) if o['side'] == SELL]) == 1


def test_an_unsent_buy_still_waits_ten_seconds(market, monkeypatch):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    with monkeypatch.context() as patch:
        patch.setattr(ex.broker, 'submit', fail(NotSubmitted('test')))
        market.tick(ex)
    for _ in range(4):
        market.tick(ex)
        assert len(ex.s.orders) == 1
    market.tick(ex)
    assert ex.s.open(BUY)
