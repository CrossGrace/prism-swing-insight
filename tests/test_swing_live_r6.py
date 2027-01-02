"""R6: the plan and the book of R5 with three changes. Made-up prices and a pretend broker: no network, model or approval file.

1. New buys only when the last close is above its 200-day average.  2. Five buys, and the sixth price sells everything.
3. The last day is sold in the closing auction, but from 15:10 like R5 when anything is odd.
"""
from dataclasses import replace
from datetime import date, datetime, timedelta
import json
import random
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from tests.test_swing_live_auction_sell import day as trading_day
from tests.test_swing_live_executor import market, standing_fixture  # noqa: F401
from tests.test_swing_live_r5 import DAY, r5_market, terms, write_plan  # noqa: F401
from tests.test_swing_policy_lab import AT, DAYS, EVENING, SAMSUNG, seal, state  # noqa: F401
from tools import db1, swing_alert, swing_live_executor as live, swing_live_r5 as r5, swing_live_r6 as r6, swing_preflight
from tools.pointb_local import save
from tools.swing_live_broker import NotSubmitted
from tools.swing_live_ledger import BUY, SELL, control
from tools.swing_policy import lab

NEXT, THIRD = '2026-12-24', '2026-12-28'
PLAN = dict(weights=[10]*6, targets=[], stop=5, stopFrom=6, hold=10, exitAt='close')        # 178900 177100 175200 173400 171600 | 169800
FIVE, SIXTH = 171500, 169800


class Account:
    """One pretend account. The user approves, the timer prepares every morning and the program is started again."""

    def __init__(self, market, monkeypatch):  # noqa: F811
        self.market, self.above = market, True
        trading_day(market)
        self.broker, _ = standing_fixture(market, monkeypatch)
        self.broker.begin(10_000_000)       # the amount of the paper book
        monkeypatch.setattr(r6, 'above_average', lambda *_: self.above)
        monkeypatch.setattr(live, 'preflight', lambda *_: True)

    def confirm(self, policy, action, answer=None):
        name, policy, more = ('H1K20', 'r10', dict(core=20)) if policy == 'h1' else (policy.upper(), policy, {})
        cfg = replace(self.market.cfg, policy=policy)
        live.confirm(cfg, self.broker, policy, clock=self.market.clock, calendar=self.market.calendar, action=action,
                     ask=lambda _: answer or f'010060 {name} 상시 승인', **more)

    def start(self):
        return live.Executor(self.market.cfg, live.LIVE, self.broker, clock=self.market.clock, calendar=self.market.calendar)

    def morning(self, day=DAY, price=182600, approve=None, **plan):
        self.market.now = datetime.fromisoformat(day+'T09:00:00+09:00')
        self.market.prior = price
        self.market.quote(price)
        write_plan(day=day, prior=price, **{**PLAN, **plan})
        if approve:
            self.confirm(approve, 'approve')
        self.confirm(live.standing_policy(self.market.cfg.root, self.market.clock), 'prepare')
        ex = self.start()
        ex.tick()
        return ex

    def at(self, ex, clock, price, **changes):
        hour, minute, second = map(int, clock.split(':'))
        self.market.now = self.market.now.replace(hour=hour, minute=minute, second=second)
        self.market.quote(price, **changes)
        ex.tick()

    def auction(self, ex, clock, price=176000, **changes):
        """No trade since 15:19:57. The phase of the closing auction comes with the order book."""
        hour, minute, second = map(int, clock.split(':'))
        old = self.market.now.replace(hour=15, minute=19, second=57)
        self.market.now = self.market.now.replace(hour=hour, minute=minute, second=second)
        self.market.quote(price, **{**dict(tradeAt=old.isoformat(), receivedAt=old.isoformat(), vi=None,
                                           bookAt=self.market.now.isoformat(), auction=dict(phase='A', price=price, qty=100)), **changes})
        ex.tick()

    def close(self, ex, price):
        for clock in ('15:20:01', '15:20:05'):
            self.auction(ex, clock, price)
        self.auction(ex, '15:32:01', price)
        assert ex.s.ended

    def fill(self, qty, price):
        """The one price at the end of the auction."""
        book = self.broker._load()
        order = next(o for o in book['orders'] if o['side'] == SELL and o['remaining'])
        order.update(remaining=order['remaining']-qty, filled=order['filled']+qty, amount=order['amount']+qty*price)
        book.update(qty=book['qty']-qty, cash=book['cash']+qty*price)
        save(self.broker.path, book)


