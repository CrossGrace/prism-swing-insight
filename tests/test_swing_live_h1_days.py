"""H1 through the real program: the core beside the shares of R10, on the pretend accounts of the A1 and R10 tests.

Made-up prices, no network, model or approval file.
"""
from dataclasses import asdict, replace
from datetime import datetime
import random
import sys

import pytest

from mi_service.store import digest
from tests.test_swing_live_a1_days import (  # noqa: F401
    FIRST, PLAN, RISE, TOUCH, UNTIL, bought, buys, close_of_yesterday, end, morning, pair, placed, run_to, session, unlimited, write_plan)
from tests.test_swing_live_executor import market  # noqa: F401
from tests.test_swing_live_first_days import days, missed, morning as whole_morning, rest  # noqa: F401
from tests.test_swing_live_later_stops import app
from tests.test_swing_live_many import DAY as FIRST_DAY, NEXT, OCI, SL, THIRD, kis, world  # noqa: F401
from tests.test_swing_live_r5 import r5_market  # noqa: F401
from tests.test_swing_live_r6 import account, resting, sales  # noqa: F401
from tests.test_swing_live_r7 import remembered  # noqa: F401
from tests.test_swing_live_rare_stops import settle
from tools import swing_alert, swing_live_a1 as a1, swing_live_approval as approval, swing_live_executor as live
from tools import swing_offline_guard as guard, swing_live_h1 as h1, swing_live_many as many, swing_live_r5 as r5, swing_live_r10 as r10
from tools.swing_live_ledger import BUY, SELL, control
from tools.swing_preflight import last_live

ASK = 182700        # the best ask at the price of the morning, 182,600
TARGETS = 197400, 215500, 233500     # 10, 20 and 30% above 178,900 and the costs of 0.3%
# 20% of 10,000,000 at 182,700 with costs of 0.3% is 10 shares. 30% of the other 8,000,000 at 178,900 is 13.
CORE, FIRST_BUY = 10, 13


def core(ex):
    return [o for o in ex.s.orders.values() if o.reason == h1.REASON]


def sound(account, ex):
    """The book and the broker agree, and the core is whole."""
    p, book = ex.s.position, account.broker._load()
    assert ex.s.qty == book['qty'] and not ex.s.halt
    if p and p.get('core'):
        mine, c = h1.traded(p), p['core']
        assert c['qty']+(mine['qty'] if mine else 0) == p['qty'] and ('turn' in p) == bool(mine)
    return p


def paid(p):
    """Before the first sale the two sides together cost what the whole did."""
    mine = h1.traded(p)
    assert p['core']['paid']+mine['qty']*mine['avg'] == pytest.approx(p['qty']*p['avg'])


def first(account, price=TOUCH, approve='h1', n=1):
    """The first day: the core at 09:10 and then the first buy of R10."""
    ex = morning(account, session(n), approve=approve)
    run_to(account, ex, '09:10:00', '09:10:02', price=182600)
    account.market.tick(ex, price)
    p = sound(account, ex)
    assert p['core']['qty'] == CORE and p['stage'] == 1 and not ex.s.open()
    paid(p)
    account.close(ex, price)
    return ex


def due(ex):
    """The orders of a morning by the rule of R10 itself, on its own shares and money."""
    s, c = ex.s.session, ex.s.position['core']
    return [(b['stage'], b['limit'], b['qty']) for b in r10.places(
        h1.traded(s['position']), s['priorClose'], s['placesCash'], s['fee'], s['slip'], s['lines']) if b['qty']] if c else None


# The first day

def test_the_first_day(account):
    ex = morning(account, approve='h1')
    assert ex.s.session['coreCash'] == 2_000_000 and buys(ex) == [(1, FIRST, FIRST_BUY)]
    status = control(ex.folder/'status.json')
    assert status['core'] == dict(qty=0, money=2_000_000, off=False, rest=8_000_000) and status['position'] is None and status['firstBuy']['day'] == 1
    assert ex.s.basis['r5']['amount'] == 8_000_000
    run_to(account, ex, '09:05:00', '09:09:58', price=182600)
    assert not core(ex)
    run_to(account, ex, '09:10:00', price=182600)
    assert buys(ex) == [(1, FIRST, FIRST_BUY), (0, ASK, CORE)]      # both at the same time
    assert [o for o in control(ex.folder/'status.json')['openOrders'] if o.get('core')][0]['qty'] == CORE
    run_to(account, ex, '09:10:02', '09:12:00', price=182600)
    p = sound(account, ex)
    assert p['core'] == dict(qty=CORE, paid=CORE*ASK, entry=ex.day) and p['stage'] == 0 and h1.traded(p) is None
    assert len(core(ex)) == 1 and resting(ex) == [(1, FIRST)] and ex.levels(ex.s)['target'] is None
    status = control(ex.folder/'status.json')
    assert status['core'] == dict(qty=CORE, price=ASK, entry=ex.day, rest=8_000_000) and status['way'] == 'H1K20' and 'turn' not in status and status['firstBuy']
    assert status['position']['stage'] == 0 and status['position']['a1']['places'] == []
    account.market.tick(ex, TOUCH)
    p, mine = sound(account, ex), h1.traded(ex.s.position)
    assert p['qty'] == CORE+FIRST_BUY and p['avg'] == pytest.approx((CORE*ASK+FIRST_BUY*FIRST)/23)
    assert (mine['qty'], mine['avg'], mine['stage'], mine['steps']) == (FIRST_BUY, FIRST, 1, [[1, FIRST_BUY, FIRST_BUY*FIRST]])
    status = control(ex.folder/'status.json')
    assert status['turn'] == dict(qty=FIRST_BUY, avg=FIRST, entry=ex.day) and 'firstBuy' not in status
    assert status['position']['a1']['target'] == ex.levels(ex.s)['target']['price'] == TARGETS[0]
    assert ex.levels(ex.s)['target']['qty'] == 5        # a third of 13, not of 23
    now = account.market.now
    assert [line[11:] for line in swing_alert.filled(now, 0)[0] if '기본' in line] == ['기본 보유를 샀습니다. 프로그램이 팔지 않습니다.']
    assert swing_alert.ordered(now, None) == '기본 보유 매수 주문 · 매수 1차 -2.0%'
    account.close(ex, TOUCH)
    said = swing_alert.closing(account.market.now, datetime.fromisoformat(ex.day+'T15:30:00+09:00'), None)
    assert said.startswith('1차 매수가 체결됐습니다. 기본 보유를 샀습니다. 프로그램이 팔지 않습니다. 보유 1일째'), said


