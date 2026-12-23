"""Synthetic-only checks for the isolated Swing display fixtures."""
import json
from datetime import datetime
from pathlib import Path
import subprocess
import sys

import pytest

from tools.swing_live_ledger import State, apply
from tools.swing_stage_fixtures import SCENARIOS, fixture, parse_at, write_fixture


@pytest.mark.parametrize('scenario', SCENARIOS)
def test_generated_files_and_ledger_agree(tmp_path, scenario):
    at = parse_at('2026-12-23T16:00:00+09:00')
    day = write_fixture(tmp_path, scenario, at)
    assert day == '2026-12-23'
    daily = tmp_path/'practice'/day
    assert sorted(p.relative_to(tmp_path).as_posix() for p in tmp_path.rglob('*') if p.is_file()) == [
        'feed/latest.json', f'practice/{day}/events.jsonl', f'practice/{day}/preflight.json',
        f'practice/{day}/status.json']
    for p in tmp_path.rglob('*'):
        if p.is_file():
            assert p.stat().st_mode & 0o077 == 0
    status = json.loads((daily/'status.json').read_text())
    preflight = json.loads((daily/'preflight.json').read_text())
    feed = json.loads((tmp_path/'feed/latest.json').read_text())
    events = [json.loads(line) for line in (daily/'events.jsonl').read_text().splitlines()]
    assert all(e['synthetic'] and e['book'] == 'LIVE/r4' and e['seq'] == i
               for i, e in enumerate(events, 1))
    assert [datetime.fromisoformat(e['at']) for e in events] == sorted(datetime.fromisoformat(e['at']) for e in events)
    session = events[0]
    assert session['type'] == 'session' and session['date'] == day and session['policy'] == 'r4'
    assert session['capitalSource'] == 'USER_CONFIRMED' and session['capitalCap'] == status['capitalCap'] > 0
    assert session['at'] <= status['at']
    state = State()
    for event in events:
        apply(state, event)
    assert not state.open()
    assert events[-1]['type'] == ('session_end' if scenario == 'closed' else 'reconcile')
    assert state.ended is (scenario == 'closed')
    assert bool(state.position) is (scenario in ('holding', 'halted'))
    assert bool(state.halt) is (scenario == 'halted')
    assert (status['position'] is not None) is bool(state.position)
    assert (status['halt'] is not None) is bool(state.halt)
    assert preflight['decision'] == ('NO_GO' if scenario == 'halted' else 'GO')
    assert status['lastReconcile']['ok'] is True
    assert status['openOrders'] == []
    if scenario == 'closed':
        assert status['mode'] == 'LIVE' and status['halt'] is None
        assert events[-1]['at'] == day+'T15:32:00+09:00'
        assert feed['session']['close'] == '15:30'
        assert feed['symbols']['010060']['tradeAt'] == day+'T15:30:00+09:00'
        assert status['lastReconcile']['at'] == status['at'] == events[-1]['at']
        assert feed['symbols']['010060']['receivedAt'] is None


def test_clock_is_kst_and_rejects_impossible_scenarios(tmp_path):
    day, status, _, events, _ = fixture('before', parse_at('2026-12-23T16:00:00Z'))
    assert day == status['date'] == '2026-12-24'
    assert events[0]['at'].startswith(day+'T01:00')
    with pytest.raises(ValueError):
        parse_at('2026-12-23T10:00:00')
    for scenario, at in [('holding', '2026-12-23T08:59:59+09:00'),
                         ('halted', '2026-12-23T08:59:59+09:00'),
                         ('closed', '2026-12-23T15:31:59+09:00')]:
        with pytest.raises(ValueError):
            write_fixture(tmp_path, scenario, parse_at(at))
        assert list(tmp_path.iterdir()) == []


def test_never_overwrites_or_follows_a_link(tmp_path):
    existing = tmp_path/'existing'
    existing.mkdir(mode=0o700)
    marker = existing/'keep'
    marker.write_text('unchanged')
    with pytest.raises(ValueError):
        write_fixture(existing, 'before', parse_at('2026-12-23T10:00:00+09:00'))
    assert marker.read_text() == 'unchanged'
    link = tmp_path/'link'
    link.symlink_to(existing, target_is_directory=True)
    with pytest.raises(ValueError):
        write_fixture(link, 'before', parse_at('2026-12-23T10:00:00+09:00'))
    assert marker.read_text() == 'unchanged'
    with pytest.raises(ValueError):
        write_fixture(Path('/tmp'), 'before', parse_at('2026-12-23T10:00:00+09:00'))


def test_cli_rejects_bad_clock_without_writing(tmp_path):
    result = subprocess.run([sys.executable, '-B', '-m', 'tools.swing_stage_fixtures',
                             '--scenario', 'closed', '--at', '2026-12-23T10:00:00+09:00', str(tmp_path)],
                            capture_output=True, text=True)
    assert result.returncode == 2 and list(tmp_path.iterdir()) == []
