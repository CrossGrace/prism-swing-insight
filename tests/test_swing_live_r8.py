"""R8: half of the money at the first price, the rest on fixed places below it, no stop, everything sold at +205%.

Made-up prices and the pretend account of tests/test_swing_live_r6.py: no network, model or approval file.
"""
import pytest

from tools import swing_live_r8 as r8

R5_TERMS = dict(levels=[2, 3, 4, 5, 6, 7], weights=[10]*6, targets=[], stop=5, stopFrom=6, hold=10, exitAt='close')


def position(stage=1, qty=50, amount=5_000_000, **more):
    return dict(dict(qty=qty, avg=amount/qty, stage=stage, sold=0, entry='2026-12-23', anchor=102000, first=[qty, amount],
                     r5=dict(policy='r8', levels=[2])), **more)


# The pure rules

def test_the_first_buy_is_half_of_the_amount_at_the_first_price():
    plan = dict(policy='r8', levels=[2])
    assert r8.first_buy(plan, 100000, 10_000_000, 10_000_000, 1) == [dict(stage=1, limit=98000, qty=51)]
    assert r8.first_buy(plan, 100000, 10_000_000, 1_000_000, 1)[0]['qty'] == 10        # never more than the cash
    assert r8.first_buy(plan, 100000, 10_000_000, 10_000_000, 1.03)[0]['qty'] == 49    # the costs are in it
    assert r8.first_buy(plan, 100000, 190_000, 190_000, 1) == []
    assert r8.first_buy(dict(plan, levels=[31]), 100000, 10_000_000, 10_000_000, 1) == []


def test_five_places_below_p1_with_ten_percent_each():
    held = position()
    assert r8.p1(held) == 100000
    assert r8.places(held) == {2: 93000, 3: 86000, 4: 79000, 5: 72000, 6: 65000, 7: 58000, 8: 51000, 9: 44000}
    buys = r8.later_buys(held, 91000, 5_000_000, 1)
    assert [(b['stage'], b['limit'], b['qty']) for b in buys] == [(2, 93000, 10), (3, 86000, 11), (4, 79000, 12), (5, 72000, 13), (6, 65000, 15)]
    # 0.7 of the last close: the lower places wait for another day
    assert [b['stage'] for b in r8.later_buys(held, 100000, 5_000_000, 1)] == [2, 3, 4, 5]


def test_new_money_goes_evenly_to_the_places_that_are_left():
    assert r8.each(position(3), 6_000_000) == (range(4, 7), 2_000_000)
    assert r8.each(position(6), 6_000_000) == (range(7, 10), 2_000_000)
    assert r8.each(position(9), 6_000_000)[1] == 0 and not r8.later_buys(position(9), 40000, 6_000_000, 1)
    assert [(b['stage'], b['limit']) for b in r8.later_buys(position(6), 60000, 6_000_000, 1)] == [(7, 58000), (8, 51000), (9, 44000)]
    assert r8.later_buys(position(6), 60000, 9_000, 1) == []       # what rounding left buys nothing


def test_a_place_far_above_the_market_stays_inside_the_daily_limit():
    buys = r8.later_buys(position(), 60000, 5_000_000, 1)
    assert [(b['stage'], b['limit']) for b in buys] == [(2, 72000), (3, 72000), (4, 72000), (5, 72000), (6, 65000)]


def test_without_a_known_first_stage_nothing_is_added():
    held = position(first=None)
    assert r8.p1(held) is None and r8.places(held) == {} and r8.later_buys(held, 91000, 5_000_000, 1) == []


def test_the_only_sale_is_everything_at_205_percent_above_the_average_with_costs():
    held = position(stage=4, qty=100, amount=9_000_000)
    for age in (0, 9, 39, 400):
        out = r8.exits(held['r5'], cost=1.0025, anchor=102000, qty=100, avg=90000, stage=4, sold=0, age=age)
        assert (out['stop'], out['lastDay'], out['atOpen']) == (None, False, False)
        assert out['target'] == dict(stage=1, price=275500, qty=100) and 275500 >= 90000*1.0025*3.05 > 275000


def test_other_shares_keep_their_own_rules():
    have = dict(qty=10, avg=98000, stage=1, sold=0, age=11)
    plan = dict(R5_TERMS, policy='r7')
    assert r8.exits(plan, cost=1.0025, anchor=100000, **have) == r8.r7.exits(plan, anchor=100000, **have)
    assert not r8.holds(dict(r5=plan)) and not r8.holds(None) and not r8.holds({})


def test_a_version_that_does_not_know_r8_refuses_its_plan():
    """It then neither sells by the days and stops of R5 nor buys."""
    held, have = position(), dict(qty=50, avg=100000, stage=1, sold=0, age=30)
    with pytest.raises(KeyError):
        r8.r7.exits(held['r5'], anchor=102000, **have)
    with pytest.raises(KeyError):
        r8.r6.ladder(dict(priorCompleteClose=100000, allow=True, plan=R5_TERMS), dict(cash=1, shares=50, position=held), 0, 0)
