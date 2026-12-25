"""Conditions that used to end the exits for good although the shares were still held (LATER_STOPS of 2026-12-23)."""
import pytest

from tests.test_swing_live_auction_sell import late
from tests.test_swing_live_executor import fake_live, market, restart  # noqa: F401
from tests.test_swing_live_lost_answer import RESTING, acknowledge, closings, extra, lose, terminal, tomorrow, wait
from tests.test_swing_live_sell_path import holding, sales
from tools import swing_alert
from tools.swing_live_ledger import BUY, SELL, control
from tools.swing_live_policy import R4


def by_hand(ex, monkeypatch, **changes):
    """An order nobody here sent is in today's list, in a form that this program never uses."""
    orders = ex.broker.orders
    row = dict(dict(ref=['1', '900'], side=BUY, qty=5, limit=0, filled=0, amount=0, remaining=5, rejected=0,
                    time='093000', odd=True), **changes)
    if not row['odd']:      # an ordinary limit order
        del row['odd']
    monkeypatch.setattr(ex.broker, 'orders', lambda day: [*orders(day), dict(row)])


# 5. An order placed by hand

@pytest.mark.parametrize('changes', [dict(), dict(remaining=None), dict(ref=None, side=None, time=None), dict(limit=120000, odd=False)])
def test_an_order_by_hand_ends_the_buys_and_not_the_exits(market, monkeypatch, changes):  # noqa: F811
    ex = holding(market, monkeypatch)
    by_hand(ex, monkeypatch, **changes)
    wait(market, ex, 40, 158000)
    status = control(ex.folder/'status.json')
    assert ex.ok and not ex.s.halt and 'FOREIGN_ORDER' in status['buyBlocks'] and not ex.authorized(BUY)
    monkeypatch.setattr(swing_alert, 'LIVE', market.cfg.root)
    text = swing_alert.executor(market.now, True)['live.foreign']
    assert '매도는 계속합니다' in text and '취소하십시오' in text
    ex = restart(market, ex)
    wait(market, ex, 4)
    assert not ex.s.qty and not ex.s.halt and [o.qty for o in sales(ex)] == [41]