@pytest.fixture
def account(r5_market, monkeypatch):  # noqa: F811
    return Account(r5_market, monkeypatch)


def sales(ex):
    return [o for o in ex.s.orders.values() if o.side == SELL]


def resting(ex):
    return [(o.stage, o.limit) for o in ex.s.open(BUY)]


def bought(account, policy='r6', price=FIVE, **plan):
    """The shares of the first day, five buys unless another price is given."""
    ex = account.morning(approve=policy, **plan)
    account.market.tick(ex, price)
    assert ex.s.qty
    return ex


def first(account, day, prior, opening, approve):
    """Start before the open, so that the first price of the day is the opening price."""
    m = account.market
    m.now, m.prior = datetime.fromisoformat(day+'T08:52:00+09:00'), prior
    m.quote(prior)
    write_plan(day=day, prior=prior, **dict(PLAN, hold=2))
    if approve:
        account.confirm(approve, 'approve')
    account.confirm('r6', 'prepare')
    ex = account.start()
    ex.tick()
    assert not ex.s.open() and ex.s.session
    account.at(ex, '09:00:02', opening)
    return ex


# The same rules as the paper engine and the Policy Lab

def paper(script, data):
    done = subprocess.run([shutil.which('node'), '--input-type=module', '-e', "import {restingBuys,exitTerms,replayR5} from './tools/r5_paper.mjs';\n"
                           "let text='';for await(const part of process.stdin)text+=part;\nconst v=JSON.parse(text);\n"+script],
                          input=json.dumps(data), capture_output=True, text=True, check=True, cwd=Path(__file__).parent.parent)
    return json.loads(done.stdout)


def test_same_ladder_and_exits_as_the_paper_engine():
    from tools.swing_live_policy import engine
    rnd, costs, buys, sells = random.Random(6), engine('costs'), [], []
    for _ in range(150):
        levels = sorted(rnd.sample(range(10, 400), 6))
        plan = dict(terms(**PLAN), levels=[x/10 for x in levels], weights=[rnd.randint(1, 16) for _ in range(6)])
        prior = rnd.randrange(50_000, 400_000, 100)
        held = rnd.random() < .5 and dict(anchor=prior, avg=prior*.9, stage=rnd.randint(1, 5), sold=0)
        state = dict(cash=rnd.randrange(100_000, 10_000_000), shares=9 if held else 0)
        row, ours = dict(priorCompleteClose=prior, allow=rnd.random() < .9, plan=dict(plan, sixthIsStop=True)), dict(plan, policy='r6')
        buys.append(dict(row=row, state=dict(state, position=held and dict(held, plan=row['plan'])),
                         live=dict(state, position=held and dict(held, r5=ours)), ours=dict(row, plan=ours)))
        sells.append(dict(plan=row['plan'], ours=ours, avg=prior*.9, stage=rnd.randint(1, 5), sold=0, anchor=prior, shares=rnd.randint(1, 60), age=rnd.randint(0, 10)))
    theirs = paper("console.log(JSON.stringify({buys:v.buys.map(r=>restingBuys(r.state,r.row)),"
                   "sells:v.sells.map(({shares,age,ours,...r})=>exitTerms(r,shares,age))}));", dict(buys=buys, sells=sells))
    assert theirs['buys'] == [r6.ladder(r['ours'], r['live'], costs['fee'], costs['slip'])['buys'] for r in buys]
    assert max(b['stage'] for r in theirs['buys'] for b in r) == 5
    assert theirs['sells'] == [r6.exits(r['ours'], avg=r['avg'], qty=r['shares'], stage=r['stage'], sold=0, age=r['age'],
                                        anchor=r['anchor']) for r in sells]


FALL = [(181000, 178000), (178000, 176500), (176500, 174500), (174500, 172500)]     # one buy a minute


