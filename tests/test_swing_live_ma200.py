"""The 200-day switch: off unless the user approved it by its own sentence, and it never touches a sell."""
from dataclasses import replace
import sys

import pytest

from tests.test_swing_live_executor import market, standing_fixture  # noqa: F401
from tests.test_swing_live_r5 import r5_market, write_plan  # noqa: F401
from tools import r5_packet, swing_live_executor as live
from tools.swing_live_approval import chosen, rules, standing
from tools.swing_live_ledger import BUY, SELL, control
from tools.swing_live_policy import Config

PHRASE = '010060 R5 상시 승인'


@pytest.fixture
def approved(r5_market, monkeypatch):  # noqa: F811
    """approve(on) as the user would, then prepare the day as the timer would, without any option."""
    monkeypatch.setattr(live, 'exposed', lambda *a, **k: [])
    broker, _ = standing_fixture(r5_market, monkeypatch)
    write_plan()

    def confirm(cfg, action, answer=PHRASE):
        return live.confirm(cfg, broker, 'r5', clock=r5_market.clock, calendar=r5_market.calendar,
                            ask=lambda _: answer, action=action)

    def run(on, answer, closes=None):
        def daily(*args):
            if closes is None:
                raise OSError('unreadable')
            return [['day', 0, 0, 0, c, 1] for c in closes]
        monkeypatch.setattr(r5_packet, 'daily', daily)
        monkeypatch.setattr(sys.stdin, 'isatty', lambda: True)
        monkeypatch.setattr(sys.stdout, 'isatty', lambda: True)
        confirm(replace(r5_market.cfg, no_new_buy_below_ma200=on), 'approve', answer)
        cfg = chosen(r5_market.cfg)
        confirm(cfg, 'prepare')
        monkeypatch.setattr(live, 'preflight', lambda *_: True)
        return live.Executor(cfg, live.LIVE, broker, clock=r5_market.clock, calendar=r5_market.calendar)
    return run


def test_off_by_default_and_named_in_the_approval(approved, r5_market, capsys):  # noqa: F811
    assert Config().no_new_buy_below_ma200 is False
    ex = approved(False, PHRASE)
    shown = capsys.readouterr().out
    assert '200일 평균 아래 매수 중단: 끔' in shown and '2027-02-05' in shown and 'DB1' in shown
    ex.tick()
    assert ex.s.open(BUY) and 'belowMa200' not in ex.s.session


def test_it_cannot_be_switched_on_without_its_own_words(approved, r5_market, capsys):  # noqa: F811
    with pytest.raises(SystemExit):
        approved(True, PHRASE)
    assert '200일 평균 아래 매수 중단: 켬' in capsys.readouterr().out
    assert not (r5_market.cfg.root/'standing-r5.json').exists()
    approved(False, PHRASE)
    on = replace(r5_market.cfg, no_new_buy_below_ma200=True)
    assert rules(on) != rules(r5_market.cfg)
    with pytest.raises(ValueError):
        standing(on, r5_market.now)
    # Changing the file of the day is not enough either.
    folder = r5_market.cfg.root/r5_market.now.date().isoformat()
    arm = control(folder/'arm.json')
    assert live.approval(folder, r5_market.now, '010060') == arm
    live.save(folder/'arm.json', dict(arm, noNewBuyBelowMa200=True))
    assert live.approval(folder, r5_market.now, '010060') is None


@pytest.mark.parametrize('closes, blocked', [
    ([100]*199+[99], True), ([100]*200, False), ([100]*199+[101], False), ([100]*199, True), (None, True)])
def test_new_buys_stop_below_the_average_or_when_it_is_unknown(approved, closes, blocked):
    ex = approved(True, PHRASE+' 200일선 아래 매수 중단', closes)
    ex.tick()
    assert ('MA200' in ex.buy_blocks(600)) is blocked and bool(ex.s.open(BUY)) is not blocked


def test_additional_buys_stop_and_sells_go_on(approved, r5_market, monkeypatch):  # noqa: F811
    ex = approved(True, PHRASE+' 200일선 아래 매수 중단', [100]*200)
    ex.tick()
    first = ex.s.open(BUY)[0].limit
    r5_market.tick(ex, first-100, ask1=first-100, askQty1=1)
    assert ex.s.qty
    ex.s.session['belowMa200'] = True
    r5_market.tick(ex, first)
    r5_market.tick(ex, first)
    assert not ex.s.open(BUY) and ex.s.qty and not ex.s.exit
    r5_market.tick(ex, 190000)
    assert ex.s.open(SELL) or any(o.side == SELL for o in ex.s.orders.values())


def test_the_morning_preparation_keeps_the_approved_switch(approved, r5_market, monkeypatch):  # noqa: F811
    """The timer runs `prepare` without options. That must neither drop the switch nor void the approval."""
    approved(True, PHRASE+' 200일선 아래 매수 중단', [100]*200)
    root = r5_market.cfg.root
    monkeypatch.setattr(live, 'Config', lambda: Config(root=root))
    monkeypatch.setattr(live.Config, 'no_buy_dates', Config.no_buy_dates, raising=False)
    monkeypatch.setattr(live, 'standing_policy', lambda *_: 'r5')
    monkeypatch.setattr(live, 'datetime', type('Clock', (live.datetime,), dict(now=classmethod(lambda cls, tz=None: r5_market.now))))
    monkeypatch.setattr(live, 'system_ready', lambda *_: None)
    with pytest.raises(SystemExit, match='시스템 정상 확인'):       # the check after the approval
        live.main(['prepare'])
    assert not (root/'revoked.json').exists()