@pytest.mark.parametrize('day,opened', [('2026-12-24', '09:10'), ('2027-01-04', '10:10')])
def test_the_core_waits_ten_minutes_after_the_open_of_that_day(days, day, opened):  # noqa: F811
    used, checked, ex = whole_morning(days, day, 182600, approve='h1')
    assert (used, checked['decision'], missed(checked)) == ('r10', 'GO', {})
    hour = opened[:2]
    run_to(days, ex, f'{hour}:00:02', f'{hour}:09:58', price=182600)
    assert resting(ex) == [(1, FIRST)]
    run_to(days, ex, opened+':00', opened+':02', price=182600)
    assert sound(days, ex)['core']['qty'] == CORE
    days.average = ex.s.position['avg']
    days.close(ex, 182600)
    nxt = {'2026-12-24': '2026-12-28', '2027-01-04': '2027-01-05'}[day]
    used, checked, ex = whole_morning(days, nxt, 182600)        # the check of the next morning knows the core
    run_to(days, ex, '09:00:02', price=182600)
    assert (checked['decision'], missed(checked)) == ('GO', {}) and resting(ex) == [(1, FIRST)]
    assert ex.s.session['position']['core']['qty'] == CORE and 'coreCash' not in ex.s.session


@pytest.mark.parametrize('wrong', ['qty', 'avg'])
def test_the_check_of_the_morning_stops_when_the_account_differs(days, wrong):  # noqa: F811
    _, _, ex = whole_morning(days, '2026-12-24', 182600, approve='h1')
    run_to(days, ex, '09:00:02', '09:10:00', '09:10:02', price=182600)
    assert ex.s.position['core']['qty'] == CORE
    days.close(ex, 182600)
    days.average = ASK*(1.02 if wrong == 'avg' else 1)
    if wrong == 'qty':
        book = days.broker._load()
        live.save(days.broker.path, dict(book, qty=book['qty']-1))
        days.market.now = datetime.fromisoformat('2026-12-28T08:46:00+09:00')
        days.market.quote(182600)
        with pytest.raises(SystemExit, match='증권사 보유 수량과 내부 기록이 다릅니다'):
            days.confirm('r10', 'prepare')
        return
    _, checked, ex = whole_morning(days, '2026-12-28', 182600)
    assert list(missed(checked)) == ['reconcile'] and not ex.s.orders


# Days on which it is not bought

@pytest.mark.parametrize('plan', ['WAIT', None])
def test_no_core_without_a_yes_of_the_morning_and_the_next_day_tries_again(account, plan):
    ex = morning(account, approve='h1', plan=plan)
    run_to(account, ex, '09:10:00', '09:20:00', '14:00:00', price=182600)
    assert not ex.s.orders
    account.close(ex, 182600) if ex.s.session else None
    ex = morning(account, session(2))
    run_to(account, ex, '09:10:00', '09:10:02', price=182600)
    assert ex.s.position['core']['qty'] == CORE


def test_no_core_on_a_day_without_buys(account, monkeypatch):
    rest(account, monkeypatch, session(1))
    ex = morning(account, approve='h1')
    run_to(account, ex, '09:10:00', '11:00:00', price=182600)
    assert not ex.s.orders


def test_no_core_unless_the_check_says_go(account, monkeypatch):
    monkeypatch.setattr(live, 'preflight', lambda *_: False)
    ex = morning(account, approve='h1')
    run_to(account, ex, '09:10:00', '11:00:00', price=182600)
    assert not ex.s.orders


@pytest.mark.parametrize('how', ['KILL', 'revoked', 'plan'])
def test_a_resting_core_order_is_withdrawn_when_buying_ends(account, how):
    ex = morning(account, approve='h1')
    run_to(account, ex, '09:10:00', price=182600, askQty1=1)
    run_to(account, ex, '09:10:02', price=182600, askQty1=4)
    assert len(ex.s.open(BUY)) == 2
    root = account.market.cfg.root
    if how == 'KILL':
        (root/'KILL').touch()
    elif how == 'revoked':
        approval.invalidate(root, account.market.now, 'USER')
    else:
        ex.row = dict(ex.row, allow=False)
        ex.allowed = lambda: False
    for _ in range(4):
        account.market.tick(ex, RISE)
    left = ex.s.position['core']['qty']
    assert 0 < left < CORE and not [o for o in ex.s.open(BUY) if o.reason == h1.REASON]
    for _ in range(3):
        account.market.tick(ex, 182600, wait=70)
    assert ex.s.position['core']['qty'] == left and not sales(ex)


