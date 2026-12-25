"""An executor that cannot start says so. Without a session it used to write no status, and nobody was told."""
from datetime import datetime, timedelta
import json
from pathlib import Path
import shutil
import subprocess

import pytest

from tests.test_swing_live_executor import fake_live, market, restart  # noqa: F401
from tests.test_swing_live_lost_answer import RESTING, tomorrow
from tests.test_swing_live_sell_path import holding
from tools import swing_alert, swing_live_executor as live, swing_preflight, swing_session as jobs
from tools.status_mcp.monitor import BLOCKS
from tools.swing_live_ledger import control
from tools.swing_live_policy import R4

HELD, FLAT, UNKNOWN = '기록상 보유한 주식이 있습니다.', '기록상 보유한 주식이 없습니다.', '보유하고 있는지도 확인하지 못했습니다.'


@pytest.fixture(autouse=True)
def alerts(market, monkeypatch, tmp_path):  # noqa: F811
    """What the alert monitor would send, one call per minute."""
    monkeypatch.setattr(swing_alert, 'LIVE', market.cfg.root)
    monkeypatch.setattr(swing_alert, 'HOME', tmp_path/'alerts')
    monkeypatch.setattr(swing_alert, 'channel', lambda: None)
    sent = []

    def look():
        before = len(sent)
        assert swing_alert.update(swing_alert.executor(market.now, False), market.now, lambda text: sent.append(text) or True)
        return sent[before:]
    return look


def break_order_list(ex, monkeypatch):
    def fail(day):
        raise ValueError
    monkeypatch.setattr(ex.broker, 'orders', fail)


def bought(market, monkeypatch):  # noqa: F811
    """Shares are held and their sale was still open when the day ended without a final check."""
    ex = holding(market, monkeypatch)
    market.tick(ex, 148000)
    market.quote(RESTING)
    assert ex.s.qty and ex.s.open()
    return ex


def ordered(market, monkeypatch):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    assert ex.s.open() and not ex.s.qty
    return ex


def finished(market, monkeypatch):  # noqa: F811
    """A flat book, but its account key does not fit any more."""
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    for o in ex.s.open():
        ex.ledger.log('closed', id=o.id, state='cancelled', reason='REQUESTED')
    return ex


@pytest.mark.parametrize('before,holdings', [(bought, HELD), (ordered, UNKNOWN), (finished, FLAT)])
def test_five_errors_without_a_session_are_told_once(market, monkeypatch, alerts, before, holdings):  # noqa: F811
    ex = before(market, monkeypatch)
    nxt = tomorrow(market, ex)
    with monkeypatch.context() as patch:
        if before is finished:
            patch.setattr(live, 'binding', lambda *a: 'other')
        else:
            break_order_list(nxt, patch)
        for _ in range(4):
            market.now += timedelta(seconds=2)
            assert not nxt.step()
        assert not (nxt.folder/'status.json').exists() and not alerts()
        market.now += timedelta(seconds=2)
        nxt.step()
        text, = alerts()
        assert '자동 매도가 돌고 있지 않습니다' in text and holdings in text and '증권사 앱' in text
        assert not any(c.isdigit() for c in text.split('\n', 1)[1])
        for _ in range(60):
            market.now += timedelta(seconds=60)
            nxt.step()
            assert not alerts()
        status = control(nxt.folder/'status.json')
        assert (market.now-datetime.fromisoformat(status['at'])).total_seconds() <= 300
        assert status['armed'] is False and set(status['buyBlocks']) <= set(BLOCKS) and status['policy'] == R4
        assert not nxt.s.session
    nxt.step()
    assert bool(nxt.s.session) is (before is bought) and 'failing' not in control(nxt.folder/'status.json')
    texts = alerts()
    assert any(line.startswith('[복구]') for line in texts[0].split('\n')) and not alerts()


