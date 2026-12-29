"""A1 through the real program: approval, amount, orders, limits and alerts, on the pretend accounts of the R6, R7 and
several-stocks tests. Made-up prices, no network, model or approval file.
"""
from contextlib import nullcontext
from dataclasses import replace
from datetime import date, datetime, timedelta
import sqlite3
import sys
from types import SimpleNamespace

import pytest

from mi_service.store import encode
from tests import test_swing_live_first_days as first_days
from tests.test_swing_live_executor import market  # noqa: F401
from tests.test_swing_live_first_days import days, missed, morning as whole_morning, trade  # noqa: F401
from tests.test_swing_live_many import OCI, PRIOR, SL, below, world  # noqa: F401
from tests.test_swing_live_many import DAY as FIRST_DAY, DAYS, NEXT, THIRD
from tests.test_swing_live_r5 import DAY, r5_market, write_plan  # noqa: F401
from tests.test_swing_live_r6 import PLAN, SIXTH, account, resting, sales  # noqa: F401
from tests.test_swing_live_r7 import remembered  # noqa: F401
from tests.test_swing_live_share import approve as approve_share
from tools import swing_alert, swing_live_approval as approval, swing_live_executor as live
from tools import swing_live_many as many, swing_live_r5 as r5, swing_live_a1 as a1, swing_preflight, watch_prices
from tools.swing_health import tick
from tools.swing_live_ledger import BUY, control
from tools.swing_live_symbols import config

LAST = DAYS[-1]
FIRST, TOUCH = 178900, 178800       # the first price of PLAN, and the last trade that fills an order there


@pytest.fixture(autouse=True)
def close_of_yesterday(request, monkeypatch):
    """The local store knows the last close, also on a morning without a plan. The auction did not move the price."""
    monkeypatch.setattr(r5.selected_paper, 'opinion', lambda *_: None)
    monkeypatch.setattr(live.swing_live_r10, 'lines', lambda *_: None)      # R10: the store of this computer is not read
    if 'account' in request.fixturenames:       # also under `days`
        m = request.getfixturevalue('account').market
        plain = m.quote

        def quote(price=182600, **changes):     # with real price steps, and the change since the last close
            step = max(100, tick(price))
            plain(price, **{**dict(bid1=price-step, ask1=price+step, changePct=round(100*(price/m.prior-1), 2)), **changes})
        monkeypatch.setattr(m, 'quote', quote)
        monkeypatch.setattr(live.Executor, 'stored', lambda *_: m.prior)
        monkeypatch.setattr(live.Executor, 'official', lambda *_: m.prior)
        monkeypatch.setattr(swing_alert, 'LIVE', m.cfg.root)


def session(n):
    return (date.fromisoformat(DAY)+timedelta(n-1)).isoformat()


def morning(account, day=DAY, price=182600, approve=None, plan='ALLOW', prepare=True):
    """As Account.morning, but the plan can say WAIT or be absent, and the approval can have ended."""
    m = account.market
    m.now, m.prior = datetime.fromisoformat(day+'T09:00:00+09:00'), price
    m.quote(price)
    if plan:
        write_plan(day=day, prior=price, **{**PLAN, 'status': plan})
    if approve:
        account.confirm(approve, 'approve')
    if prepare:
        account.confirm(live.standing_policy(m.cfg.root, m.clock), 'prepare')
    ex = account.start()
    ex.tick()
    return ex


def held(account, price=TOUCH):
    """The first day: half of the money at the first price."""
    ex = morning(account, approve='a1')
    account.market.tick(ex, price)
    assert ex.s.position['stage'] == 1 and not resting(ex)
    account.close(ex, price)
    return ex


def buys(ex):
    return [(o.stage, o.limit, o.qty) for o in ex.s.open(BUY)]


def placed(account, ex, price):
    """Every buy of the day. An order that is filled at once holds the last one back for ten seconds, until its record."""
    for _ in range(3):
        account.market.tick(ex, price, wait=12)
    return [(o.stage, o.limit, o.qty) for o in ex.s.orders.values() if o.side == BUY]


