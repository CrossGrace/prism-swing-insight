"""R7: most of the money at the first price, the sixth price sells everything, and shares that are ahead stay up to forty days.

The same made-up prices and pretend broker as tests/test_swing_live_r6.py: no network, model or approval file.
"""
from copy import deepcopy
from dataclasses import replace
from datetime import date, datetime, timedelta
from fractions import Fraction
import random
import re
import sys
from pathlib import Path

import pytest

from mi_service.store import encode
from tests.test_swing_live_executor import market  # noqa: F401
from tests.test_swing_live_r5 import DAY, r5_market, terms, write_plan  # noqa: F401
from tests.test_swing_live_r6 import PLAN, SIXTH, Account, account, alarm_folder, resting, sales  # noqa: F401
from tools import swing_alert, swing_live_executor as live, swing_live_ledger, swing_live_r5 as r5, swing_live_r6 as r6, swing_live_r7 as r7
from tools import swing_paper_diff, swing_preflight
from tools.pointb_local import save
from tools.swing_live_broker import NotSubmitted
from tools.swing_live_ledger import BUY, SELL, control
from tools.swing_live_policy import engine

FIRST = 178800                      # between the first and the second price
UP, DOWN = 184000, 176000           # ahead and not ahead after costs


@pytest.fixture(autouse=True)
def remembered(monkeypatch):
    """The same question to the paper engine starts Node only once."""
    known = {}

    def ask(op, **data):
        key = op, encode(data)
        if key not in known:
            known[key] = engine(op, **data)
        return deepcopy(known[key])
    monkeypatch.setattr(live, 'engine', ask)


def session(n):
    """The n-th trading day of the shares. The pretend calendar trades every day."""
    return (date.fromisoformat(DAY)+timedelta(n-1)).isoformat()


def on(account, n, price=UP, policy='r7', bought=FIRST, approve=None, **plan):
    """Buy on the first day, and start the program on the n-th."""
    ex = account.morning(approve=policy, **plan)
    account.market.tick(ex, bought)
    assert ex.s.qty and not sales(ex)
    account.close(ex, bought)
    ex = account.morning(session(n), price, approve=approve, **plan)
    assert ex.s.session['age'] == n-1 and ex.s.qty
    return ex


def last_minutes(account, ex, *prices, end='15:21:00'):
    """Quotes at 15:09, 15:10 and in the last minutes, then the closing auction."""
    for i, price in enumerate(prices):
        account.at(ex, ('15:09:50', '15:10:01', '15:15:00', '15:19:02', '15:19:30', '15:19:56')[i-len(prices)], price)
        assert not sales(ex)
    for clock in ('15:20:01', '15:20:30', end, '15:21:10', '15:25:00'):
        account.auction(ex, clock, prices[-1])


def sold_at_the_close(ex):
    return [(o.reason, o.qty, o.state) for o in sales(ex)] == [('TIME', ex.s.qty, 'accepted')]


def kept(account, ex, price):
    """No order, no reason to sell, and still there the next morning."""
    assert not ex.s.exit and not ex.s.open() and not sales(ex)
    held = ex.s.qty
    account.auction(ex, '15:32:01', price)
    assert ex.s.ended and ex.s.qty == held and 'unsold' not in ex.ledger.events[-1]
    assert control(ex.folder/'status.json')['unsold'] is False


# The money and the five buys

