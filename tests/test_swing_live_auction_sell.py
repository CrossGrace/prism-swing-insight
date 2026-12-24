"""The closing auction only finishes a sale that was already due. The field values are made up: none was seen live yet."""
from datetime import timedelta

import pytest

from tests.test_swing_live_executor import fake_live, market, restart  # noqa: F401
from tools import swing_live_executor as live
from tools.swing_live_broker import NotSubmitted
from tools.swing_live_ledger import BUY, SELL, control
from tools.swing_live_policy import R4

AUCTION = dict(phase='A', price=147500, qty=1000)


def sales(ex):
    return [o for o in ex.s.orders.values() if o.side == SELL]


def day(market, start='09:00', end='15:20', close='15:30'):  # noqa: F811
    market.calendar = lambda now: ((now.date()-timedelta(days=1)).isoformat(), dict(
        date=now.date().isoformat(), open=start, continuousEnd=end, close=close), None)


def late(market, clock):  # noqa: F811
    market.now = market.now.replace(**dict(zip(('hour', 'minute', 'second'), map(int, clock.split(':')))))


def tick(market, ex, clock, trade='15:19:57', **changes):  # noqa: F811
    """A tick in the auction: no trade since `trade`, and the phase hides whether this is a VI."""
    late(market, trade)
    old = market.now.isoformat()
    late(market, clock)
    market.quote(148000, **{**dict(tradeAt=old, receivedAt=old, vi=None, bookAt=market.now.isoformat(),
                                   auction=dict(AUCTION)), **changes})
    ex.tick()


def holding(market, monkeypatch, exit='STOP', **session):  # noqa: F811
    """41 shares whose sale was decided at 15:19 although no order went out."""
    day(market, **session)
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    market.tick(ex, 158000)
    assert ex.s.qty == 41
    if exit:
        ex.ledger.log('exit', reason=exit)
    return ex


@pytest.mark.parametrize('reason', ['STOP', 'EMERGENCY_STOP', 'TIME', 'TOTAL_LOSS'])
def test_a_decided_exit_goes_out_once(market, monkeypatch, reason):  # noqa: F811
    ex = holding(market, monkeypatch, reason)
    for clock in ('15:20:01', '15:20:05', '15:21:30', '15:27:00', '15:29:58'):
        tick(market, ex, clock)
    order, = sales(ex)
    assert (order.reason, order.limit, order.qty, order.state) == (reason, 146000, 41, 'accepted')
    assert len([o for o in ex.broker.orders(ex.day) if o['side'] == SELL]) == 1


@pytest.mark.parametrize('expected,limit', [(147500, 146000), (148000, 146500), (155000, 146500)])
def test_a_high_expected_price_does_not_lift_the_limit(market, monkeypatch, expected, limit):  # noqa: F811
    """The last trade is 148,000. An early expected price above it often comes down before the end."""
    ex = holding(market, monkeypatch)
    tick(market, ex, '15:20:05', auction=dict(AUCTION, price=expected))
    assert [o.limit for o in sales(ex)] == [limit]


def test_a_failed_inquiry_at_1519_is_made_up_for(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch, None)
    late(market, '15:19:50')
    with monkeypatch.context() as patch:
        patch.setattr(ex, 'send', lambda *a, **k: False)
        market.tick(ex, 148000)
        assert ex.s.exit == 'STOP'
    with monkeypatch.context() as patch:
        patch.setattr(ex.broker, 'holdings', lambda: 1/0)
        market.tick(ex, 148000)
        tick(market, ex, '15:20:10')
        assert not sales(ex)
    tick(market, ex, '15:20:12')
    tick(market, ex, '15:20:14')
    assert [o.state for o in sales(ex)] == ['accepted']


def test_a_resting_sale_keeps_its_place(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch, None)
    late(market, '15:19:50')
    market.tick(ex, 148000, bidQty1=1)
    order, = sales(ex)
    for clock in ('15:20:20', '15:22:00', '15:29:30'):
        tick(market, ex, clock, auction=dict(AUCTION, price=140000))
    assert [o.id for o in ex.s.open(SELL)] == [order.id] and len(sales(ex)) == 1


@pytest.mark.parametrize('reason,due', [('TOTAL_LOSS', 'hit'), ('TIME', 'age')])
def test_a_sale_that_was_due_without_a_record(market, monkeypatch, reason, due):  # noqa: F811
    """The checks failed during the last ten minutes, so exits() never came to write the decision down."""
    ex = holding(market, monkeypatch, None)
    if due == 'hit':
        ex.ledger.log('limit', hit='TOTAL')
    else:
        monkeypatch.setattr(ex, 'levels', lambda s: s.position and dict(stop=None, emergency=None, target=None, lastDay=True, age=9))
    tick(market, ex, '15:20:30')
    assert ex.s.exit == reason and [o.reason for o in sales(ex)] == [reason]


def test_no_new_stop_is_judged_in_the_auction(market, monkeypatch):  # noqa: F811
    """The approved rules judge a stop during continuous trading only."""
    ex = holding(market, monkeypatch, None)
    low = dict(AUCTION, price=120000)
    for clock in ('15:22:00', '15:29:00', '15:29:03', '15:29:06', '15:29:39'):
        tick(market, ex, clock, auction=low)
    assert not ex.s.exit and not sales(ex)


