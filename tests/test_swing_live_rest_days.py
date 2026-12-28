"""Two stocks were approved with two days without buying. The next version buys on them: until a new approval nothing is bought."""
from datetime import datetime

import pytest

import tests.test_swing_live_many as many
from tests.test_swing_live_many import DAY, NEXT, OCI, SL, THIRD, world  # noqa: F401
from tools import swing_live_command as command, swing_live_executor as live, swing_live_r5 as r5, swing_live_symbols as symbols
from tools import swing_offline_guard as guard
from tools.swing_live_ledger import BUY, control

RESTED = '2026-12-29', '2026-12-30'
TUESDAY, WEDNESDAY, YEAR = *RESTED, '2027-01-04'


@pytest.fixture
def scene(world, monkeypatch):  # noqa: F811
    monkeypatch.setattr(many, 'DAYS', (DAY, NEXT, THIRD, TUESDAY, WEDNESDAY, YEAR))
    world.cash = 100_000_000
    cfg, stocks = world.cfg, world.stocks
    world.cfg = lambda ticker=OCI, **more: symbols.config(ticker, world.root, feed=world.feed, **{'no_buy_dates': RESTED, **more})
    world.stocks = lambda: symbols.taking_part(world.root, world.clock, counted=True, feed=world.feed, no_buy_dates=RESTED)
    world.now = datetime.fromisoformat(THIRD+'T08:10:00+09:00')
    approve(world)
    assert world.morning(THIRD) == 0
    assert all(world.arm(ticker)['noBuyDates'] == list(RESTED) for ticker in (OCI, SL))

    def switch():
        world.cfg, world.stocks = cfg, stocks
        world.now = datetime.fromisoformat(THIRD+'T18:00:00+09:00')
    world.switch = switch
    return world


def approve(scene, *tickers):
    for ticker in tickers or (OCI, SL):
        scene.approve(ticker, 50, 'r7')


def down(price, percent):
    return r5.limit(price*(1-percent/100))


def whole(scene, start='08:51:00'):
    """Until after the close: the resting buys are withdrawn at 15:20."""
    for clock in ('15:19:30', '15:20:05', '15:21:00', '15:31:00', '15:32:05', '15:33:00'):
        scene.at(clock)
    code = scene.run(start)
    assert not [order for order in scene.orders if order['rest'] and order['side'] == '02']
    return code


def bought(scene, *tickers):
    for ticker in tickers:
        scene.at('09:01:00', scene.move, ticker, down(scene.prices[ticker], 2))
    scene.at('09:02:00')
    assert whole(scene, '08:52:00') == 0 and all(scene.held[ticker] for ticker in tickers)


def test_the_old_approvals_buy_nothing_and_the_shares_are_still_sold(scene):
    bought(scene, OCI)
    sent, logins = len(scene.sent), scene.logins
    scene.switch()
    # The check of the release accepts them, but they do not count any more.
    assert guard.approved(scene.root, scene.now)[0].no_buy_dates == RESTED
    for ticker in (OCI, SL):
        assert live.part_of(scene.cfg(ticker), scene.now, scene.clock) == 0 and command.present(scene.cfg(ticker), scene.now) is None
    assert scene.morning(TUESDAY) == 1 and scene.logins == logins
    for ticker in (OCI, SL):
        assert scene.arm(ticker) is None and control(scene.cfg(ticker).root/'approval-status.json')['event'] == 'INVALIDATED'
    scene.go = {OCI, SL}        # even if the check before the open let them through
    for clock, ticker, price in (('09:01:00', OCI, down(180000, 4.5)), ('09:02:00', SL, down(60000, 6)), ('09:04:00', OCI, down(180000, 9.5))):
        scene.at(clock, scene.move, ticker, price)
    scene.at('09:05:00')
    scene.run('08:51:00')
    orders = scene.book(OCI).state.orders.values()
    assert not [o for o in orders if o.side == BUY] and [o.reason for o in orders] == ['STOP'] and not scene.held[OCI]
    assert not [ticker for _, ticker, _ in scene.sent[sent:] if ticker == SL] and not scene.held[SL]


def test_new_approvals_buy_on_both_days_and_hold_over_the_closed_days(scene):
    bought(scene, OCI, SL)
    scene.switch()
    approve(scene)
    before = dict(scene.held)
    for day, percent in ((TUESDAY, 3), (WEDNESDAY, 4)):
        assert scene.morning(day) == 0
        for ticker in (OCI, SL):
            assert scene.arm(ticker)['noBuyDates'] == [] and scene.arm(ticker)['share'] == 50
            scene.at('09:01:00', scene.move, ticker, down(many.PRIOR[ticker], percent))
        scene.at('09:02:00')
        assert whole(scene) == 0
        assert all(scene.held[ticker] > before[ticker] and not scene.book(ticker).state.halt for ticker in (OCI, SL))
        before = dict(scene.held)
    assert scene.morning(YEAR) == 0
    scene.at('09:01:00')
    scene.run('08:51:00')
    for ticker in (OCI, SL):
        state = scene.book(ticker).state
        assert state.session['age'] == 3 and state.qty == before[ticker]


def test_only_the_stock_that_was_approved_again_buys(scene):
    bought(scene, SL)
    scene.switch()
    approve(scene, OCI)
    assert scene.morning(TUESDAY) == 1
    assert scene.arm(OCI) and not scene.arm(SL)
    scene.at('09:01:00', scene.move, OCI, down(scene.prices[OCI], 2))
    scene.at('09:01:30', scene.move, SL, down(many.PRIOR[SL], 3))
    scene.at('09:02:00')
    scene.run('08:51:00')
    assert scene.held[OCI] and not scene.buys(SL)