@pytest.mark.parametrize('days,expected', [
    # the fifth and then the sixth price
    ([(True, [*FALL, (172500, 171000), (171000, 169000)])], [BUY]*5+['STOP']),
    # both in the same minute
    ([(True, [*FALL, (172500, 169000)])], [BUY]*5+['STOP']),
    # the day opens below the sixth price, and comes back
    ([(True, [(169000, 168000), (177000, 174000), (174000, 170500)])], []),
    # exactly at the sixth price
    ([(True, [(169800, 169800), (177000, 174000)])], []),
    # two buys, then a day on which nothing may be bought falls through the sixth price
    ([(True, FALL[:2]), (False, [(176000, 175000), (175000, 172000), (172000, 169500)])], [BUY]*2+['STOP']),
    # the next day opens below it
    ([(True, FALL[:2]), (True, [(165000, 164000)])], [BUY]*2+['STOP']),
    # held to the last day
    ([(True, FALL[:2]), (True, [(177000, 176800)])], [BUY]*2+['TIME'])])
def test_the_same_prices_give_the_same_trades(account, days, expected):
    plan, dates, rows, prior, ours = dict(terms(**PLAN), hold=2), (DAY, NEXT), [], 182600, []
    for i, (allow, falls) in enumerate(days):
        day, last = dates[i], falls[-1][1]
        bars = [dict(minute=540+j, open=a, high=a, low=b, close=b, volume=1) for j, (a, b) in enumerate(falls)]
        bars += [dict(minute=m, open=last, high=last, low=last, close=last, volume=1) for m in (910, 919)]
        rows.append(dict(date=day, priorCompleteClose=prior, continuousLast=919, sessionStartMinute=540, allow=allow,
                         r5=dict(plan, sixthIsStop=True), bars=bars))
        account.above = allow
        ex = first(account, day, prior, falls[0][0], None if i else 'r6')
        for bar in bars:
            clock = f"{bar['minute']//60:02}:{bar['minute'] % 60:02}"
            for second, price in ((10, bar['open']), (20, bar['low']), (30, bar['low']), (40, bar['low'])):
                account.at(ex, f'{clock}:{second}', price, askQty1=1000, bidQty1=1000)
        for clock in ('15:21:00', '15:21:10'):
            account.auction(ex, clock, last)
        if ex.s.open(SELL):
            account.fill(ex.s.open(SELL)[0].rest, last)
            account.auction(ex, '15:30:10', last)
        account.auction(ex, '15:32:01', last)
        assert ex.s.ended
        ours += [(day, o.side, o.filled, o.reason) for o in ex.s.orders.values() if o.filled]
        prior = last
    theirs = paper('console.log(JSON.stringify(replayR5(v)));', rows)
    assert [(e['date'], e['side'], e['qty'], e.get('reason')) for e in theirs['events']] == ours
    assert [reason or side for _, side, _, reason in ours] == expected


# 1. The 200-day average

def test_the_average_is_judged_like_the_policy_lab():
    rnd, seen = random.Random(200), []
    for _ in range(400):
        days = [f'd{n:03}' for n in range(rnd.choice([150, 199, 200, 201, 260]))]
        sealed = set(rnd.sample(days[-120:-20], rnd.choice([0, 0, 40])))
        closes = {day: float(rnd.randrange(9000, 11000, 100)) for day in days if day not in sealed}
        kind = rnd.choice(['', '', '', 'equal', 'gap', 'stale', 'split'])
        if kind == 'equal':
            closes = dict.fromkeys(closes, 100.0)
        elif kind == 'split':
            closes[days[-60]] = 100.0
        elif kind:
            closes.pop(days[-1] if kind == 'stale' else rnd.choice(sorted(closes)[-50:]))
        seen.append(r6.above(days, sealed, closes))
        assert seen[-1] is lab.above_mean([dict(date=d) for d in days], sealed, {d: (c, c, c) for d, c in closes.items()}, len(days))
        assert (kind != 'stale' and (kind != 'split' or sealed)) or seen[-1] is None
        assert kind != 'equal' or not seen[-1]      # exactly the average does not buy
    assert all(seen.count(x) > 40 for x in (True, False, None))


def test_the_average_comes_from_db1(state, monkeypatch):  # noqa: F811
    connect = db1.connect
    monkeypatch.setattr(db1, 'connect', lambda: connect(state))
    monkeypatch.setattr(r6, 'MEAN', 10)
    today, at = '2026-07-23', datetime.fromisoformat('2026-07-23T08:52:00+09:00')
    assert r6.above_average(SAMSUNG, today, at) is False        # every close is the same: not above
    assert r6.above_average(SAMSUNG, DAYS[9], at) is None       # nine closes
    assert r6.above_average(SAMSUNG, today, datetime.fromisoformat('2026-06-20T08:52:00+09:00')) is None    # nothing newer had arrived