@pytest.mark.parametrize('fault', [
    dict(auction=None), dict(auction=dict(AUCTION, price=None)), dict(auction=dict(AUCTION, price=147550)),
    dict(auction=dict(AUCTION, price='147500')), dict(auction=dict(AUCTION, phase=None)),
    dict(auction=dict(AUCTION, phase='0')), dict(auction=dict(AUCTION, phase='C')), dict(vi=True),
    dict(halted=True), dict(halted=None), dict(bookAt=None), dict(bookAt='2026-12-23T15:20:00+09:00'), 'old feed',
    'off', 'KILL', 'halt', 'unresolved', 'mismatch'])
def test_nothing_is_sent_without_every_condition(market, monkeypatch, fault):  # noqa: F811
    ex = holding(market, monkeypatch)
    if fault == 'old feed':
        market.quote()
        saved = control(ex.cfg.feed)
        saved['symbols'][ex.cfg.ticker].pop('auction', None)
        read = live.control
        monkeypatch.setattr(live, 'control', lambda path: saved | dict(at=market.now.isoformat()) if path == ex.cfg.feed else read(path))
    elif fault in ('off', 'KILL'):
        (ex.cfg.root/(live.NO_AUCTION_SELL if fault == 'off' else fault)).touch()
    elif fault == 'halt':
        ex.ledger.log('halt', reason='MISMATCH')
    elif fault == 'unresolved':
        monkeypatch.setattr(live, 'NOT_LISTED_SPAN', {SELL: 3600})      # no proof yet that the broker never got it
        ex.ledger.log('intent', id='sell-7', side=SELL, stage=None, qty=1, limit=150000, plan=1, reason='STOP')
    elif fault == 'mismatch':
        monkeypatch.setattr(ex.broker, 'holdings', lambda: (40, 40))
    before = len(sales(ex))
    for clock in ('15:22:00', '15:22:02', '15:29:30'):
        tick(market, ex, clock, **(fault if isinstance(fault, dict) else {}))
    assert len(sales(ex)) == before and not [o for o in ex.broker.orders(ex.day) if o['side'] == SELL]


def test_no_buy_and_no_target_in_the_auction(market, monkeypatch):  # noqa: F811
    day(market)
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    assert ex.s.open(BUY)
    before = len(ex.s.orders)
    tick(market, ex, '15:20:01')
    tick(market, ex, '15:20:03')
    assert not ex.s.open(BUY)
    tick(market, ex, '15:25:00', auction=dict(AUCTION, price=200000))
    assert len(ex.s.orders) == before and not ex.authorized(BUY)


def test_a_target_is_never_authorized_in_the_auction(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch, None)
    tick(market, ex, '15:25:00')
    assert ex.ok and not ex.authorized(SELL)


def test_one_refusal_ends_the_attempt_without_a_halt(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    calls = []

    def refuse(*args):
        calls.append(args)
        raise live.h.BrokerRejected('ABCD1234')
    monkeypatch.setattr(ex.broker, 'submit', refuse)
    for clock in ('15:20:05', '15:20:20', '15:20:40', '15:25:00'):
        tick(market, ex, clock)
    assert len(calls) == 1 and not ex.s.halt


def test_an_unsent_order_is_judged_again(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    submit = ex.broker.submit
    monkeypatch.setattr(ex.broker, 'submit', lambda *a: (_ for _ in ()).throw(NotSubmitted('test')))
    tick(market, ex, '15:20:05')
    monkeypatch.setattr(ex.broker, 'submit', submit)
    tick(market, ex, '15:20:07')
    assert [o.state for o in sales(ex)] == ['not_submitted', 'accepted']


def test_nothing_after_the_close_and_the_rest_is_reported(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    for clock in ('15:30:00', '15:31:00', '15:32:01'):
        tick(market, ex, clock)
    assert not sales(ex) and ex.s.ended
    assert ex.ledger.events[-1]['type'] == 'session_end' and ex.ledger.events[-1]['unsold'] == 41
    assert control(ex.folder/'status.json')['unsold'] is True


def test_a_finished_day_reports_nothing_unsold(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch, None)
    tick(market, ex, '15:32:01')
    assert ex.s.ended and 'unsold' not in ex.ledger.events[-1]
    assert control(ex.folder/'status.json')['unsold'] is False


def test_the_calendar_moves_the_window(market, monkeypatch):  # noqa: F811
    market.now = market.now.replace(hour=10)
    market.quote()
    ex = holding(market, monkeypatch, start='10:00', end='16:20', close='16:30')
    tick(market, ex, '15:25:00', trade='15:23:00')
    assert not sales(ex)
    tick(market, ex, '16:20:05', trade='16:19:58')
    assert [o.limit for o in sales(ex)] == [146000]


def test_a_day_without_a_known_auction_sends_nothing(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch, end=None)
    tick(market, ex, '15:25:00')
    assert not sales(ex)
