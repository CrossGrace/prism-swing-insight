"""The whole way of a policy change: approval at 08:15, the frozen amount and the morning check at 08:46, the start at 08:51.

Made-up prices and a pretend broker, but the real check, the real saved decision and the real program, on the real sessions
from 2026-12-24 on: a policy approved after a day without trades, two days on which nothing may be bought, a holiday
and a day that opens at 10:00.
"""
from datetime import datetime, timedelta

import pytest

from tests.test_swing_live_executor import market  # noqa: F401
from tests.test_swing_live_r5 import r5_market, write_plan  # noqa: F401
from tests.test_swing_live_r6 import PLAN, account, rest, resting, sales  # noqa: F401
from tests.test_swing_live_r7 import remembered  # noqa: F401
from tools import swing_live_executor as live, swing_preflight as p
from tools.pointb_local import save
from tools.swing_events import CALENDAR
from tools.swing_live_approval import standing
from tools.swing_live_ledger import BUY, control
from tools.swing_preflight import alert, h

SESSIONS = {'2026-12-24': '09:00', '2026-12-28': '09:00', '2026-12-29': '09:00', '2026-12-30': '09:00',
            '2027-01-04': '10:00', '2027-01-05': '09:00', '2027-01-06': '09:00'}
MONDAY, CLOSED, LATE = '2026-12-28', ('2026-12-29', '2026-12-30'), '2027-01-04'
decided = live.preflight                # the account of the other tests always says GO



class Reader:
    """What the morning check asks the broker."""

    def __init__(self, account):
        self.account, self.broker, self.ids = account, account.broker, account.broker.ids

    def restricted(self):
        return False

    def holding(self):
        qty = self.broker.holdings()[0]
        return qty, self.account.average if qty else None

    def matches(self, root, arm):
        return live.binding(root, self.broker) == arm['binding']

    def money(self):
        return self.broker.funds()

    def open_orders(self, day):
        return sum(o['remaining'] > 0 for o in self.broker.orders(day))


@pytest.fixture
def days(account, monkeypatch, tmp_path):  # noqa: F811
    m = account.market

    def calendar(now):
        day = now.date().isoformat()
        before = max((d for d in SESSIONS if d < day), default='2026-12-23')
        return before, day in SESSIONS and dict(date=day, open=SESSIONS[day], continuousEnd='15:20', close='15:30') or None, None
    m.calendar = calendar
    account.average, account.sent = None, []
    for at, name, value in ((alert, 'LIVE', m.cfg.root), (alert, 'HOME', tmp_path/'alerts'), (h, 'PAPER', tmp_path/'paper')):
        monkeypatch.setattr(at, name, value)
    monkeypatch.setattr(alert, 'channel', lambda: None)
    monkeypatch.setattr(h, 'calendar_info', calendar)
    monkeypatch.setattr(h, 'quality', lambda ticker, day, *_: h.result(day=day, price=m.prior))
    monkeypatch.setattr(p, 'anchor', lambda *_: m.prior)
    for name in ('disk', 'clock', 'pc_sleep'):
        monkeypatch.setattr(p, name, lambda *_: (True, '정상입니다.'))
    monkeypatch.setattr(live, 'preflight', decided)
    monkeypatch.setattr(live.swing_live_r10, 'lines', lambda *_: None)      # no store
    return account


def morning(account, day, prior, approve=None):
    """08:15 the user, 08:21 the plan of the AI, 08:46 the amount and the check, 08:51 the program."""
    m = account.market
    opened = datetime.fromisoformat(f'{day}T{SESSIONS[day]}:00+09:00')
    m.prior = prior
    if approve:
        m.now = datetime.fromisoformat(day+'T08:15:00+09:00')
        m.quote(prior)
        account.confirm(approve, 'approve')
    write_plan(day=day, prior=prior, **PLAN)
    for name, status in (('collect', 'COLLECTED'), ('verify', 'VERIFIED')):
        save(h.PAPER/'status'/day/(name+'.json'), dict(date=day, status=status, records={'KR.010060': 'a'}))
    m.now = opened-timedelta(minutes=14)
    m.quote(prior)
    policy = live.standing_policy(m.cfg.root, m.clock)
    account.confirm(policy, 'prepare')
    m.now += timedelta(seconds=20)
    m.quote(prior)
    checked = p.run(m.now, lambda: Reader(account), lambda text: not account.sent.append(text))
    m.now = opened-timedelta(minutes=9)
    m.quote(prior)
    ex = account.start()
    ex.tick()
    return policy, checked, ex