@pytest.mark.parametrize('above,reason', [(True, None), (False, 'MA200'), (None, 'MA200_UNKNOWN')])
def test_new_buys_need_a_close_above_the_average(account, above, reason):
    account.above = above
    ex = account.morning(approve='r6')
    account.market.tick(ex)
    assert [b for b in ex.buy_blocks(545) if b.startswith('MA200')] == [reason]*bool(reason) and bool(resting(ex)) is not bool(reason)
    public = control(ex.folder/'status.json')
    assert public['policy'] == 'r6' and (reason is None or reason in public['buyBlocks'])
    told = swing_alert.executor(account.market.now, True).get('live.average', '')
    assert bool(told) is (reason == 'MA200_UNKNOWN') and (not told or '매도는 계속합니다' in told)


def test_unreadable_prices_are_unknown(account, monkeypatch):
    monkeypatch.setattr(r6, 'above_average', lambda *_: 1/0)
    ex = account.morning(approve='r6')
    assert ex.s.session['aboveAverage'] is None and not resting(ex) and 'MA200_UNKNOWN' in ex.buy_blocks(545)


@pytest.fixture(autouse=True)
def alarm_folder(monkeypatch, r5_market):  # noqa: F811
    monkeypatch.setattr(swing_alert, 'LIVE', r5_market.cfg.root)


# 2. The sixth price

def test_five_buys_and_no_sixth(account):
    ex = account.morning(approve='r6')
    assert resting(ex) == [(1, 178900), (2, 177100), (3, 175200), (4, 173400), (5, 171600)]
    account.market.tick(ex, FIVE)
    assert ex.s.position['stage'] == 5 and ex.levels(ex.s)['stop'] == SIXTH and not resting(ex)
    account.market.tick(ex, SIXTH+100)
    assert not sales(ex)
    account.market.tick(ex, SIXTH)
    assert [o.reason for o in sales(ex)] == ['STOP']
    account.market.tick(ex, SIXTH)
    assert not ex.s.qty and ex.s.exited and not ex.s.open()


def rest(account, monkeypatch, *days):
    """An example calendar with days on which nothing new is bought. The real one has none now."""
    monkeypatch.setitem(swing_preflight.CALENDAR, 'noBuyDates', dict.fromkeys(days, '쉬는 날의 예입니다.'))
    monkeypatch.setattr(live.Config, 'no_buy_dates', days)
    account.market.cfg = live.replace(account.market.cfg, no_buy_dates=days)


@pytest.mark.parametrize('why', ['2026-12-29', '2026-12-30', 'average', 'unknown', 'plan'])
@pytest.mark.parametrize('stage,price', [(5, FIVE), (1, 178800)])
def test_the_stop_works_on_a_day_without_buys(account, monkeypatch, why, stage, price):
    if why[0] == '2':
        rest(account, monkeypatch, why)
    ex = bought(account, price=price)
    account.close(ex, FIVE if stage == 5 else price)
    account.above = {'average': False, 'unknown': None}.get(why, True)
    ex = account.morning(why if why[0] == '2' else NEXT, FIVE, status='WAIT' if why == 'plan' else 'ALLOW')
    account.market.tick(ex, SIXTH+100)
    assert ex.s.position['stage'] == stage and not resting(ex) and not sales(ex)
    account.market.tick(ex, SIXTH)
    account.market.tick(ex, SIXTH)
    assert [o.reason for o in sales(ex)] == ['STOP'] and not ex.s.qty


def test_the_opening_jumps_below_the_sixth_price(account):
    """With shares everything goes at once. Without shares nothing is bought all day, also when the price comes back."""
    ex = bought(account, price=178800)
    account.close(ex, 178800)
    ex = first(account, NEXT, 178800, 160000, None)
    assert [o.reason for o in sales(ex)] == ['STOP'] and not [o for o in ex.s.orders.values() if o.side == BUY]
    account.market.tick(ex, 160000)
    assert not ex.s.qty
    account.close(ex, 160000)
    ex = first(account, THIRD, 160000, 140000, None)
    account.market.tick(ex, 157000)
    account.market.tick(ex, 150000)
    assert ex.s.session and not ex.s.orders