def test_an_unreadable_sale_by_hand_does_not_keep_the_day_open(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    by_hand(ex, monkeypatch, side=SELL, remaining=None)
    late(market, '15:32:05')
    ex.tick()
    assert ex.s.ended and not ex.s.halt


def test_a_finished_order_by_hand_changes_nothing(market, monkeypatch):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    by_hand(ex, monkeypatch, remaining=0)
    wait(market, ex, 40, 182600)
    assert ex.ok and len(ex.s.open(BUY)) == 6 and 'FOREIGN_ORDER' not in control(ex.folder/'status.json')['buyBlocks']


def test_a_filled_order_by_hand_is_a_mismatch(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    by_hand(ex, monkeypatch, filled=5, amount=5*158000, remaining=0)
    monkeypatch.setattr(ex.broker, 'holdings', lambda: (46, 46))
    wait(market, ex, 50, 158000)
    assert ex.s.halt['reason'] == 'MISMATCH' and not sales(ex)


@pytest.mark.parametrize('changes,answer', [
    (dict(side='sell', qty=41, limit=None, remaining=0), 'unknown'),        # it could be our lost sale
    (dict(side='sell', qty=41, limit=0, remaining=0), 'not_submitted')])    # a market order cannot
def test_an_unreadable_order_is_never_taken_for_the_lost_one(market, monkeypatch, changes, answer):  # noqa: F811
    ex = holding(market, monkeypatch)
    sent = lose(ex, monkeypatch, accepted=False)
    by_hand(ex, monkeypatch, **changes)
    wait(market, ex, 26)
    assert sales(ex)[0].state == answer and not ex.ledger.ref(sales(ex)[0]) and len(sent) == (1 if answer == 'unknown' else 2)
    wait(market, ex, 40)
    assert (ex.s.halt and ex.s.halt['reason']) == ('ORDER_UNKNOWN' if answer == 'unknown' else None)


# 12, 6, 7, 13. The broker does not show an order of ours, or has not released the shares yet

def hide(ex, monkeypatch, change=lambda row: None, side=None):
    """Leave our own orders out of the broker's list, or show them in another form. Returns a switch that ends it."""
    orders, on = ex.broker.orders, [True]

    def listed(day):
        rows = orders(day)
        return [r for row in rows if (r := change(dict(row)) if on[0] and side in (None, row['side']) else row)]
    monkeypatch.setattr(ex.broker, 'orders', listed)
    return lambda: on.__setitem__(0, False)


def alert(market, ex, monkeypatch):  # noqa: F811
    monkeypatch.setattr(swing_alert, 'LIVE', market.cfg.root)
    return swing_alert.executor(market.now, True).get('live.reconcile', '')


@pytest.mark.parametrize('change', [lambda row: None, lambda row: dict(row, odd=True, qty=None)])
def test_an_order_missing_from_the_list_is_waited_for(market, monkeypatch, change):  # noqa: F811
    """The buys rest while the shares of the first five stages are held. The list loses them for two minutes."""
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    market.tick(ex, 160000)
    held = ex.s.qty
    assert held and ex.s.open(BUY)
    back = hide(ex, monkeypatch, change)
    wait(market, ex, 120, 160000)
    assert ex.ok is False and not ex.s.halt and '증권사 주문 목록에 보이지 않' in alert(market, ex, monkeypatch)
    assert not ex.authorized(SELL) and not ex.authorized(BUY)
    ex = restart(market, ex)
    wait(market, ex, 4, 160000)
    assert ex.ok is False and not ex.s.halt
    back()
    wait(market, ex, 4, 160000)
    assert ex.ok and not ex.s.halt and ex.s.qty == held and not alert(market, ex, monkeypatch)
    assert len(ex.broker.orders(ex.day)) == len(ex.s.orders) == 6


def test_a_missing_sale_that_seems_filled_is_unclear(market, monkeypatch):  # noqa: F811
    """The balance moved, but the list does not say what was paid. A fill comes from the list only."""
    ex = holding(market, monkeypatch)
    hide(ex, monkeypatch, side='sell')
    wait(market, ex, 4)
    assert ex.broker.holdings() == (0, 0) and ex.s.qty == 41
    wait(market, ex, 50)
    assert not ex.s.halt
    wait(market, ex, 16)
    assert ex.s.halt['reason'] == 'MISMATCH' and len(sales(ex)) == 1 and ex.s.qty == 41


@pytest.mark.parametrize('night', [False, True])
def test_an_order_that_never_comes_back_ends_with_its_day(market, monkeypatch, night):  # noqa: F811
    """Its holdings show that it was not filled. The next session opens and sells."""
    ex = holding(market, monkeypatch)
    market.tick(ex, 148000)
    market.quote(RESTING)
    assert [o.state for o in sales(ex)] == ['accepted'] and ex.s.qty == 41
    hide(ex, monkeypatch, side='sell')
    if night:       # nobody looked after the close
        market.now = market.now.replace(hour=15, minute=33)
    else:
        for second in range(0, 60, 5):
            late(market, f'15:32:{second:02}')
            ex.tick()
        assert ex.s.ended and not ex.s.halt and closings(ex.ledger)[-1] == ('cancelled', 'EXPIRED')
    nxt = tomorrow(market, ex, 9, 0)
    monkeypatch.setattr(ex.broker, 'orders', lambda day, all=ex.broker.orders: all(day) if day == ex.day else
                        [o for o in nxt.broker._sync()['orders'] if o['day'] == day])
    wait(market, nxt, 40)
    assert not nxt.s.qty and not nxt.s.halt and [o.qty for o in sales(nxt)] == [41]


def test_yesterdays_order_that_contradicts_the_list_opens_a_halted_day(market, monkeypatch):  # noqa: F811
    """It used to raise on every tick: no session, and no way to release it."""
    ex = holding(market, monkeypatch)
    market.tick(ex, 148000)
    market.quote(RESTING)
    back = hide(ex, monkeypatch, lambda row: dict(row, qty=40, remaining=0), side='sell')
    nxt = tomorrow(market, ex, 9, 0)
    calls = []
    nxt.alert = lambda now: calls.append(control(nxt.folder/'status.json')['halt']['reason'])
    wait(market, nxt, 40)
    assert not nxt.s.session and not calls
    wait(market, nxt, 30)
    assert nxt.s.halt['reason'] == 'MISMATCH' and nxt.s.qty == 41 and not sales(nxt)
    assert len(calls) == 1 and '증권사 화면을 확인' in calls[0]
    terminal(monkeypatch)
    acknowledge(market, nxt)
    back()
    nxt = restart(market, nxt)
    wait(market, nxt, 10)
    assert not nxt.s.qty and not nxt.s.halt


@pytest.mark.parametrize('lines', ['', '{"broken\n'])
def test_an_order_number_that_was_lost_is_found_again(market, monkeypatch, lines):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    ex.ledger.ref_path.write_text(lines)
    ex = restart(market, ex)
    assert not ex.ledger.ref(ex.s.orders['buy-1'])
    wait(market, ex, 4, 182600)
    assert ex.ok and not ex.s.halt and all(ex.ledger.ref(o) for o in ex.s.orders.values())
    market.tick(ex, 158000)
    wait(market, ex, 4)
    assert not ex.s.qty and not ex.s.open() and len(sales(ex)) == 1


def test_a_lost_number_with_two_candidates_waits_and_ends_with_the_day(market, monkeypatch):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    ex.ledger.ref_path.unlink()
    extra(ex, monkeypatch, remaining=0)
    ex = restart(market, ex)
    wait(market, ex, 40, 182600)
    lost = [o for o in ex.s.open() if not ex.ledger.ref(o)]
    assert len(lost) == 1 and ex.ok is False and not ex.s.halt


@pytest.mark.parametrize('free', [0, 21])
def test_shares_that_the_broker_still_holds_back_are_waited_for(market, monkeypatch, free):  # noqa: F811
    ex = holding(market, monkeypatch)
    monkeypatch.setattr(ex.broker, '_sellable', lambda book: free)
    wait(market, ex, 60)
    assert ex.ok is False and not ex.s.halt and not sales(ex) and '묶여' in alert(market, ex, monkeypatch)
    monkeypatch.setattr(ex.broker, '_sellable', lambda book: book['qty'])
    wait(market, ex, 6)
    assert not ex.s.qty and not ex.s.halt and [o.qty for o in sales(ex)] == [41]