def test_near_the_upper_limit_there_is_no_core_that_day(account):
    ex = morning(account, approve='h1')
    high = 236500       # 29.5% above 182,600 is 236,467
    run_to(account, ex, '09:10:00', price=high)
    assert ex.s.core_off and not core(ex)
    run_to(account, ex, '09:30:00', '13:00:00', price=182600)
    assert not core(ex) and resting(ex) == [(1, FIRST)]         # the first buy of R10 goes on
    assert control(ex.folder/'status.json')['core']['off'] is True
    account.close(ex, 182600)
    ex = morning(account, session(2))
    assert not ex.s.core_off
    run_to(account, ex, '09:10:00', '09:10:02', price=182600)
    assert ex.s.position['core']['qty'] == CORE


@pytest.mark.parametrize('resting_order', [False, True])
def test_without_any_seller_at_the_upper_limit_nothing_breaks(account, resting_order):
    ex = morning(account, approve='h1')
    high, nobody = 237000, dict(ask1=None, askQty1=None)
    if resting_order:
        run_to(account, ex, '09:10:00', price=182600, askQty1=1)
        assert len(core(ex)) == 1
    had = sum(o.filled for o in core(ex))
    for clock in ('09:10:02', '09:10:20', '09:15:00'):
        account.at(ex, clock, high, **nobody)
    assert not ex.s.halt and not any(o.limit >= high for o in core(ex)) and len(core(ex)) == resting_order
    assert sum(o.filled for o in core(ex)) <= CORE and 'error' not in str(ex.notes).lower()
    status = control(ex.folder/'status.json')
    assert status['mode'] == 'LIVE' and status['core']['qty'] >= had
    account.at(ex, '09:30:00', 182600)
    account.at(ex, '09:30:02', 182600)
    assert sound(account, ex)['core']['qty'] == CORE


def test_a_share_dearer_than_the_core_is_not_bought_and_its_money_stays(account):
    account.broker.begin(900_000)       # 20% is 180,000, and a share costs 182,700
    ex = morning(account, approve='h1')
    run_to(account, ex, '09:10:00', '10:00:00', '15:00:00', price=182600)
    assert not core(ex) and buys(ex) == [(1, FIRST, 1)] and ex.s.basis['r5']['amount'] == 720_000


def test_the_closing_auction_gets_no_core_order(account):
    ex = morning(account, approve='h1', plan='ALLOW')
    account.at(ex, '15:20:01', 182600)
    account.at(ex, '15:20:30', 182600)
    assert not core(ex)


# Parts of it

def test_a_part_ends_with_the_day(account):
    ex = morning(account, approve='h1')
    run_to(account, ex, '09:10:00', price=182600, askQty1=1)
    for clock, n in (('09:10:02', 3), ('09:10:04', 2)):
        account.at(ex, clock, 182600, askQty1=n)
    some = ex.s.position['core']['qty']
    assert 0 < some < CORE and len(core(ex)) == 1
    said = '기본 보유를 일부 샀습니다. 프로그램이 팔지 않습니다.'
    assert [line[11:] for line in swing_alert.filled(account.market.now, 0)[0]] == [said]
    account.close(ex, 182600)
    assert not ex.s.open() and swing_alert.closing(account.market.now, datetime.fromisoformat(ex.day+'T15:30:00+09:00'), None).startswith(said)
    ex = morning(account, session(2))
    run_to(account, ex, '09:10:00', '09:30:00', price=182600)
    assert 'coreCash' not in ex.s.session and not core(ex) and sound(account, ex)['core']['qty'] == some


