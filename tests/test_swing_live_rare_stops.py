"""Rare conditions that kept shares from being sold, or kept it from the user (review of 2026-12-25).

An unreadable calendar, a sale by hand that is recorded days later, and a revocation file that cannot be written.
Made-up data and clocks. No network, no broker, no systemd.
"""
from dataclasses import replace
from datetime import datetime, timedelta
import json
import sqlite3

import pytest

from tests.test_swing_live_comes_back import pc  # noqa: F401
from tests.test_swing_live_executor import market  # noqa: F401
from tests.test_swing_live_later_stops import app
from tests.test_swing_live_r5 import r5_market  # noqa: F401
from tests.test_swing_live_r6 import account, sales  # noqa: F401
from tests.test_swing_live_r7 import on, remembered, session  # noqa: F401
from tests.test_swing_live_sell_path import holding
from tools import swing_alert, swing_health, swing_live_executor as live, swing_session as jobs
from tools.swing_live_ledger import BUY, SELL

SHORT = '거래일 달력을 읽지 못했습니다.'
LONG = SHORT+' 고칠 때까지 보유한 주식의 자동 매도가 시작되지 않습니다. 증권사 앱에서 보유와 주문을 직접 확인하십시오.'


# 1. The calendar cannot be read

@pytest.fixture
def broken(market, pc, monkeypatch):  # noqa: F811
    """The next day at 10:00. `fail` breaks the calendar, for a number of reads or for good. It counts the reads."""
    healthy = swing_health.calendar_info

    def fail(error, times=None):
        reads = []

        def info(now):
            reads.append(now)
            if times is None or len(reads) <= times:
                raise error
            return healthy(now)
        monkeypatch.setattr(swing_health, 'calendar_info', info)
        return reads
    fail.repair = lambda: monkeypatch.setattr(swing_health, 'calendar_info', healthy)
    return fail


def next_day(market):  # noqa: F811
    market.now = (market.now+timedelta(days=1)).replace(hour=10, minute=0, second=0)


def lines(pc, text):  # noqa: F811
    return [m for m in pc.sent if m.split('\n')[1:] == [text]]


@pytest.mark.parametrize('error,code', [(ValueError('calendar'), 6), (sqlite3.DatabaseError('malformed'), 1), (KeyError('sessions'), 6)])
def test_shares_that_nothing_can_sell_are_told_once(market, pc, broken, monkeypatch, error, code):  # noqa: F811
    holding(market, monkeypatch)
    next_day(market)
    broken(error)
    for _ in range(60):
        assert jobs.main('monitor') == code
        market.now = market.now.replace(second=0)+timedelta(minutes=1)
    assert len(pc.sent) == 1 and lines(pc, '[장애] '+LONG)
    assert [d['kind'] for d in swing_alert.load()['deliveries']] == ['critical']


@pytest.mark.parametrize('case', ['nothing held', 'executor running'])
def test_the_short_text_is_enough_otherwise(market, pc, broken, monkeypatch, case):  # noqa: F811
    ex = holding(market, monkeypatch) if case == 'executor running' else None
    broken(ValueError('calendar'))
    for _ in range(5):
        if ex:
            ex.publish(None, market.now)
        assert jobs.main('monitor') == 6
        market.now += timedelta(seconds=45)
    assert len(pc.sent) == 1 and lines(pc, '[장애] '+SHORT)


@pytest.mark.parametrize('times', [1, 3])
def test_a_store_that_is_busy_for_a_moment_is_no_fault(market, pc, broken, monkeypatch, times):  # noqa: F811
    holding(market, monkeypatch).publish(None, market.now)
    market.now = market.now.replace(second=10)
    start = market.now
    reads = broken(sqlite3.OperationalError('locked'), times)
    assert jobs.main('monitor') == 0
    assert [(at-start).total_seconds() for at in reads[:times+1]] == [5*n for n in range(times+1)]
    assert not any('달력' in text for text in pc.sent)


@pytest.mark.parametrize('held', [True, False])
def test_the_end_of_the_fault_is_told_once(market, pc, broken, monkeypatch, held):  # noqa: F811
    if held:
        holding(market, monkeypatch)
    next_day(market)
    broken(ValueError('calendar'))
    assert jobs.main('monitor') == 6
    broken.repair()
    for _ in range(3):
        market.now += timedelta(minutes=1)
        jobs.main('monitor')
    found = [line for text in pc.sent for line in text.split('\n') if '달력' in line]
    assert found == ['[장애] '+(LONG if held else SHORT), '[복구] 해결됨: '+(LONG if held else SHORT)]


