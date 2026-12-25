"""Conditions that used to end the exits for good although the shares were still held (LATER_STOPS of 2026-12-23)."""
import pytest

from tests.test_swing_live_executor import fake_live, market, restart  # noqa: F401
from tests.test_swing_live_lost_answer import RESTING, lose, wait
from tests.test_swing_live_sell_path import holding, sales
from tools import swing_alert
from tools.swing_live_ledger import BUY, control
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