def test_the_fifth_and_the_sixth_price_between_two_looks(account):
    ex = account.morning(approve='r6')
    for _ in range(3):
        account.market.tick(ex, SIXTH-3000)
    assert [o.stage for o in ex.s.orders.values() if o.side == BUY and o.filled] == [1, 2, 3, 4, 5]
    assert not ex.s.qty and [o.reason for o in sales(ex)] == ['STOP']


# 3. The last day in the closing auction

def last_day(account):
    """Two buys on the first day, and the second is the last one."""
    ex = bought(account, price=177000, hold=2)
    account.close(ex, 177000)
    return account.morning(NEXT, 177000, hold=2)


def test_the_last_day_waits_for_the_auction(account):
    ex = last_day(account)
    assert resting(ex)
    for clock in ('15:09:58', '15:10:01', '15:10:03', '15:15:00', '15:19:50'):
        account.at(ex, clock, 176000)
    assert not ex.s.exit and not sales(ex) and not resting(ex)
    for clock in ('15:20:01', '15:20:58'):
        account.auction(ex, clock)
    assert not sales(ex)
    for clock in ('15:21:00', '15:21:02', '15:25:00', '15:28:58', '15:29:30'):
        account.auction(ex, clock)
    order, = sales(ex)
    assert (order.reason, order.qty, order.state) == ('TIME', ex.s.qty, 'accepted')
    assert order.limit <= 177000*.73 and order.limit >= live.lower_limit(177000)        # everybody gets the one price
    account.fill(order.qty, 176500)
    account.auction(ex, '15:30:05')
    assert not ex.s.qty and ex.s.exited
    account.auction(ex, '15:32:01')
    assert ex.s.ended and 'unsold' not in ex.ledger.events[-1]


def test_no_expected_price_is_needed(account):
    ex = last_day(account)
    account.at(ex, '15:10:01', 176000)
    account.auction(ex, '15:21:00', auction=None)
    assert [o.state for o in sales(ex)] == ['accepted']


@pytest.mark.parametrize('fault', ['feed', 'vi', 'reconcile', 'locked', 'switch', 'calendar'])
def test_anything_odd_before_the_auction_sells_like_r5(account, monkeypatch, fault):
    ex = last_day(account)
    account.at(ex, '15:10:01', 176000)
    assert not ex.s.exit
    changes, qty = {}, ex.s.qty
    if fault == 'feed':
        stale = account.market.now.isoformat()
        changes = dict(tradeAt=stale, receivedAt=stale, bookAt=stale)
    elif fault == 'vi':
        changes = dict(vi=True)
    elif fault == 'switch':
        (account.market.cfg.root/live.NO_AUCTION_SELL).touch()
    elif fault == 'calendar':
        ex.session = dict(ex.session, continuousEnd=None)
    with monkeypatch.context() as broken:
        if fault in ('reconcile', 'locked'):
            ex.checked = None
            broken.setattr(ex.broker, 'holdings', lambda: 1/0 if fault == 'reconcile' else (qty, 0))
        account.at(ex, '15:15:00', 176000, **changes)
    assert ex.s.exit == 'TIME'
    account.at(ex, '15:16:00', 176000)
    account.at(ex, '15:16:10', 176000)
    assert [o.reason for o in sales(ex)] == ['TIME'] and not ex.s.qty


def test_quotes_lost_until_the_end_still_sell_in_the_auction(account):
    ex = last_day(account)
    account.at(ex, '15:14:00', 176000)
    stamp = account.market.now.isoformat()
    for clock in ('15:15:01', '15:18:00', '15:20:30', '15:21:10', '15:22:00'):
        account.at(ex, clock, 176000, tradeAt=stamp, receivedAt=stamp, bookAt=stamp)
    assert ex.s.exit == 'TIME' and [o.state for o in sales(ex)] == ['accepted']