def test_the_fixed_money_and_five_buys(account):
    ex = account.morning(approve='r7', weights=[1, 2, 3, 4, 5, 60])
    unit = 1+ex.s.session['fee']+ex.s.session['slip']
    prices = [178900, 177100, 175200, 173400, 171600]
    assert [(o.stage, o.limit, o.qty) for o in ex.s.open(BUY)] == [
        (i+1, price, int(10_000_000*r7.MONEY[i]/100//(price*unit))) for i, price in enumerate(prices)]
    assert ex.policy == 'r7' and ex.ledger.book == 'LIVE/r5' and 'aboveAverage' not in ex.s.session
    for price in (171500, SIXTH+100):
        account.market.tick(ex, price)
    assert ex.s.position['stage'] == 5 and not resting(ex) and not sales(ex)
    account.market.tick(ex, SIXTH)
    account.market.tick(ex, SIXTH)
    assert [o.reason for o in sales(ex)] == ['STOP'] and not ex.s.qty and ex.s.exited


@pytest.mark.parametrize('held', [False, True])
@pytest.mark.parametrize('said', ['nothing', 'the plan', 'the other session'])
def test_the_status_names_the_ai_that_holds_back_the_buys(account, monkeypatch, said, held):
    """The pages and the phone read this reason. Before, the day looked like one on which orders could go out."""
    def answers():
        return dict(status='WAIT' if said == 'the plan' else 'ALLOW', veto=True)
    warned = dict(answer=dict(action='AVOID', risk='HIGH')) if said == 'the other session' else None
    if held:
        ex = account.morning(approve='r7')
        account.market.tick(ex, FIRST)
        account.close(ex, FIRST)
    monkeypatch.setattr(r5.selected_paper, 'opinion', lambda *_: warned)
    ex = account.morning(session(2) if held else DAY, 178800 if held else 182600, approve='r7', **answers())
    status = control(ex.folder/'status.json')
    assert status['buyBlocks'] == ([] if said == 'nothing' else ['DECISION']) and bool(ex.s.qty) == held
    assert bool(ex.s.open(BUY)) == ex.authorized(BUY) == (said == 'nothing')
    # The sixth price still sells what is held.
    account.market.tick(ex, SIXTH-100)
    account.market.tick(ex, SIXTH-100)
    assert bool(sales(ex)) == (held or said == 'nothing') and not ex.s.qty


def test_the_money_follows_the_marked_equity_and_the_cash(account):
    ex = on(account, 2, 178800)
    equity, unit = ex.s.session['cash']+ex.s.qty*178800, 1+ex.s.session['fee']+ex.s.session['slip']
    assert [(o.stage, o.qty) for o in ex.s.open(BUY)] == [(n, int(equity*r7.MONEY[n-1]/100//(limit*unit))) for n, limit in resting(ex)]
    assert len(resting(ex)) == 4
    plan = dict(terms(**PLAN), policy='r7', weights=[*r7.MONEY, 1])
    poor = r6.ladder(dict(priorCompleteClose=100000, allow=True, plan=plan), dict(cash=500_000, shares=95, position=None), 0, 0)
    assert [b['qty'] for b in poor['buys']] == [5]          # 14% of ten million, but half a million of cash


def test_a_step_below_one_share_ends_the_ladder_of_the_day_as_in_r5(account):
    """3% is less than one share at the second price and more than one at the fourth. R5 and the paper engine stop there."""
    cash = round(174_500*100/r7.MONEY[1])
    account.broker.begin(cash)
    ex = account.morning(approve='r7')
    costs = ex.s.session['fee'], ex.s.session['slip']
    assert cash*r7.MONEY[3]/100 > 173400*(1+sum(costs)) and [stage for stage, _ in resting(ex)] == [1]
    row = dict(priorCompleteClose=182600, allow=True, plan=dict(terms(**PLAN), weights=[*r7.MONEY, 1]))
    assert ex.s.plan['buys'] == r5.ladder(row, dict(cash=cash, shares=0, position=None), *costs)['buys']
    account.market.tick(ex, 171500)
    assert ex.s.position['stage'] == 1 and ex.levels(ex.s)['stop'] == SIXTH
    account.close(ex, 178800)
    account.broker.begin(cash)                              # more money: the next morning asks again
    ex = account.morning(session(2), 178800)
    assert [stage for stage, _ in resting(ex)] == [2, 3, 4, 5]
    for _ in range(2):
        account.market.tick(ex, SIXTH)
    assert not ex.s.qty and [o.reason for o in sales(ex)] == ['STOP']


def test_no_take_profit_even_when_the_plan_has_one(account):
    ex = account.morning(approve='r7', targets=[3, 5, 7])
    account.market.tick(ex, FIRST)
    account.market.tick(ex, 200000)
    assert ex.levels(ex.s)['target'] is None and not sales(ex) and ex.s.qty


# The sixth price sells everything, all the time

@pytest.mark.parametrize('n,how', [(2, ''), (10, ''), (11, ''), (25, 'restart'), (25, 'no plan'), (39, ''), (40, ''), (38, 'no approval'), (40, 'no approval')])
def test_the_sixth_price_sells_on_every_day(account, n, how):
    ex = on(account, n, 175500)
    if how == 'restart':
        ex = account.start()
    elif how:
        account.close(ex, 175500)
        m = account.market
        m.now, m.prior = datetime.fromisoformat(session(n+1)+'T09:00:00+09:00'), 175500
        m.quote(175500, changePct=0)
        if how == 'no approval':
            write_plan(day=session(n+1), prior=175500, **PLAN)
            live.invalidate(m.cfg.root, m.now, 'REVOKED')
        ex = account.start()
        ex.tick()
        assert ex.s.session and ex.policy == 'r7' and not resting(ex)
    late = how == 'no approval' and n == 40        # day 41 sells what is left before it looks at any price
    account.market.tick(ex, SIXTH+100)
    assert bool(sales(ex)) is late
    for _ in range(4):
        account.market.tick(ex, SIXTH, wait=11)
    assert not ex.s.qty and {o.reason for o in sales(ex)} == {'TIME' if late else 'STOP'}


@pytest.mark.parametrize('clock', ['15:12:00', '15:19:30'])
def test_the_sixth_price_does_not_wait_for_the_close(account, clock):
    ex = on(account, 12)
    account.at(ex, '15:10:01', UP)
    account.at(ex, clock, SIXTH)
    assert [o.reason for o in sales(ex)] == ['STOP']


# Ahead after costs

def exact(position, price, fee, tax):
    f = lambda x: Fraction(str(x))  # noqa: E731
    return position['qty']*price*(1-f('0.00222'))*(1-f(fee)-f(tax)) > position['qty']*f(position['avg'])*(1+f(fee))


def test_one_won_decides(account):
    costs, rnd, seen = engine('costs'), random.Random(7), set()
    for _ in range(300):
        position = dict(qty=rnd.randint(1, 90), avg=rnd.randrange(50_000, 400_000, 50))
        price = int(position['avg']*(1+costs['fee'])/(1-r7.LESS)/(1-costs['fee']-costs['tax']))+1
        assert exact(position, price, costs['fee'], costs['tax']) and not exact(position, price-1, costs['fee'], costs['tax'])
        assert r7.ahead(position, price, costs['fee'], costs['tax']) and not r7.ahead(position, price-1, costs['fee'], costs['tax'])
        seen.add(round(price/position['avg'], 3))
    assert min(seen) > 1.003        # all the costs are in it
    assert not r7.ahead(dict(qty=3, avg=1000), 1000/(1-r7.LESS), 0, 0)      # exactly the same is not ahead


@pytest.mark.parametrize('step', [0, -100])
def test_one_tick_decides_in_the_program(account, step):
    ex = on(account, 10)
    s = ex.s.session
    edge = next(p for p in range(170000, 190000, 100) if exact(ex.s.position, p, s['fee'], s['tax']))
    last_minutes(account, ex, UP, edge+step)
    if step:
        assert sold_at_the_close(ex)
    else:
        kept(account, ex, edge)


# Days ten to thirty-nine

@pytest.mark.parametrize('n', [10, 11, 20, 39])
def test_ahead_at_the_close_sends_nothing(account, n):
    ex = on(account, n)
    last_minutes(account, ex, UP, UP, UP, UP, UP, UP)
    kept(account, ex, UP)
    assert not [o for o in ex.s.orders.values() if o.side == SELL]


@pytest.mark.parametrize('n', [10, 20, 39])
def test_behind_at_the_close_is_sold_in_the_auction(account, n):
    ex = on(account, n)
    last_minutes(account, ex, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN)
    assert sold_at_the_close(ex)
    account.fill(ex.s.qty, DOWN)
    account.auction(ex, '15:30:05', DOWN)
    assert not ex.s.qty and ex.s.exited


def test_day_nine_is_not_looked_at(account):
    ex = on(account, 9)
    last_minutes(account, ex, DOWN, DOWN, DOWN)
    kept(account, ex, DOWN)
    assert ex.s.seen is None and control(ex.folder/'status.json')['unseen'] is False


@pytest.mark.parametrize('prices,stays', [((DOWN, DOWN, UP), True), ((UP, UP, DOWN), False), ((DOWN, UP, DOWN), False), ((UP, DOWN, UP), True)])
def test_the_last_price_decides(account, prices, stays):
    ex = on(account, 14)
    last_minutes(account, ex, *prices)
    if stays:
        kept(account, ex, prices[-1])
    else:
        assert sold_at_the_close(ex)


def test_ahead_for_ten_days_and_behind_on_the_twentieth(account):
    ex = on(account, 10)
    for n in range(11, 21):
        last_minutes(account, ex, UP, UP)
        kept(account, ex, UP)
        ex = account.morning(session(n), UP)
        assert not resting(ex)
    last_minutes(account, ex, UP, DOWN)
    assert sold_at_the_close(ex) and ex.s.session['age'] == 19


def test_no_buys_after_the_tenth_day(account):
    ex = on(account, 10, 178800)
    assert [stage for stage, _ in resting(ex)] == [2, 3, 4, 5]        # the tenth day still buys
    account.at(ex, '15:09:50', UP)
    assert resting(ex)
    account.at(ex, '15:10:01', UP)
    account.at(ex, '15:10:03', UP)
    assert not resting(ex)
    last_minutes(account, ex, UP, UP)
    account.auction(ex, '15:32:01', UP)
    ex = account.morning(session(11), 178800)
    held = ex.s.qty
    for price in (177000, 173000, 170000):
        account.market.tick(ex, price)
    assert ex.row['allow'] and ex.s.qty == held and not [o for o in ex.s.orders.values() if o.side == BUY]
    assert ex.buy_blocks(600) == ['HOLD_ONLY'] and control(ex.folder/'status.json')['buyBlocks'] == ['HOLD_ONLY']
    assert not ex.authorized(BUY)


def test_buys_are_withdrawn_on_the_tenth_day_even_while_the_records_disagree(account, monkeypatch):
    ex = on(account, 10, 178800)
    assert resting(ex)
    monkeypatch.setattr(ex.broker, 'holdings', lambda: 1/0)
    account.at(ex, '15:10:01', UP)
    assert ex.ok is None and all(o.cancel for o in ex.s.open(BUY))


# The fortieth day

@pytest.mark.parametrize('price', [UP, DOWN])
def test_the_fortieth_day_sells_everything(account, price):
    ex = on(account, 40)
    last_minutes(account, ex, *[price]*6)
    assert sold_at_the_close(ex)


def test_what_the_fortieth_day_left_is_sold_the_next_morning(account):
    ex = on(account, 41)
    assert [o.reason for o in sales(ex)] == ['TIME']
    account.market.tick(ex, UP)
    assert not ex.s.qty


def test_the_fortieth_day_sells_from_1510_on_when_anything_is_odd(account):
    ex = on(account, 40)
    account.at(ex, '15:10:01', UP)
    account.at(ex, '15:15:00', UP, vi=True)
    assert ex.s.exit == 'TIME'
    account.at(ex, '15:16:00', UP)
    account.at(ex, '15:16:10', UP)
    assert [o.reason for o in sales(ex)] == ['TIME'] and not ex.s.qty


# No normal quote in the last minute

FAULTS = dict(stale={}, missing=dict.fromkeys(('bid1', 'ask1', 'bidQty1', 'askQty1')), vi=dict(vi=True), halted=dict(halted=True), unknown=dict(halted=None))


@pytest.mark.parametrize('fault', FAULTS)
@pytest.mark.parametrize('n', [10, 25])
def test_without_a_price_nothing_is_sold_and_the_user_is_told(account, n, fault):
    ex, told = on(account, n), []
    ex.alert = lambda at: told.append(swing_alert.executor(at, True).get('live.unseen'))
    account.at(ex, '15:15:00', DOWN)
    account.at(ex, '15:16:00', DOWN)
    stamp = account.market.now.isoformat()
    for clock in ('15:18:00', '15:19:05', '15:19:30', '15:19:58'):
        account.at(ex, clock, DOWN, **(dict(tradeAt=stamp, receivedAt=stamp, bookAt=stamp) if fault == 'stale' else FAULTS[fault]))
    for clock in ('15:20:01', '15:21:00', '15:25:00'):
        account.auction(ex, clock, DOWN)
    assert ex.s.seen is None and not ex.s.exit and not sales(ex)
    assert len(told) == 1 and '다음 거래일 마감에 다시 봅니다' in told[0]
    account.auction(ex, '15:32:01', DOWN)
    status = control(ex.folder/'status.json')
    assert ex.s.ended and ex.s.qty and status['unseen'] is True and status['unsold'] is False
    assert 'live.unseen' in swing_alert.ONCE
    ex = account.morning(session(n+1), DOWN)        # and the next close decides
    assert not sales(ex) and control(ex.folder/'status.json')['unseen'] is False
    last_minutes(account, ex, DOWN, DOWN)
    assert sold_at_the_close(ex)


def test_an_earlier_price_of_the_last_minute_still_counts(account):
    ex = on(account, 12)
    account.at(ex, '15:19:03', DOWN)
    for clock in ('15:19:20', '15:19:50'):
        account.at(ex, clock, UP, vi=True)
    for clock in ('15:20:05', '15:21:00', '15:21:10'):
        account.auction(ex, clock, DOWN)
    assert ex.s.seen == DOWN and sold_at_the_close(ex)


def test_a_quiet_stock_has_a_price(account):
    """No trade for three minutes, but the order book moves."""
    ex = on(account, 12)
    account.at(ex, '15:16:30', DOWN)
    stamp = account.market.now.isoformat()
    clock = datetime.fromisoformat(session(12)+'T15:19:30+09:00').isoformat()
    account.at(ex, '15:19:30', DOWN, tradeAt=stamp, receivedAt=stamp, bookAt=clock)
    assert ex.s.seen == DOWN


@pytest.mark.parametrize('fault', ['stale', 'vi', 'halted'])
def test_without_a_price_the_fortieth_day_sells_like_r6(account, fault):
    ex = on(account, 40)
    account.at(ex, '15:14:00', UP)
    stamp = account.market.now.isoformat()
    for clock in ('15:15:30', '15:18:00', '15:19:30', '15:20:30'):
        account.at(ex, clock, UP, tradeAt=stamp, receivedAt=stamp, bookAt=stamp, **FAULTS[fault])
    assert ex.s.exit == 'TIME'
    for clock in ('15:21:10', '15:22:00'):
        account.auction(ex, clock, UP)
    assert [o.state for o in sales(ex)] == ['accepted']


@pytest.mark.parametrize('n', [15, 40])
def test_a_halt_in_the_auction_leaves_the_decided_sale_to_the_next_morning(account, n):
    ex = on(account, n)
    account.at(ex, '15:10:01', DOWN)
    account.at(ex, '15:19:30', DOWN)
    for clock in ('15:20:05', '15:21:00', '15:25:00', '15:32:01'):
        account.auction(ex, clock, DOWN, halted=True)
    assert not sales(ex) and ex.s.ended and control(ex.folder/'status.json')['unsold'] is True
    ex = account.morning(session(n+1), DOWN)
    assert [o.reason for o in sales(ex)] == ['TIME'] and not resting(ex)
    account.market.tick(ex, DOWN)
    assert not ex.s.qty


# Where the closing auction cannot take the order, a loss in the last minute is sold at once

@pytest.mark.parametrize('why', ['switch', 'calendar'])
@pytest.mark.parametrize('price', [UP, DOWN])
def test_no_auction(account, why, price):
    ex = on(account, 12)
    if why == 'switch':
        (account.market.cfg.root/live.NO_AUCTION_SELL).touch()
    else:
        ex.session = dict(ex.session, continuousEnd=None)
    account.at(ex, '15:10:01', price)
    account.at(ex, '15:18:58', price)
    assert not ex.s.exit and not sales(ex)
    account.at(ex, '15:19:02', price)
    account.at(ex, '15:19:20', price)
    assert [o.reason for o in sales(ex)] == ['TIME']*(price == DOWN) and bool(ex.s.qty) is (price == UP)


def test_a_shorter_day_looks_in_its_own_last_minute(account):
    """A day that ends at 13:00: continuous trading ends at 12:50."""
    ex = on(account, 12)
    old = ex.calendar

    def short(now):
        previous, today, after = old(now)
        return previous, dict(today, close='13:00', continuousEnd='12:50'), after
    ex = live.Executor(account.market.cfg, live.LIVE, account.broker, clock=account.market.clock, calendar=short)
    account.at(ex, '12:48:58', DOWN)
    assert ex.s.seen is None
    account.at(ex, '12:49:30', DOWN)
    assert ex.s.seen == DOWN and not sales(ex)
    account.at(ex, '12:51:00', DOWN, vi=None, auction=dict(phase='A', price=DOWN, qty=1))
    account.at(ex, '12:51:05', DOWN, vi=None, auction=dict(phase='A', price=DOWN, qty=1))
    assert [o.reason for o in sales(ex)] == ['TIME']


# Restarts, lost answers and limits

@pytest.mark.parametrize('price', [UP, DOWN])
def test_restarts_decide_the_same(account, price):
    ex = on(account, 13)
    for clock in ('15:10:01', '15:18:00', '15:19:40'):
        account.at(ex, clock, price)
        ex = account.start()
        assert not ex.s.exit and not sales(ex)
    for clock in ('15:20:05', '15:21:00', '15:21:10', '15:24:00'):
        account.auction(ex, clock, DOWN if price == UP else UP)      # the auction itself does not change the answer
        ex = account.start()
    assert ex.s.seen == price
    assert sold_at_the_close(ex) if price == DOWN else not ex.s.orders


def test_down_through_the_last_minute_means_no_price(account):
    ex = on(account, 13)
    account.at(ex, '15:18:00', DOWN)
    ex = account.start()
    for clock in ('15:20:30', '15:21:00'):
        account.auction(ex, clock, DOWN)
    assert not ex.s.exit and not sales(ex) and control(ex.folder/'status.json')['unseen'] is True


def test_records_that_come_back_in_the_auction(account, monkeypatch):
    """The price of the last minute is kept while the balance cannot be read, and the sale waits for the balance."""
    ex = on(account, 13)
    account.at(ex, '15:10:01', DOWN)
    with monkeypatch.context() as broken:
        broken.setattr(ex.broker, 'holdings', lambda: 1/0)
        ex.checked = None
        for clock in ('15:18:00', '15:19:30', '15:19:50'):
            account.at(ex, clock, DOWN)
        account.auction(ex, '15:21:00', DOWN)
        assert ex.ok is None and ex.s.exit == 'TIME' and not sales(ex)
    account.auction(ex, '15:22:00', DOWN)
    account.auction(ex, '15:22:02', DOWN)
    assert sold_at_the_close(ex)


@pytest.mark.parametrize('arrived', [True, False])
def test_an_unanswered_sale_is_never_blindly_repeated(account, monkeypatch, arrived):
    ex = on(account, 13)
    account.at(ex, '15:19:30', DOWN)
    submit, calls = ex.broker.submit, []

    def lost_answer(*args):
        calls.append(args)
        if arrived:
            submit(*args)
        raise TimeoutError
    monkeypatch.setattr(ex.broker, 'submit', lost_answer)
    account.auction(ex, '15:21:00', DOWN)
    assert len(calls) == 1 and ex.s.unresolved
    account.auction(ex, '15:21:02', DOWN)
    assert len(calls) == 1
    monkeypatch.setattr(ex.broker, 'submit', submit)
    for second in range(4, 60, 4):
        account.auction(ex, f'15:21:{second:02}', DOWN)
    assert len([o for o in ex.broker.orders(ex.day) if o['side'] == SELL]) == 1
    assert [o.state for o in sales(ex)] == (['accepted'] if arrived else ['not_submitted', 'accepted'])


def test_a_sale_that_never_left_is_repeated(account, monkeypatch):
    ex = on(account, 13)
    account.at(ex, '15:19:30', DOWN)
    submit = ex.broker.submit
    monkeypatch.setattr(ex.broker, 'submit', lambda *a: (_ for _ in ()).throw(NotSubmitted('test')))
    account.auction(ex, '15:21:00', DOWN)
    monkeypatch.setattr(ex.broker, 'submit', submit)
    account.auction(ex, '15:21:02', DOWN)
    assert [o.state for o in sales(ex)] == ['not_submitted', 'accepted']


def test_the_daily_limit_stops_the_buys_only(account):
    ex = on(account, 5, 178800, levels=[2, 3, 4, 5, 6, 40])
    account.market.tick(ex, 171500)
    account.market.tick(ex, 160000)
    ex.ledger.log('limit', hit='DAY')
    account.market.tick(ex, 160000)
    assert 'DAY_LOSS' in ex.buy_blocks(600) and not resting(ex) and not sales(ex) and ex.s.qty


@pytest.mark.parametrize('n,clock', [(5, '10:00:00'), (20, '10:00:00'), (20, '15:15:00'), (20, '15:19:30')])
def test_the_total_limit_sells_at_once(account, n, clock):
    """A tenth of the account is out of reach of one purchase, so the limit is 2% here."""
    ex = on(account, n, 178800, levels=[2, 3, 4, 5, 6, 60])
    account.at(ex, '09:30:00', 170000)
    ex.cfg = replace(ex.cfg, total_loss_pct=2)
    assert not sales(ex)
    low = next(p for p in range(170000, 60000, -100) if ex.s.worth(p) <= -200_000)
    account.market.prior = low
    account.at(ex, clock, low)
    assert 'TOTAL' in ex.s.hits and ex.s.exit == 'TOTAL_LOSS' and [o.reason for o in sales(ex)] == ['TOTAL_LOSS']


def test_a_total_limit_that_could_not_be_sold_still_goes_into_the_auction(account):
    ex = on(account, 20)
    account.at(ex, '15:19:30', UP)
    ex.ledger.log('limit', hit='TOTAL')
    for clock in ('15:20:05', '15:20:30'):
        account.auction(ex, clock, UP)
    assert [o.reason for o in sales(ex)] == ['TOTAL_LOSS']


def test_the_kill_switch_sends_nothing(account):
    ex = on(account, 12)
    account.at(ex, '15:10:01', DOWN)
    (account.market.cfg.root/'KILL').touch()
    last_minutes(account, ex, DOWN, DOWN)
    assert ex.s.halt and not sales(ex) and ex.s.seen is None


# The same trades as a small calculation of its own

def tick_down(price):
    step = 100 if price < 200_000 else 500
    return int(Fraction(price)//step*step)


def by_hand(paths, levels, costs, first, last):
    """One purchase and its end: (day, what, quantity). Every price is a quote, a buy pays the ask 100 above it."""
    fee, tax, slip = costs['fee'], costs['tax'], costs['slip']
    cash, held, paid, stage, entry, anchor, prior, out = 10_000_000.0, 0, 0, 0, None, None, 182600, []
    for day, prices in enumerate(paths):
        base = anchor or prior
        limits = [tick_down(Fraction(base)*(1-Fraction(str(x))/100)) for x in levels]
        orders, left, worth = {}, cash, cash+held*prior
        if entry is None or day-entry < first:
            for i in range(stage, 5):
                if not prior*.7 <= limits[i] <= prior:
                    break
                n = int(min(left, worth*r7.MONEY[i]/100)//(limits[i]*(1+fee+slip)))
                if not n:
                    break
                orders[i+1], left = n, left-n*limits[i]*(1+fee+slip)
        if held and prices[0] <= limits[5]:
            return [*out, (day, 'STOP', held)]      # before any buy of the day is sent
        dead = prices[0] <= limits[5]
        for price in prices:
            for i in [i for i in orders if not dead and price+100 <= limits[i-1]]:
                n = orders.pop(i)
                cash, held, paid, stage = cash-n*(price+100)*(1+fee), held+n, paid+n*(price+100), i
                entry, anchor = day if entry is None else entry, base
                out.append((day, i, n))
            if held and price <= limits[5]:
                return [*out, (day, 'STOP', held)]
        age = None if entry is None else day-entry+1
        if held and age >= first:
            gain = held*prices[-1]*(1-.00222)*(1-fee-tax)-paid*(1+fee)
            if gain <= 0 or age >= last:
                return [*out, (day, 'TIME', held)]
        prior = prices[-1]
    return out


def test_random_paths_give_the_trades_of_a_calculation_by_hand(account, monkeypatch, tmp_path):
    monkeypatch.setattr(r7, 'FIRST_LOOK', 3)
    monkeypatch.setattr(r7, 'LAST_DAY', 6)
    rnd, costs, ends = random.Random(77), engine('costs'), []
    clocks = ['09:00:10', '10:00:00', '11:00:00', '13:00:00', '15:05:00', '15:19:30']
    for case in range(14):
        levels = sorted(x/10 for x in rnd.sample(range(12, 90), 6))
        price, paths = 182600, []
        drift = rnd.choice([-.6, 0, 0, .5])
        for _ in range(9):
            day = []
            for _ in clocks:
                price = min(198_000, max(120_000, round(price*(1+rnd.gauss(drift, 1.1)/100)/100)*100))
                day.append(price)
            paths.append(day)
        expected = by_hand(paths, levels, costs, 3, 6)

        m = account.market
        m.cfg = replace(m.cfg, root=tmp_path/str(case))
        m.cfg.root.mkdir()
        account.broker.path = tmp_path/f'{case}.json'
        account.broker.begin(10_000_000)
        monkeypatch.setattr(r5, 'HOME', tmp_path/f'plans{case}')
        ours, prior = [], 182600
        for n, day in enumerate(paths):
            m.now, m.prior = datetime.fromisoformat(session(n+1)+'T08:52:00+09:00'), prior
            m.quote(prior)
            write_plan(day=session(n+1), prior=prior, **dict(PLAN, levels=levels))
            if not n:
                account.confirm('r7', 'approve')
            account.confirm('r7', 'prepare')
            ex = account.start()
            ex.tick()
            for clock, quote in zip(clocks, day):
                for second in range(4):
                    account.at(ex, clock[:-1]+str(int(clock[-1])+second*2), quote, askQty1=1000, bidQty1=1000)
            for clock in ('15:20:01', '15:21:00', '15:21:10'):
                account.auction(ex, clock, day[-1])
            for o in list(ex.s.open(SELL)):
                account.fill(o.rest, day[-1])
            account.auction(ex, '15:30:10', day[-1])
            account.auction(ex, '15:32:01', day[-1])
            assert ex.s.ended
            ours += [(n, o.stage if o.side == BUY else o.reason, o.filled) for o in ex.s.orders.values() if o.filled]
            prior = day[-1]
            if ex.s.exited:
                break
        assert ours == expected, case
        ends.append((expected[-1][1], expected[-1][0]) if expected else None)
    kinds = {e[0] for e in ends if e}
    assert {'STOP', 'TIME'} <= kinds and len({e[1] for e in ends if e and e[0] == 'TIME'}) > 1


def test_the_days_of_r7():
    plan = dict(terms(**PLAN), policy='r7')
    have = dict(qty=9, avg=170000, stage=3, sold=0, anchor=182600)
    for day in range(1, 60):
        out = r7.exits(plan, age=day-1, **have)
        assert out['stop'] == SIXTH and out['target'] is None
        assert (out['look'], out['full'], out['lastDay'], out['atOpen']) == (10 <= day <= 39, day >= 11, day >= 40, day >= 41)
        for other in (dict(terms(**PLAN)), dict(terms(**PLAN), policy='r6')):
            assert r7.exits(other, age=day-1, **have) == r6.exits(other, age=day-1, **have)
            assert not {'look', 'full'} & set(r7.exits(other, age=day-1, **have))


# Changes of the approval with shares in hand

def test_the_display_record_names_the_policy_of_the_last_approval(account):
    ex = account.morning(approve='r5')
    root = account.market.cfg.root

    def shown():
        record = control(root/'approval-status.json')
        return record['event'], record.get('policy')
    assert shown() == ('PREPARED', 'r5')
    account.close(ex, UP)
    account.market.now = datetime.fromisoformat(session(2)+'T08:12:00+09:00')
    account.market.quote(UP)
    account.confirm('r7', 'approve')
    assert shown() == ('STANDING', 'r7')
    account.confirm('r7', 'prepare')
    assert shown() == ('PREPARED', 'r7')
    live.revoke(account.market.cfg, account.market.clock, lambda _: '010060 승인 해제')
    assert shown() == ('INVALIDATED', None)


def test_r5_shares_end_by_r5_after_an_approval_of_r7(account):
    ex = on(account, 10, 178800, policy='r5', approve='r7')
    base = ex.s.session['baseCap']
    assert ex.policy == ex.s.session['policy'] == 'r7' and 'policy' not in ex.s.position['r5'] and base == 10_000_000
    assert [stage for stage, _ in resting(ex)] == [2, 3, 4, 5, 6]
    account.at(ex, '15:09:50', UP)
    assert not ex.s.exit
    account.at(ex, '15:10:01', UP)          # ahead, but R5 ends on the tenth day from 15:10 on
    account.at(ex, '15:10:05', UP)
    assert [o.reason for o in sales(ex)] == ['TIME'] and not ex.s.qty
    account.close(ex, UP)
    ex = account.morning(session(11), 182600)
    assert [stage for stage, _ in resting(ex)] == [1, 2, 3, 4, 5]
    account.market.tick(ex, FIRST)
    assert ex.s.position['r5']['policy'] == 'r7' and ex.s.session['baseCap'] == base


def test_r5_shares_buy_a_sixth_time_and_not_sell(account):
    ex = on(account, 2, 178800, policy='r5', approve='r7', stop=15)
    for _ in range(3):
        account.market.tick(ex, SIXTH-200)
    assert ex.s.position['stage'] == 6 and not sales(ex)


@pytest.mark.parametrize('policy', ['r5', 'r6'])
@pytest.mark.parametrize('n,price', [(9, UP), (12, UP), (12, DOWN), (40, UP)])
def test_r7_shares_end_by_r7_under_a_later_approval(account, policy, n, price):
    ex = on(account, n, approve=policy)
    assert ex.policy == ex.s.session['policy'] == policy and ex.s.position['r5']['policy'] == 'r7'
    last_minutes(account, ex, price, price, price)
    if n == 40 or price == DOWN:
        assert sold_at_the_close(ex)
    else:
        kept(account, ex, price)


@pytest.mark.parametrize('policy', ['r5', 'r6'])
def test_r7_shares_stop_and_buy_by_r7_under_a_later_approval(account, policy):
    ex = on(account, 3, 178800, approve=policy)
    assert [stage for stage, _ in resting(ex)] == [2, 3, 4, 5]
    for _ in range(3):
        account.market.tick(ex, SIXTH)
    assert ex.s.exited and not ex.s.qty and [o.reason for o in sales(ex)] == ['STOP']


def test_the_loss_goes_on_after_the_change(account):
    ex = account.morning(approve='r5', stop=4)
    account.market.tick(ex, 169700)
    for _ in range(3):
        account.market.tick(ex, 160000)
    lost = ex.s.realized
    assert not ex.s.qty and lost < 0
    account.close(ex, 160000)
    ex = account.morning(session(2), 182600, approve='r7')
    assert ex.s.session['baseCap'] == 10_000_000 and ex.s.session['openingTotal'] == pytest.approx(lost)
    assert control(ex.folder/'status.json')['limits']['totalLoss'] == 1_000_000


def test_without_an_approval_of_the_day_the_rules_of_the_last_session_stay(account):
    ex = on(account, 12)
    account.close(ex, UP)
    m = account.market
    m.now, m.prior = datetime.fromisoformat(session(13)+'T09:00:00+09:00'), UP
    m.quote(UP, changePct=0)
    live.invalidate(m.cfg.root, m.now, 'REVOKED')
    ex = account.start()
    ex.tick()
    assert ex.policy == 'r7' and ex.s.qty and not ex.s.orders
    last_minutes(account, ex, DOWN, DOWN)
    assert sold_at_the_close(ex)


# Without an approval of R7

@pytest.mark.parametrize('policy', ['r5', 'r6'])
def test_without_an_approval_of_r7_nothing_changes(account, monkeypatch, policy):
    for name in ('decision', 'ahead'):
        monkeypatch.setattr(r7, name, lambda *a, **k: pytest.fail('not R7'))
    ex = account.morning(approve=policy)
    assert [stage for stage, _ in resting(ex)] == [1, 2, 3, 4, 5, 6][:6 if policy == 'r5' else 5]
    account.market.tick(ex, 177000)
    p = ex.s.position
    assert p['weights'] == [10]*6 and p['r5'].get('policy') == (None if policy == 'r5' else 'r6')
    assert ex.levels(ex.s) == dict(r6.exits(p['r5'], anchor=p['anchor'], avg=p['avg'], qty=ex.s.qty, stage=2, sold=0, age=0),
                                   age=0, emergency=None)
    account.close(ex, 177000)
    ex = account.morning(session(10), 178800)
    assert resting(ex) and 'HOLD_ONLY' not in ex.buy_blocks(915)
    account.at(ex, '15:10:01', UP)
    account.at(ex, '15:10:05', UP)
    assert bool(ex.s.qty) is (policy == 'r6') and ex.s.seen is None
    if policy == 'r6':
        account.at(ex, '15:19:30', UP)      # ahead, and sold all the same
        account.auction(ex, '15:21:00', UP)
        assert sold_at_the_close(ex)
    assert not [e for e in ex.ledger.events if e['type'] in ('seen', 'unseen')]


# The approval and the other places that know a policy

def test_the_approval_names_the_differences(account, capsys, monkeypatch):
    root = account.market.cfg.root
    for stream in (sys.stdin, sys.stdout):
        monkeypatch.setattr(stream, 'isatty', lambda: True)
    with pytest.raises(SystemExit, match='승인하지 않았습니다'):
        account.confirm('r7', 'approve', '010060 R6 상시 승인')
    assert not (root/'standing-r7.json').exists()
    account.confirm('r7', 'approve')
    shown = capsys.readouterr().out
    assert all(x in shown for x in ('다른 점은 네 가지', ', '.join(map(str, r7.MONEY))+'%', '다섯 번까지만', '10번째 거래일부터', '40번째 거래일에는 이익이어도',
                                    '마감 동시호가', '팔지 않고 이어받아', '누적 손실 한도는 새로 시작하지 않습니다', '수익이 입증되지 않은',
                                    'R7 매일 아침 AI가 정하는 다섯 번 분할 매수(처음에 많이)'))
    assert '6회 매수 전에는' not in shown and '여섯 번째 매수가 체결된 뒤에만' not in shown and '200거래일' not in shown
    assert control(root/'standing-r7.json')['rules']['policy'] == 'r7'


def test_the_last_approval_decides(account):
    m = account.market
    for policy in ('r5', 'r7', 'r6', 'r7', 'r5'):
        account.confirm(policy, 'approve')
        assert live.standing_policy(m.cfg.root, m.clock) == policy
        m.now = m.now.replace(minute=m.now.minute+1)
        m.quote()


def test_only_r7_pins_its_file(account, monkeypatch):
    from tools import swing_live_approval as approval
    read, names, pinned = Path.read_text, [], {}
    monkeypatch.setattr(Path, 'read_text', lambda self, *a, **k: (names.append(self.name), read(self, *a, **k))[1])
    for policy in ('r4', 'r5', 'r6', 'r7'):
        names.clear()
        approval.rules(replace(account.market.cfg, policy=policy))
        pinned[policy] = list(names)
    assert all('swing_live_r7.py' not in pinned[p] for p in ('r4', 'r5', 'r6'))
    assert pinned['r7'] == [*pinned['r6'], 'swing_live_r7.py'] and pinned['r6'] == [*pinned['r5'], 'swing_live_r6.py']


def test_a_daily_file_alone_does_not_start_r7(account):
    account.morning(approve='r7')
    folder, now = account.market.cfg.root/DAY, account.market.now
    arm = control(folder/'arm.json')
    assert live.approval(folder, now, '010060') == arm and arm['policy'] == 'r7'
    for change in (dict(version=1), dict(policy='r5'), dict(policy='r6'), dict(standing='0'*64)):
        save(folder/'arm.json', dict(arm, **change))
        assert live.approval(folder, now, '010060') is None


def test_the_morning_check_reads_the_shares_and_the_plan(account, monkeypatch):
    ex = on(account, 12)
    last_minutes(account, ex, UP, UP)
    account.auction(ex, '15:32:01', UP)
    root = account.market.cfg.root
    record = swing_preflight.last_live(root, session(13))
    assert record['policy'] == 'r7' and record['position']['qty'] == ex.s.qty
    m = account.market
    m.now = datetime.fromisoformat(session(13)+'T08:46:00+09:00')
    write_plan(day=session(13), prior=UP, **PLAN)
    assert swing_preflight.ai_decision(session(13), m.now, UP, 'r7') == (True, 'R7의 오늘 계획이 유효합니다.')


def test_the_paper_book_of_r5_is_not_compared(account):
    ex = account.morning(approve='r7')
    result = swing_paper_diff.paper_diff(ex.folder, ex.ledger.events, account.market.cfg.root/'paper')
    assert result['state'] == 'OTHER_POLICY' and 'R7' in result['summary']


@pytest.mark.parametrize('policy', ['r6', 'r7'])
def test_a_damaged_old_day_is_left_out_once_a_newer_one_took_over(account, policy):
    """As under R5: the status of that day names R6 or R7, but both are in the book LIVE/r5."""
    ex = on(account, 2, 178800, policy=policy)
    old = account.market.cfg.root/DAY/'events.jsonl'
    old.write_bytes(b'{"broken\n'+old.read_bytes())
    assert swing_live_ledger.closed(old.parent, {'LIVE/r5'})
    assert swing_live_ledger.exposed(account.market.cfg.root, ex.day, account.market.clock) == ['LIVE/r5']


def test_the_screen_uses_the_numbers_of_the_rules():
    text = (Path(live.__file__).parent.parent/'server/handlers/r5-plan.mjs').read_text()
    assert re.search(r'^MONEY = \(([\d, ]+)\)', Path(r7.__file__).read_text(), re.M)[1] == ', '.join(map(str, r7.MONEY))
    assert ', '.join(map(str, r7.MONEY))+'%' in (Path(live.__file__).parent.parent/'docs/R7_POLICY_ko.md').read_text()
    assert f'hold:{r7.FIRST_LOOK},' in text and f'winnersUntil:{r7.LAST_DAY}' in text
