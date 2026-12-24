"""An all-out exit near the daily price limit: always a price the exchange accepts, never above the best bid."""
import random
from types import SimpleNamespace

import pytest

from tests.test_swing_live_executor import market  # noqa: F401
from tools import swing_live_executor as live
from tools.swing_live_ledger import SELL
from tools.swing_health import tick

# One base price or more in every tick band, with both sides of the band edges.
BASES = [1500, 1999, 2000, 2860, 4995, 5000, 7140, 19990, 20000, 28550, 49950, 50000, 71400, 142800, 181700, 199900, 200000,
         231000, 285500, 499500, 500000, 714000, 1250000]


@pytest.mark.parametrize('base,lowest', [
    (1500, 1050), (1999, 1400), (2000, 1400), (2860, 2005), (5000, 3500), (19990, 14000), (20000, 14000),
    (28550, 20000), (71400, 50000), (181700, 127200), (199900, 140000), (231000, 162000), (285500, 200000), (714000, 500000)])
def test_lower_limit_cuts_the_width_and_not_the_price(base, lowest):
    """231,000 is a published pair: 30% is 69,300, cut to 69,000. Cutting the price instead would give a refused 161,700."""
    assert live.lower_limit(base) == lowest
    assert lowest % tick(lowest) == 0 and base*.7 <= lowest < base*.7+tick(base)


def test_base_price_is_read_back_from_a_trade():
    rnd = random.Random(7)
    for base in BASES:
        for _ in range(300):
            price = int(base*rnd.uniform(.7, 1.3))
            price -= price % tick(price)
            for rate in (round(100*(price/base-1), 2), int(10000*(price/base-1))/100):
                assert live.base_price(price, rate) == base
    for rate in (None, 'x', True, float('nan'), float('inf'), -100, 400):
        assert live.base_price(127200, rate) is None


def seller(prior, lower=None):
    ex = object.__new__(live.Executor)
    ex.ledger, ex.lower = SimpleNamespace(state=SimpleNamespace(session=dict(priorClose=prior))), lower
    return ex


@pytest.mark.parametrize('base', BASES)
@pytest.mark.parametrize('known', ['broker', 'trade', 'estimate'])
def test_every_price_down_to_the_limit(base, known):
    """Every bid from -28.0% to the limit, while the 15:19 price differs from the exchange's base by up to 2.5%."""
    lowest = live.lower_limit(base)
    for off in (-.025, -.01, 0, .01, .025):
        prior = int(base*(1+off))
        prior -= prior % tick(prior)
        ex = seller(prior, lowest if known == 'broker' else None)
        bid = lowest
        while bid <= base*.72:
            limit = ex.down(bid, base if known == 'trade' else None)
            assert lowest <= limit <= bid and limit % tick(limit) == 0
            assert limit >= prior*.65       # send() lets it through
            if known != 'estimate' and bid*.99 <= lowest:
                assert limit == lowest      # joins the queue at the limit
            bid += tick(bid)
        for bid in (base, prior):           # far from the limit nothing changes
            price = int(bid*.99)
            assert ex.down(bid, base if known == 'trade' else None) == price-price % tick(price)


def holding(market):  # noqa: F811
    ex = market.start()
    ex.tick()
    market.tick(ex, 158000)
    assert ex.s.qty == 41
    return ex


def rate(price, base):
    return dict(changePct=round(100*(price/base-1), 2))


@pytest.mark.parametrize('base', [181700, 180000])       # the closing auction ended below the 15:19 price of 182,600
def test_locked_at_the_limit_the_sale_waits_at_the_limit(market, base):  # noqa: F811
    ex = holding(market)
    lowest = live.lower_limit(base)
    nobody = dict(bid1=None, bidQty1=None, ask1=lowest, **rate(lowest, base))
    market.tick(ex, lowest, **nobody)
    order, = ex.s.open(SELL)
    assert (order.limit, order.qty) == (lowest, 41)
    assert order.limit < 182600*.7      # The bound that buys keep would have refused it.
    for _ in range(12):
        market.tick(ex, lowest, wait=10, **nobody)
    assert [o.id for o in ex.s.open(SELL)] == [order.id]      # keeps its place in the queue
    market.tick(ex, lowest, bid1=lowest, ask1=lowest+100, **rate(lowest, base))
    assert not ex.s.qty and ex.s.exited


def test_an_order_above_the_market_moves_down_with_it(market):  # noqa: F811
    """Without the exact limit the bid is offered as it is and repriced like any exit."""
    ex = holding(market)
    market.tick(ex, 129000, bidQty1=0)
    assert not ex.s.open(SELL)          # an unreadable side is not an empty side
    market.tick(ex, 129000, bidQty1=1)
    assert [o.limit for o in ex.s.orders.values() if o.side == SELL] == [128900]
    for _ in range(8):
        market.tick(ex, 128000, wait=6)
    assert not ex.s.qty


@pytest.mark.parametrize('side', ['bid', 'ask'])
def test_a_one_sided_book_never_starts_a_buy(market, side):  # noqa: F811
    ex = market.start()
    empty = {side+'1': None, side+'Qty1': None}
    market.quote(**empty)
    ex.tick()
    market.tick(ex, **empty)
    assert ex.quote() and not ex.s.orders
    market.tick(ex)
    assert ex.s.open()


def test_an_empty_ask_at_the_upper_limit_does_not_hold_back_a_sale(market):  # noqa: F811
    ex = holding(market)
    ex.ledger.log('exit', reason='TIME')
    market.tick(ex, 205000, bid1=205000, ask1=None, askQty1=None)
    assert [o.limit for o in ex.s.orders.values() if o.side == SELL] == [202500]


def test_the_limit_of_a_funds_inquiry_is_kept(market, monkeypatch):  # noqa: F811
    ex = market.start()
    funds = ex.broker.funds
    monkeypatch.setattr(ex.broker, 'funds', lambda *a: dict(funds(*a), lower=127200))
    ex.tick()
    assert ex.lower == 127200
    monkeypatch.setattr(ex.broker, 'funds', funds)
    ex.power()
    assert ex.lower == 127200