@pytest.mark.parametrize('times,states', [(1, ['rejected', 'accepted']), (9, ['rejected', 'rejected'])])
def test_a_refused_order_is_repeated_once_and_never_halts(account, monkeypatch, times, states):
    ex = last_day(account)
    account.at(ex, '15:10:01', 176000)
    submit, limits = ex.broker.submit, []

    def refuse(side, limit, qty):
        limits.append(limit)
        if len(limits) <= times:
            raise live.h.BrokerRejected('ABCD1234')
        return submit(side, limit, qty)
    monkeypatch.setattr(ex.broker, 'submit', refuse)
    for clock in ('15:21:00', '15:21:30', '15:22:00', '15:25:00', '15:28:50'):
        account.auction(ex, clock)
    assert [o.state for o in sales(ex)] == states and not ex.s.halt
    assert limits[1] > limits[0]        # the estimate of the lower limit may have been too low


def test_an_unanswered_order_is_repeated_only_when_it_is_proven_absent(account, monkeypatch):
    ex = last_day(account)
    account.at(ex, '15:10:01', 176000)
    submit, calls = ex.broker.submit, []

    def lost(*args):
        calls.append(args)
        raise TimeoutError
    monkeypatch.setattr(ex.broker, 'submit', lost)
    account.auction(ex, '15:21:00')
    assert len(calls) == 1 and ex.s.unresolved
    monkeypatch.setattr(ex.broker, 'submit', submit)
    account.auction(ex, '15:21:02')
    assert len(sales(ex)) == 1          # no proof yet
    for second in range(4, 60, 4):
        account.auction(ex, f'15:21:{second:02}')
    assert [o.state for o in sales(ex)] == ['not_submitted', 'accepted']
    assert len([o for o in ex.broker.orders(ex.day) if o['side'] == SELL]) == 1


def test_an_unanswered_order_that_arrived_is_not_repeated(account, monkeypatch):
    ex = last_day(account)
    account.at(ex, '15:10:01', 176000)
    submit = ex.broker.submit

    def arrived(*args):
        submit(*args)
        raise TimeoutError
    monkeypatch.setattr(ex.broker, 'submit', arrived)
    for clock in ('15:21:00', '15:21:10', '15:21:40', '15:23:00', '15:28:00'):
        account.auction(ex, clock)
        ex = account.start()        # also after a restart at any moment
    account.auction(ex, '15:28:30')
    assert len([o for o in ex.broker.orders(ex.day) if o['side'] == SELL]) == 1


def test_an_order_that_never_left_is_repeated(account, monkeypatch):
    ex = last_day(account)
    submit = ex.broker.submit
    account.at(ex, '15:10:01', 176000)
    monkeypatch.setattr(ex.broker, 'submit', lambda *a: (_ for _ in ()).throw(NotSubmitted('test')))
    account.auction(ex, '15:21:00')
    monkeypatch.setattr(ex.broker, 'submit', submit)
    account.auction(ex, '15:21:02')
    assert [o.state for o in sales(ex)] == ['not_submitted', 'accepted']


@pytest.mark.parametrize('sold', [0, 3])
def test_what_the_auction_left_is_sold_the_next_morning(account, sold):
    ex = last_day(account)
    held = ex.s.qty
    account.at(ex, '15:10:01', 176000)
    account.auction(ex, '15:21:00')
    if sold:
        account.fill(sold, 176000)
    account.auction(ex, '15:30:05')
    book = account.broker._load()       # the exchange ends the rest at the close
    for order in book['orders']:
        order['remaining'] = 0
    save(account.broker.path, book)
    account.auction(ex, '15:32:01')
    assert ex.s.ended and ex.s.qty == held-sold and ex.ledger.events[-1]['unsold'] == held-sold
    ex = account.morning(THIRD, 176000)
    assert ex.s.exit == 'TIME' and [o.qty for o in sales(ex)] == [held-sold] and not resting(ex)
    account.market.tick(ex, 176000)
    assert not ex.s.qty


@pytest.mark.parametrize('clock', ['15:12:00', '15:19:00'])
def test_a_stop_does_not_wait_for_the_auction(account, clock):
    ex = last_day(account)
    account.at(ex, '15:10:01', 176000)
    account.at(ex, clock, SIXTH)
    assert [o.reason for o in sales(ex)] == ['STOP']


def test_a_restart_while_waiting_changes_nothing(account):
    ex = last_day(account)
    account.at(ex, '15:10:01', 176000)
    ex = account.start()
    account.at(ex, '15:16:00', 176000)
    assert not ex.s.exit and not sales(ex)
    ex = account.start()
    for clock in ('15:21:00', '15:21:05'):
        account.auction(ex, clock)
        ex = account.start()
    account.auction(ex, '15:24:00')
    assert [o.state for o in sales(ex)] == ['accepted']