def test_other_alerts_stay_open_while_the_calendar_is_unknown(market, pc, broken, monkeypatch):  # noqa: F811
    """At ten in the morning it used to say that the session is over, because nobody could look it up."""
    ex = holding(market, monkeypatch)
    ex.publish(None, market.now)
    feed = json.loads(market.cfg.feed.read_text())
    live.save(market.cfg.feed, dict(feed, connected=False))
    pc.monitor(hour=10, minute=0)
    assert 'live.feed' in swing_alert.load()['active']
    broken(ValueError('calendar'))
    before = len(pc.sent)
    assert jobs.main('monitor') == 6
    text, = pc.sent[before:]
    assert '달력' in text and '[종료]' not in text and '[복구]' not in text
    assert 'live.feed' in swing_alert.load()['active']


@pytest.mark.parametrize('failure', ['faults', 'update', 'channel'])
def test_a_failing_alert_does_not_change_the_exit_code(market, pc, broken, monkeypatch, capsys, failure):  # noqa: F811
    def fail(*args):
        raise RuntimeError
    monkeypatch.setattr(swing_alert, failure, fail)
    broken(sqlite3.OperationalError('locked'))
    assert jobs.main('monitor') == 1 and not pc.sent
    assert capsys.readouterr().err == 'Session calendar unavailable\nCalendar alert failed RuntimeError\n'


@pytest.mark.parametrize('job', ['live', 'feed', 'preflight'])
def test_the_other_jobs_neither_wait_nor_send(market, pc, broken, monkeypatch, job):  # noqa: F811
    holding(market, monkeypatch)
    next_day(market)
    start = market.now
    for error, code in ((ValueError('calendar'), 6), (sqlite3.OperationalError('locked'), 1)):
        reads = broken(error)
        assert jobs.main(job) == code and len(reads) == 1
    assert market.now == start and not pc.sent


# 2. A sale by hand that is recorded some days later

WIDE = dict(levels=[7.5, 11, 14.5, 18, 21.5, 25])       # 168900 162500 156100 149700 143300 | 136900


def by_hand(account, ex, trade, qty=3):  # noqa: F811
    """The user sells in the broker's app and the program stops."""
    trade(SELL, qty, 168000)
    for _ in range(12):
        account.market.tick(ex, 168000)
    assert ex.s.halt['reason'] == 'MISMATCH'
    account.auction(ex, '15:32:01', 168000)


def pass_day(account, n):  # noqa: F811
    """A trading day of a program that has stopped."""
    m = account.market
    m.now, m.prior = datetime.fromisoformat(session(n)+'T09:00:05+09:00'), 168000
    m.quote(168000, changePct=0)
    ex = account.start()
    ex.tick()
    m.tick(ex, 168000, changePct=0)
    assert ex.s.session and ex.s.halt and not sales(ex)
    account.auction(ex, '15:32:01', 168000)
    return ex


def settle(account, qty, count=1):  # noqa: F811
    m = account.market
    m.now = m.now.replace(hour=16, minute=0)
    live.manual(m.cfg, account.broker, m.clock, ask=lambda _: f'010060 직접 매매 {count}건 반영')
    live.acknowledge(m.cfg, account.broker, m.clock, ask=lambda _: f'010060 {qty}주 정지 확인')


def sells_again(account, n, qty):  # noqa: F811
    m = account.market
    m.now = datetime.fromisoformat(session(n)+'T09:00:05+09:00')
    m.quote(168000, changePct=0)
    ex = account.start()
    ex.tick()
    assert ex.s.qty == qty and not ex.s.halt
    for _ in range(4):
        m.tick(ex, 130000, wait=11)
    assert not ex.s.qty and sum(o.filled for o in sales(ex)) == qty


@pytest.mark.parametrize('late', [0, 1, 2, 6])
def test_a_sale_by_hand_can_be_recorded_days_later(account, monkeypatch, late):  # noqa: F811
    ex = on(account, 5, 168000, bought=168500, **WIDE)
    held = ex.s.qty
    by_hand(account, ex, app(ex, monkeypatch))
    for n in range(6, 6+late):
        ex = pass_day(account, n)
    settle(account, held-3)
    ex = account.start()
    assert ex.s.qty == held-3 and not ex.s.halt
    assert [f['date'] for e in ex.ledger.events if e['type'] == 'manual' for f in e['fills']] == [session(5)]
    sells_again(account, 6+late, held-3)


@pytest.mark.parametrize('days,works', [(31, True), (32, False)])
def test_the_search_ends_after_a_month(account, monkeypatch, days, works):  # noqa: F811
    """Counted from the last session that was not halted, here the day of the purchase."""
    ex = on(account, 5, 168000, bought=168500, **WIDE)
    held = ex.s.qty
    by_hand(account, ex, app(ex, monkeypatch))
    pass_day(account, 6)
    pass_day(account, 1+days)
    if works:
        settle(account, held-3)
        assert account.start().s.qty == held-3
    else:
        with pytest.raises(SystemExit, match='정확히 설명할 수 없어'):
            settle(account, held-3)
        ex = account.start()
        assert ex.s.qty == held and ex.s.halt