def test_a_running_session_keeps_its_own_status(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    monkeypatch.setattr(ex, 'tick', lambda: 1/0)
    for _ in range(10):
        ex.step()
    assert 'failing' not in control(ex.folder/'status.json')


def test_practice_errors_are_not_reported_as_real(market, monkeypatch):  # noqa: F811
    ex = market.start()
    monkeypatch.setattr(ex, 'tick', lambda: 1/0)
    for _ in range(10):
        ex.step()
    assert not (ex.folder/'status.json').exists()


# The process dies before it can count to five

def crash(market, monkeypatch, error=None):  # noqa: F811
    session = market.calendar(market.now)[1]

    class Clock(datetime):
        @classmethod
        def now(cls, zone=None):
            return market.now
    monkeypatch.setattr(jobs, 'datetime', Clock)
    monkeypatch.setattr('tools.swing_health.calendar_info', lambda now: (None, session, None))
    monkeypatch.setattr(jobs, 'live_enabled', lambda: True)
    monkeypatch.setattr(jobs, 'watchdog', lambda: None)
    monkeypatch.setattr(live, 'Config', lambda: market.cfg)

    def start(argv):
        raise error
    if error:
        monkeypatch.setattr(live, 'main', start)
    jobs.main('live')


def break_line(folder):
    path = folder/'events.jsonl'
    lines = path.read_text().splitlines(keepends=True)
    path.write_text(''.join([lines[0], '{"broken\n', *lines[1:]]))


def test_an_unreadable_book_leaves_the_holdings_unknown(market, monkeypatch, alerts):  # noqa: F811
    ex = holding(market, monkeypatch)
    older = market.cfg.root/'2026-12-22'        # this folder says the same shares were held, but it is not the newest
    shutil.copytree(ex.folder, older)
    break_line(ex.folder)
    market.now = (market.now+timedelta(days=1)).replace(hour=8, minute=52)
    with pytest.raises(ValueError):
        crash(market, monkeypatch)
    text, = alerts()
    assert UNKNOWN in text and '없습니다. 증권사' not in text


@pytest.mark.parametrize('before,holdings', [(bought, HELD), (finished, FLAT)])
def test_a_crash_at_the_start_is_told(market, monkeypatch, alerts, before, holdings):  # noqa: F811
    before(market, monkeypatch)
    market.now = (market.now+timedelta(days=1)).replace(hour=8, minute=52)
    with pytest.raises(OSError):
        crash(market, monkeypatch, OSError())
    text, = alerts()
    assert holdings in text
    with pytest.raises(OSError):
        crash(market, monkeypatch, OSError())       # systemd starts it again
    assert not alerts()


def test_a_second_process_or_a_published_status_is_left_alone(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    before = (ex.folder/'status.json').read_bytes()
    with pytest.raises(OSError):
        crash(market, monkeypatch, OSError())
    assert (ex.folder/'status.json').read_bytes() == before
    (ex.folder/'status.json').unlink()
    with pytest.raises(BlockingIOError):
        crash(market, monkeypatch, BlockingIOError())
    assert not (ex.folder/'status.json').exists()


# The other readers

def failing(market, monkeypatch, before=bought):  # noqa: F811
    ex = before(market, monkeypatch)
    market.now = (market.now+timedelta(days=1)).replace(hour=8, minute=52)
    live.report_failure(market.cfg, market.clock)
    return ex, control(market.cfg.root/market.now.date().isoformat()/'status.json')


def test_the_daily_check_uses_the_record_before_it(market, monkeypatch):  # noqa: F811
    ex, status = failing(market, monkeypatch)
    root, day = market.cfg.root, market.now.date().isoformat()
    assert status['position']['qty'] == 41 and status['openOrders'] is None
    assert swing_preflight.last_live(root, day)['date'] == ex.day
    assert swing_preflight.kill_switch(root, day)[0] is True
    ledger = live.Ledger(root/day, f'{live.LIVE}/{R4}', market.clock)
    ledger.log('error', error='ValueError', count=1)
    assert swing_preflight.last_live(root, day)['date'] == ex.day
    ledger.log('halt', reason='MISMATCH')
    with pytest.raises(ValueError):
        swing_preflight.last_live(root, day)


def unreadable(*args, **kwargs):
    raise OSError


def test_the_base_price_starts_the_exits_when_nothing_else_is_left(market, monkeypatch, alerts):  # noqa: F811
    """Neither the stored close nor a plan. The held shares used to be left alone all day, and nobody was told."""
    ex = holding(market, monkeypatch)
    nxt = tomorrow(market, ex)
    monkeypatch.setattr(nxt, 'look', lambda now: None)
    monkeypatch.setattr(live.pointb_local, 'prices', unreadable)
    nxt.row = None
    market.now = market.now.replace(hour=9, minute=0)
    nxt.step()
    assert not nxt.s.session
    text, = swing_alert.executor(market.now, True)['live.unmanaged'].split('\n')
    assert '자동 매도가 돌고 있지 않습니다' in text and not any(c.isdigit() for c in text)
    assert 'live.unmanaged' not in swing_alert.executor(market.now, False)
    market.tick(nxt, 150000, changePct=-5.06)
    assert nxt.s.session['priorClose'] == 158000 and nxt.s.qty == 41
    assert 'live.unmanaged' not in swing_alert.executor(market.now, True)
    market.tick(nxt, 140000, changePct=-11.39)
    assert nxt.s.exit and [(o.side, o.qty) for o in nxt.s.orders.values()] == [(live.SELL, 41)]


@pytest.mark.parametrize('before', [bought, finished])
def test_a_day_without_a_session_does_not_stop_buying_for_good(market, monkeypatch, before):  # noqa: F811
    """The executor ran, but no session opened. Its empty record used to answer NO_GO on every later day."""
    ex = before(market, monkeypatch)
    nxt = tomorrow(market, ex)
    monkeypatch.setattr(nxt, 'look', lambda now: None)     # no plan for today
    nxt.row = None
    monkeypatch.setattr(live.pointb_local, 'prices', unreadable)
    assert nxt.step() is False
    status = control(nxt.folder/'status.json')
    assert not nxt.s.session and status['mode'] == 'LIVE' and 'failing' not in status and status['pnl']['total'] is None
    day = (market.now+timedelta(days=1)).date().isoformat()
    record = swing_preflight.last_live(market.cfg.root, day)
    assert record['date'] == ex.day and swing_preflight.loss_limit(record, day, None)[0] is True
    live.save(nxt.folder/'status.json', dict(status, pnl=dict(status['pnl'], total=0)))      # its ledger is missing
    assert swing_preflight.last_live(market.cfg.root, day)['date'] == nxt.day
    nxt.ledger.log('halt', reason='MISMATCH')
    with pytest.raises(ValueError):
        swing_preflight.last_live(market.cfg.root, day)


@pytest.mark.parametrize('before,held', [(bought, True), (ordered, None), (finished, False)])
def test_the_dashboard_reads_the_record(market, monkeypatch, before, held):  # noqa: F811
    _, status = failing(market, monkeypatch, before)
    script = ("import {projectStatus} from './server/handlers/live-run.mjs';"
              "const [s,at]=JSON.parse(process.argv[1]);console.log(JSON.stringify(projectStatus(s,s.date,Date.parse(at))))")
    out = subprocess.run(['node', '--input-type=module', '-e', script, json.dumps([status, market.now.isoformat()])],
                         capture_output=True, text=True, check=True, cwd=Path(__file__).parents[1])
    view = json.loads(out.stdout)
    assert view['position']['held'] is held and view['armed'] is False and view['buyBlocks'] == ['EXECUTOR_ERROR']
    assert '자동 매도가 돌고 있지 않습니다' in view['halt']['reason'] and view['openOrders'] is None