# From R5 to R6: the shares are taken over, not sold, and end by the rules of R5

@pytest.mark.parametrize('stage,price', [(6, 169700), (5, FIVE), (2, 177000)])
def test_the_change_sells_nothing_and_r5_shares_keep_their_rules(account, stage, price):
    ex = bought(account, 'r5', price, stop=15)
    held, base = ex.s.qty, ex.s.session['baseCap']
    assert ex.s.position['stage'] == stage and ex.s.session['policy'] == 'r5'
    account.close(ex, price)
    ex = account.morning(NEXT, price, approve='r6')
    assert ex.policy == ex.s.session['policy'] == 'r6' and ex.ledger.book == 'LIVE/r5'
    assert ex.s.qty == held and ex.s.position['stage'] == stage and 'policy' not in ex.s.position['r5']
    assert [s for s, _ in resting(ex)] == list(range(stage+1, 7)) and not sales(ex)
    assert ex.s.session['baseCap'] == base and ex.s.session['age'] == 1
    for _ in range(2):
        account.market.tick(ex, SIXTH-200)
    assert not sales(ex) and ex.s.position['stage'] == 6        # R5 buys the sixth time and stops 15% below the average
    account.market.tick(ex, 144300)
    assert [o.reason for o in sales(ex)] == ['STOP']


def test_the_change_on_the_day_before_the_tenth(account):
    ex = bought(account, 'r5', 177000)
    for day in range(2, 11):
        account.close(ex, 177000)
        ex = account.morning((date.fromisoformat(DAY)+timedelta(day-1)).isoformat(), 177000, approve='r6' if day == 9 else None)
        assert ex.s.qty and ex.policy == ('r6' if day >= 9 else 'r5') and ex.s.session['age'] == day-1
    account.at(ex, '15:09:50', 177000)
    assert not ex.s.exit
    account.at(ex, '15:10:01', 177000)      # shares of R5 are sold from 15:10 on
    account.at(ex, '15:10:05', 177000)
    assert [o.reason for o in sales(ex)] == ['TIME'] and not ex.s.qty


def test_new_shares_after_the_change_follow_r6(account):
    ex = bought(account, 'r5', 177000, hold=2)
    account.close(ex, 177000)
    ex = account.morning(NEXT, 177000, approve='r6', hold=2)
    account.at(ex, '15:10:01', 177000)
    account.at(ex, '15:10:05', 177000)
    assert not ex.s.qty
    account.close(ex, 177000)
    ex = account.morning(THIRD, 182600)
    assert [s for s, _ in resting(ex)] == [1, 2, 3, 4, 5]
    account.market.tick(ex, 177000)
    assert ex.s.position['r5']['policy'] == 'r6' and ex.levels(ex.s)['stop'] == SIXTH


def test_back_to_r5_keeps_the_rules_of_r6_shares(account):
    ex = bought(account, 'r6')
    account.close(ex, FIVE)
    ex = account.morning(NEXT, FIVE, approve='r5')
    assert ex.policy == ex.s.session['policy'] == 'r5' and ex.s.qty and not resting(ex)
    account.market.tick(ex, SIXTH)
    assert [o.reason for o in sales(ex)] == ['STOP']


def test_the_loss_limit_goes_on_after_the_change(account):
    """10% of the first amount, with the loss of R5 in it."""
    ex = bought(account, 'r5', 169700, stop=4)
    base = ex.s.session['baseCap']
    for _ in range(3):
        account.market.tick(ex, 160000)
    lost = ex.s.realized
    assert not ex.s.qty and lost < 0
    account.close(ex, 160000)
    ex = account.morning(NEXT, 182600, approve='r6')
    assert ex.s.session['baseCap'] == base == 10_000_000 and ex.s.session['openingTotal'] == pytest.approx(lost)
    assert control(ex.folder/'arm.json')['capitalCap'] < base
    assert control(ex.folder/'status.json')['limits']['totalLoss'] == base*.1


# The approval