def trade(account, ex, *prices):
    """From the open on, one price every two seconds."""
    m = account.market
    m.now = m.now.replace(hour=int(SESSIONS[ex.day][:2]), minute=0, second=2)
    for price in prices:
        m.tick(ex, price)
    if ex.s.position:
        account.average = ex.s.position['avg']


def missed(checked):
    return {c['id']: c['reason'] for c in checked['checks'] if c['ok'] is not True}


@pytest.mark.parametrize('policy,money', [('r7', [14, 3, 3, 3, 3]), ('r6', [10]*5), ('r5', [10]*6)])
def test_the_first_days_of_a_new_approval(days, monkeypatch, policy, money):
    rest(days, monkeypatch, *CLOSED)
    used, checked, ex = morning(days, '2026-12-24', 182600, approve='r5')
    assert (used, checked['decision'], missed(checked)) == ('r5', 'GO', {})
    trade(days, ex, 182600, 182000)
    assert len(resting(ex)) == 6 and not ex.s.qty
    days.close(ex, 182600)

    used, checked, ex = morning(days, MONDAY, 182600, approve=policy)
    assert (used, checked['decision'], missed(checked)) == (policy, 'GO', {})
    assert ex.s.session['policy'] == policy
    cap = ex.s.session['capitalCap']
    trade(days, ex, 182600)
    orders = [o for o in ex.s.orders.values() if o.side == BUY]
    assert [o.stage for o in orders] == list(range(1, len(money)+1))
    # each step holds as many whole shares as its part of the account pays for
    for o, part in zip(orders, money):
        assert o.qty <= cap*part/100/o.limit < o.qty+1.02, (o.stage, o.qty)
    trade(days, ex, 178800)
    held = ex.s.qty
    assert held == orders[0].qty and ex.s.position['stage'] == 1
    days.close(ex, 180000)

    for day in CLOSED:          # shares are held: checked and started, but nothing is bought
        used, checked, ex = morning(days, day, 180000)
        assert (used, checked['decision'], missed(checked)) == (policy, 'GO', {})
        assert '보유분 관리만' in next(c['reason'] for c in checked['checks'] if c['id'] == 'events')
        trade(days, ex, 180000, 174000)
        assert not resting(ex) and ex.s.qty == held and not sales(ex)
        days.close(ex, 180000)

    used, checked, ex = morning(days, LATE, 180000)
    assert (used, checked['decision'], missed(checked)) == (policy, 'GO', {})
    trade(days, ex, 180000)
    assert [stage for stage, _ in resting(ex)] == list(range(2, len(money)+1)) and ex.s.qty == held
    trade(days, ex, 177000)
    assert ex.s.position['stage'] == 2 and ex.s.qty > held
    assert not ex.s.halt


@pytest.mark.parametrize('policy', ['r7', 'r5', 'r10'])
def test_without_shares_the_closed_days_send_nothing(days, monkeypatch, policy):
    rest(days, monkeypatch, *CLOSED)
    _, _, ex = morning(days, '2026-12-24', 182600, approve='r5')
    trade(days, ex, 182600)
    days.close(ex, 182600)
    used, checked, ex = morning(days, MONDAY, 182600, approve=policy)
    assert (used, checked['decision']) == (policy, 'GO')
    trade(days, ex, 182600, 180000)
    assert not ex.s.qty and resting(ex)
    days.close(ex, 181000)
    for day in CLOSED:
        used, checked, ex = morning(days, day, 181000)
        assert used == policy and checked['decision'] == 'NO_GO' and set(missed(checked)) == {'events'}
        trade(days, ex, 181000, 170000)
        assert not ex.s.orders and not ex.s.qty and not days.broker.orders(day)
    used, checked, ex = morning(days, LATE, 181000)
    assert (used, checked['decision'], missed(checked)) == (policy, 'GO', {})
    trade(days, ex, 181000)
    assert len(resting(ex)) == dict(r7=5, r5=6, r10=1)[policy]


