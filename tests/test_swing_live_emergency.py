"""Practice-only emergency stop boundaries. No broker or real approval state."""
import pytest

from test_swing_live_executor import market, standing_fixture
from tools import swing_live_executor as live, swing_preflight
from tools.swing_live_ledger import SELL, control
from tools.swing_live_approval import rules


@pytest.mark.parametrize('action', ['arm', 'approve', 'prepare', 'run'])
@pytest.mark.parametrize('override', [None, 7.5])
def test_cli_has_one_policy_default(monkeypatch, action, override):
    # Stop after configuration, before clock, files, interactive consent or transport.
    class Captured(Exception):
        pass

    def capture(cfg, **options):
        width = options['emergency_stop_pct']
        assert cfg.emergency_stop_pct == 8
        assert width == (8 if override is None else override)
        raise Captured

    monkeypatch.setattr(live, 'replace', capture)
    monkeypatch.setattr(live.os, 'umask', lambda _: None)
    with pytest.raises(Captured):
        live.main([action] + ([] if override is None else ['--emergency-stop-pct', str(override)]))


def test_practice_authority_and_preflight_agree(market, monkeypatch):
    _, run = standing_fixture(market, monkeypatch)
    run('approve')
    run('prepare')
    folder = market.cfg.root / market.now.date().isoformat()
    daily = swing_preflight.read_approval(folder, market.now)
    assert daily['emergencyStopPct'] == rules(market.cfg)['emergency'] == 8


@pytest.mark.parametrize('stage', range(1, 7))
def test_stop_is_independent_of_buy_blocks(market, stage):
    ex = market.start()
    ex.tick()
    price = ex.s.open()[stage-1].limit
    market.tick(ex, price, ask1=price)
    pos = ex.s.position
    assert pos['stage'] == stage
    threshold = pos['avg'] * (0.95 if stage == 6 else 0.92)
    assert control(ex.folder/'status.json')['position']['stopPrice'] == pytest.approx(threshold)
    if stage % 2:
        ex.ledger.log('limit', hit='DAY')
    else:
        ex.s.session['noBuyDates'] = [ex.day]
    market.tick(ex, int(threshold//100)*100+100, ask1=165000)
    assert not ex.s.open(SELL)
    market.tick(ex, int(threshold//100)*100, ask1=165000)
    order, = ex.s.open(SELL)
    assert order.qty == pos['qty']
    assert order.reason == ('STOP' if stage == 6 else 'EMERGENCY_STOP')


def test_gap_exit_waits_for_cancel_then_follows_lower_bid(market):
    ex = market.start()
    ex.tick()
    market.tick(ex, 164000)
    ex.ledger.log("limit", hit="DAY")
    market.tick(ex, 164000)
    market.tick(ex, 164000)
    market.tick(ex, 149000, ask1=165000)
    first, = ex.s.open(SELL)
    assert first.reason == 'EMERGENCY_STOP'
    market.tick(ex, 144000, wait=ex.cfg.chase, ask1=165000)
    assert first.cancel and len([o for o in ex.s.orders.values() if o.side == SELL]) == 1
    market.tick(ex, 143000, ask1=165000)
    second, = ex.s.open(SELL)
    assert second.limit < first.limit and second.qty == first.qty == ex.s.qty
    assert not first.live
