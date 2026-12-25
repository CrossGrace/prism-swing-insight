"""With shares held, an amount that is fixed late in the morning still leads to the buys of the day.

The real approval, preparation and executor with a pretend broker. No network, and no files outside the test folder.
"""
from datetime import datetime, timedelta

import pytest

from tests.test_swing_live_executor import market  # noqa: F401
from tests.test_swing_live_late_go import DAYS, FIRST, MINUTE, SECOND, sent, session
from tests.test_swing_live_r5 import r5_market, write_plan  # noqa: F401
from tests.test_swing_live_r6 import PLAN, account  # noqa: F401
from tools import swing_live_executor as live
from tools.pointb_local import save
from tools.swing_live_ledger import BUY, SELL, control, read_lines

DAY, PRIOR, CRASH = '2026-12-24', 178800, 140000        # one buy filled, and a price under every stop
STOP = dict(PLAN, stopFrom=1)        # R5 sells under its stop from the first buy on
both = pytest.mark.parametrize('policy', ['r5', 'r7'])
every = pytest.mark.parametrize('day', DAYS)


class Late:
    """Shares of the first day. The next morning the program starts nine minutes before the open without an amount."""

    def __init__(self, account, monkeypatch, policy='r5', day=DAY, held=True):  # noqa: F811
        self.account, self.m, self.policy, self.go = account, account.market, policy, False
        self.opened = datetime.fromisoformat(f'{day}T{DAYS[day]}:00+09:00')
        self.m.calendar = lambda now: (FIRST if now.date().isoformat() > FIRST else '2026-12-22', dict(
            date=now.date().isoformat(), open=DAYS.get(now.date().isoformat(), '09:00'), close='15:30'), None)
        ex = account.morning(approve=policy, **STOP)
        if held:
            self.m.tick(ex, PRIOR)
        account.close(ex, PRIOR)
        self.held, self.old = ex.s.qty, ex.ledger
        assert bool(self.held) is held
        bars = [['151900', PRIOR, PRIOR, PRIOR, PRIOR, 1]]
        monkeypatch.setattr(live.pointb_local, 'prices',
                            lambda *a, **k: dict(ticker=self.m.cfg.ticker, sessions=[(FIRST, bars)]))
        monkeypatch.setattr(live, 'preflight', lambda *_: self.go)
        write_plan(day=day, prior=PRIOR, **STOP)
        self.m.now = self.opened-9*MINUTE
        self.m.quote(PRIOR)

    def start(self):
        self.ex = self.account.start()
        return self

    def run(self, until, price=PRIOR):
        while self.m.now < until:
            self.m.now += SECOND if self.m.now >= self.opened-70*SECOND else 10*SECOND
            self.m.quote(price if self.m.now >= self.opened else PRIOR)
            self.ex.step()
        return self.rows()

    def rows(self):
        return read_lines(self.ex.folder/'events.jsonl')[0]

    def prepare(self):
        assert live.standing_policy(self.m.cfg.root, self.m.clock) == self.policy
        self.account.confirm(self.policy, 'prepare')


@both
@every
@pytest.mark.parametrize('before', [8.5, 5, 1+50/60])
def test_an_amount_that_comes_later_still_buys_at_the_open(account, monkeypatch, policy, day, before):  # noqa: F811
    one = Late(account, monkeypatch, policy, day).start()
    assert not one.run(one.opened-before*MINUTE)                # no live record, so the preparation is not refused
    status = control(one.ex.folder/'status.json')
    assert status['buyBlocks'] == ['NOT_ARMED'] and status['mode'] == 'LIVE' and status['armed'] is False
    assert status['position']['qty'] == one.held and status['halt'] is None and 'failing' not in status
    one.prepare()
    one.run(one.opened-max(2, before-.5)*MINUTE)
    one.go = True
    rows = one.run(one.opened+MINUTE/2)
    began, source = session(rows)
    assert source == 'USER_CONFIRMED' and one.opened-9*MINUTE < began < one.opened-MINUTE
    assert one.ex.policy == policy and one.ex.s.qty == one.held and one.ex.ok is True and not one.ex.s.halt
    buys = sent(rows, BUY)
    assert len(buys) == len(one.ex.s.open(BUY)) >= 4 and not any(e['type'] == 'error' for e in rows)
    assert one.opened.isoformat() <= buys[0][0] <= (one.opened+4*SECOND).isoformat()