def test_the_order_follows_a_rising_price_and_never_exceeds_the_money(account):
    ex = morning(account, approve='h1')
    for n in range(60):
        account.at(ex, f'09:{10+n//30}:{n%30*2:02}', 182600+n//8*1000+(500 if n % 8 > 2 else 0), askQty1=1)
    mine = core(ex)
    assert len({o.limit for o in mine}) >= 4 and [o.limit for o in mine] == sorted(o.limit for o in mine)
    assert sum(o.amount for o in mine)*1.003 <= 2_000_000 and len([o for o in mine if o.rest]) <= 1
    assert all(o.stage == 1 and o.limit == FIRST for o in ex.s.orders.values() if o.reason != h1.REASON)
    assert len([o for o in ex.s.orders.values() if o.reason != h1.REASON]) == 1         # the ladder was left alone


def test_a_falling_price_buys_no_more_than_was_ordered_first(account):
    ex = morning(account, approve='h1')
    run_to(account, ex, '09:10:00', price=200000)       # 9 shares at 200,500
    run_to(account, ex, '09:10:02', '09:10:20', '09:12:00', '09:15:00', price=181000)
    assert sum(o.filled for o in core(ex)) == 9 == ex.s.position['core']['qty'] and len(core(ex)) == 1


# The sales

def test_the_sales_take_only_the_shares_of_r10(account):
    first(account)
    ex = morning(account, session(2), 180000)
    sold, price = [], 180000
    for part in (5, 4, 4):
        t = ex.levels(ex.s)['target']
        assert t['qty'] == part and t['price'] == TARGETS[len(sold)]
        for _ in range(4):
            account.market.tick(ex, t['price']+500)
        sound(account, ex)
        sold.append(t['price'])
    p = ex.s.position
    assert p['qty'] == CORE and p['core'] == dict(qty=CORE, paid=CORE*ASK, entry=session(1)) and ex.s.exited
    assert (p['stage'], p['sold'], p['lastLimit']) == (0, 0, None) and not {'turn', 'steps'} & set(p) and not ex.s.open()
    whole = (CORE*ASK+FIRST_BUY*FIRST)/23           # the broker and the book keep one average for all shares
    assert p['avg'] == pytest.approx(whole)
    for _ in range(3):
        account.market.tick(ex, 300000)
    assert sum(o.filled for o in sales(ex)) == FIRST_BUY and ex.s.qty == CORE
    account.close(ex, 300000)
    said = swing_alert.closing(account.market.now, datetime.fromisoformat(ex.day+'T15:30:00+09:00'), None)
    assert '나누어 산 주식을 모두 팔았습니다(목표가 익절, +19.3%)' in said and '기본 보유는 그대로 있습니다.' in said, said
    # The next day begins with the first buy. Its part is 30% of the money without the core.
    ex = morning(account, session(3), 182600)
    s = ex.s.session
    assert ex.waited() == 0 and [n for n, *_ in buys(ex)] == [1] and 'coreCash' not in s
    money = ex.s.plan['r5']['amount'] if 'r5' in ex.s.plan else ex.s.basis['r5']['amount']
    assert money == s['cash'] and buys(ex)[0][2] == int(money*.3//(FIRST*1.003))
    account.market.tick(ex, TOUCH)
    mine = h1.traded(ex.s.position)
    assert mine['avg'] == FIRST and mine['entry'] == ex.day and mine['stage'] == 1 and ex.s.position['entry'] == session(1)


def test_the_third_day_counts_without_the_core(account):
    """The core is bought on the first day. The first buy of R10 is not reached on two days."""
    for n in (1, 2):
        ex = morning(account, session(n), approve='h1' if n == 1 else None)
        run_to(account, ex, '09:10:00', '09:10:02', price=182600)
        assert ex.s.position['core']['qty'] == CORE
        run_to(account, ex, '15:15:30', '15:16:00')
        assert not ex.s.late
        account.close(ex, RISE)
    ex = morning(account, session(3))
    assert control(ex.folder/'status.json')['firstBuy']['day'] == 3
    run_to(account, ex, UNTIL)
    assert not ex.s.late
    run_to(account, ex, '15:15:00', '15:15:02', '15:15:04', '15:15:20')
    (price, qty), = bought(ex)
    mine, s = h1.traded(ex.s.position), ex.s.session
    assert ex.s.late and qty == int(s['cash']*.3//(price*1.003)) == mine['qty'] and mine['avg'] == price > RISE
    sound(account, ex)
    account.close(ex, RISE)
    assert [n for n, *_ in buys(morning(account, session(4), RISE))][:2] == [2, 3]


def test_without_a_core_the_days_are_counted_as_before(account):
    seen = []
    for n, price in ((1, RISE), (2, RISE), (3, RISE), (4, TOUCH), (5, 236000), (6, 182600)):
        ex = morning(account, session(n), approve='r10' if n == 1 else None)
        both = [way.waited(account.market.cfg.root, ex.day, 'LIVE/r5', account.market.clock, 'r10') for way in (h1, a1)]
        seen.append(both[0])
        assert both[0] == both[1] == ex.waited() and h1.side(ex.s) is ex.s and h1.traded(ex.s.position) is ex.s.position
        run_to(account, ex, '10:00:00', '10:00:02', '10:00:04', price=TOUCH if n == 4 else 182600)
        account.close(ex, price)
    assert seen[:4] == [0, 1, 2, 2] and seen[5] == 0


# A deep fall

def test_every_place_down_to_the_tenth_stays_within_the_money(account, unlimited):
    first(account)
    for n, price in enumerate((150000, 120000, 100000, 80000, 70000), 2):
        ex = morning(account, session(n), price)
        orders = placed(account, ex, price)
        assert orders[:1] == due(ex)[:1] or not due(ex)
        p = sound(account, ex)
        paid(p)
        assert p['core']['qty'] == CORE
        account.close(ex, price)
        if p['stage'] == 7:
            break
    p = ex.s.position
    spent = p['core']['paid']+sum(paid for *_, paid in p['steps'])
    assert p['stage'] == 7 and sum(paid for *_, paid in p['steps']) <= 8_000_000 and spent*1.001 <= 10_000_000 and ex.s.cash >= 0
    account.broker.begin(3_000_000)
    ex = morning(account, session(8), 70000)
    assert [n for n, *_ in due(ex)] == [8, 9, 10] and placed(account, ex, 70000) == due(ex)
    for n, price in ((8, 50000), (9, 45000)):
        ex = ex if n == 8 else morning(account, session(n), price)
        for _ in range(3):
            account.market.tick(ex, price)
        account.close(ex, price)
    assert ex.s.position['stage'] == 10 and ex.s.position['core']['qty'] == CORE and not sales(ex)


@pytest.fixture
def stocks(world, pair):  # noqa: F811
    """Several stocks that can be approved as H1."""
    def approve(ticker, share):
        cfg = world.cfg(ticker, policy='r10')
        live.confirm(cfg, live_broker(ticker), 'r10', clock=world.clock, calendar=world.calendar, action='approve', share=share, core=20,
                     others=[c for c in world.stocks() if c.ticker != ticker], ask=lambda _: f'{ticker} H1K20 {share}% 상시 승인')
    live_broker = kis.KisBroker
    world.h1 = approve
    return world


def test_two_stocks_keep_their_money_apart(stocks, pair):  # noqa: F811
    world = stocks
    world.morning(FIRST_DAY)
    for ticker in (OCI, SL):
        world.h1(ticker, 50)
    assert many.prepare(world.stocks(), world.clock) == 0
    for clock in ('09:10:01', '09:10:20', '09:11:30', '09:13:00'):
        world.at(clock)
    end(world)
    for ticker in (OCI, SL):
        arm, s = world.arm(ticker), world.book(ticker).state
        assert arm['core'] == 20 and arm['cash'] == 5_000_000 and s.session['coreCash'] == 1_000_000
        mine = s.position['core']
        ask = mine['paid']/mine['qty']
        assert mine['qty'] == int(1_000_000//(ask*1.003)) == world.held[ticker] and s.basis['r5']['amount'] == 4_000_000
    first_core = {t: world.book(t).state.position['core']['qty'] for t in (OCI, SL)}
    for day, part in ((NEXT, .9), (THIRD, .9)):
        pair.following(day)
        for n, ticker in enumerate((OCI, SL)):
            world.at(f'09:01:0{n}', world.move, ticker, r5.limit(world.prices[ticker]*part))
        end(world, '09:03:00', '09:04:00')
        for ticker in (OCI, SL):
            s = world.book(ticker).state
            spent = sum(o['amount']*(1 if o['side'] == '02' else -1) for o in world.orders if o['ticker'] == ticker)
            assert s.position['core']['qty'] == first_core[ticker] and world.held[ticker] == s.qty and 0 < spent <= 5_000_000


# The limits

def test_the_total_limit_sells_nothing_and_a_new_approval_goes_on(account):
    first(account)
    ex = morning(account, session(2), 140000)
    placed(account, ex, 140000)
    account.close(ex, 140000)
    ex = morning(account, session(3), 115000)
    for _ in range(4):
        account.market.tick(ex, 100000)
    assert 'TOTAL' in ex.s.hits and not ex.s.open() and not sales(ex) and not ex.s.exit
    assert control(account.market.cfg.root/'revoked.json')['reason'] == 'TOTAL_LOSS'
    account.close(ex, 100000)
    kept, stage = ex.s.position['core'], ex.s.position['stage']
    account.market.now = datetime.fromisoformat(session(4)+'T08:20:00+09:00')
    account.market.quote(100000)
    account.confirm('h1', 'approve', '010060 H1K20 상시 재승인')
    ex = morning(account, session(4), 100000)
    orders = placed(account, ex, 100000)
    assert not ex.s.hits and orders == due(ex) and orders[0][0] == stage+1 and sound(account, ex)['core'] == kept and not core(ex)


def test_the_day_limit_stops_the_core_and_sells_nothing(account):
    ex = morning(account, approve='r10')
    account.market.tick(ex, TOUCH)
    account.close(ex, TOUCH)
    ex = morning(account, session(2), TOUCH, approve='h1')
    for _ in range(3):
        account.at(ex, '09:02:00', 140000)
    limit = 'DAY' in ex.s.hits
    run_to(account, ex, '09:10:00', '09:20:00', price=140000)
    assert limit == (not core(ex)) and not sales(ex)


# Restarts and lost answers

def state(ex):
    out = asdict(ex.s)
    return digest({k: v for k, v in out.items() if k != 'orders'}), [(o['id'], o['state'], o['filled'], o['amount']) for o in out['orders'].values()]


def test_a_restart_at_any_moment_goes_on_the_same(account):
    scene = [('09:00:10', 182600, 100), ('09:10:00', 182600, 1), ('09:10:02', 182600, 4), ('09:10:04', 182600, 2), ('09:10:10', 184000, 1),
             ('09:10:20', 184000, 1), ('09:11:30', 184000, 9), ('09:20:00', 178000, 5), ('09:20:02', 178000, 100), ('10:00:00', 170000, 100)]
    ex = morning(account, approve='h1')
    for clock, price, size in scene:
        account.at(ex, clock, price, askQty1=size)
        again = account.start()
        assert state(again) == state(ex)
        ex = again
        sound(account, ex)
    assert 0 < ex.s.position['core']['qty'] <= CORE and h1.traded(ex.s.position)['qty'] == FIRST_BUY
    assert sum(o.amount for o in core(ex))*1.003 <= 2_000_000


@pytest.mark.parametrize('lost', ['answer lost', 'never arrived'])
def test_a_core_order_without_an_answer_is_not_sent_again(stocks, lost):
    world = stocks
    world.morning(FIRST_DAY)
    world.h1(SL, 50)
    assert many.prepare(world.stocks(), world.clock) == 0
    world.at('09:01:00')
    world.at('09:05:00', lambda: world.answers.update({('order-cash', SL): lost}))
    for clock in ('09:10:01', '09:10:30', '09:14:00', '09:30:00'):
        world.at(clock)
    world.run()
    mine = [o for o in world.buys(SL) if o.reason == h1.REASON]
    sent = [o for o in world.orders if o['ticker'] == SL and o['side'] == '02' and o['limit'] > r5.limit(world.prices[SL]*.99)]
    s = world.book(SL).state
    assert len(mine) >= 1 and sum(o['filled'] for o in world.orders if o['ticker'] == SL) == world.held[SL]
    if lost == 'answer lost':
        assert len(sent) == 1 and mine[0].state == 'filled' and s.position['core']['qty'] == world.held[SL] and len(mine) == 1
    else:
        assert mine[0].state in ('not_submitted', 'unknown') and sum(o.filled for o in mine) == world.held[SL]
        assert len(mine) == 1 or mine[1].at > mine[0].at


def test_three_refusals_of_the_core_leave_the_first_buy_alone(account, monkeypatch):
    ex = morning(account, approve='h1')
    submit, asked = account.broker.submit, []

    def refuse(side, limit, qty):
        asked.append(limit)
        raise live.h.BrokerRejected('APBK0001')
    monkeypatch.setattr(account.broker, 'submit', refuse)
    for clock in ('09:10:00', '09:11:30', '09:13:00'):
        account.at(ex, clock, 182600)
    assert [o.state for o in core(ex)] == ['rejected']*3 and resting(ex) == [(1, FIRST)] and not ex.s.halt
    ex = account.start()        # the same after a restart: no fourth one, and no block of the buys
    for clock in ('09:14:30', '09:20:00', '10:00:00'):
        account.at(ex, clock, 182600)
    assert len(asked) == 3 == len(core(ex)) and resting(ex) == [(1, FIRST)]
    assert 'BUY_REJECTED' not in control(ex.folder/'status.json')['buyBlocks']
    account.market.tick(ex, TOUCH)
    assert ex.s.qty == FIRST_BUY == h1.traded(ex.s.position)['qty'] and 'core' not in ex.s.position
    account.close(ex, TOUCH)
    monkeypatch.setattr(account.broker, 'submit', submit)
    ex = morning(account, session(2), 182600)
    run_to(account, ex, '09:10:00', '09:10:02', price=182600)
    assert sound(account, ex)['core']['qty'] > 0 and h1.traded(ex.s.position)['qty'] == FIRST_BUY


def test_three_refusals_of_the_places_rest_the_core_too(account):
    ex = morning(account, approve='h1')
    for n in range(3):      # of earlier ladders of this day
        ex.ledger.log('intent', id=f'old-{n}', side=BUY, stage=1, limit=FIRST, qty=1, reason=None, plan=-1)
        ex.ledger.log('closed', id=f'old-{n}', state='rejected', brokerCode='APBK0001')
    run_to(account, ex, '09:10:00', '09:20:00', price=182600)
    assert not core(ex) and 'BUY_REJECTED' in control(ex.folder/'status.json')['buyBlocks']


def test_the_name_stays_after_the_approval_ended(account):
    first(account)
    account.market.now = account.market.now.replace(hour=18)
    approval.invalidate(account.market.cfg.root, account.market.now, 'REVOKED')
    for n in (2, 3):
        ex = morning(account, session(n), prepare=False)
        status = control(ex.folder/'status.json')
        assert status['way'] == 'H1K20' and status['core']['qty'] == CORE and not buys(ex)
        account.close(ex, 182600)
    ex = morning(account, session(4), approve='r10')
    assert 'way' not in control(ex.folder/'status.json')


def test_an_order_left_overnight_ends_as_a_part(account):
    ex = morning(account, approve='h1')
    run_to(account, ex, '09:10:00', price=182600, askQty1=1)
    account.at(ex, '09:10:02', 182600, askQty1=3)
    some = ex.s.position['core']['qty']
    assert some < CORE and ex.s.open(BUY)       # and now the computer is off until the next morning
    ex = morning(account, session(2))
    run_to(account, ex, '09:10:00', '09:30:00', price=182600)
    assert sound(account, ex)['core']['qty'] == some and not core(ex) and resting(ex) == [(1, FIRST)]


# Splits

@pytest.mark.parametrize('both', [True, False])
def test_after_a_split_nothing_is_bought_or_sold(account, both):
    if both:
        first(account)
    else:
        ex = morning(account, approve='h1')
        run_to(account, ex, '09:10:00', '09:10:02', price=182600)
        account.close(ex, 182600)
    ex = morning(account, session(2), 178800)
    account.market.tick(ex, 35800, changePct=0)
    account.market.tick(ex, 35800, changePct=0)
    assert ex.s.hits == ['REBASED'] and not ex.s.open() and not ex.levels(ex.s)['target']
    account.close(ex, 35800)
    ex = morning(account, session(3), 35800)
    for price in (30000, 700000):
        account.market.tick(ex, price)
    assert ex.s.hits == ['REBASED'] and not ex.s.orders and ex.s.position['core']['qty'] == CORE


# By hand, and other approvals

@pytest.mark.parametrize('qty', [4, FIRST_BUY, FIRST_BUY+3, FIRST_BUY+CORE])
def test_a_sale_by_hand_takes_the_shares_of_r10_first(account, monkeypatch, capsys, qty):
    monkeypatch.setattr(sys.stdout, 'isatty', lambda: True)
    first(account)
    ex = morning(account, session(2), 182000)
    trade = app(ex, monkeypatch)
    account.at(ex, '09:31:00', 182000)
    trade(SELL, qty, 182000)
    for _ in range(12):
        account.market.tick(ex, 182000)
    assert ex.s.halt['reason'] == 'MISMATCH'
    account.auction(ex, '15:32:01', 182000)
    settle(account, FIRST_BUY+CORE-qty)
    ex = account.start()
    p = ex.s.position
    if qty == FIRST_BUY+CORE:       # nothing is left, so the next approval buys a core again, as its screen says
        assert p is None
        account.market.now = datetime.fromisoformat(session(3)+'T08:20:00+09:00')
        account.market.quote(182600)
        capsys.readouterr()
        account.confirm('h1', 'approve')
        shown = capsys.readouterr().out
        assert '승인 뒤 첫 거래일, 장 시작 10분 뒤에 이 종목 기준 금액의 20%만큼을' in shown and '이미 있습니다' not in shown
        ex = morning(account, session(3), 182600)
        money = ex.s.session['coreCash']
        assert money == int(ex.s.session['capitalCap']*.2)
        run_to(account, ex, '09:10:00', '09:10:02', price=182600)
        n = int(money//(ASK*1.003))
        assert n and ex.s.position['core'] == dict(qty=n, paid=n*ASK, entry=session(3))
        return
    left = h1.traded(p)
    assert p['qty'] == FIRST_BUY+CORE-qty and p['core']['qty'] == min(CORE, p['qty']) and (left['qty'] if left else 0) == max(0, FIRST_BUY-qty)
    assert p['core']['paid']/p['core']['qty'] == ASK and p['avg'] == pytest.approx((CORE*ASK+FIRST_BUY*FIRST)/23)
    assert p['stage'] == bool(left)
    account.market.now = datetime.fromisoformat(session(3)+'T08:20:00+09:00')
    account.market.quote(182600)
    account.confirm('h1', 'approve')
    ex = morning(account, session(3), 182600)
    run_to(account, ex, '09:10:00', '09:20:00', price=182600)
    assert not ex.s.halt and not core(ex) and buys(ex)[0][0] == (2 if left else 1)      # the core is never filled up


def test_shares_bought_by_hand_belong_to_r10(account, monkeypatch):
    first(account)
    ex = morning(account, session(2), 182000)
    trade = app(ex, monkeypatch)
    account.at(ex, '09:31:00', 182000)
    trade(BUY, 2, 182000)
    for _ in range(12):
        account.market.tick(ex, 182000)
    account.auction(ex, '15:32:01', 182000)
    settle(account, FIRST_BUY+CORE+2)
    p = account.start().s.position
    assert p['core']['qty'] == CORE and h1.traded(p)['qty'] == FIRST_BUY+2
    assert h1.traded(p)['avg'] == pytest.approx((FIRST_BUY*FIRST+2*182000)/(FIRST_BUY+2))


def test_h1_on_shares_of_r10_and_back(account, monkeypatch, capsys):
    """R10 shares go on as they are. Then an approval of R10 alone keeps the core and buys no new one, and neither does H1 again."""
    monkeypatch.setattr(sys.stdout, 'isatty', lambda: True)
    ex = morning(account, approve='r10')
    account.market.tick(ex, TOUCH)
    assert ex.s.qty == 16 and 'core' not in ex.s.position       # 30% of the whole amount
    account.close(ex, TOUCH)
    ex = morning(account, session(2), 178800, approve='h1')
    assert [n for n, *_ in buys(ex)][:2] == [2, 3] and ex.s.session['coreCash'] == pytest.approx(ex.s.session['capitalCap']*.2, abs=1)
    plan = ex.s.plans
    run_to(account, ex, '09:10:00', '09:10:02', price=178800)
    p, mine = sound(account, ex), h1.traded(ex.s.position)
    assert p['core']['qty'] == 11 and (mine['qty'], mine['avg'], mine['stage'], mine['entry']) == (16, FIRST, 1, session(1))
    assert ex.s.plans == plan and ex.levels(ex.s)['target']['price'] == TARGETS[0]
    account.close(ex, 178800)
    ex = morning(account, session(3), 178800, approve='r10')
    run_to(account, ex, '09:10:00', '09:20:00', price=178800)
    assert 'core' not in live.standing(replace(ex.cfg, policy='r10'), account.market.now)['rules'] and not core(ex) and 'coreCash' not in ex.s.session
    for _ in range(16):
        account.market.tick(ex, 232000)     # the last third waits for 233,500, which is above the limit of the day
    account.close(ex, 232000)
    assert ex.s.qty == 16
    ex = morning(account, session(4), 232000)
    for _ in range(8):
        account.market.tick(ex, 236000)
    assert ex.s.qty == 11 == ex.s.position['core']['qty'] and ex.s.exited and sum(o.filled for o in sales(ex)) == 5
    assert approval.way_name('r10', OCI) == 'R10O1'
    account.close(ex, 236000)
    kept = dict(ex.s.position['core'])
    capsys.readouterr()
    ex = morning(account, session(5), 182600, approve='h1')
    assert '기본 보유 11주가 이미 있습니다. 그대로 들고 가고 새로 더 사지 않습니다.' in capsys.readouterr().out
    run_to(account, ex, '09:10:00', '09:20:00', price=182600)
    assert ex.s.session['way'] == 'H1K20' and 'coreCash' not in ex.s.session and not core(ex) and resting(ex) == [(1, FIRST)]
    assert sound(account, ex)['core'] == kept


def test_the_core_alone_is_kept_by_an_approval_of_r10(account):
    ex = morning(account, approve='h1')
    run_to(account, ex, '09:10:00', '09:10:02', price=182600)
    account.close(ex, 182600)
    ex = morning(account, session(2), approve='r10')
    assert resting(ex) == [(1, FIRST)] and sound(account, ex)['core']['qty'] == CORE
    for _ in range(4):
        account.market.tick(ex, 236000)
    assert not sales(ex) and ex.s.qty == CORE


@pytest.mark.parametrize('policy', ['r5', 'r6', 'r7', 'a1'])
def test_another_policy_is_refused_while_there_is_a_core(account, policy):
    first(account)
    account.market.now = datetime.fromisoformat(session(2)+'T08:20:00+09:00')
    account.market.quote(182600)
    before = (account.market.cfg.root/'standing-r10.json').read_bytes()
    with pytest.raises(SystemExit, match='기본 보유'):
        account.confirm(policy, 'approve')
    assert (account.market.cfg.root/'standing-r10.json').read_bytes() == before
    assert not (account.market.cfg.root/approval.STANDING[policy]).exists()


def test_after_the_approval_is_taken_back_the_shares_are_still_looked_after(account):
    first(account)
    account.market.now = account.market.now.replace(hour=18)
    approval.invalidate(account.market.cfg.root, account.market.now, 'USER')
    m = account.market
    m.now, m.prior = datetime.fromisoformat(session(2)+'T09:00:00+09:00'), 182600
    m.quote(182600)
    ex = account.start()
    ex.tick()
    account.at(ex, '09:12:00', 182600)
    assert ex.s.session and not ex.s.open(BUY)
    for _ in range(16):
        account.market.tick(ex, 236000)
    assert ex.s.qty == CORE and sum(o.filled for o in sales(ex)) == FIRST_BUY


def test_shares_of_another_policy_go_first(account):
    ex = morning(account, approve='r7')
    account.market.tick(ex, TOUCH)
    account.close(ex, TOUCH)
    ex = morning(account, session(2), 176000, approve='h1')
    run_to(account, ex, '09:10:00', '09:30:00', price=176000)
    assert 'coreCash' not in ex.s.session and not core(ex) and ex.s.position['r5']['policy'] == 'r7'


# Nothing sells it

@pytest.mark.parametrize('seed', range(6))
def test_no_way_sells_the_core(account, seed):
    """Random prices, sizes, restarts, limits, plans and approvals. The core never shrinks within any of it."""
    luck = random.Random(seed)
    m, price, had, last = account.market, 182600, 0, 0
    for n in range(1, 13):
        root = m.cfg.root
        given = n == 1 or (root/'revoked.json').exists() or luck.random() < .15
        m.now, m.prior = datetime.fromisoformat(session(n)+'T08:20:00+09:00'), price
        m.quote(price)
        if given and luck.random() < .9 or n == 1:
            way = 'h1' if n == 1 or luck.random() < .7 else 'r10'
            try:
                account.confirm(way, 'approve')
            except SystemExit:
                account.confirm(way, 'approve', f'010060 {dict(h1="H1K20", r10="R10")[way]} 상시 재승인')
        try:
            policy = live.standing_policy(root, m.clock)
        except Exception:
            policy = None
        status = luck.choice(['ALLOW']*5+['WAIT', None])
        if status:
            write_plan(day=session(n), prior=price, **{**PLAN, 'status': status})
        m.now = m.now.replace(hour=9, minute=0)
        m.quote(price)
        try:
            account.confirm(policy, 'prepare')
        except (SystemExit, AssertionError, ValueError, KeyError):
            pass
        ex = account.start()
        drift = luck.choice([-.012, -.004, 0, .004, .012])
        for step in range(45):
            price = r5.limit(max(20000, price*(1+luck.gauss(drift, .008))))
            price = min(max(price, r5.limit(m.prior*.71)), r5.limit(m.prior*1.29))
            if luck.random() < .1:
                ex = account.start()
            m.tick(ex, price, wait=luck.choice([2, 2, 12, 70, 600 if m.now.hour < 14 else 2]),
                   askQty1=luck.choice([1, 3, 100]), bidQty1=luck.choice([1, 3, 100]))
            now = ((ex.s.position or {}).get('core') or {}).get('qty', 0)
            book = account.broker._load()       # it can know a fill that the book of the program reads on the next pass
            assert now >= had and book['qty'] >= now and not ex.s.halt and book['cash'] >= -1, (seed, n, step)
            had = now
        if ex.s.session:
            account.close(ex, price)
            had = ((ex.s.position or {}).get('core') or {}).get('qty', 0)
            sound(account, ex)
        last = max(last, had)
    assert last == had > 0


def test_the_last_guard(account):
    first(account)
    ex = morning(account, session(2), 182000)
    before = len(ex.s.orders)
    for qty in (FIRST_BUY+1, FIRST_BUY+CORE):
        assert ex.send(SELL, None, 181000, qty, 'DAY') is False
    assert len(ex.s.orders) == before and ex.notes['core_kept'] and ex.spare() == FIRST_BUY
    ex.ledger.log('exit', reason='STOP')        # no rule of R10 does this
    for _ in range(4):
        account.market.tick(ex, 170000)
    assert ex.s.qty == CORE and ex.s.position['core']['qty'] == CORE


# A new version

def test_a_new_version_takes_over_both_sides(account):
    """The guard of a release replays the ledger and compares it with the status of the running version."""
    ex = first(account)
    root, held = account.market.cfg.root, ex.s.position
    record = last_live(root, '2099-01-01')
    assert (record['position']['qty'], record['core']['qty'], ex.s.session['date']) == (FIRST_BUY+CORE, CORE, session(1))

    def carried(record):
        return guard.carried_position(root, record, ['LIVE/r5'], 'r10', account.market.clock)
    assert carried(record) == held
    for core in ({}, dict(core=dict(qty=CORE-1))):
        with pytest.raises(guard.GuardError, match='HOLDING_REPLAY'):
            carried({**{k: v for k, v in record.items() if k != 'core'}, **core})
