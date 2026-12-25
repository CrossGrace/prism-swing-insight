"""With shares held, a check that fails first and passes later costs no buys, and waiting for it delays no sale.

Made-up prices and clocks. No network, no broker, no files outside the test folder.
"""
from datetime import datetime, timedelta

import pytest

from tests.test_swing_live_executor import fake_live, market, restart  # noqa: F401
from tests.test_swing_live_r5 import r5_market, write_plan  # noqa: F401
from tools import swing_live_executor as live
from tools.swing_live_ledger import BUY, SELL, control, read_lines

FIRST, DAYS = '2026-12-23', {'2026-12-24': '09:00', '2027-01-04': '10:00'}
PRIOR = 177000
MINUTE, SECOND = timedelta(minutes=1), timedelta(seconds=1)


class Morning:
    """Shares bought on the first day, and the next trading day from the start of the executor."""

    def __init__(self, m, monkeypatch, day):
        self.m, self.day, self.go = m, day, False
        self.opened = datetime.fromisoformat(f'{day}T{DAYS[day]}:00+09:00')
        m.calendar = lambda now: (FIRST if now.date() > m.first else '2026-12-22', dict(
            date=now.date().isoformat(), open=DAYS.get(now.date().isoformat(), '09:00'), close='15:30'), None)
        m.first = m.now.date()
        write_plan(prior=182600, stopFrom=1)
        self.ex, self.arm = fake_live(m, monkeypatch, 'r5')
        monkeypatch.setattr(live, 'approval', lambda *a: self.arm or None)
        self.ex.tick()
        m.tick(self.ex, PRIOR)
        self.held = self.ex.s.qty
        assert self.held and self.ex.s.open(BUY)
        for o in self.ex.s.open(BUY):
            self.ex.cancel(o, m.now)
        self.ex.reconcile(m.now)
        assert not self.ex.s.open()
        bars = [['151900', PRIOR, PRIOR, PRIOR, PRIOR, 1]]
        monkeypatch.setattr(live.pointb_local, 'prices',
                            lambda *a, **k: dict(ticker=m.cfg.ticker, sessions=[(FIRST, bars)]))
        monkeypatch.setattr(live, 'preflight', lambda now, root: self.go)
        write_plan(day=day, prior=PRIOR)
        self.arm.update(date=day, at=(self.opened-14*MINUTE).isoformat(), qty=self.held, cash=self.ex.s.cash)
        m.now = self.opened-9*MINUTE
        self.ex = restart(m, self.ex)

    def run(self, until, price=PRIOR, skew=0, checks=(), again=None):
        """`checks`: when the check turns to GO. `again`: when the program is started again. `skew`: exchange minus PC."""
        while self.m.now < until:
            self.m.now += timedelta(seconds=1 if self.m.now >= self.opened-70*SECOND else 10)
            now = self.m.now
            if any(now >= at for at in checks):
                self.go = True
            if again and now >= again:
                self.ex, again = restart(self.m, self.ex), None
            stamp = (now+timedelta(seconds=skew)).isoformat()
            traded = price if now+timedelta(seconds=skew) >= self.opened else PRIOR
            self.m.quote(traded, receivedAt=stamp, tradeAt=stamp, bookAt=stamp)
            self.ex.step()
        return read_lines(self.ex.folder/'events.jsonl')[0]


def session(rows):
    [found] = [e for e in rows if e['type'] == 'session']
    return datetime.fromisoformat(found['at']), found['capitalSource']


def sent(rows, side):
    return [(e['at'], e['limit'], e['qty'], e['reason']) for e in rows if e['type'] == 'intent' and e['side'] == side]


@pytest.mark.parametrize('day', DAYS)
@pytest.mark.parametrize('before', [8.5, 5, 1.5])
def test_a_check_that_passes_later_still_buys_at_the_open(r5_market, monkeypatch, day, before):  # noqa: F811
    one = Morning(r5_market, monkeypatch, day)
    passed = one.opened-before*MINUTE
    one.run(passed-10*SECOND)
    status = control(one.ex.folder/'status.json')
    assert not one.ex.s.session and status['buyBlocks'] == ['PREFLIGHT'] and status['position']['qty'] == one.held
    rows = one.run(one.opened+MINUTE/2, checks=[passed])
    assert session(rows) == (passed, 'USER_CONFIRMED') and one.ex.s.qty == one.held and not one.ex.s.halt
    buys = sent(rows, BUY)
    assert buys and one.opened.isoformat() <= buys[0][0] <= (one.opened+4*SECOND).isoformat()