def test_the_approval_names_the_three_differences(account, capsys, monkeypatch):
    root = account.market.cfg.root
    for stream in (sys.stdin, sys.stdout):
        monkeypatch.setattr(stream, 'isatty', lambda: True)
    with pytest.raises(SystemExit, match='승인하지 않았습니다'):
        account.confirm('r6', 'approve', '010060 R5 상시 승인')
    assert not (root/'standing-r6.json').exists()
    account.confirm('r6', 'approve')
    shown = capsys.readouterr().out
    assert all(x in shown for x in ('다른 점은 세 가지', '최근 200거래일 평균보다 높은 날에만', '다섯 번까지만', '마감 동시호가',
                                    '팔지 않고 이어받아', '누적 손실 한도는 새로 시작하지 않습니다', 'R6 매일 아침 AI가 정하는'))
    assert '6회 매수 전에는' not in shown and '여섯 번째 매수가 체결된 뒤에만' not in shown
    assert control(root/'standing-r6.json')['rules']['policy'] == 'r6'


def test_the_last_approval_decides_between_r5_and_r6(account):
    m = account.market
    for policy in ('r5', 'r6', 'r5'):
        account.confirm(policy, 'approve')
        assert live.standing_policy(m.cfg.root, m.clock) == policy
        m.now = m.now.replace(minute=m.now.minute+1)
        m.quote()


def test_the_rules_of_r4_and_r5_do_not_know_r6(account, monkeypatch):
    """What an approval of R4 or R5 pins stays as it was, so it survives the deployment. Only R6 pins the new file."""
    from tools import swing_live_approval as approval
    read, names = Path.read_text, []
    monkeypatch.setattr(Path, 'read_text', lambda self, *a, **k: (names.append(self.name), read(self, *a, **k))[1])
    pinned = {}
    for policy in ('r4', 'r5', 'r6'):
        names.clear()
        rules = approval.rules(replace(account.market.cfg, policy=policy))
        pinned[policy] = list(names)
        assert set(rules) == {'ticker', 'policy', 'funding', 'dayLoss', 'totalLoss', 'noBuyDates', 'emergency', 'revision'}
    assert pinned['r4'] == ['swing_live_policy.py', 'oci_r4.mjs', 'point_b_agentic.mjs', 'live-policy.mjs']
    assert pinned['r5'] == [*pinned['r4'], 'swing_live_r5.py', 'r5_session.py', 'r5_packet.py']
    assert pinned['r6'] == [*pinned['r5'], 'swing_live_r6.py']


def test_without_an_approval_of_r6_nothing_changes(account, monkeypatch):
    """R5 never asks for the average and sends six buys, stops and last-day sales as before."""
    monkeypatch.setattr(r6, 'above_average', lambda *_: pytest.fail('R5 does not look at the average'))
    ex = bought(account, 'r5', 177000, hold=2)
    assert 'aboveAverage' not in ex.s.session and [s for s, _ in resting(ex)] == [3, 4, 5, 6]
    assert ex.levels(ex.s) == dict(r5.exits(ex.s.position['r5'], avg=ex.s.position['avg'], qty=ex.s.qty, stage=2, sold=0, age=0),
                                   age=0, emergency=None)
    account.close(ex, 177000)
    ex = account.morning(NEXT, 177000, hold=2)
    account.at(ex, '15:10:01', 177000)
    assert ex.policy == 'r5' and [o.reason for o in sales(ex)] == ['TIME']


def test_without_any_approval_only_sales(account):
    ex = bought(account, 'r6')
    account.close(ex, FIVE)
    m, root = account.market, account.market.cfg.root
    m.now, m.prior = datetime.fromisoformat(NEXT+'T09:00:00+09:00'), FIVE
    m.quote(FIVE)
    write_plan(day=NEXT, prior=FIVE, **PLAN)
    live.invalidate(root, m.now, 'REVOKED')
    ex = account.start()
    ex.tick()
    assert ex.s.qty and not resting(ex) and ex.policy == 'r6' and not sales(ex)
    m.tick(ex, SIXTH)
    assert [o.reason for o in sales(ex)] == ['STOP']


def test_a_daily_file_alone_does_not_start_r6(account):
    account.morning(approve='r6')
    folder, now = account.market.cfg.root/DAY, account.market.now
    arm = control(folder/'arm.json')
    assert live.approval(folder, now, '010060') == arm
    for change in (dict(version=1), dict(policy='r5'), dict(standing='0'*64)):
        save(folder/'arm.json', dict(arm, **change))
        assert live.approval(folder, now, '010060') is None
