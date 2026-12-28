"""Offline executor fault injection. No real adapter, account, approval files or external calls."""
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
import json
import socket
import sys

import pytest

from tools import swing_live_executor as live
from tools.swing_live_ledger import BUY, SELL, control
from tools.swing_live_policy import Config, ONE_SHARE, R4, engine


class Market:
    now = datetime.fromisoformat('2026-12-23T09:00:00+09:00')
    prior = 182600

    def __init__(self, root):
        self.cfg = Config(root=root, feed=root/'feed/latest.json')
        self.quote()

    def calendar(self, now):
        return ((now.date()-timedelta(days=1)).isoformat(),
                dict(date=now.date().isoformat(), open='09:00', close='15:30'), None)

    def decide(self, cfg, now, session):
        return dict(date=session['date'], priorCompleteClose=self.prior, sessionStartMinute=540, continuousLast=919,
                    signals=[], bars=[], ids=['PRICE'], answer=dict(
                        risk='LOW', action='ALLOW', entryFactor=1, spacingFactor=1, weights=[35,25,10,10,10,10,0],
                        targetFactors=[1,1,1], rationale='example', warning='risk', evidence_ids=['PRICE'], links=[]))

    def quote(self, price=182600, **changes):
        at = self.now.isoformat()
        q = dict(price=price, bid1=price-100, ask1=price+100, bidQty1=100, askQty1=100,
                 halted=False, vi=False, receivedAt=at, tradeAt=at)
        q.update(changes)
        live.save(self.cfg.feed, dict(version=1, connected=True, at=at, symbols={self.cfg.ticker:q}))

    def clock(self):
        return self.now

    def start(self, amount=7000000):
        return live.practice_executor(self.cfg, amount, self.clock, calendar=self.calendar, decide=self.decide)

    def tick(self, ex, price=182600, wait=2, **changes):
        self.now += timedelta(seconds=wait)
        self.quote(price, **changes)
        return ex.tick()


@pytest.fixture
def market(tmp_path, monkeypatch):
    def forbidden(*args, **kwargs):
        pytest.fail('network access')
    monkeypatch.setattr(socket.socket, 'connect', forbidden)
    monkeypatch.setitem(sys.modules, 'tools.swing_live_kis', None)
    return Market(tmp_path)


def test_integral_float_prior_from_minute_storage(market):
    market.prior = 182600.0
    ex = market.start()
    ex.tick()
    assert type(ex.s.session['priorClose']) is int and ex.s.session['priorClose'] == 182600
    assert ex.ok and not ex.s.halt and ex.s.open()[0].limit == 164300


@pytest.mark.parametrize('price', [True, '182600', 0, -1.0, 182600.5, float('inf'), float('nan'), 2**53])
def test_invalid_prior_never_opens_session(market, price):
    market.prior = price
    ex = market.start()
    with pytest.raises(ValueError):
        ex.tick()
    assert not ex.s.session and not ex.s.orders


def test_full_ladder_and_three_exits(market):
    ex = market.start()
    ex.tick()
    assert ex.mode == 'DRY_RUN'
    assert [o.limit for o in ex.s.open()] == [164300,163100,161800,160600,159400,158200]
    assert sum(o.qty for o in ex.s.open()) == 41
    assert ex.s.reserved() <= 7000000
    market.tick(ex, 158000)
    assert ex.s.qty == 41 and ex.s.position['stage'] == 6
    assert ex.levels(ex.s)['stop'] == pytest.approx(ex.s.position['avg']*.95)
    for _ in range(4):
        market.tick(ex, 182600)
    assert [o.qty for o in ex.s.orders.values() if o.side == SELL] == [14,14,13]
    assert not ex.s.qty and not ex.s.open() and ex.s.exited
    expected = 41*(182500*(1-ex.s.session['fee']-ex.s.session['tax'])-158100*(1+ex.s.session['fee']))
    assert ex.s.realized == pytest.approx(expected)
    assert ex.ledger.ref_path.stat().st_mode & 0o777 == 0o600
    for path in [ex.folder/'status.json', ex.ledger.path]:
        assert '"ref"' not in path.read_text()


def test_partial_duplicate_fill_restart_and_kill(market):
    ex = market.start()
    ex.tick()
    market.tick(ex, 164300, ask1=164300, askQty1=1)
    assert ex.s.qty == 1 and ex.s.open()[0].state == 'partially_filled'
    assert ex.levels(ex.s)['stop'] is None
    ex = market.start()
    ex.tick()
    assert ex.s.qty == 1 and len(ex.s.orders) == 6
    (market.cfg.root/'KILL').touch()
    market.tick(ex)
    market.tick(ex, 190000)
    assert not ex.s.open() and ex.s.qty == 1 and ex.s.halt['reason'] == 'KILL_SWITCH'
    assert control(ex.folder/'status.json')['mode'] == 'HALTED'


@pytest.mark.parametrize('crash', ['before','after','after_ref','after_accepted','after_fill','torn'])
def test_crash_does_not_resend(market, monkeypatch, crash):
    ex = market.start()
    original, submit, record = ex.ledger.log, ex.broker.submit, ex.ledger.save_ref
    def interrupt(*a, **k):
        raise KeyboardInterrupt
    def log(kind, **data):
        original(kind, **data)
        if (kind == 'accepted' and crash == 'after_accepted') or (kind == 'fill' and crash == 'after_fill'):
            interrupt()
    def write(*args):
        if crash == 'torn':
            with ex.ledger.path.open('ab') as f:
                f.write(b'{"seq":')
            interrupt()
        if crash == 'before':
            interrupt()
        ref = submit(*args)
        if crash == 'after':
            interrupt()
        return ref
    def save_ref(*args):
        record(*args)
        if crash == 'after_ref':
            interrupt()
    monkeypatch.setattr(ex.ledger, 'log', log)
    monkeypatch.setattr(ex.ledger, 'save_ref', save_ref)
    monkeypatch.setattr(ex.broker, 'submit', write)
    with pytest.raises(KeyboardInterrupt):
        ex.tick()
        market.tick(ex, 164000)
    ex = market.start()
    market.tick(ex, 164000 if crash == "after_fill" else 182600, wait=31)
    if crash in ('before','torn'):
        assert ex.s.unresolved and not ex.broker.orders(ex.day)
        for _ in range(3):      # a minute of clean checks shows that the broker never got it
            market.tick(ex, wait=20)
        assert not ex.s.open() and not ex.s.halt and not ex.broker.orders(ex.day)
    else:
        assert len(ex.s.orders) == len(ex.broker.orders(ex.day)) == 6
        assert ex.s.qty == (4 if crash == 'after_fill' else 0)


@pytest.mark.parametrize('accepted', [False,True])
def test_response_lost(market, monkeypatch, accepted):
    ex = market.start()
    submit = ex.broker.submit
    def lost(*args):
        if accepted:
            submit(*args)
        raise TimeoutError
    monkeypatch.setattr(ex.broker, 'submit', lost)
    ex.tick()
    assert ex.s.unresolved and len(ex.s.open()) == 1
    monkeypatch.setattr(ex.broker, 'submit', submit)
    market.tick(ex)
    if accepted:
        assert len(ex.broker.orders(ex.day)) == 6 and not ex.s.unresolved
    else:
        assert ex.ok is None and len(ex.s.open()) == 1
        market.tick(ex, wait=31)
        assert ex.s.unresolved and not ex.broker.orders(ex.day)
        market.tick(ex, wait=29)
        assert not ex.s.open() and not ex.s.halt and not ex.broker.orders(ex.day)