def test_the_last_two_sessions_of_the_year_buy_like_any_other_day(days):
    assert not CALENDAR['noBuyDates'] and not live.Config.no_buy_dates and not p.no_buy_days(p.OCI)
    used, checked, ex = morning(days, MONDAY, 182600, approve='r7')
    trade(days, ex, 182600)
    days.close(ex, 181000)
    steps = {}
    for day, prices in zip(CLOSED, ((181000, 177000), (177000, 171000))):
        used, checked, ex = morning(days, day, prices[0])
        assert (used, checked['decision'], missed(checked)) == ('r7', 'GO', {})
        assert '쉬는 날이 아닙니다' in next(c['reason'] for c in checked['checks'] if c['id'] == 'events')
        trade(days, ex, *prices)
        steps[day] = ex.s.position and ex.s.position['stage']
        assert resting(ex) and not sales(ex) and not ex.s.halt
        days.close(ex, prices[-1])
    assert steps[CLOSED[0]] and steps[CLOSED[1]] > steps[CLOSED[0]]
    held = ex.s.qty
    used, checked, ex = morning(days, LATE, prices[-1])
    assert (used, checked['decision'], missed(checked)) == ('r7', 'GO', {}) and ex.s.qty == held


def test_an_approval_with_days_of_rest_ends_when_the_calendar_drops_them(days, monkeypatch):
    """The user has agreed to the days, so the old approval is never read as one without them. A whole day: test_swing_live_rest_days.py."""
    with monkeypatch.context() as old:
        real = days.market.cfg
        rest(days, old, *CLOSED)
        days.market.now = datetime.fromisoformat(MONDAY+'T08:15:00+09:00')
        days.market.quote(182600)
        days.confirm('r7', 'approve')
        assert standing(live.replace(days.market.cfg, policy='r7'), days.market.now)
    days.market.cfg = real
    with pytest.raises(ValueError):
        standing(live.replace(real, policy='r7'), days.market.now)


def test_no_approval_on_monday_means_r5(days):
    _, _, ex = morning(days, '2026-12-24', 182600, approve='r5')
    trade(days, ex, 182600)
    days.close(ex, 182600)
    used, checked, ex = morning(days, MONDAY, 182600)
    assert (used, checked['decision'], missed(checked)) == ('r5', 'GO', {})
    trade(days, ex, 182600)
    assert len(resting(ex)) == 6
    assert control(ex.folder/'arm.json')['policy'] == 'r5'


@pytest.mark.parametrize('approve,left,shares', [('r7', 7_500_000, [5, 1, 1, 1, 1]), ('r7', 5_000_000, [3]), (None, 5_000_000, [2]*6)])
def test_money_moved_away_at_the_weekend_is_no_loss(days, approve, left, shares):
    """The next morning works with what is there, with the old approval too. The limit of 10 % still counts from the first day."""
    _, _, ex = morning(days, '2026-12-24', 182600, approve='r5')
    base = ex.s.session['baseCap']
    trade(days, ex, 182600)
    days.close(ex, 182600)
    assert base == 10_000_000
    days.broker.begin(left)
    used, checked, ex = morning(days, MONDAY, 182600, approve=approve)
    assert (used, checked['decision'], missed(checked)) == (approve or 'r5', 'GO', {})
    assert ex.s.session['capitalCap'] == left and ex.s.session['baseCap'] == base
    trade(days, ex, 182600)
    assert [o.qty for o in ex.s.open(BUY)] == shares        # a step below one share ends the ladder of the day
    status = control(ex.folder/'status.json')
    assert status['pnl']['total'] == 0 and not ex.s.hits and not ex.s.halt
    assert status['limits']['totalLoss'] == base//10 and status['limits']['dayLoss'] == left//20