@pytest.mark.parametrize('day', DAYS)
def test_a_check_that_never_passes_manages_only_from_a_minute_before_the_open(r5_market, monkeypatch, day):  # noqa: F811
    one = Morning(r5_market, monkeypatch, day)
    rows = one.run(one.opened+MINUTE, checks=[one.opened-MINUTE/2])       # too late
    assert session(rows) == (one.opened-MINUTE, 'CARRY_ONLY') and not sent(rows, BUY) and one.ex.ok is True


@pytest.mark.parametrize('hit,told', [('DAY', None), ('TOTAL', 'TOTAL')])
def test_the_day_limit_of_yesterday_is_not_told_as_todays_while_it_waits(r5_market, monkeypatch, hit, told):  # noqa: F811
    one = Morning(r5_market, monkeypatch, '2026-12-24')
    live.Ledger(r5_market.cfg.root/FIRST, one.ex.ledger.book, r5_market.clock).log('limit', hit=hit)
    one.ex = restart(r5_market, one.ex)
    one.run(one.opened-8*MINUTE)
    status = control(one.ex.folder/'status.json')
    assert not one.ex.s.session and hit in one.ex.carried.hits and status['position']['qty'] == one.held
    assert status['limits']['hit'] == told


@pytest.mark.parametrize('case', ['amount', 'qty', 'system', 'halt', 'account'])
def test_only_a_failed_check_is_waited_for(r5_market, monkeypatch, case):  # noqa: F811
    one = Morning(r5_market, monkeypatch, '2026-12-24')
    if case == 'amount':
        one.arm.clear()
    if case == 'qty':
        one.arm['qty'] += 1
    if case == 'system':
        monkeypatch.setattr(live, 'system_ready', lambda *a: False)
    if case == 'halt':
        live.Ledger(r5_market.cfg.root/FIRST, one.ex.ledger.book, r5_market.clock).log('halt', reason='MISMATCH')
    if case == 'account':
        one.arm['binding'] = 'other'
    assert session(one.run(one.opened-8*MINUTE)) == (one.opened-9*MINUTE+10*SECOND, 'CARRY_ONLY')


@pytest.mark.parametrize('day,case', [('2026-12-24', 'plain')]+[('2027-01-04', case) for case in (
    'plain', 'started_before', 'started_after', 'clock_slow', 'clock_fast', 'slow_broker')])
def test_the_first_sale_is_as_early_as_without_the_wait(r5_market, monkeypatch, tmp_path, day, case):  # noqa: F811
    """The price opens under the stop. Compared with a day without an amount, whose session begins at once."""
    found = []
    for number, waits in enumerate((False, True)):
        options = dict(started_before=dict(again=-62), started_after=dict(again=-58), clock_slow=dict(skew=2),
                       clock_fast=dict(skew=-2)).get(case, {})
        m = r5_market
        m.now = datetime.fromisoformat(FIRST+'T09:00:00+09:00')
        m.cfg = live.replace(m.cfg, root=tmp_path/str(number), feed=tmp_path/str(number)/'feed/latest.json')
        m.quote()
        with monkeypatch.context() as patch:
            one = Morning(m, patch, day)
            if not waits:
                one.arm.clear()
            if case == 'slow_broker':
                orders = one.ex.broker.orders

                def slow(*args):
                    if m.now < one.opened:
                        m.now += 15*SECOND
                    return orders(*args)
                patch.setattr(one.ex.broker, 'orders', slow)
            if 'again' in options:
                options['again'] = one.opened+options['again']*SECOND
            rows = one.run(one.opened+MINUTE/2, price=140000, **options)
        began = session(rows)[0]
        assert (began >= one.opened-MINUTE) is waits and not one.ex.s.halt
        found.append(sent(rows, SELL)[0])
    # A slow answer can end a few seconds after the open on either day, so "not later" is the rule and not "equal".
    assert found[0][1:] == found[1][1:] and found[1][2] == one.held
    late = one.opened+(15 if case == 'slow_broker' else 2)*SECOND
    assert one.opened.isoformat() <= found[1][0] <= found[0][0] <= late.isoformat()
