"""Orders the broker ended by itself: day orders that expired at the close and orders the exchange refused later."""
import pytest

from tests.test_swing_live_auction_sell import holding, late, sales
from tests.test_swing_live_executor import fake_live, market, restart  # noqa: F401
from tests.test_swing_live_lost_answer import RESTING, acknowledge, closings, extra, lose, terminal, tomorrow, wait
from tools import swing_live_executor as live
from tools.swing_live_ledger import BUY, SELL, control
from tools.swing_live_policy import R4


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
def test_shares_locked_after_the_close_are_waited_for_the_next_morning(market, monkeypatch, sellable):  # noqa: F811
    ex = resting_sale(market, monkeypatch)
    monkeypatch.setattr(ex.broker, '_sellable', lambda book: sellable)
    at(market, ex, '15:32:00')
    assert ex.s.ended and not ex.s.halt
    nxt = tomorrow(market, ex, 9, 0)
    wait(market, nxt, 60)
    assert nxt.ok is False and not nxt.s.halt and not sales(nxt)
    monkeypatch.setattr(nxt.broker, '_sellable', lambda book: book['qty'])
    wait(market, nxt, 6)
    assert not nxt.s.qty and not nxt.s.halt and [o.qty for o in sales(nxt)] == [41]


def test_a_strange_rest_after_the_close_has_expired_as_well(market, monkeypatch):  # noqa: F811
    ex = resting_sale(market, monkeypatch)
    extra(ex, monkeypatch)
    at(market, ex, '15:32:00')
    assert ex.s.ended and not ex.s.halt and closings(ex.ledger)[-1] == ('cancelled', 'EXPIRED')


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


# Refused by the exchange after the broker had accepted the order

def refuse_rest(ex, monkeypatch, side, times=1, partly=False):
    """The exchange refuses the next orders of this side, at once or after a partial fill."""
    submit = ex.broker.submit

    def send(*order):
        nonlocal times
        ref = submit(*order)
        if order[0] == side and times:
            times -= 1
            book = ex.broker._sync() if partly else ex.broker._load()
            o = book['orders'][-1]
            o.update(rejected=o['remaining'], remaining=0)
            live.save(ex.broker.path, book)
        return ref
    monkeypatch.setattr(ex.broker, 'submit', send)


@pytest.mark.parametrize('filled', [0, 20])
def test_a_refused_sale_is_decided_again_after_the_usual_pause(market, monkeypatch, filled):  # noqa: F811
    ex = holding(market, monkeypatch, exit=None)
    refuse_rest(ex, monkeypatch, SELL, partly=bool(filled))
    market.tick(ex, 148000, bidQty1=filled or 100)
    assert [o.state for o in sales(ex)] == ['accepted']
    market.tick(ex, 148000)
    first = market.now
    assert closings(ex.ledger)[-1] == ('cancelled' if filled else 'rejected', 'REFUSED') and ex.s.qty == 41-filled and ex.ok
    wait(market, ex, 8)
    assert len(sales(ex)) == 1
    wait(market, ex, 6)
    assert [o.qty for o in sales(ex)] == [41, 41-filled] and (sales(ex)[1].at-first).total_seconds() == 10
    assert not ex.s.qty and not ex.s.halt
    assert restart(market, ex).s.orders.keys() == ex.s.orders.keys()


def test_three_refused_sales_halt(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch, exit=None)
    refuse_rest(ex, monkeypatch, SELL, times=9)
    wait(market, ex, 60)
    assert ex.s.halt['reason'] == 'ORDER_REJECTED' and [o.state for o in sales(ex)] == ['rejected']*3
    status = control(ex.folder/'status.json')
    assert status['openOrders'] == [] and status['halt']


def test_refused_buys_end_the_buys_and_never_the_sale(market, monkeypatch):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    refuse_rest(ex, monkeypatch, BUY, times=99)
    wait(market, ex, 20, 182600)
    refused = [o for o in ex.s.orders.values() if o.state == 'rejected']
    assert refused and refused == list(ex.s.orders.values()) and ex.ok and not ex.s.halt
    assert ex.rejected(BUY) is (len(refused) >= 3)


def test_an_unanswered_sale_that_was_refused_is_closed_at_once(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch, exit=None)
    refuse_rest(ex, monkeypatch, SELL)
    sent = lose(ex, monkeypatch, accepted=True)
    market.tick(ex, 148000)
    assert ex.s.unresolved
    market.tick(ex, 148000)
    assert closings(ex.ledger)[-1] == ('rejected', 'REFUSED') and ex.ok
    wait(market, ex, 14)
    assert not ex.s.qty and not ex.s.halt and len(sent) == 2


def test_a_refused_order_of_nobody_changes_nothing(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch, exit=None)
    extra(ex, monkeypatch, side=SELL, qty=5, filled=0, amount=0, remaining=0, rejected=5)
    wait(market, ex, 20, 158000)
    assert ex.ok and not ex.s.halt
    wait(market, ex, 4)
    assert not ex.s.qty


def test_a_refusal_found_the_next_morning(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch, exit=None)
    refuse_rest(ex, monkeypatch, SELL)
    market.tick(ex, 148000)
    nxt = tomorrow(market, ex, 9, 0)
    wait(market, nxt, 10)
    assert closings(live.Ledger(ex.folder, ex.ledger.book, market.clock))[-1][1] == 'REFUSED'
    assert not nxt.s.qty and not nxt.s.halt
