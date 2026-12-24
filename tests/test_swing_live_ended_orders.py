"""Orders the broker ended by itself: day orders that expired at the close and orders the exchange refused later."""
from datetime import timedelta

import pytest

from tests.test_swing_live_auction_sell import holding, late, sales
from tests.test_swing_live_executor import market, restart  # noqa: F401
from tests.test_swing_live_lost_answer import RESTING, acknowledge, closings, extra, lose, terminal, tomorrow, wait
from tools import swing_live_executor as live
from tools.swing_live_ledger import BUY, SELL, control


# Expired at the close

def raw(ex, monkeypatch):
    """A broker that goes on listing the rest of an expired order, and holds its shares back until the evening."""
    ex.broker.close = None
    monkeypatch.setattr(ex.broker, 'orders', lambda day: [o for o in ex.broker._sync()['orders'] if o['day'] == day])


def at(market, ex, clock):  # noqa: F811
    late(market, clock)
    ex.tick()       # no trade since the auction began


def resting_sale(market, monkeypatch, filled=0):  # noqa: F811
    ex = holding(market, monkeypatch, exit=None)
    raw(ex, monkeypatch)
    late(market, '15:19:50')
    market.tick(ex, 148000, bidQty1=filled or 1)
    if filled:
        ex.broker.orders(ex.day)
    market.tick(ex, RESTING)
    sale, = sales(ex)
    assert sale.live and sale.filled == filled and ex.ok
    return ex


@pytest.mark.parametrize('filled', [0, 20])
@pytest.mark.parametrize('reserved', [True, False])
def test_a_rest_listed_after_the_close_has_expired(market, monkeypatch, filled, reserved):  # noqa: F811
    ex = resting_sale(market, monkeypatch, filled)
    for clock in ('15:29:59', '15:30:01', '15:31:59'):
        at(market, ex, clock)
        assert ex.s.open(SELL) and not ex.s.ended
    if not reserved:
        monkeypatch.setattr(ex.broker, '_sellable', lambda book: book['qty'])
    at(market, ex, '15:32:00')
    assert closings(ex.ledger)[-1] == ('cancelled', 'EXPIRED')
    assert ex.ledger.events[-1]['type'] == 'session_end' and ex.ledger.events[-1]['unsold'] == 41-filled
    wait(market, ex, 60, RESTING)
    status = control(ex.folder/'status.json')
    assert not ex.s.halt and status['unsold'] is True and status['openOrders'] == [] and status['position']['qty'] == 41-filled

    nxt = tomorrow(market, ex)
    wait(market, nxt, 10)
    late(market, '09:00:00')
    wait(market, nxt, 10)
    assert not nxt.s.qty and not nxt.s.halt and len(nxt.broker.orders(nxt.day)) == 1


@pytest.mark.parametrize('sellable', [1, 40])
def test_any_other_sellable_quantity_after_the_close_is_a_mismatch(market, monkeypatch, sellable):  # noqa: F811
    ex = resting_sale(market, monkeypatch)
    monkeypatch.setattr(ex.broker, '_sellable', lambda book: sellable)
    at(market, ex, '15:32:00')
    assert not ex.s.halt and not ex.s.ended
    wait(market, ex, 16, RESTING)
    assert ex.s.halt['reason'] == 'MISMATCH'


def test_a_strange_rest_on_the_same_day_is_still_foreign(market, monkeypatch):  # noqa: F811
    ex = resting_sale(market, monkeypatch)
    extra(ex, monkeypatch)
    at(market, ex, '15:32:00')
    wait(market, ex, 16, RESTING)
    assert ex.s.halt['reason'] == 'MISMATCH'


@pytest.mark.parametrize('answer', [TimeoutError, None])
def test_a_cancel_without_effect_does_not_outlive_the_close(market, monkeypatch, answer):  # noqa: F811
    ex = resting_sale(market, monkeypatch)

    def cancel(*args):
        if answer:
            raise answer
    monkeypatch.setattr(ex.broker, 'cancel', cancel)
    ex.cancel(sales(ex)[0], market.now)
    at(market, ex, '15:21:00')
    assert len(sales(ex)) == 1      # it may still rest, so the auction sale is not sent
    at(market, ex, '15:32:00')
    assert ex.s.ended and not ex.s.halt and closings(ex.ledger)[-1] == ('cancelled', 'EXPIRED')


@pytest.mark.parametrize('stranger', [False, True])
def test_the_next_morning_ends_an_order_that_nobody_checked_after_the_close(market, monkeypatch, stranger):  # noqa: F811
    ex = resting_sale(market, monkeypatch, 20)
    if stranger:
        extra(ex, monkeypatch, limit=200000)
        listed = ex.broker.orders
        monkeypatch.setattr(ex.broker, 'orders', lambda day: listed(day) if day == ex.day else
                            [o for o in ex.broker._sync()['orders'] if o['day'] == day])
    nxt = tomorrow(market, ex, 9, 0)
    wait(market, nxt, 10)
    assert closings(live.Ledger(ex.folder, ex.ledger.book, market.clock))[-1] == ('cancelled', 'EXPIRED')
    assert not nxt.s.qty and not nxt.s.halt and [o.qty for o in sales(nxt)] == [21]


def test_a_halted_day_with_an_expired_order_can_be_released(market, monkeypatch):  # noqa: F811
    ex = resting_sale(market, monkeypatch)
    ex.halt('MISMATCH')
    nxt = tomorrow(market, ex)
    terminal(monkeypatch)
    with pytest.raises(ValueError):
        monkeypatch.setattr(nxt.broker, '_sellable', lambda book: 0)
        acknowledge(market, nxt)
    monkeypatch.setattr(nxt.broker, '_sellable', lambda book: book['qty'])
    acknowledge(market, nxt)
    old = live.Ledger(ex.folder, ex.ledger.book, market.clock).state
    assert not old.halt and not old.open()
    acknowledged = tomorrow(market, ex, 9, 0)
    wait(market, acknowledged, 10)
    assert not acknowledged.s.qty and not acknowledged.s.halt