@both
@every
def test_an_amount_that_never_comes_costs_no_sale(account, monkeypatch, policy, day):  # noqa: F811
    one = Late(account, monkeypatch, policy, day).start()
    assert not one.run(one.opened-MINUTE-SECOND)
    one.go = True
    rows = one.run(one.opened+MINUTE/2, price=CRASH)
    assert session(rows) == (one.opened-MINUTE, 'CARRY_ONLY') and not sent(rows, BUY) and not one.ex.s.halt
    assert [e['ok'] for e in rows if e['type'] == 'reconcile'][0] is True
    # The first tick of the open sells. A day that begins at once cannot be earlier.
    assert [(at, qty) for at, _, qty, _ in sent(rows, SELL)] == [(one.opened.isoformat(), one.held)]
    assert any(e['type'] == 'blocked' and 'NOT_ARMED' in e['buys'] for e in rows)


@both
def test_the_sale_is_the_same_on_a_day_that_begins_at_once(account, monkeypatch, policy):  # noqa: F811
    one = Late(account, monkeypatch, policy).start()
    live.invalidate(one.m.cfg.root, one.m.now, 'REVOKED')
    rows = one.run(one.opened+MINUTE/2, price=CRASH)
    assert session(rows)[0] < one.opened-8*MINUTE
    assert [(at, qty) for at, _, qty, _ in sent(rows, SELL)] == [(one.opened.isoformat(), one.held)]


@both
@pytest.mark.parametrize('case', ['none', 'revoked', 'policy', 'account', 'rules', 'halt'])
def test_the_day_begins_at_once_when_no_amount_can_come(account, monkeypatch, policy, case):  # noqa: F811
    one = Late(account, monkeypatch, policy)
    root = one.m.cfg.root
    path = root/live.STANDING[policy]
    if case == 'none':
        path.unlink()
    if case == 'revoked':
        live.invalidate(root, one.m.now, 'REVOKED')
    if case == 'policy':        # the approval of the held shares stays valid, but the one given last fixes the amount
        one.account.confirm(dict(r5='r7', r7='r5')[policy], 'approve')
    if case in ('account', 'rules'):
        save(path, dict(control(path), **(dict(binding='0'*64) if case == 'account' else dict(rules={}))))
    if case == 'halt':
        one.old.log('halt', reason='MISMATCH')
    one.start()
    assert one.ex.policy == policy or case == 'none'        # without any approval file the shares go on under R5
    assert session(one.run(one.opened-8*MINUTE)) == (one.opened-9*MINUTE+10*SECOND, 'CARRY_ONLY')


@both
@every
def test_a_start_after_the_open_waits_for_nothing(account, monkeypatch, policy, day):  # noqa: F811
    one = Late(account, monkeypatch, policy, day)
    one.m.now = one.opened+5*MINUTE
    one.m.quote(PRIOR)
    one.start()
    assert session(one.run(one.m.now+SECOND)) == (one.opened+5*MINUTE+SECOND, 'CARRY_ONLY')


@both
def test_a_restart_while_it_waits_goes_on_waiting(account, monkeypatch, policy):  # noqa: F811
    one = Late(account, monkeypatch, policy).start()
    one.run(one.opened-6*MINUTE)
    assert not one.start().run(one.opened-5*MINUTE)
    one.prepare()
    one.go = True
    assert session(one.run(one.opened-4*MINUTE))[1] == 'USER_CONFIRMED'


@both
def test_a_day_without_shares_has_nothing_to_wait_for(account, monkeypatch, policy):  # noqa: F811
    one = Late(account, monkeypatch, policy, held=False).start()
    monkeypatch.setattr(one.ex, 'awaited', lambda now: pytest.fail('asked without shares'), raising=False)
    assert not one.run(one.opened+MINUTE)
    assert control(one.ex.folder/'status.json')['buyBlocks'] == [] and not one.ex.notes