def test_a_reviewed_halt_is_not_searched_again(account, monkeypatch):  # noqa: F811
    ex = on(account, 5, 168000, bought=168500, **WIDE)
    held, trade = ex.s.qty, app(ex, monkeypatch)
    by_hand(account, ex, trade)
    pass_day(account, 6)
    ex = pass_day(account, 7)
    settle(account, held-3)
    # The next sale by hand on the evening of the review, and two more days.
    trade(SELL, 2, 168000, day=session(7), time='160500')
    m = account.market
    m.now = datetime.fromisoformat(session(8)+'T09:00:05+09:00')
    m.quote(168000, changePct=0)
    ex = account.start()
    for _ in range(12):
        m.tick(ex, 168000, changePct=0)
    assert ex.s.halt['reason'] == 'MISMATCH'
    account.auction(ex, '15:32:01', 168000)
    pass_day(account, 9)
    asked, orders = [], ex.broker.orders
    monkeypatch.setattr(ex.broker, 'orders', lambda day: asked.append(day) or orders(day))
    settle(account, held-5)
    assert min(asked) == session(7)
    assert account.start().s.qty == held-5


def test_a_halt_later_on_the_day_of_a_review_starts_at_that_day(account, monkeypatch):  # noqa: F811
    """The days before the review still say halted in their own files."""
    ex = on(account, 5, 168000, bought=168500, **WIDE)
    held, trade = ex.s.qty, app(ex, monkeypatch)
    by_hand(account, ex, trade)
    pass_day(account, 6)
    m = account.market
    m.now = datetime.fromisoformat(session(7)+'T09:00:05+09:00')
    m.quote(168000, changePct=0)
    account.start().tick()
    live.manual(m.cfg, account.broker, m.clock, ask=lambda _: '010060 직접 매매 1건 반영')
    live.acknowledge(m.cfg, account.broker, m.clock, ask=lambda _: f'010060 {held-3}주 정지 확인')
    trade(SELL, 2, 168000, day=session(7), time='100000')
    ex = account.start()
    for _ in range(12):
        m.tick(ex, 168000, changePct=0)
    assert ex.s.halt['reason'] == 'MISMATCH'
    account.auction(ex, '15:32:01', 168000)
    pass_day(account, 8)
    asked, orders = [], ex.broker.orders
    monkeypatch.setattr(ex.broker, 'orders', lambda day: asked.append(day) or orders(day))
    settle(account, held-5)
    assert min(asked) == session(7) and account.start().s.qty == held-5


# 3. The revocation at the cumulative loss limit cannot be written

def revocation(root, now, case):
    path = root/'revoked.json'
    if case == 'damaged':
        path.write_text('{')
        path.chmod(0o600)
    elif case == 'ahead':
        live.save(path, dict(at=(now+timedelta(seconds=30)).isoformat(), reason='REVOKED'))


@pytest.mark.parametrize('case', ['no file', 'damaged', 'ahead'])
def test_the_loss_limit_sells_without_the_revocation(account, case):  # noqa: F811
    ex, m = on(account, 20, 178800, levels=[2, 3, 4, 5, 6, 60]), account.market
    ex.cfg = replace(ex.cfg, total_loss_pct=2)
    revocation(m.cfg.root, m.now, case)
    buys, low = len(ex.s.orders), next(p for p in range(170000, 60000, -100) if ex.s.worth(p) <= -200_000)
    assert not sales(ex)
    m.now += timedelta(seconds=2)
    m.quote(low, ask1=low+100, askQty1=1)
    ex.step()
    assert 'TOTAL' in ex.s.hits and [o.reason for o in sales(ex)] == ['TOTAL_LOSS']       # the very first tick
    for _ in range(5):
        m.now += timedelta(seconds=2)
        m.quote(low)
        ex.step()
    assert not ex.s.qty and ex.errors == 0
    assert len([o for o in ex.s.orders.values() if o.side == BUY]) == buys and not ex.s.open(BUY)
    failed = [e['error'] for e in ex.ledger.events if e['type'] == 'revoke_error']
    assert failed == ([] if case == 'no file' else ['ValueError'])
    account.close(ex, low)
    # The next morning: the file alone ends the approval, and no price on the way down buys anything.
    m.now, cfg = datetime.fromisoformat(session(21)+'T08:52:00+09:00'), replace(m.cfg, policy='r7')
    if case != 'no file':
        (m.cfg.root/'revoked.json').unlink()
        assert live.standing(cfg, m.now)
        revocation(m.cfg.root, m.now, case)
    with pytest.raises(ValueError):
        live.standing(cfg, m.now)
    with pytest.raises(SystemExit, match='승인하지 않았습니다'):
        account.morning(session(21), low)
    ex = account.start()
    for price in (low, low*9//10//100*100, low*8//10//100*100):
        m.tick(ex, price)
    assert ex.arm(m.now) is None and not ex.s.orders and not account.broker.holdings()[0]