@pytest.mark.parametrize('fault', ['stale','disconnected','halt','vi','missing','cold','late','date'])
def test_quote_and_hours(market, fault):
    if fault == 'cold':
        market.now = market.now.replace(hour=8, minute=59)
    if fault == 'late':
        market.now = market.now.replace(hour=15, minute=20)
    if fault == 'date':
        market.now = market.now.replace(day=29)
        market.cfg = live.replace(market.cfg, no_buy_dates=(market.now.date().isoformat(),))
    market.quote()
    ex = market.start()
    if fault == 'stale':
        market.quote(tradeAt=(market.now-timedelta(seconds=61)).isoformat())
    if fault == 'disconnected':
        live.save(market.cfg.feed, dict(control(market.cfg.feed), connected=False))
    if fault == 'halt':
        market.quote(halted=True)
    if fault == 'vi':
        market.quote(vi=True)
    if fault == 'missing':
        market.quote(ask1=None)
    ex.tick()
    assert not ex.s.orders


def silence(market, ex, seconds, **changes):
    """The last trade stays where it was while everything else goes on."""
    last = market.now.isoformat()
    for _ in range(seconds//10):
        book = (market.now+timedelta(seconds=10)).isoformat()
        market.tick(ex, wait=10, **{**dict(tradeAt=last, bookAt=book), **changes})


def test_minutes_without_a_trade_keep_the_resting_buys(market):
    ex = market.start()
    ex.tick()
    resting = [o.id for o in ex.s.open(BUY)]
    silence(market, ex, 600)
    assert resting and [o.id for o in ex.s.open(BUY)] == resting and len(ex.s.orders) == len(resting)
    assert not any(e['type'] == 'cancel_intent' for e in ex.ledger.events)


@pytest.mark.parametrize('fault', [dict(bookAt=None), dict(bookAt='2026-12-22T09:00:00+09:00'), dict(vi=True), dict(vi=None),
                                   dict(halted=True), 'disconnected', 'old file'])
def test_an_outage_still_withdraws_the_resting_buys(market, monkeypatch, fault):
    ex = market.start()
    ex.tick()
    assert ex.s.open(BUY)
    if isinstance(fault, str):
        real = live.control
        changed = dict(connected=False) if fault == 'disconnected' else dict(at=market.now.isoformat())
        monkeypatch.setattr(live, 'control', lambda path: {**real(path), **changed} if path == ex.cfg.feed else real(path))
        fault = {}
    silence(market, ex, 180, **fault)
    assert not ex.s.open(BUY)


def test_no_new_buy_while_the_last_trade_is_old(market):
    ex = market.start()
    old = (market.now-timedelta(seconds=61)).isoformat()
    for _ in range(12):
        market.tick(ex, wait=10, tradeAt=old, bookAt=(market.now+timedelta(seconds=10)).isoformat())
    assert not ex.s.orders
    market.tick(ex)
    assert ex.s.open(BUY)


def test_mismatch_blocks_then_halts(market, monkeypatch):
    ex = market.start()
    monkeypatch.setattr(ex.broker, 'holdings', lambda: (1,1))
    ex.tick()
    assert ex.ok is False and not ex.s.orders
    market.tick(ex, wait=16)
    assert ex.s.halt['reason'] == 'MISMATCH'


def test_signal_cancel_before_replace_and_fill_race(market, monkeypatch):
    ex = market.start()
    ex.tick()
    old = ex.decide
    def changed(*args):
        return dict(old(*args), bars=[dict(minute=599, close=180000, high=180000, low=180000, open=180000, volume=1)],
                    signals=[dict(at=600,status='OK',close=180000,methods={'pattern':[7]})])
    monkeypatch.setattr(ex, 'decide', changed)
    cancel = ex.broker.cancel
    def race(*args):
        market.quote(164000)
        cancel(*args)
    monkeypatch.setattr(ex.broker, 'cancel', race)
    market.tick(ex, wait=3660)
    assert len(ex.s.orders) == 6 and not ex.s.plan
    market.tick(ex, 165000)
    assert ex.s.qty == 4 and [o.stage for o in ex.s.open()] == [2,3,4,5,6]


@pytest.mark.parametrize('price,hit', [(148000,'DAY'), (135000,'TOTAL')])
def test_losses(market, price, hit):
    ex = market.start()
    ex.tick()
    market.tick(ex, 158000)
    market.tick(ex, price)
    assert hit in ex.s.hits
    if hit == 'DAY':
        assert not ex.s.halt and ex.s.open(SELL)[0].reason == 'STOP'
    else:
        assert not ex.s.halt and ex.s.open(SELL)[0].reason == 'TOTAL_LOSS'
    ex = market.start()
    market.tick(ex, price)
    assert hit in ex.s.hits


def test_small_cap_no_forced_share(market):
    ex = market.start(200000)
    ex.tick()
    assert not ex.s.orders


def fake_live(market, monkeypatch, policy=ONE_SHARE, gate=True, with_arm=True):
    """Drive the LIVE branches entirely in memory with PracticeBroker and an injected approval."""
    cfg = market.cfg
    practice = market.start()
    broker = practice.broker
    broker.begin(7000000)
    broker.ids = {'mock': 'synthetic'}
    arm = dict(version=1, ticker=cfg.ticker, date=practice.day, at=market.now.isoformat(), policy=policy,
               cash=7000000, capitalCap=7000000, qty=0, price=market.prior, reapproved=False,
               noBuyDates=list(cfg.no_buy_dates), emergencyStopPct=None, binding=live.binding(cfg.root, broker, True))
    monkeypatch.setattr(live, 'private', lambda path: None)
    read = live.control
    monkeypatch.setattr(live, 'control', lambda path: (arm if with_arm else None) if path.name=='arm.json' else read(path))
    monkeypatch.setattr(live, 'preflight', lambda now, root: gate)
    monkeypatch.setattr(live, 'system_ready', lambda *args: True)
    ex = live.Executor(cfg, live.LIVE, broker, clock=market.clock, calendar=market.calendar, decide=market.decide)
    return ex, arm


@pytest.mark.parametrize('invalid', ['missing','expired','future','changed_cap','no_go','system','account','debt','unknown','date'])
def test_live_closed_by_default(market, monkeypatch, invalid):
    ex, arm = fake_live(market, monkeypatch, gate=invalid!='no_go', with_arm=invalid!='missing')
    if invalid == 'expired':
        arm['date'] = '2026-12-22'
    if invalid == 'future':
        arm['at'] = (market.now+timedelta(minutes=1)).isoformat()
    if invalid == 'changed_cap':
        arm['capitalCap'] += 1
    if invalid == 'system':
        monkeypatch.setattr(live, 'system_ready', lambda *args: None)
    if invalid == 'account':
        ex.broker.ids = {'mock':'other'}
    if invalid in ('debt','unknown'):
        funds = ex.broker.funds
        monkeypatch.setattr(ex.broker, 'funds', lambda: dict(funds(), loans=1 if invalid=='debt' else None))
    if invalid == 'date':
        market.now += timedelta(days=1)
    ex.tick()
    assert not ex.broker.orders(ex.day)


def test_one_share_round_trip_once(market, monkeypatch):
    ex, arm = fake_live(market, monkeypatch)
    ex.tick()
    for _ in range(4):
        market.tick(ex)
    assert ex.ok and not ex.s.open() and not ex.s.qty
    assert [(o.side, o.filled) for o in ex.s.orders.values()] == [(BUY,1),(SELL,1)]
    assert not list(market.cfg.root.rglob('arm.json'))
    arm['capitalCap'] += 100
    arm['cash'] += 100
    assert 'NOT_ARMED' in ex.live_gate()
    ex.broker.ids = {'mock':'other'}
    with pytest.raises(ValueError):
        live.Executor(ex.cfg, live.LIVE, ex.broker, clock=market.clock, calendar=market.calendar)


def test_unreadable_fill_recovers_after_restart_without_a_second_buy(market, monkeypatch):
    """2026-12-23: the buy filled, but its order row could not be parsed and the cancel found nothing to cancel."""
    ex, _ = fake_live(market, monkeypatch)
    broker, sent = ex.broker, []
    orders, cancel, submit = broker.orders, broker.cancel, broker.submit

    def unreadable(day):
        raise KeyError('field')

    def nothing_to_cancel(*args):
        raise ValueError('cancel_mismatch')

    def once(side, limit, qty):
        sent.append((side, qty))
        return submit(side, limit, qty)

    broker.submit = once
    ex.tick()
    broker.orders, broker.cancel = unreadable, nothing_to_cancel
    for _ in range(20):
        market.tick(ex)
    assert ex.ok is None and not ex.s.halt and not ex.s.qty and sent == [(BUY, 1)]
    broker.orders, broker.cancel = orders, cancel
    ex = live.Executor(ex.cfg, live.LIVE, broker, clock=market.clock, calendar=market.calendar, decide=market.decide)
    for _ in range(8):
        market.tick(ex)
    assert ex.ok and not ex.s.halt and not ex.s.open() and not ex.s.qty and sent == [(BUY, 1), (SELL, 1)]
    assert [(o.side, o.filled) for o in ex.s.orders.values()] == [(BUY, 1), (SELL, 1)]


def test_live_power_shrinks_cap_never_expands(market, monkeypatch):
    ex, arm = fake_live(market, monkeypatch, R4)
    ex.broker.begin(20000000)
    ex.tick()
    assert ex.s.session['capitalCap'] == arm['capitalCap'] and ex.s.reserved() < arm['capitalCap']
    assert len(ex.s.open()) == 6
    monkeypatch.setattr(live,'preflight',lambda *a: False)
    market.tick(ex)
    market.tick(ex)
    assert not ex.s.open()


def test_cash_reduced(market, monkeypatch):
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.broker.begin(400000)
    ex.tick()
    assert len(ex.s.open()) == 1 and ex.s.open()[0].qty == 2


def test_no_approval_or_go_without_evidence(market, monkeypatch):
    assert not live.approval(market.cfg.root, market.now, market.cfg.ticker)
    assert not live.preflight(market.now, market.cfg.root)
    assert live.system_ready(market.now, market.cfg.root, R4) is None
    monkeypatch.setattr(sys.stdin, 'isatty', lambda: False)
    with pytest.raises(SystemExit):
        live.confirm(market.cfg, None, R4, clock=market.clock)


def test_day_end_and_next_day_retain_initial_limit(market):
    ex = market.start()
    ex.tick()
    market.tick(ex,158000)
    market.now = market.now.replace(hour=15,minute=32)
    market.tick(ex,158000)
    assert ex.s.ended
    market.now = market.now.replace(day=24,hour=9,minute=0)
    market.prior = 158000
    ex = market.start(15000000)
    market.tick(ex,135000)
    assert 'TOTAL' in ex.s.hits and ex.s.open(SELL)[0].reason == 'TOTAL_LOSS'
    assert ex.s.session['baseCap'] == 7000000 and ex.s.session['age'] == 1


def test_cancel_lost_with_restart(market, monkeypatch):
    ex = market.start()
    ex.tick()
    cancel = ex.broker.cancel
    def lost(*args):
        cancel(*args)
        raise TimeoutError
    monkeypatch.setattr(ex.broker, 'cancel', lost)
    (market.cfg.root/'KILL').touch()
    market.tick(ex)
    assert ex.s.unresolved
    ex = market.start()
    market.tick(ex)
    assert not ex.s.open() and len(ex.s.orders) == 6


def test_emergency_opt_in_and_regular_stop_off(market):
    market.cfg = live.replace(market.cfg, emergency_stop_pct=2)
    ex = market.start()
    ex.tick()
    market.tick(ex, 164000)
    market.tick(ex, 160000, ask1=165000)
    assert ex.levels(ex.s)['stop'] is None
    assert ex.s.open(SELL)[0].reason == 'EMERGENCY_STOP'


def test_notice_forces_reconcile(market):
    ex = market.start(200000)
    ex.tick()
    first = ex.checked
    market.tick(ex)
    assert ex.checked == first
    live.save(market.cfg.feed.parent/'reconcile.json', dict(version=1, seq=1))
    market.tick(ex)
    assert ex.checked > first


def test_no_resend_without_confirmed_cancellation(market, monkeypatch):
    ex = market.start()
    ex.tick()
    (market.cfg.root/'KILL').touch()
    monkeypatch.setattr(ex.broker, 'cancel', lambda *a: None)
    market.tick(ex)
    ex.broker.close = None  # simulate a broker that still reports open orders
    for _ in range(20):
        market.tick(ex)
    assert len(ex.s.open()) == len(ex.s.orders) == 6
    market.now = market.now.replace(hour=15,minute=32)
    market.tick(ex)
    assert ex.s.ended and len(ex.s.orders) == 6     # day orders are over after the close


ARCHIVE = Path.home()/'.local/state/prism-agent-db1/pointb-20260911-1218'


@pytest.mark.skipif(not (ARCHIVE/'minutes.json').is_file(), reason='local OCI archive')
def test_stored_oci_day_and_readiness(market):
    data = json.loads((ARCHIVE/'minutes.json').read_bytes())
    sessions = dict(data['sessions'])
    day = '2026-09-14'
    market.prior = sessions['2026-09-11'][-1][4]
    market.now = datetime.fromisoformat(day+'T09:00:00+09:00')
    ex = market.start()
    assert len(sessions[day]) == 380
    for stamp, _, _, _, price, _ in sessions[day]:
        market.now = market.now.replace(hour=int(stamp[:2]), minute=int(stamp[2:4]))
        market.quote(price,bid1=price-500,ask1=price+500)
        assert not ex.tick()
    market.now = market.now.replace(hour=15,minute=32)
    market.tick(ex, price, bid1=price-500,ask1=price+500)
    assert ex.s.ended and ex.ok and not ex.s.unresolved and not ex.s.halt
    proof = dict(version=1, ticker=market.cfg.ticker, at=market.now.isoformat(),
                 practiceDate=day, practiceVerified=True, alertsReceived=True)
    live.save(market.cfg.root/'system-ready.json',proof)
    assert live.system_ready(market.now,market.cfg.root,ONE_SHARE) is True
    assert live.system_ready(market.now,market.cfg.root,R4) is not True


def test_lost_live_responses_are_found_in_the_order_list(market, monkeypatch):
    ex, _ = fake_live(market, monkeypatch)
    submit = ex.broker.submit
    def lost(*args):
        submit(*args)
        raise TimeoutError
    monkeypatch.setattr(ex.broker, 'submit', lost)
    ex.tick()
    for _ in range(4):
        market.tick(ex)
    assert [(o.side, o.state) for o in ex.s.orders.values()] == [(BUY, 'filled'), (SELL, 'filled')]
    assert not ex.s.halt and len(ex.ledger.refs) == len(ex.broker.orders(ex.day)) == 2


def test_no_phantom_liquidity_across_levels(market):
    ex = market.start()
    ex.tick()
    market.tick(ex, 158000, askQty1=5)
    assert ex.s.qty == 5
    ex.tick()
    assert ex.s.qty == 5
    market.tick(ex,158000,askQty1=2)
    assert ex.s.qty == 7


def test_no_go_when_practice_interrupted(market,monkeypatch):
    ex = market.start()
    ex.tick()
    market.now = market.now.replace(hour=15,minute=32)
    market.tick(ex)
    assert ex.s.ended
    monkeypatch.setattr(sys.stdin,'isatty',lambda: True)
    monkeypatch.setattr(sys.stdout,'isatty',lambda: True)
    live.verify_system(ex.cfg, market.now, ex.day, ask=lambda *_:'확인했습니다')
    assert live.system_ready(market.now, ex.cfg.root, ONE_SHARE) is True
    market.now += timedelta(days=1)
    with pytest.raises(SystemExit):
        live.verify_system(ex.cfg,market.now,ex.day,ex.day,ask=lambda *_:'확인했습니다')
    assert live.system_ready(market.now,ex.cfg.root,R4) is not True


def test_order_bounds(market):
    ex = market.start()
    ex.tick()
    with pytest.raises(ValueError):
        ex.send(BUY,1,123456,1)
    assert not ex.send(BUY,1,100000,1)
    with pytest.raises(ValueError):
        ex.send(SELL,1,170000,1)
    assert len(ex.s.orders) == 6


def test_order_rejection_and_feed_disconnect(market,monkeypatch):
    ex = market.start()
    submit = ex.broker.submit
    def reject(side, limit, qty):
        if limit == 163100:
            raise live.h.BrokerRejected('ABCD1234')
        return submit(side,limit,qty)
    monkeypatch.setattr(ex.broker,'submit',reject)
    ex.tick()
    assert [o.state for o in ex.s.orders.values()] == ['accepted','rejected']
    market.now += timedelta(seconds=70)
    ex.tick()
    ex.tick()
    assert not ex.s.open()


def test_full_evidence_required_before_r4(market, monkeypatch):
    ex = market.start()
    for _ in range(380):
        market.quote()
        ex.tick()
        market.now += timedelta(minutes=1)
    market.now = market.now.replace(minute=30)
    assert ex.tick()
    practice_date = ex.day
    market.now = market.now.replace(day=24, hour=9, minute=0)
    market.quote()
    with monkeypatch.context() as patch:
        test, _ = fake_live(market, patch)
        test.tick()
        market.tick(test)
        market.tick(test)
        assert not test.s.open() and test.s.exited
    proof = dict(version=1,ticker=ex.cfg.ticker,at=market.now.isoformat(),practiceVerified=True,
                 practiceDate=practice_date,oneShareDate=test.day,alertsReceived=True,feedRecovered=True,
                 oneShareVerified=True)
    assert live.system_ready(market.now,ex.cfg.root,R4,proof=proof) is not True
    market.now += timedelta(days=4)
    assert live.system_ready(market.now,ex.cfg.root,R4,proof=proof) is True
    proof['feedRecovered'] = None
    assert live.system_ready(market.now,ex.cfg.root,R4,proof=proof) is not True


@pytest.mark.parametrize('answers,ready', [
    ([None, True], True), ([None, None, True], True),       # a retried inquiry compared nothing
    ([False, True], None), ([True, False], None),           # a real difference always disqualifies
    ([None], None), ([True, None], None)])                  # the last comparison must have succeeded
def test_retried_inquiry_does_not_void_a_trial(market, answers, ready):
    ex = market.start()
    ex.tick()
    for ok in answers:
        ex.ledger.log('reconcile', ok=ok, problems=[] if ok else ['ORDERS_CHANGED'])
    proof = dict(version=1, ticker=ex.cfg.ticker, at=market.now.isoformat(), practiceDate=ex.day,
                 practiceVerified=True, alertsReceived=True)
    assert live.system_ready(market.now, ex.cfg.root, ONE_SHARE, proof=proof) is ready


@pytest.mark.parametrize("fault", ["decision", "preflight", "revoked", "system", "funds", "total"])
def test_exit_independent_of_buy_gate(market, monkeypatch, fault):
    ex, arm = fake_live(market, monkeypatch, R4)
    ex.tick()
    market.tick(ex, 158000)
    assert ex.s.qty == 41
    if fault == "decision":
        ex.decide = lambda *_: None
    if fault == "preflight":
        monkeypatch.setattr(live, "preflight", lambda *_: False)
    if fault == "revoked":
        arm.clear()
    if fault == "system":
        monkeypatch.setattr(live, "system_ready", lambda *_: False)
    if fault == "funds":
        monkeypatch.setattr(ex.broker, "funds", lambda: None)
    price = 135000 if fault == "total" else 148000
    market.tick(ex, price, wait=60)
    assert [o.reason for o in ex.s.open(SELL)] == ["TOTAL_LOSS" if fault == "total" else "STOP"]
    market.tick(ex, price)
    assert ex.s.qty == 0 and not ex.s.open()


def restart(market, ex):
    return live.Executor(market.cfg, live.LIVE, ex.broker, clock=market.clock,
                         calendar=market.calendar, decide=market.decide)


def test_overnight_no_arm_no_ai_still_liquidates_through_partial_fill(market, monkeypatch):
    ex, arm = fake_live(market, monkeypatch, R4)
    ex.tick()
    market.tick(ex, 158000)
    market.now = market.now.replace(day=24)
    arm.clear()
    market.decide = lambda *_: None
    market.prior = 158000
    bars = [["151900", 158000, 158000, 158000, 158000, 1]]

    def prices(day, *, local_previous):
        assert day == "2026-12-24" and local_previous == "2026-12-23"
        return dict(ticker=ex.cfg.ticker, sessions=[["2026-12-23", bars]])

    monkeypatch.setattr(live.pointb_local, "prices", prices)
    ex = restart(market, ex)
    bars[0][0] = "151800"
    market.tick(ex, 135000)
    assert not ex.s.session and not ex.s.open()
    bars[0][0] = "151900"
    market.tick(ex, 135000)
    assert ex.s.session["priorClose"] == 158000 and ex.s.session["capitalSource"] == "CARRY_ONLY"
    assert ex.s.open(SELL)[0].reason == "TOTAL_LOSS"
    market.tick(ex, 135000, bidQty1=2)
    assert ex.s.qty == 39
    ex = restart(market, ex)
    market.tick(ex, 135000)
    assert ex.s.qty == 0 and len(ex.s.orders) == 1 and "TOTAL" in ex.s.hits
    assert not ex.send(BUY, 1, 160000, 1)


def test_five_errors_rebuild_and_reconcile_then_exit(market, monkeypatch):
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    market.tick(ex, 158000)
    with monkeypatch.context() as patch:
        patch.setattr(ex, "tick", lambda: 1/0)
        for _ in range(5):
            assert not ex.step()
    assert ex.ok is None and "ERROR" in ex.s.hits and not ex.s.halt
    ex = restart(market, ex)
    with monkeypatch.context() as patch:
        patch.setattr(ex.broker, "holdings", lambda: 1/0)
        market.tick(ex, 148000)
        assert ex.ok is None and not ex.s.open()
    market.tick(ex, 148000)
    assert ex.ok and ex.s.open(SELL)[0].reason == "STOP"
    assert not ex.send(BUY, 1, 155000, 1)
    assert "EXECUTOR_ERROR" in control(ex.folder/"status.json")["buyBlocks"]


@pytest.mark.parametrize("fault", ["stale", "vi", "halted", "KILL", "mismatch", "pending"])
def test_liquidation_waits_for_common_safety(market, monkeypatch, fault):
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    market.tick(ex, 158000)
    ex.ledger.log("limit", hit="TOTAL")
    changes = {}
    if fault in ("vi", "halted"):
        changes[fault] = True
    if fault == "KILL":
        (ex.cfg.root/"KILL").touch()
    if fault == "stale":
        changes["tradeAt"] = (market.now-timedelta(minutes=3)).isoformat()
    if fault == "pending":
        ex.ledger.log("intent", id="sell-7", side=SELL, stage=1, qty=1, limit=150000, plan=1, reason="TARGET")
    with monkeypatch.context() as patch:
        if fault == "mismatch":
            patch.setattr(ex.broker, "holdings", lambda: (1, 1))
        market.tick(ex, 135000, wait=31, **changes)
        market.tick(ex, 135000, wait=18, **changes)
        assert not any(o["side"] == SELL for o in ex.broker.orders(ex.day))
    market.tick(ex, 135000)
    if fault in ("KILL", "mismatch"):
        assert ex.s.halt and not any(o["side"] == SELL for o in ex.broker.orders(ex.day))
    else:
        assert ex.s.open(SELL)[0].reason == "TOTAL_LOSS"


def test_kis_callback_checks_pending_side_and_revocation(market, monkeypatch):
    ex, arm = fake_live(market, monkeypatch)
    submit = ex.broker.submit
    seen = []

    def inspect(side, limit, qty):
        seen.append(side)
        assert ex.authorized()
        if side == BUY:
            arm.clear()
            assert not ex.authorized()
        return submit(side, limit, qty)

    monkeypatch.setattr(ex.broker, "submit", inspect)
    assert not ex.authorized()
    ex.tick()
    market.tick(ex)
    assert seen == [BUY, SELL] and not ex.authorized()


def standing_fixture(market, monkeypatch):
    broker = market.start().broker
    broker.begin(7000000)
    broker.ids = {"fixture": "synthetic"}
    monkeypatch.setattr(live, "system_ready", lambda *_: True)
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr(sys.stdout, "isatty", lambda: True)

    def run(action, answer="010060 R4 상시 승인"):
        return live.confirm(market.cfg, broker, R4, clock=market.clock, calendar=market.calendar,
                            ask=lambda _: answer, action=action)
    return broker, run


def test_standing_approval_freeze_revocation(market, monkeypatch, capsys):
    broker, run = standing_fixture(market, monkeypatch)
    cfg, now = market.cfg, market.now
    folder = cfg.root/now.date().isoformat()
    path = cfg.root/"standing.json"
    with pytest.raises(SystemExit):
        run("approve", "yes")
    assert not path.exists()
    run("approve")
    assert "검증 근거는 부족합니다" in capsys.readouterr().out
    assert path.stat().st_mode & 0o777 == 0o600 and "synthetic" not in path.read_text()
    original = path.read_bytes()
    public = cfg.root/"approval-status.json"
    assert control(public)["event"] == "STANDING" and control(public)["dailyAt"] is None
    assert control(public)["policy"] == R4
    assert not live.approval(folder, now, cfg.ticker)
    run("prepare")
    arm = live.approval(folder, now, cfg.ticker)
    assert arm["version"] == 2 and arm["capitalCap"] == 7000000
    assert control(public)["event"] == "PREPARED" and control(public)["dailyAt"] == now.isoformat()
    assert control(public)["policy"] == R4
    broker.begin(9000000)
    with pytest.raises(SystemExit):
        run("prepare")
    assert live.approval(folder, now, cfg.ticker) == arm
    monkeypatch.setattr(live, "preflight", lambda *_: False)
    ex = live.Executor(cfg, live.LIVE, broker, clock=market.clock, calendar=market.calendar, decide=market.decide)
    ex.tick()
    assert not ex.s.orders
    monkeypatch.setattr(live, "preflight", lambda *_: True)
    ex.tick()
    assert len(ex.s.open()) == 6
    market.tick(ex, 158000)
    live.revoke(cfg, market.clock, lambda _: "010060 승인 해제")
    assert not live.approval(folder, market.now, cfg.ticker) and original == path.read_bytes()
    evidence = control(public)
    assert evidence["event"] == "INVALIDATED" and evidence["reason"] == "REVOKED" and "policy" not in evidence
    assert evidence["standingAt"] == evidence["dailyAt"] == evidence["verifiedAt"] == now.isoformat()
    assert evidence["revokedAt"] == market.now.isoformat()
    assert not any(key in public.read_text() for key in ("cash", "binding", "7000000", "synthetic", "rules"))
    market.tick(ex, 148000)
    assert ex.s.open(SELL)[0].reason == "STOP"


def test_the_morning_check_keeps_the_reason_of_whoever_ended_the_approval(market, monkeypatch):
    from tools.swing_live_approval import invalidate, save
    _, run = standing_fixture(market, monkeypatch)
    root = market.cfg.root
    run("approve")
    live.revoke(market.cfg, market.clock, lambda _: "010060 승인 해제")
    ended = control(root/"revoked.json"), control(root/"approval-status.json")
    assert ended[0]["reason"] == ended[1]["reason"] == "REVOKED"
    market.now += timedelta(minutes=1)
    invalidate(root, market.now, "CONFIG_OR_REVOKED")
    assert ended == (control(root/"revoked.json"), control(root/"approval-status.json"))
    # Another cause is news, and so is a newer approval that does not count.
    invalidate(root, market.now, "KILL_SWITCH")
    assert control(root/"approval-status.json")["reason"] == "KILL_SWITCH"
    market.now += timedelta(minutes=1)
    save(root/"standing.json", dict(control(root/"standing.json"), at=market.now.isoformat()))
    market.now += timedelta(minutes=1)
    invalidate(root, market.now, "CONFIG_OR_REVOKED")
    assert control(root/"revoked.json") == dict(at=market.now.isoformat(), reason="CONFIG_OR_REVOKED")
    assert control(root/"approval-status.json")["reason"] == "CONFIG_OR_REVOKED"


@pytest.mark.parametrize("reason", ["policy", "emergency", "risk", "days", "account", "kill", "total", "funding"])
def test_standing_authority_drift(market, monkeypatch, reason):
    from tools import swing_live_approval as authority
    if reason == "days":           # approved with a day of rest that the calendar drops later
        market.cfg = live.replace(market.cfg, no_buy_dates=("2026-12-29",))
    broker, run = standing_fixture(market, monkeypatch)
    run("approve")
    cfg = market.cfg
    before = (cfg.root/"standing.json").read_bytes()
    if reason == "account":
        broker.ids = {"fixture": "other"}
        with pytest.raises(SystemExit):
            run("prepare")
    elif reason in ("kill", "total"):
        run("prepare")
        monkeypatch.setattr(live, "preflight", lambda *_: True)
        ex = live.Executor(cfg, live.LIVE, broker, clock=market.clock, calendar=market.calendar, decide=market.decide)
        ex.tick()
        market.tick(ex, 158000)
        if reason == "kill":
            (cfg.root/"KILL").touch()
        market.tick(ex, 135000)
        assert (cfg.root/"revoked.json").exists()
        assert bool(ex.s.open(SELL)) == (reason == "total")
    elif reason == "funding":
        monkeypatch.setattr(authority, "FUNDING", "different")
    else:
        change = {"policy": dict(policy=ONE_SHARE), "risk": dict(day_loss_pct=6),
                  "emergency": dict(emergency_stop_pct=2), "days": dict(no_buy_dates=())}
        cfg = live.replace(cfg, **change[reason])
    with pytest.raises(ValueError):
        live.standing(cfg, market.now)
    assert (cfg.root/"standing.json").read_bytes() == before


def test_no_standing_write_without_user_terminal(market, monkeypatch):
    monkeypatch.setattr(sys.stdin, "isatty", lambda: False)
    for action in ("approve", "revoke"):
        with pytest.raises(SystemExit):
            live.main([action])
    assert not (market.cfg.root/"standing.json").exists()


def test_confirmed_mismatch_alert_review_requires_new_reconciliation(market, monkeypatch):
    from tools.swing_preflight import last_live
    ex, _ = fake_live(market, monkeypatch, R4)
    calls = []
    ex.alert = lambda _: calls.append(control(ex.folder/"status.json")["mode"])
    ex.tick()
    market.tick(ex, 158000)
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr(sys.stdout, "isatty", lambda: True)

    def review():
        live.acknowledge(ex.cfg, ex.broker, market.clock, ask=lambda _: "010060 41주 정지 확인")

    with monkeypatch.context() as patch:
        patch.setattr(ex.broker, "holdings", lambda: (1, 1))
        market.tick(ex, 148000)
        assert not calls and not ex.s.halt and not ex.s.open(SELL)
        market.tick(ex, 148000, wait=15)
        assert calls == ["HALTED"] and not ex.s.open(SELL)
        with pytest.raises(ValueError):
            review()
    tomorrow = "2026-12-24"
    with pytest.raises(ValueError):
        last_live(ex.cfg.root, tomorrow)
    with monkeypatch.context() as patch:
        orders = ex.broker.orders
        patch.setattr(ex.broker, "orders", lambda day: orders(day) + [
            dict(ref=["practice","99"], remaining=1)])
        with pytest.raises(ValueError):
            review()
    review()
    assert last_live(ex.cfg.root, tomorrow)["date"] == ex.day
    ex = restart(market, ex)
    market.tick(ex, 148000)
    assert ex.s.open(SELL)[0].reason == "STOP" and "REVIEWED" in ex.s.hits
    assert not ex.send(BUY, 1, 150000, 1)


def test_local_previous_read_never_requests_history(market, monkeypatch):
    previous = "2026-12-22"
    module = live.pointb_local
    monkeypatch.setattr(module, "STATE", market.cfg.root)
    monkeypatch.setattr(module, "minute_client", lambda: pytest.fail("network"))
    with pytest.raises(FileNotFoundError):
        module.prices("2026-12-23", local_previous=previous)
    rows = [["151900", 150000, 150000, 150000, 150000, 12]]
    live.save(market.cfg.root/"prices"/(previous+".json"), rows)
    result = module.prices("2026-12-23", local_previous=previous)
    assert result["sessions"] == [[previous, rows]]


def test_total_loss_reapproval_only_after_flat_next_session(market, monkeypatch):
    broker, run = standing_fixture(market, monkeypatch)
    monkeypatch.setattr(live, "preflight", lambda *_: True)
    run("approve")
    run("prepare")
    ex = live.Executor(market.cfg, live.LIVE, broker, clock=market.clock, calendar=market.calendar, decide=market.decide)
    ex.tick()
    market.tick(ex, 158000)
    market.tick(ex, 135000)
    market.tick(ex, 135000)
    assert not ex.s.qty and not ex.s.open()
    with pytest.raises(SystemExit):
        run("approve")
    market.now = market.now.replace(day=24)
    market.quote()
    with pytest.raises(SystemExit):
        run("prepare")
    run("approve", "010060 R4 상시 재승인")
    run("prepare")
    ex = restart(market, ex)
    ex.tick()
    assert not ex.s.hits and ex.s.open(BUY)
    assert ex.s.session["totalFrom"] == ex.s.realized


def test_practice_cannot_invalidate_standing_authority(market, monkeypatch):
    _, run = standing_fixture(market, monkeypatch)
    run("approve")
    run("prepare")
    ex = market.start()
    ex.tick()
    assert ex.s.open(BUY) and not (market.cfg.root/"revoked.json").exists()
    assert live.standing(market.cfg, market.now)


def test_no_day_session_does_not_hide_existing_position(market, monkeypatch):
    ex, arm = fake_live(market, monkeypatch, R4)
    ex.tick()
    market.tick(ex, 158000)
    market.now = market.now.replace(day=24)
    arm.clear()
    market.decide = lambda *_: None
    monkeypatch.setattr(live.pointb_local, "prices", lambda *a, **kw: {})
    ex = restart(market, ex)
    ex.tick()
    assert not ex.s.session and live.exposed(ex.cfg.root, ex.day, market.clock) == ["LIVE/r4"]
    with pytest.raises(SystemExit):
        market.start()


@pytest.mark.parametrize("condition", ["MISMATCH", "TOTAL"])
def test_crash_during_rollover_cannot_drop_old_protection(market, monkeypatch, condition):
    ex, arm = fake_live(market, monkeypatch, R4)
    ex.tick()
    market.tick(ex, 158000)
    if condition == "MISMATCH":
        ex.halt("MISMATCH")
    else:
        ex.ledger.log("limit", hit="TOTAL")
    market.now = market.now.replace(day=24)
    arm.clear()
    ex = restart(market, ex)
    log = ex.ledger.log

    def interrupt(kind, **data):
        log(kind, **data)
        if kind == "session":
            raise InterruptedError

    monkeypatch.setattr(ex.ledger, "log", interrupt)
    with pytest.raises(InterruptedError):
        market.tick(ex)
    ex = restart(market, ex)
    market.tick(ex)
    if condition == "MISMATCH":
        assert ex.s.halt and ex.s.halt["reason"] == condition and not ex.s.open()
    else:
        assert "TOTAL" in ex.s.hits and ex.s.open(SELL)[0].reason == "TOTAL_LOSS"


def test_proved_not_submitted_requires_reconciliation_then_can_exit(market, monkeypatch):
    from tools.swing_live_broker import NotSubmitted
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    market.tick(ex, 158000)
    assert ex.s.qty == 41

    def stop(*args):
        raise NotSubmitted("test")

    with monkeypatch.context() as patch:
        patch.setattr(ex.broker, "submit", stop)
        market.tick(ex, 148000)
    assert not ex.s.unresolved and ex.ok is None
    assert list(ex.s.orders.values())[-1].state == "not_submitted"
    with monkeypatch.context() as patch:
        patch.setattr(ex.broker, "holdings", lambda: 1/0)
        market.tick(ex, 148000, wait=15)
        assert not ex.s.open(SELL)
    market.tick(ex, 148000)
    assert ex.ok and ex.s.open(SELL)[0].reason == "STOP"
    assert len([o for o in ex.broker.orders(ex.day) if o["side"] == SELL]) == 1


@pytest.mark.parametrize('held', [False, True])
def test_untracked_files_block_only_buys(market, monkeypatch, held):
    ex, _ = fake_live(market, monkeypatch, R4)
    if held:
        ex.tick()
        market.tick(ex, 158000)
    before = len(ex.s.orders)
    monkeypatch.setenv('PRISM_SWING_UNTRACKED', '1')
    market.tick(ex, 148000 if held else 182600)
    assert 'UNTRACKED_FILES' in control(ex.folder/'status.json')['buyBlocks']
    assert len(ex.s.orders) == before + int(held)
    assert not ex.authorized(BUY)
    if held:
        assert ex.s.open(SELL)[0].reason == 'STOP'


@pytest.mark.parametrize('remaining', [False, True])
def test_final_orders_with_and_without_reported_remainder(market, remaining):
    ex = market.start()
    ex.tick()
    rows = ex.broker.orders(ex.day)
    assert rows and all(row['remaining'] for row in rows)
    if not remaining:
        for row in rows:
            row['remaining'] = 0
    problems = live.match_orders(ex.ledger, rows, market.now, ex.cfg, final=True)
    assert not ex.s.open() and not problems and not ex.s.qty
    assert {o.state for o in ex.s.orders.values()} == {'cancelled'}


@pytest.mark.parametrize('error,retry', [
    (ValueError('KIS_TRANSPORT_FAILED'), True), (ValueError('KIS_INVALID_JSON_RESPONSE'), True),
    (ValueError('KIS_INVALID_RESPONSE_SHAPE'), False), (ValueError('settlement'), False),
])
def test_only_a_failed_or_cut_answer_is_a_retryable_inquiry(error, retry):
    assert live.retryable_inquiry(error) is retry


@pytest.mark.parametrize('method', ['funds', 'holdings'])
@pytest.mark.parametrize('error,retry', [
    (TimeoutError(), True), (ValueError('KIS_TRANSPORT_FAILED'), True),
    (ValueError('KIS_TRANSPORT_FAILED_EXTRA'), False), (ValueError('settlement'), False),
])
def test_prepare_read_failure_returns_retry_code_before_freeze(market, monkeypatch, method, error, retry):
    ex, arm = fake_live(market, monkeypatch, R4)
    market.now = market.now.replace(hour=8, minute=50)
    monkeypatch.setattr(live, 'standing', lambda *_: arm)
    monkeypatch.setattr(live, 'freeze', lambda *_: pytest.fail('unexpected freeze'))
    monkeypatch.setattr(ex.broker, 'submit', lambda *_: pytest.fail('unexpected submission'))

    def fail():
        raise error

    if method == 'holdings':
        monkeypatch.setattr(ex.broker, 'funds', lambda: {})
    monkeypatch.setattr(ex.broker, method, fail)

    def prepare():
        return live.confirm(ex.cfg, ex.broker, R4, clock=market.clock, calendar=market.calendar, action='prepare')

    if retry:
        assert prepare() == 75
    else:
        with pytest.raises(SystemExit):
            prepare()


@pytest.mark.parametrize('command', [['arm'], ['approve', '--policy', 'r5', '--share', '50'], ['acknowledge'], ['manual'], ['prepare']],
                         ids=lambda c: c[0])
@pytest.mark.parametrize('error,cut', [
    (TimeoutError(), True), (ValueError('KIS_TRANSPORT_FAILED'), True), (live.h.KISHTTPError(403, 'EGW00133'), True),
    (ValueError('settlement'), False),
])
def test_a_failed_login_is_one_sentence_and_changes_nothing(market, monkeypatch, command, error, cut):
    """At the weekend the broker may be down. Whoever types an approval must not read a traceback."""
    from tools import swing_live_approval as authority
    root, screen = market.cfg.root, SimpleNamespace(isatty=lambda: True)
    monkeypatch.setattr(authority, 'sys', SimpleNamespace(stdin=screen, stdout=screen))
    monkeypatch.setattr(live, 'Config', lambda: market.cfg)
    live.Config.no_buy_dates = market.cfg.no_buy_dates
    monkeypatch.setattr(live, 'system_ready', lambda *_: True)
    monkeypatch.setattr(live, 'confirm', lambda *_, **__: pytest.fail('no login, no approval'))

    def login(ticker):
        raise error
    monkeypatch.setitem(sys.modules, 'tools.swing_live_kis', SimpleNamespace(KisBroker=login))
    if command == ['prepare']:
        monkeypatch.setattr(live, 'standing_policy', lambda *_: R4)
        monkeypatch.setattr(live, 'standing', lambda *_: {})
        (root/'standing.json').write_text('{}')

    def files():
        return {p: p.read_bytes() for p in root.rglob('*') if p.is_file() and p.name != 'run.lock'}
    before = files()
    if not cut:
        with pytest.raises(ValueError, match='settlement'):
            live.main(command)
    elif command == ['prepare']:
        assert live.main(command) == 75
    else:
        with pytest.raises(SystemExit) as stopped:
            live.main(command)
        assert stopped.value.code == '증권사에 연결하지 못했습니다. 바꾼 것은 없습니다. 1분 뒤 같은 명령을 다시 실행해 주십시오.'
    assert files() == before


@pytest.mark.parametrize('reported', [True, False])
def test_overnight_remainder_has_expired(market, monkeypatch, reported):
    ex = market.start()
    ex.tick()
    rows = ex.broker.orders(ex.day)
    market.now += timedelta(days=1)
    next_day = market.start()
    if reported:
        monkeypatch.setattr(next_day.broker, 'orders', lambda _: rows)
    assert not next_day.carry().open()


@pytest.mark.parametrize('age', [1, 2])
def test_time_exit_at_twenty_minutes_before_close(market, age):
    ex = market.start()
    ex.tick()
    market.tick(ex, 158000)
    ex.s.position['entry'] = (market.now-timedelta(days=age)).date().isoformat()
    ex.s.session['age'] = age
    market.now = market.now.replace(hour=15, minute=9, second=0)
    market.tick(ex, 158000, wait=0)
    assert not ex.s.open(SELL)
    market.tick(ex, 158000, wait=60)
    assert [o.reason for o in ex.s.open(SELL)] == (['TIME'] if age == 2 else [])
    assert ex.last == 15*60+19


@pytest.mark.parametrize('fault',['failed-news','telegram','invalid-ai','revoke','missing-plan','normal'])
def test_saved_preflight_at_final_gate(market, monkeypatch, fault):
    from tools import swing_preflight as pf
    from tools import swing_alert as a
    preflight=live.preflight
    ex, arm=fake_live(market,monkeypatch,R4)
    root=market.cfg.root
    ex.tick()
    market.tick(ex,158000)
    assert ex.s.qty==41
    deliveries=[dict(kind='test',at=market.now.isoformat(),delivered=True)]
    monkeypatch.setattr(a,'channel',lambda:None)
    monkeypatch.setattr(a,'load',lambda:dict(deliveries=deliveries))
    monkeypatch.setattr(pf,'read_approval',lambda *args:arm)
    monkeypatch.setattr(live,'preflight',preflight)
    checks=[dict(id=k,ok=True,reason='fixture') for k in pf.IDS]
    path=root/ex.day/'preflight.json'
    live.save(path,pf.report(market.now,checks))
    assert preflight(market.now,root)
    if fault=='telegram':
        deliveries.append(dict(kind='fault',at=market.now.isoformat(),delivered=False))
    if fault in ('failed-news','invalid-ai'):
        key='preopen_data' if fault=='failed-news' else 'ai_decision'
        next(item for item in checks if item['id']==key)['ok']=False
        live.save(path,pf.report(market.now,checks))
    if fault=='revoke':
        arm.clear()
    if fault=='missing-plan':
        ex.decide=lambda *_:None
    if fault not in ('normal','missing-plan'):
        assert not preflight(market.now,root)
    count=len([o for o in ex.s.orders.values() if o.side==BUY])
    market.tick(ex,148000,wait=60)
    assert len(ex.s.open(SELL))==1
    assert ex.s.open(SELL)[0].reason=='STOP'
    assert not ex.send(BUY,1,140000,1)
    market.tick(ex,148000)
    assert ex.s.qty==0 and not ex.s.open()
    assert count==len([o for o in ex.s.orders.values() if o.side==BUY])
    assert not (root/'standing.json').exists()
    if fault=='telegram':
        deliveries.append(dict(kind='test',at=market.now.isoformat(),delivered=True))
        assert preflight(market.now,root)


def test_fill_between_reads_waits_then_exits_once(market, monkeypatch):
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    holdings = ex.broker.holdings

    def fill():
        market.now += timedelta(seconds=1)
        market.quote(158000)
        return holdings()

    with monkeypatch.context() as patch:
        patch.setattr(ex.broker, 'holdings', fill)
        market.tick(ex)
    assert ex.ok is None and not ex.s.halt and not ex.s.qty
    market.tick(ex, 148000)
    assert ex.ok and not ex.s.halt and ex.s.qty
    assert [o.reason for o in ex.s.open(SELL)] == ['STOP']


def test_unstable_reads_never_submit_or_confirm_mismatch(market, monkeypatch):
    ex, _ = fake_live(market, monkeypatch, R4)
    orders = ex.broker.orders
    changed = False

    def unstable(day):
        nonlocal changed
        changed = not changed
        return orders(day) if changed else [dict(ref=['practice', '99'], remaining=1)]

    monkeypatch.setattr(ex.broker, 'orders', unstable)
    for _ in range(3):
        market.tick(ex, wait=16)
        assert ex.ok is None and not ex.s.halt and not ex.s.orders


@pytest.mark.parametrize('kind', ['position', 'sellable'])
def test_only_same_mismatch_halts_after_wait(market, monkeypatch, kind):
    ex = market.start()
    balance = [1, 1] if kind == 'position' else [0, 1]
    monkeypatch.setattr(ex.broker, 'holdings', lambda: tuple(balance))
    ex.tick()
    assert ex.ok is False and not ex.s.halt and not ex.s.orders
    balance[1] += 1
    for wait in (15, 14):
        market.tick(ex, wait=wait)
        assert ex.ok is False and not ex.s.halt and not ex.s.orders
    market.tick(ex, wait=1)
    assert ex.s.halt['reason'] == 'MISMATCH' and not ex.s.orders


def test_failed_second_read_cannot_confirm_or_submit(market, monkeypatch):
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    market.tick(ex, 158000)
    orders = ex.broker.orders
    calls = []

    def fail_second(day):
        calls.append(day)
        if len(calls) == 2:
            raise TimeoutError
        return orders(day)

    with monkeypatch.context() as patch:
        patch.setattr(ex.broker, 'orders', fail_second)
        market.tick(ex, 148000, wait=31)
    assert len(calls) == 2 and ex.ok is None and not ex.s.halt and not ex.s.open(SELL)
    market.tick(ex, 148000)
    assert [o.reason for o in ex.s.open(SELL)] == ['STOP']


def same_day(market, monkeypatch, minutes=60, fault=None):
    """The 2026-12-23 shape: part of a practice day, then a one-share test that recovered from an unanswered cancel."""
    ex = market.start()
    for _ in range(minutes):
        ex.tick()
        market.now += timedelta(minutes=1)
        market.quote()
    # The simulated broker must not carry practice orders into the stand-in for the real account.
    (market.cfg.root/'practice-broker.json').unlink()
    monkeypatch.setattr(sys.stdin, 'isatty', lambda: True)
    monkeypatch.setattr(sys.stdout, 'isatty', lambda: True)
    with monkeypatch.context() as patch:
        test, _ = fake_live(market, patch)
        broker = test.broker
        orders = broker.orders
        test.tick()
        if fault != 'clean':
            def unreadable(day):
                raise KeyError('field')
            def lost(*args):
                raise ValueError('cancel_mismatch')
            patch.setattr(broker, 'orders', unreadable)
            patch.setattr(broker, 'cancel', lost)
            for _ in range(8):
                market.tick(test)
            patch.setattr(broker, 'orders', orders)
        if fault == 'error':
            test.ledger.log('error', error='ValueError', count=1)
        for _ in range(1 if fault == 'held' else 4):
            market.tick(test)
        if fault == 'halt':
            test.halt('MISMATCH')
        if fault == 'mismatch':
            test.ledger.log('reconcile', ok=False, problems=['POSITION'])
            test.ledger.log('reconcile', ok=True, problems=[])
    monkeypatch.setattr(live, 'preflight', lambda *_: True)

    def confirm(action='arm', answer=None):
        return live.confirm(market.cfg, broker, R4, clock=market.clock, calendar=market.calendar, action=action,
                            ask=lambda text: answer or text.split(': ')[-1].split('\n')[0])

    def verify(answers=('확인했습니다', '시험을 줄이고 시작하는 위험을 감수합니다'), short=True):
        left = list(answers)
        def ask(_):
            # The acceptance phrase is asked first.
            return left.pop()
        return live.verify_system(market.cfg, market.now, test.day, test.day, ask=ask, short=short)

    def executor():
        return live.Executor(market.cfg, live.LIVE, broker, clock=market.clock, calendar=market.calendar,
                             decide=market.decide)
    return test, confirm, verify, executor


def test_r4_may_follow_a_recovered_one_share_test_only_after_typed_acceptance(market, monkeypatch):
    test, confirm, verify, executor = same_day(market, monkeypatch)
    root, day = market.cfg.root, test.day
    assert any(e['type'] == 'cancel_unknown' for e in test.ledger.events) and not test.s.qty
    # Nothing changes without the acceptance: neither the evidence nor the approval.
    with pytest.raises(SystemExit):
        verify(short=False)
    with pytest.raises(SystemExit):
        verify(('확인했습니다', '확인했습니다'))
    with pytest.raises(SystemExit):
        confirm()
    assert not (root/'system-ready.json').exists()
    verify()
    assert live.control(root/'system-ready.json')['feedRecovered'] is False
    assert live.system_ready(market.now, root, R4) is True
    # The one-share process still owns its own book until R4 is approved.
    assert executor().policy == ONE_SHARE
    with pytest.raises(SystemExit):
        confirm(answer='아니요')
    confirm(action='approve', answer='010060 R4 상시 승인')
    confirm()
    arm = live.approval(root/day, market.now, market.cfg.ticker)
    assert arm['policy'] == R4 and arm['version'] == 1 and not (root/day/'arm.json').exists()
    with pytest.raises(SystemExit):
        confirm()                           # the amount is fixed for the day
    ex = executor()
    assert ex.policy == R4
    ex.tick()
    assert [o.stage for o in ex.s.open()] == [1,2,3,4,5,6] and ex.ok is True
    assert ex.s.session['beforeOpen'] is False and ex.s.session['capitalCap'] == arm['capitalCap']
    market.tick(ex, 158000)
    assert ex.s.qty and not test.s.qty
    # A restart keeps managing the R4 shares, never the finished test.
    (root/day/'arm-r4.json').unlink()
    ex = executor()
    assert ex.policy == R4 and ex.s.qty
    market.tick(ex, 148000, wait=60)
    assert ex.s.open(SELL)[0].reason == 'STOP'
    market.now += timedelta(days=1)
    assert live.system_ready(market.now, root, R4) is True


@pytest.mark.parametrize('fault', ['error', 'halt', 'mismatch', 'held', 'minutes'])
def test_short_trial_still_needs_a_sound_record(market, monkeypatch, fault):
    test, confirm, verify, executor = same_day(market, monkeypatch, 59 if fault == 'minutes' else 60, fault)
    with pytest.raises(SystemExit):
        verify()
    with pytest.raises(SystemExit):
        confirm()
    assert executor().policy == ONE_SHARE


def test_r4_approval_file_cannot_carry_another_policy(market, monkeypatch):
    test, confirm, verify, executor = same_day(market, monkeypatch, fault='clean')
    verify()
    confirm()
    path = market.cfg.root/test.day/'arm-r4.json'
    arm = live.control(path)
    live.save(path, dict(arm, policy=ONE_SHARE))
    assert live.approval(path.parent, market.now, market.cfg.ticker) is None


def test_acknowledge_finds_the_halted_book_beside_a_finished_test(market, monkeypatch):
    test, confirm, verify, executor = same_day(market, monkeypatch)
    verify()
    confirm()
    ex = executor()
    ex.tick()
    for o in ex.s.open():
        ex.cancel(o, market.now)
    market.tick(ex)
    ex.halt('MISMATCH')
    broker = ex.broker
    for o in ex.s.open():
        ex.ledger.log('closed', id=o.id, state='cancelled', reason='REQUESTED')
    monkeypatch.setattr(live, 'match_orders', lambda *a, **k: [])
    monkeypatch.setattr(broker, 'orders', lambda day: [])
    live.acknowledge(market.cfg, broker, market.clock, ask=lambda _: '010060 0주 정지 확인')
    assert not executor().s.halt


def test_r4_sells_after_real_shaped_cancels(market, monkeypatch):
    """Every R4 day ends its ladder with cancels. Their KIS rows confirm no quantity and must not block a sell."""
    ex, _ = fake_live(market, monkeypatch, R4)
    monkeypatch.delitem(sys.modules, 'tools.swing_live_kis')
    from tools.swing_live_kis import daily_orders
    simulated, inquiries = ex.broker.orders, []

    def as_kis(day):
        rows = []
        for o in simulated(day):
            common = dict(ord_gno_brno='1', sll_buy_dvsn_cd=dict(buy='02', sell='01')[o['side']], pdno='010060',
                          ord_dt=day.replace('-', ''), ord_tmd=o['time'], cncl_yn='', cncl_cfrm_qty='0', rjct_qty='0',
                          ord_dvsn_cd='00', excg_id_dvsn_cd='KRX')
            rows.append(dict(common, odno=o['ref'][1], orgn_odno='', sll_buy_dvsn_cd_name='현금매수', ord_qty=str(o['qty']),
                             ord_unpr=str(o['limit']), tot_ccld_qty=str(o['filled']), tot_ccld_amt=str(o['amount']),
                             rmn_qty=str(o['remaining'])))
            if gone := o['qty']-o['filled']-o['remaining']:
                rows.append(dict(common, odno=str(int(o['ref'][1])+9000), orgn_odno=o['ref'][1], ord_unpr='0',
                                 sll_buy_dvsn_cd_name='매수취소*', ord_qty=str(gone), tot_ccld_qty='0',
                                 tot_ccld_amt='0', rmn_qty='0'))
        inquiries.append(sum(bool(r['orgn_odno']) for r in rows))
        parsed = daily_orders(lambda *a, **k: dict(output1=rows), '010060', day)
        return [dict(o, ref=['practice', o['ref'][1]]) for o in parsed]

    monkeypatch.setattr(ex.broker, 'orders', as_kis)
    ex.tick()
    assert len(ex.s.open(BUY)) == 6
    market.tick(ex, 164300, ask1=164300, askQty1=1)     # one share of the first step only
    assert ex.s.qty == 1 and ex.s.open(BUY)[0].state == 'partially_filled'
    market.tick(ex, 172000)                             # below the target, so the ladder is still resting
    market.now = market.now.replace(hour=15, minute=20)
    for _ in range(4):
        market.tick(ex, 172000)
    assert inquiries[-1] == 6 and not ex.s.open(BUY) and ex.ok is True and not ex.s.halt and ex.s.qty == 1
    assert ex.ledger.log('exit', reason='TIME') is None
    for _ in range(3):
        market.tick(ex, 172000)
    assert not ex.s.qty and ex.ok is True and not ex.s.halt