def split(ex, places):
    """The orders that a morning has to place: the cash evenly over the places that are left."""
    s = ex.s.session
    stage = s['position']['stage']
    unit, last = 1+s['fee']+s['slip'], 9 if stage >= 6 else 6
    money = s['placesCash']/(last-stage)
    at = a1.places(ex.s.position)
    return [(n, at[n], int(money//(at[n]*unit))) for n in places]


@pytest.fixture
def unlimited(monkeypatch):
    """Without the loss limits, for the tests of the places alone. A deep fall reaches them."""
    monkeypatch.setattr(live.Executor, 'watch', lambda *_: None)


# The first buy and P1

def test_half_of_the_amount_at_the_first_price_and_nothing_below_it_that_day(account):
    ex = morning(account, approve='a1')
    unit = 1+ex.s.session['fee']+ex.s.session['slip']
    assert buys(ex) == [(1, FIRST, int(5_000_000//(FIRST*unit)))] and ex.ledger.book == 'LIVE/r5'
    account.market.tick(ex, TOUCH)
    assert a1.p1(ex.s.position) == FIRST == ex.s.position['avg']
    for price in (SIXTH, 164600):
        account.market.tick(ex, price)
    assert not ex.s.open() and not sales(ex) and ex.levels(ex.s)['stop'] is None


def test_p1_is_the_average_of_the_first_stage_and_never_moves(account):
    ex = morning(account, approve='a1')
    account.market.tick(ex, TOUCH, askQty1=10)
    account.market.tick(ex, 177900, askQty1=8)
    assert ex.s.qty == 18 and a1.p1(ex.s.position) == pytest.approx((10*178900+8*178000)/18)
    first = a1.p1(ex.s.position)
    account.close(ex, 177900)
    ex = morning(account, session(2), 177900)
    assert a1.p1(ex.s.position) == first
    account.market.tick(ex, 164000)
    assert ex.s.position['stage'] == 2 and ex.s.position['avg'] < first == a1.p1(ex.s.position)


def test_a_lower_opening_fills_below_the_first_price(account):
    ex = morning(account, approve='a1')
    account.market.tick(ex, 174900)
    assert a1.p1(ex.s.position) == 175000


@pytest.mark.parametrize('plan', ['WAIT', None])
def test_no_first_buy_without_a_yes_of_the_morning(account, plan):
    ex = morning(account, approve='a1', plan=plan)
    account.market.tick(ex, TOUCH)
    assert not ex.s.orders and not ex.s.qty


# The first buy on the third day

RISE = 190000       # far above the first price of the plan
UNTIL = '15:14:58'


def in_vain(account, *days, plan='ALLOW', approve='a1'):
    """Sessions on which the first price was not reached."""
    for n in days:
        ex = morning(account, session(n), 182600, plan=plan, approve=approve if n == 1 else None)
        account.at(ex, '15:15:30', RISE)
        account.at(ex, '15:16:00', RISE)
        assert not ex.s.qty and not ex.s.late and len(ex.s.orders) == (plan == 'ALLOW')
        account.close(ex, RISE)


def run_to(account, ex, *clocks, price=RISE, **changes):
    for clock in clocks:
        account.at(ex, clock, price, **changes)
        assert sum(o.stage == 1 for o in ex.s.open(BUY)) <= 1


def bought(ex):
    return [(o.limit, o.filled) for o in ex.s.orders.values() if o.side == BUY and o.filled]


def test_the_third_day_buys_near_the_close_after_a_rise(account):
    in_vain(account, 1, 2)
    ex = morning(account, session(3), 182600)
    assert control(ex.folder/'status.json')['firstBuy'] == dict(day=3)
    run_to(account, ex, UNTIL)
    assert buys(ex)[0][1] == FIRST and not ex.s.late
    run_to(account, ex, '15:15:00', '15:15:02', '15:15:04', '15:15:06', '15:15:20')
    ask, unit = RISE+tick(RISE), 1+ex.s.session['fee']+ex.s.session['slip']
    assert bought(ex) == [(ask, int(5_000_000//(ask*unit)))] and a1.p1(ex.s.position) == ask
    assert 'firstBuy' not in control(ex.folder/'status.json')
    run_to(account, ex, '15:18:00', '15:19:30', price=RISE-3000)
    assert len(bought(ex)) == 1
    account.close(ex, RISE)
    assert [n for n, *_ in buys(morning(account, session(4), RISE))][:2] == [2, 3]


def test_a_price_that_runs_away_is_followed_until_the_auction(account):
    in_vain(account, 1, 2)
    ex = morning(account, session(3), 182600)
    for n in range(150):        # 15:15:00 to 15:19:58. One share is offered at a time, and the price rises every 16 seconds.
        run_to(account, ex, f'15:{15+n//30}:{n%30*2:02}', price=RISE+n//8*1000, askQty1=1)
    account.at(ex, '15:20:01', 195000)
    account.at(ex, '15:20:05', 195000)
    late = [o for o in ex.s.orders.values() if o.limit != FIRST]
    assert not ex.s.open(BUY) and len({o.limit for o in late}) >= 4 and [o.limit for o in late] == sorted(o.limit for o in late)
    spent = sum(o.amount for o in late)
    assert 0 < spent <= 5_000_000 and a1.p1(ex.s.position) == pytest.approx(spent/ex.s.qty)
    assert sum(o.limit*(o.qty if o is late[-1] else o.filled) for o in late) <= 5_000_000


def test_a_fill_of_the_second_day_needs_no_third(account):
    in_vain(account, 1)
    ex = morning(account, session(2), 182600)
    account.market.tick(ex, TOUCH)
    assert ex.s.position['stage'] == 1
    account.close(ex, TOUCH)
    ex = morning(account, session(3), 182600)
    run_to(account, ex, '15:15:30', '15:16:00')
    assert not ex.s.late and all(o.stage > 1 for o in ex.s.orders.values())


@pytest.mark.parametrize('plan', ['WAIT', None])
def test_a_day_without_a_yes_neither_counts_nor_starts_anew(account, plan):
    in_vain(account, 1)
    ex = morning(account, session(2), 182600, plan=plan)
    run_to(account, ex, '15:15:30', '15:16:00')
    assert not ex.s.orders
    if ex.s.session:
        account.close(ex, RISE)
    in_vain(account, 3)
    ex = morning(account, session(4), 182600, plan=plan)       # the third one, but the answer is no
    run_to(account, ex, '15:15:30', '15:16:00')
    assert not ex.s.orders
    if ex.s.session:
        account.close(ex, RISE)
    ex = morning(account, session(5), 182600)
    run_to(account, ex, '15:15:00', '15:15:02', '15:15:04', '15:15:20')
    assert ex.s.late and ex.s.qty


def test_a_part_at_the_price_of_the_plan_is_not_followed(account):
    in_vain(account, 1, 2)
    ex = morning(account, session(3), 182600)
    account.market.tick(ex, TOUCH, askQty1=3)
    assert ex.s.qty == 3
    run_to(account, ex, '15:15:00', '15:15:02', '15:15:04', '15:15:20')
    assert not ex.s.late and ex.s.qty == 3 and [o.limit for o in ex.s.orders.values()] == [FIRST]


def test_a_part_that_comes_while_the_order_is_withdrawn_is_not_followed(account, monkeypatch):
    in_vain(account, 1, 2)
    ex = morning(account, session(3), 182600)
    plain = ex.broker.cancel

    def cancel(ref, side, qty):
        book = ex.broker._load()
        o = next(o for o in book['orders'] if o['remaining'])
        o.update(remaining=o['remaining']-2, filled=2, amount=2*FIRST)
        book.update(qty=2, cash=book['cash']-2*FIRST)
        live.save(ex.broker.path, book)
        return plain(ref, side, qty-2)
    monkeypatch.setattr(ex.broker, 'cancel', cancel)
    run_to(account, ex, '15:15:00', '15:15:02', '15:15:04', '15:15:20', '15:16:00')
    assert ex.s.qty == 2 and not ex.s.late and len(ex.s.orders) == 1 and not ex.s.open(BUY)


def test_at_the_upper_limit_the_next_day_tries_again(account):
    in_vain(account, 1, 2)
    ex = morning(account, session(3), 182600)
    run_to(account, ex, '15:15:00', '15:15:02', '15:16:00', price=236500)
    assert not ex.s.qty and not ex.s.open(BUY) and ex.s.signal == 0
    account.close(ex, 236500)
    ex = morning(account, session(4), 182600)
    run_to(account, ex, UNTIL, '15:15:00', '15:15:02', '15:15:04', '15:15:20')
    assert ex.s.late and bought(ex)


def test_nobody_sells_at_all(account):
    in_vain(account, 1, 2)
    ex = morning(account, session(3), 182600)
    run_to(account, ex, '15:15:00', '15:16:00', '15:19:00', price=237000, ask1=None, askQty1=None)
    assert not ex.s.qty and len(ex.s.orders) == 1


def test_a_volatility_halt_is_waited_for(account):
    in_vain(account, 1, 2)
    ex = morning(account, session(3), 182600)
    run_to(account, ex, '15:15:00', '15:15:30', '15:16:59', vi=True)
    assert len(ex.s.orders) == 1 and not ex.s.late
    run_to(account, ex, '15:17:05', '15:17:07', '15:17:09', '15:17:30')
    assert ex.s.late and ex.s.qty


def test_no_new_order_before_the_cancel_is_confirmed(account, monkeypatch):
    in_vain(account, 1, 2)
    ex = morning(account, session(3), 182600)
    plain = ex.broker.cancel

    def lost(*_):
        raise TimeoutError()
    monkeypatch.setattr(ex.broker, 'cancel', lost)
    run_to(account, ex, '15:15:00', '15:15:02', '15:15:04', '15:15:10', '15:15:40')
    assert len(ex.s.orders) == 1 and ex.s.open(BUY) and not ex.s.late
    monkeypatch.setattr(ex.broker, 'cancel', plain)
    ex = account.start()        # also after a restart
    run_to(account, ex, '15:16:20', '15:16:30', '15:16:40', '15:16:50', '15:17:00', '15:17:20')
    assert ex.s.late and ex.s.qty and len(bought(ex)) == 1


def test_a_restart_at_any_time_goes_on(account):
    in_vain(account, 1, 2)
    ex = morning(account, session(3), 182600)
    for n in range(12):
        ex = account.start()
        run_to(account, ex, f'15:16:{4*n:02}')
    unit = 1+ex.s.session['fee']+ex.s.session['slip']
    assert ex.s.qty == int(5_000_000//((RISE+tick(RISE))*unit)) and len(bought(ex)) == 1


def test_the_late_buy_keeps_to_the_limits_and_the_kill_switch(account):
    in_vain(account, 1, 2)
    ex = morning(account, session(3), 182600)
    ex.ledger.log('limit', hit='DAY')
    run_to(account, ex, '15:15:00', '15:15:02', '15:15:04', '15:15:20')
    assert not ex.s.qty and not ex.s.open(BUY)
    account.close(ex, RISE)
    ex = morning(account, session(4), 182600)
    (account.market.cfg.root/'KILL').touch()
    run_to(account, ex, '15:15:00', '15:15:02', '15:15:04', '15:15:20')
    assert not ex.s.qty and len(ex.s.orders) == 1


def test_the_count_starts_anew(account):
    in_vain(account, 1, 2)
    m = account.market
    live.invalidate(m.cfg.root, m.now+timedelta(minutes=1), 'REVOKED')
    ex = morning(account, session(3), 182600, approve='a1')
    assert ex.waited() == 0
    run_to(account, ex, '15:15:30', '15:16:00')
    assert not ex.s.late and not ex.s.qty
    account.close(ex, RISE)
    # Bought and sold again: the days before the sale do not count either.
    ex = morning(account, session(4), 182600)
    assert ex.waited() == 1
    account.market.tick(ex, TOUCH)
    account.close(ex, TOUCH)
    ex = morning(account, session(5), 550000)
    for _ in range(4):
        account.market.tick(ex, 560000)
    assert ex.s.exited
    account.close(ex, 560000)
    assert morning(account, session(6), 182600).waited() == 0


def test_days_of_another_way_do_not_count_and_its_shares_start_anew(account):
    ex = morning(account, approve='r7')
    account.close(ex, RISE)
    ex = morning(account, session(2), 182600, approve='a1')
    assert ex.waited() == 0
    account.close(ex, RISE)
    ex = morning(account, session(3), 182600, approve='r7')
    run_to(account, ex, '15:15:30', '15:16:00')
    assert not ex.s.late and 'firstBuy' not in control(ex.folder/'status.json')
    account.close(ex, RISE)
    ex = morning(account, session(4), 182600, approve='a1')
    assert ex.waited() == 0
    account.close(ex, RISE)
    ex = morning(account, session(5), 182600, approve='r7')
    account.market.tick(ex, TOUCH)
    for _ in range(3):
        account.market.tick(ex, SIXTH-1000)
    assert ex.s.exited
    account.close(ex, SIXTH)
    assert morning(account, session(6), 182600, approve='a1').waited() == 0


WAYS = ('a1', 'r10')


@pytest.mark.parametrize('way', WAYS)
@pytest.mark.parametrize('case', ['another way between', 'another share', 'the same share', 'in the evening'])
def test_the_days_before_the_approval_in_force_do_not_count(account, monkeypatch, way, case):
    m = account.market
    for n in (1, 2):
        ex = morning(account, session(n), 182600, approve=way if n == 1 else None)
        account.close(ex, RISE)
    day = 3
    if case == 'another way between':
        ex = morning(account, session(3), 182600, approve='r7')
        account.close(ex, RISE)
        day = 4
    if case == 'in the evening':
        m.now = datetime.fromisoformat(session(2)+'T18:00:00+09:00')
        m.quote(RISE)
        plain = m.calendar
        with monkeypatch.context() as patch:
            patch.setattr(m, 'calendar', lambda now: (*plain(now)[:2], session(3)))
            account.confirm(way, 'approve')
    if case == 'another share':
        m.now = datetime.fromisoformat(session(3)+'T08:30:00+09:00')
        m.quote(RISE)
        approve_share(account, way, 50)
    ex = morning(account, session(day), 182600, approve=way if case in ('another way between', 'the same share') else None)
    assert ex.policy == way and ex.waited() == 0
    run_to(account, ex, '15:15:00', '15:15:02', '15:15:04', '15:15:20')
    assert not ex.s.late and not ex.s.qty and len(ex.s.orders) == 1
    account.close(ex, RISE)
    assert morning(account, session(day+1), 182600).waited() == 1


@pytest.mark.parametrize('way', WAYS)
def test_a_day_without_an_order_at_the_broker_does_not_count(account, monkeypatch, way):
    with monkeypatch.context() as patch:
        patch.setattr(live.Executor, 'power', lambda *_: None)
        ex = morning(account, approve=way)
        account.market.tick(ex, RISE)
        assert ex.s.plan['buys'] and not ex.s.orders
        account.close(ex, RISE)
    ex = morning(account, session(2), 182600)
    assert ex.waited() == 0
    (account.market.cfg.root/f'standing-{way}.json').write_text('damaged')      # it was read when the day began
    assert ex.waited() is None and not ex.late()


def test_an_unreadable_record_leaves_the_order_of_the_plan(account, monkeypatch):
    in_vain(account, 1, 2)
    ex = morning(account, session(3), 182600)
    (account.market.cfg.root/session(1)/'events.jsonl').write_text('damaged\n')
    ex = account.start()
    run_to(account, ex, '15:15:00', '15:15:02', '15:15:04', '15:15:20')
    assert ex.waited() is None and not ex.s.late and [o.limit for o in ex.s.open(BUY)] == [FIRST]
    assert control(ex.folder/'status.json')['firstBuy'] == dict(day=None)


@pytest.mark.parametrize('opening', ['09:00', '10:00'])
def test_two_stocks_on_the_same_day_also_after_a_late_opening(world, monkeypatch, opening):  # noqa: F811
    with_base(world)
    plain, late, world.auction = world.calendar, opening == '10:00', '16:20' if opening == '10:00' else '15:20'

    def calendar(now):
        before, day, after = plain(now)
        return before, day and (dict(day, open='10:00', continuousEnd='16:20', close='16:30') if late else day), after
    monkeypatch.setattr(world, 'calendar', calendar)
    monkeypatch.setattr(live.h, 'calendar_info', calendar)
    hour = 15+late
    for day in (FIRST_DAY, NEXT, THIRD):
        world.morning(day)
        if day == FIRST_DAY:
            world.approve(OCI, 50, 'a1')
            world.approve(SL, 50, 'a1')
            many.prepare(world.stocks(), world.clock)
        for clock in (f'{9+late:02}:01:00', f'{hour}:14:50', f'{hour}:15:30', f'{hour}:16:30', f'{hour}:20:05', f'{hour}:31:00', f'{hour}:32:05'):
            world.at(clock)
        world.run()
        assert bool(world.held[OCI] and world.held[SL]) == (day == THIRD), day
    for ticker in (OCI, SL):
        s = world.book(ticker).state
        assert s.late and s.qty*s.position['avg'] <= 2_500_000 < (s.qty+1)*s.position['avg']*1.01
        first = next(o for o in s.orders.values() if o.filled)
        assert first.at.strftime('%H:%M') >= f'{hour}:15'


# The places

def test_the_places_from_the_next_day_on(account):
    held(account)
    ex = morning(account, session(2), 170000)
    assert buys(ex) == split(ex, (2, 3, 4, 5)) and buys(ex)[0][1] == 166300        # 116,200 is less than 0.7 of 170,000
    account.close(ex, 170000)
    ex = morning(account, session(3), 160000)
    # It opened below the place: the order stands at the place and is filled lower.
    assert placed(account, ex, 160000) == split(ex, (2, 3, 4, 5, 6))
    assert ex.s.position['stage'] == 2 and [o for o in ex.s.orders.values() if o.stage == 2][0].filled
    assert ex.s.position['avg'] < FIRST and [n for n, _ in resting(ex)] == [3, 4, 5, 6]
    account.close(ex, 160000)
    ex = morning(account, session(4), 160000)
    assert buys(ex) == split(ex, (3, 4, 5, 6))


def test_money_that_comes_later(account, unlimited):
    held(account)
    ex = morning(account, session(2), 170000)
    before = buys(ex)
    account.close(ex, 170000)
    account.broker.begin(account.broker._load()['cash']+5_000_000)
    ex = morning(account, session(3), 170000)
    assert buys(ex) == split(ex, (2, 3, 4, 5)) and all(a[2] > b[2] for a, b in zip(buys(ex), before))
    account.close(ex, 170000)
    for n, price in enumerate((150000, 120000, 110000), 4):       # through the six places
        ex = morning(account, session(n), price)
        for _ in range(3):
            account.market.tick(ex, price)
        account.close(ex, price)
    assert ex.s.position['stage'] == 6
    ex = morning(account, session(7), 110000)
    assert not buys(ex)             # what rounding left pays no share
    account.close(ex, 110000)
    account.broker.begin(3_000_000)
    ex = morning(account, session(8), 110000)
    assert [n for n, *_ in buys(ex)] == [7, 8, 9] and buys(ex) == split(ex, (7, 8, 9))
    for price in (80000, 78000, 60000, 50000):
        account.market.tick(ex, price)
    assert ex.s.position['stage'] == 9 and not ex.s.open() and not sales(ex)
    account.close(ex, 50000)
    account.broker.begin(3_000_000)
    assert not buys(morning(account, session(9), 50000))        # below -56% the shares are only held


@pytest.mark.parametrize('plan,bought', [(None, True), ('ALLOW', True), ('WAIT', False)])
def test_adds_need_no_plan_but_a_no_holds_them_back(account, plan, bought):
    held(account)
    ex = morning(account, session(2), 170000, plan=plan)
    assert bool(buys(ex)) == bought and ('DECISION' in ex.buy_blocks(545)) != bought
    account.market.tick(ex, 165000)
    assert ex.s.position['stage'] == 1+bought
    assert ('DECISION' in control(ex.folder/'status.json')['buyBlocks']) != bought


def test_a_damaged_plan_or_an_unknown_close_holds_the_adds_back(account, monkeypatch):
    held(account)
    path = r5.path('010060', session(2))
    path.parent.mkdir(parents=True)
    path.write_text('{')
    path.chmod(0o600)
    ex = morning(account, session(2), 170000, plan=None)
    assert not buys(ex) and 'DECISION' in ex.buy_blocks(545)
    account.close(ex, 170000)
    monkeypatch.setattr(live.Executor, 'stored', lambda *_: (_ for _ in ()).throw(OSError()))
    ex = morning(account, session(3), 170000, plan=None)
    assert ex.s.session['guessedClose'] and not buys(ex) and ex.s.qty


# No sale but one

def test_nothing_ends_the_shares_for_more_than_a_hundred_days(account, unlimited):
    held(account)
    for n in (2, 10, 11, 40, 41, 130):
        ex = morning(account, session(n), 176000)
        assert ex.s.session['age'] == n-1
        for clock, price in (('09:30:00', SIXTH+100), ('10:00:00', SIXTH), ('15:09:50', SIXTH), ('15:10:01', SIXTH), ('15:19:02', SIXTH), ('15:19:56', SIXTH)):
            account.at(ex, clock, price)
        for clock in ('15:20:30', '15:21:10', '15:25:00', '15:32:01'):
            account.auction(ex, clock, SIXTH)
        assert not sales(ex) and not ex.s.exit and ex.s.ended and ex.s.qty and not control(ex.folder/'status.json')['unsold']
    assert ex.s.position['stage'] == 1


@pytest.mark.parametrize('day', [1, 2])
def test_everything_is_sold_at_205_percent(account, day):
    if day == 1:
        ex = morning(account, approve='a1')
        account.market.tick(ex, TOUCH)
        ex.s.session['priorClose'] = 500000     # no real first day gets there, but nothing else may stand in the way
    else:
        held(account)
        ex = morning(account, session(2), 500000)
    qty, target = ex.s.qty, ex.levels(ex.s)['target']['price']
    assert target >= FIRST*(1+ex.s.session['fee']+ex.s.session['slip'])*3.05 > target-1000
    account.market.tick(ex, target-1000)
    assert not ex.s.orders or not any(o.filled for o in sales(ex))
    for _ in range(3):
        account.market.tick(ex, target+1000)
    assert [(o.reason, o.qty, o.filled) for o in sales(ex)] == [('TARGET', qty, qty)] and not ex.s.qty and ex.s.exited


# The limits

def alerts(account):
    return swing_alert.executor(account.market.now, True)


def test_the_total_limit_keeps_the_shares_and_a_new_approval_goes_on_with_them(account):
    held(account)
    ex = morning(account, session(2), 170000)
    for price in (150000, 130000, 130000):
        account.market.tick(ex, price)
    status = control(ex.folder/'status.json')
    assert 'TOTAL' in ex.s.hits and not ex.s.open() and not sales(ex) and not ex.s.exit and not ex.s.halt
    assert status['position']['a1']['totalLoss'] == 'TODAY' and status['limits']['hit'] == 'TOTAL'
    assert 'A1 공격형으로 산 주식은 팔지 않고' in alerts(account)['live.limit']
    assert control(account.market.cfg.root/'revoked.json')['reason'] == 'TOTAL_LOSS'
    qty, stage = ex.s.qty, ex.s.position['stage']
    account.close(ex, 130000)

    # Without an approval: held, no order, no second alert. The old approval does not come back.
    with pytest.raises(SystemExit):
        morning(account, session(3), 130000)
    ex = morning(account, session(3), 130000, plan=None, prepare=False)
    account.market.tick(ex, 100000)
    assert ex.s.qty == qty and not ex.s.orders and control(ex.folder/'status.json')['position']['a1']['totalLoss'] == 'BEFORE'
    assert 'live.limit' not in alerts(account)
    account.close(ex, 130000)

    # The user approves again while holding: the amount of that day is the new base and the places go on.
    account.market.now = datetime.fromisoformat(session(4)+'T08:20:00+09:00')
    account.market.quote(130000)
    with pytest.raises(SystemExit):
        account.confirm('a1', 'approve')                # says 재승인 now
    account.confirm('a1', 'approve', '010060 A1 상시 재승인')
    ex = morning(account, session(4), 130000)
    s = ex.s.session
    assert not ex.s.hits and s['baseCap'] == s['capitalCap'] < 10_000_000 and s['totalFrom'] == s['openingTotal'] < 0
    assert placed(account, ex, 130000) == split(ex, range(stage+1, 7)) and ex.s.qty > qty and not sales(ex)
    assert 'live.limit' not in alerts(account)
    account.close(ex, 130000)
    ex = morning(account, session(5), 130000)           # the approval holds on the next day, too
    assert not ex.s.hits and buys(ex) and ex.s.session['baseCap'] == s['baseCap']


def with_base(world):
    """The feed also shows the change since the base price of the exchange, which a test can move."""
    base, plain = dict(PRIOR), world.quote

    def quote():
        plain()
        data = control(world.feed)
        for ticker, q in data['symbols'].items():
            q['changePct'] = round(100*(q['price']/base[ticker]-1), 2)
        live.save(world.feed, data)
    world.quote = quote
    return base


def test_two_stocks_share_the_limit_and_only_a1_keeps_its_shares(world, monkeypatch):  # noqa: F811
    monkeypatch.setattr(swing_alert, 'LIVE', world.root)
    base = with_base(world)
    assert world.morning(FIRST_DAY) == 0
    world.approve(OCI, 20, 'r7')
    world.approve(SL, 80, 'a1')
    assert many.prepare(world.stocks(), world.clock) == 0
    world.at('09:01:00', world.move, SL, below(SL, 2))
    world.at('09:01:10', world.move, OCI, below(OCI, 2))
    world.at('09:02:00', world.move, SL, below(SL, 29.5))
    world.at('09:04:00')
    world.run()
    keep = world.held[SL]
    assert keep and not world.held[OCI] and [o for o in world.orders if o['side'] == '01' and o['ticker'] == SL] == []
    assert all('TOTAL' in world.book(t).state.hits for t in (OCI, SL))
    assert {o.reason for o in sales(SimpleNamespace(s=world.book(OCI).state))} == {'TOTAL_LOSS'}
    assert all(control(world.cfg(t).root/'revoked.json')['reason'] == 'TOTAL_LOSS' for t in (OCI, SL))
    said = [swing_alert.executor(world.now, True, cfg).get('live.limit', '') for cfg in (world.cfg(OCI), world.cfg(SL))]
    assert '팔지 않고' in said[1] and '팔지 않고' not in said[0]

    # The next morning nothing is approved. A new approval starts a new base with the shares of A1 in it.
    world.morning(NEXT)
    base.update(world.prices)
    assert not world.arm(OCI) and not world.arm(SL)
    whole = world.cash+keep*world.prices[SL]
    world.approve(SL, 80, 'a1', again=True)
    many.prepare(world.stocks(), world.clock)
    assert world.arm(SL)['accountBase'] == whole and world.arm(SL)['reapproved'] and not world.arm(OCI)
    world.at('09:01:00')
    world.run()
    s = world.book(SL).state
    assert not s.hits and s.qty > keep and [o.stage for o in world.buys(SL)] == [2, 3, 4, 5, 6] and not sales(SimpleNamespace(s=s))
    assert not world.held[OCI] and not world.buys(OCI)


def test_the_day_limit_the_kill_switch_and_a_halt_work_as_before(account):
    held(account)
    ex = morning(account, session(2), 178800)
    account.market.tick(ex, 157000)
    account.market.tick(ex, 157000)
    assert 'DAY' in ex.s.hits and 'TOTAL' not in ex.s.hits and not ex.s.open(BUY) and not sales(ex)
    account.close(ex, 157000)
    ex = morning(account, session(3), 157000)
    assert buys(ex)
    for change in (dict(halted=True), dict(vi=True)):
        sent = len(ex.s.orders)
        account.market.tick(ex, 140000, **change)
        assert len(ex.s.orders) == sent
    (account.market.cfg.root/'KILL').touch()
    account.market.tick(ex, 157000)
    account.market.tick(ex, 157000)
    assert ex.s.halt and not ex.s.open(BUY) and not sales(ex) and ex.s.qty


def test_after_a_split_the_shares_are_neither_added_to_nor_sold(account):
    held(account)
    ex = morning(account, session(2), 178800)
    account.market.tick(ex, 35800, changePct=0)
    account.market.tick(ex, 35800, changePct=0)
    status = control(ex.folder/'status.json')
    assert ex.s.hits == ['REBASED'] and not ex.s.open() and ex.levels(ex.s)['target'] is None
    assert status['position']['a1']['rebased'] == 'TODAY' and status['pnl']['total'] is None
    assert '스스로 팔지도 않습니다' in alerts(account)['live.rebased']
    account.close(ex, 35800)
    ex = morning(account, session(3), 35800)
    for price in (30000, 700000):
        account.market.tick(ex, price)
    assert ex.s.hits == ['REBASED'] and not ex.s.orders and ex.s.qty
    assert control(ex.folder/'status.json')['position']['a1']['rebased'] == 'BEFORE' and 'live.rebased' not in alerts(account)


def test_an_ex_dividend_day_changes_nothing(account):
    held(account)
    ex = morning(account, session(2), 178800)
    account.market.tick(ex, 175000, changePct=0)        # a base price 2% below the close
    assert not ex.s.hits and buys(ex) and ex.levels(ex.s)['target']


def test_a_jump_of_the_closing_auction_is_no_split(account, monkeypatch):
    held(account)
    ex = morning(account, session(2), 170000)           # the price at 15:19. The auction ended at 161,000.
    monkeypatch.setattr(live.Executor, 'official', lambda *_: 161000)
    account.market.tick(ex, 161000, changePct=0)
    account.market.tick(ex, 161000, changePct=0)
    assert ex.s.hits == ['REBASED'] and not ex.s.open(BUY) and ex.levels(ex.s)['target']
    assert control(ex.folder/'status.json')['position']['a1']['rebased'] is None and ex.pnl(161000)['total'] is not None
    account.close(ex, 161000)
    ex = morning(account, session(3), 161000)
    assert not ex.s.hits and buys(ex)


@pytest.mark.parametrize('close,hits', [(161000, []), (170000, ['REBASED'])])
def test_without_the_official_close_the_shares_wait_until_it_can_be_read(account, monkeypatch, close, hits):
    held(account)
    ex = morning(account, session(2), 170000)
    monkeypatch.setattr(live.Executor, 'official', lambda *_: None)
    for _ in range(2):
        account.market.tick(ex, 161000, changePct=0)
    assert not ex.s.open(BUY) and ex.levels(ex.s)['target'] is None
    account.close(ex, 161000)
    ex = morning(account, session(3), 161000)
    assert ex.s.hits == ['REBASED'] and ex.s.split == 'MAYBE' and not ex.s.orders and ex.levels(ex.s)['target'] is None
    account.close(ex, 161000)
    asked = []
    monkeypatch.setattr(live.Executor, 'official', lambda _, day: asked.append(day) or close)
    ex = morning(account, session(4), 161000)
    assert set(asked) == {session(2)} and ex.s.hits == hits and bool(buys(ex)) == (not hits) and ex.s.split == ('YES' if hits else None)
    assert ex.s.frozen == (170000 if hits else None)


def test_a_split_on_a_day_without_a_stored_close_shows_the_next_day(account, monkeypatch):
    held(account)
    with monkeypatch.context() as patch:
        patch.setattr(live.Executor, 'stored', lambda *_: (_ for _ in ()).throw(OSError()))
        ex = morning(account, session(2), 90000, plan=None)
    assert ex.s.session['guessedClose'] and 'TOTAL' not in ex.s.hits and not buys(ex)      # half the price is no loss yet
    account.close(ex, 90000)
    monkeypatch.setattr(live.Executor, 'official', lambda *_: 178800)
    ex = morning(account, session(3), 90000)
    assert ex.s.hits == ['REBASED'] and ex.s.frozen == 178800 and not ex.s.orders


def test_the_official_close_is_the_one_stored_before_the_day_began(account, monkeypatch):
    monkeypatch.undo()      # the real method
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE watch_closes(symbol TEXT,day TEXT,received TEXT,raw TEXT)')
    ex = SimpleNamespace(cfg=SimpleNamespace(ticker='010060'), calendar=lambda _: ('2026-12-23', None, None))
    monkeypatch.setattr(watch_prices, 'Store', lambda _: SimpleNamespace(read=lambda: nullcontext(db)))
    assert live.Executor.official(ex, '2026-12-24') is None
    for at, price in (('2026-12-24T07:30:00+09:00', '30000'), ('2026-12-23T20:10:00+09:00', '150000')):
        db.execute('INSERT INTO watch_closes VALUES(?,?,?,?)', ('010060', '2026-12-23', live.instant(at), encode(dict(stck_prpr=price))))
        assert live.Executor.official(ex, '2026-12-24') == (None if price == '30000' else 150000)


def test_the_target_below_the_lowest_accepted_price_still_sells(account):
    held(account)
    ex = morning(account, session(2), 900000)
    for _ in range(4):
        account.market.tick(ex, 900000)
    assert not ex.s.qty and [(o.reason, o.limit) for o in sales(ex)] == [('TARGET', 630000)]


@pytest.mark.parametrize('answer,bought', [(('AVOID', 'LOW'), False), (('ALLOW', 'HIGH'), False), (('ALLOW', 'LOW'), True)])
def test_the_web_session_can_hold_the_places_back_without_a_plan(account, monkeypatch, answer, bought):
    held(account)
    monkeypatch.setattr(r5.selected_paper, 'opinion', lambda *_: dict(answer=dict(zip(('action', 'risk'), answer))))
    ex = morning(account, session(2), 170000, plan=None)
    assert bool(buys(ex)) == bought


def test_the_average_of_r6_does_not_stop_the_places(account):
    held(account)
    for n, above in ((2, False), (3, None)):
        account.above = above
        ex = morning(account, session(n), 170000, approve='r6' if n == 2 else None)
        assert ex.policy == 'r6' and buys(ex) and not {'MA200', 'MA200_UNKNOWN'} & set(ex.buy_blocks(545))
        account.close(ex, 170000)


def test_the_limit_of_yesterday_is_not_told_again_after_a_new_approval(account, monkeypatch):
    held(account)
    ex = morning(account, session(2), 170000)
    for price in (150000, 130000, 130000):
        account.market.tick(ex, price)
    account.close(ex, 130000)
    m = account.market
    m.now, m.prior = datetime.fromisoformat(session(3)+'T08:20:00+09:00'), 130000
    m.quote(130000)
    account.confirm('a1', 'approve', '010060 A1 상시 재승인')
    m.now = datetime.fromisoformat(session(3)+'T08:51:00+09:00')
    m.quote(130000)
    write_plan(day=session(3), prior=130000, **PLAN)
    account.confirm('a1', 'prepare')
    monkeypatch.setattr(live, 'preflight', lambda *_: False)        # still waiting for the last check
    ex = account.start()
    ex.tick()
    assert not ex.s.session and 'live.limit' not in alerts(account)


# Two stocks with one limit

def end(world, *more):
    for clock in (*more, '15:20:05', '15:31:00', '15:32:05'):
        world.at(clock)
    world.run()


@pytest.fixture
def pair(world, monkeypatch):  # noqa: F811
    """Two stocks with their first buys, and the base prices of the exchange."""
    monkeypatch.setattr(swing_alert, 'LIVE', world.root)
    base, closes = with_base(world), {}
    monkeypatch.setattr(live.Executor, 'official', lambda ex, day: closes.get(ex.cfg.ticker))

    def start(oci, sl):
        world.morning(FIRST_DAY)
        for ticker, (share, policy) in ((OCI, oci), (SL, sl)):
            world.approve(ticker, share, policy)
        many.prepare(world.stocks(), world.clock)
        world.at('09:01:00', world.move, SL, below(SL, 2))
        world.at('09:01:10', world.move, OCI, below(OCI, 2))

    def following(day):
        world.morning(day)
        base.update(world.prices)
        closes.update(world.prices)
    return SimpleNamespace(start=start, following=following, base=base)


def test_a_split_of_a1_shares_does_not_sell_the_other_stock(world, pair):  # noqa: F811
    pair.start((20, 'r7'), (80, 'a1'))
    end(world)
    pair.following(NEXT)
    last = world.prices[SL]

    def ex_rights():        # the first trade of the day, and the other stock is looked at first
        pair.base[SL] = r5.limit(last*.715)
        world.move(SL, pair.base[SL])
    world.at('09:00:03', ex_rights)
    world.at('09:02:00')
    end(world, '09:03:00')
    one, two = (world.book(t).state for t in (OCI, SL))
    assert world.held[OCI] and not one.hits and two.hits == ['REBASED'] and two.split == 'YES' and two.frozen == last
    # From now on they count with the last price before it, whatever they trade at.
    group = many.Group(world.root, world.clock)
    group.load(OCI)
    group.load(SL)
    assert not group.lost(two.session['accountBase'], world.cfg(OCI))
    pair.following(THIRD)
    world.at('09:01:00', world.move, SL, r5.limit(world.prices[SL]*.75))
    end(world, '09:03:00')
    assert world.held[OCI] and world.book(SL).state.frozen == last and world.book(SL).state.hits == ['REBASED']


def test_an_unknown_base_price_leaves_the_common_result_open(world, pair):  # noqa: F811
    pair.start((20, 'r7'), (80, 'a1'))
    end(world)
    pair.following(NEXT)
    world.at('09:01:00')
    world.run()
    group = many.Group(world.root, world.clock)
    base = world.book(SL).state.session['accountBase']
    assert group.lost(base, world.cfg(OCI)) is False
    data = control(world.feed)
    data['symbols'][SL]['changePct'] = None
    live.save(world.feed, data)
    assert group.lost(base, world.cfg(OCI)) is None


def limit_reached(world, pair):
    pair.start((50, 'a1'), (50, 'a1'))
    world.at('09:02:00', world.move, SL, below(SL, 27))
    world.at('09:02:10', world.move, OCI, below(OCI, 27))
    end(world, '09:04:00')
    assert all('TOTAL' in world.book(t).state.hits and world.held[t] for t in (OCI, SL))


def test_the_new_limit_counts_the_kept_shares_of_the_other_stock(world, pair):  # noqa: F811
    limit_reached(world, pair)
    pair.following(NEXT)
    world.approve(SL, 50, 'a1', again=True)
    many.prepare(world.stocks(), world.clock)
    s = world.book(OCI, FIRST_DAY).state
    assert world.arm(SL)['beside'] == {OCI: pytest.approx(s.realized+s.worth(world.prices[OCI]))} and not world.arm(OCI)
    whole = world.cash+sum(n*world.prices[t] for t, n in world.held.items())
    for day in (NEXT, THIRD):
        if day == THIRD:
            pair.following(day)
        world.at('09:01:00', world.move, OCI, r5.limit(world.prices[OCI]*.72))
        end(world, '09:03:00')
        lost = 1-(world.cash+sum(n*world.prices[t] for t, n in world.held.items()))/whole
        assert ('TOTAL' in world.book(SL).state.hits) == (lost >= .1), lost
    assert lost > .1 and world.book(SL).state.session['beside'] == world.arm(SL, NEXT)['beside']


def test_a_new_approval_does_not_make_the_result_after_a_split_known():
    record = dict(date=FIRST_DAY, limits=dict(hit='TOTAL'), position=dict(a1=dict(rebased='BEFORE')))
    assert swing_preflight.loss_limit(record, NEXT, dict(reapproved=True))[0] is False
    record['position']['a1']['rebased'] = None
    assert swing_preflight.loss_limit(record, NEXT, dict(reapproved=True))[0] is True


def test_after_a_split_and_a_new_approval_the_shares_count_as_frozen(world, pair):  # noqa: F811
    pair.start((50, 'r7'), (50, 'a1'))
    end(world)
    pair.following(NEXT)
    pair.base[SL] = r5.limit(world.prices[SL]*.8)
    world.at('09:01:00', world.move, SL, pair.base[SL])
    end(world, '09:03:00')
    for ticker in (OCI, SL):        # as if the limit had been reached then
        world.book(ticker).log('limit', hit='TOTAL')
        live.invalidate(world.cfg(ticker).root, world.now, 'TOTAL_LOSS')
    pair.following(THIRD)
    world.approve(SL, 50, 'a1', again=True)
    many.prepare(world.stocks(), world.clock)
    world.at('09:01:00')
    world.run()
    s = world.book(SL).state
    assert s.hits == ['REBASED'] and not s.orders and s.realized+s.worth(s.frozen) == pytest.approx(s.session['totalFrom'])


def test_the_places_do_not_take_the_money_of_the_other_stock(world, pair, unlimited):  # noqa: F811
    pair.start((50, 'a1'), (50, 'a1'))
    world.prices[OCI] = PRIOR[OCI]
    end(world, '09:04:00')
    for day, drop in ((NEXT, .72), (THIRD, .88)):
        pair.following(day)
        world.at('09:01:00', world.move, SL, r5.limit(world.prices[SL]*drop))
        end(world, '09:03:00', '09:04:00', '09:05:00')
    spent = sum(o['amount'] for o in world.orders if o['ticker'] == SL and o['side'] == '02')
    assert world.book(SL).state.position['stage'] == 6 and 4_800_000 < spent <= 5_000_000
    pair.following(LAST)
    assert world.arm(SL)['cash'] > 600_000 and world.arm(SL)['placesCash'] < 100_000     # the shares fell, their cost did not
    world.at('09:01:00')
    world.run()
    assert not world.buys(SL)


def test_a_deposit_is_shared_by_the_percentages_at_once(world, pair, unlimited):  # noqa: F811
    pair.start((50, 'a1'), (50, 'a1'))
    end(world)
    pair.following(NEXT)
    before = {t: world.arm(t)['placesCash'] for t in (OCI, SL)}
    end(world)
    world.cash += 4_000_000
    pair.following(THIRD)
    assert all(world.arm(t)['placesCash']-before[t] == pytest.approx(2_000_000, abs=2) for t in (OCI, SL))


# Other ways and versions

def test_shares_of_r7_end_by_r7_after_a1_is_approved(account):
    ex = morning(account, approve='r7')
    account.market.tick(ex, TOUCH)
    account.close(ex, TOUCH)
    ex = morning(account, session(2), TOUCH, approve='a1')
    assert ex.policy == 'a1' and ex.s.position['r5']['policy'] == 'r7' and ex.levels(ex.s)['stop'] == SIXTH
    assert 'a1' not in control(ex.folder/'status.json')['position']
    for _ in range(3):
        account.market.tick(ex, SIXTH-1000)
    assert not ex.s.qty and {o.reason for o in sales(ex)} == {'STOP'}
    account.close(ex, SIXTH)
    ex = morning(account, session(3), 182600)
    assert [n for n, *_ in buys(ex)] == [1] and buys(ex)[0][2] > 20        # half of the money: A1


def test_shares_of_a1_stay_under_a1_after_r7_is_approved(account):
    held(account)
    ex = morning(account, session(2), 170000, approve='r7')
    assert ex.policy == 'r7' and buys(ex) == split(ex, (2, 3, 4, 5)) and ex.levels(ex.s)['stop'] is None
    assert control(ex.folder/'status.json')['position']['a1']['keeps'] is True
    account.market.tick(ex, 165000)
    assert ex.s.position['stage'] == 2 and not sales(ex)


def test_the_shares_go_on_after_a_new_version_ended_the_approval(account, monkeypatch):
    held(account)
    files = approval.sources
    monkeypatch.setattr(approval, 'sources', lambda *a: files(*a)+('README.md',))
    with pytest.raises(SystemExit):
        morning(account, session(2), 170000)
    ex = morning(account, session(2), 170000, prepare=False)
    account.market.tick(ex, 165000)
    assert ex.policy == 'a1' and ex.s.qty and not ex.s.orders and not ex.s.halt
    account.close(ex, 170000)
    ex = morning(account, session(3), 170000, approve='a1')
    assert buys(ex) == split(ex, (2, 3, 4, 5))


def test_the_morning_check_lets_the_places_work_without_a_plan(days):  # noqa: F811
    used, checked, ex = whole_morning(days, '2026-12-24', 182600, approve='a1')
    assert (used, checked['decision'], missed(checked)) == ('a1', 'GO', {})
    trade(days, ex, 182600, TOUCH)
    days.close(ex, TOUCH)
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(first_days, 'write_plan', lambda **_: None)
        used, checked, ex = whole_morning(days, '2026-12-28', 170000)
    assert (used, checked['decision'], missed(checked)) == ('a1', 'GO', {})
    trade(days, ex, 170000)
    assert [n for n, _ in resting(ex)] == [2, 3, 4, 5]


# The approvals of the other ways

# Changes only with a deliberate change of the files bound to these approvals. Then every live approval ends.
REVISIONS = {
    ('010060', 'r4'): '50446f834ce706df07fcba4853c083af68ed8124a893ec1c6e987721acc35680',
    ('010060', 'r5'): '0c0f25e3ff7e9436e4e8477bf465ab3395920fb235b61ab7591fa8b60ccef5ec',
    ('010060', 'r6'): '7e47a88afa3cf4cbe03ba5f36fc466355daa8f1c2e96be98671ca9ddf03dd7f2',
    ('010060', 'r7'): '906b9d8180e322336722ea4256a5f3589e0d9aafa33108efe62c7454fef8fb4d',
    ('005850', 'r4'): 'cd3e4151d4c5f6ad9c8cf31609c0fea3e80462b0b9176035ef8800fd7c425bc7',
    ('005850', 'r5'): '88be1e985ef82ce421241a34168c4a5ff6ddff836b59bf543cf1928137383523',
    ('005850', 'r6'): '457e5bd397c2e3df82322d7800d0f7c2aa820665c70a2cec75cf0983cfe672ba',
    ('005850', 'r7'): 'ddfd0cff80bb61bbd37b294091ff4d14febe7b2906c1d6b524c808af273bb3d7'}


@pytest.mark.parametrize('ticker,policy', REVISIONS)
def test_the_approvals_of_the_other_ways_are_untouched(tmp_path, ticker, policy):
    cfg = config(ticker, tmp_path/'prism-live-oci', no_buy_dates=('2027-02-01',))
    cfg = replace(cfg, policy=policy)
    mark = 'OCI_mark' if ticker == '010060' else 'live_marks'
    assert approval.rules(cfg) == dict(
        ticker=ticker, policy=policy, funding=f'min(cash,available,noMargin,nextCash,settlement)+{mark};daily_freeze;shrink_only_v1',
        dayLoss=5, totalLoss=10, noBuyDates=['2027-02-01'], emergency=None, revision=REVISIONS[ticker, policy])
    assert policy == 'r4' or approval.rules(cfg, 50) == dict(approval.rules(cfg), share=50)


def test_the_choice_at_the_total_limit_is_part_of_the_approval(account, monkeypatch, capsys):
    cfg = replace(account.market.cfg, policy='a1')
    assert approval.rules(cfg)['onTotal'] == 'HOLD'
    monkeypatch.setattr(sys.stdout, 'isatty', lambda: True)
    morning(account, approve='a1')
    shown = capsys.readouterr().out
    assert '손절이 없습니다. 계좌가 -30%, 반 토막이 될 수 있습니다.' in shown and '보유분 청산을 시도합니다' not in shown
    assert '2일 동안 하나도 사지 못하면, 3일째에는 가격이 올라 있어도 장이 끝나기 직전(보통 15:15부터)의 가격에 삽니다.' in shown
    consent = control(account.market.cfg.root/'standing-a1.json')
    monkeypatch.setattr(approval, 'ON_TOTAL', 'SELL')
    assert approval.rules(cfg) != consent['rules']


def test_selling_everything_at_the_total_limit_is_one_word_away(account, monkeypatch):
    monkeypatch.setattr(a1, 'ON_TOTAL', a1.SELL)
    held(account)
    ex = morning(account, session(2), 170000)
    for price in (150000, 130000, 130000, 130000):
        account.market.tick(ex, price)
    assert ex.s.exit == 'TOTAL_LOSS' and not ex.s.qty
