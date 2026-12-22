"""Static unit checks. Never start systemd jobs or dispatch a model."""
from configparser import ConfigParser
from pathlib import Path
import shlex

import pytest

TOOLS = Path(__file__).resolve().parents[1]/'tools'
SLOTS = {'005850':'08:28', '005930':'08:32', '010060':'08:44'}


def unit(name):
    config = ConfigParser(interpolation=None)
    config.optionxform = str
    config.read_string((TOOLS/name).read_text())
    return config


def test_cover_only_runs_the_paper_worker_once():
    config = unit('prism-paper-cover@.service')
    assert config.sections() == ['Unit', 'Service']
    assert set(config['Unit']) == {'Description', 'After'}
    assert config['Unit']['After'] == 'prism-watch@sync.service'
    worker = config['Service']
    assert worker['Type'] == 'oneshot' and worker['Restart'] == 'no'
    assert worker['TimeoutStartSec'] == '510'
    assert {key for key in worker if key.startswith('Exec')} == {'ExecStart'}
    assert worker['ExecStart'] == '%h/.local/share/prism-swing/venv/bin/python -B -m tools.selected_paper cover %i'
    assert 'WorkingDirectory' not in worker and 'EnvironmentFile' not in worker
    env = dict(item.split('=',1) for item in shlex.split(worker['Environment']))
    assert set(env) == {'TZ','PRISM_DISABLE_SIGNAL_PUBLISH','PATH','PRISM_PAPER_EXPECT_ROOT'}
    assert env['TZ'] == 'Asia/Seoul' and env['PRISM_DISABLE_SIGNAL_PUBLISH'] == '1'
    assert env['PRISM_PAPER_EXPECT_ROOT'] == '%h/.local/state/prism-watchlist'
    assert worker['UMask'] == '0077' and worker.getboolean('NoNewPrivileges')
    assert {'PYTHONPATH','PYTHONHOME','KIS_ACCESS_TOKEN'} <= set(worker['UnsetEnvironment'].split())


def test_cover_timers_are_limited_to_three_symbols():
    assert {p.name for p in TOOLS.glob('prism-paper-cover@*.timer')} == {
        f'prism-paper-cover@{ticker}.timer' for ticker in SLOTS}


@pytest.mark.parametrize('ticker,slot', SLOTS.items())
def test_cover_runs_only_in_the_preopen_window(ticker,slot):
    name = f'prism-paper-cover@{ticker}.timer'
    timer = unit(name)
    assert dict(timer['Timer']) == {
        'OnCalendar':f'Mon..Fri *-*-* {slot}:00 Asia/Seoul', 'AccuracySec':'1s', 'Persistent':'false'}
    assert dict(timer['Install']) == {'WantedBy':'timers.target'}
    if ticker == '010060':
        primary = '08:40'
    else:
        primary = unit(f'prism-paper-morning@{ticker}.timer')['Timer']['OnCalendar'].split()[2][:5]
    assert primary < slot < '08:50'
    assert '08:52:00 Asia/Seoul' in (TOOLS/'prism-selected-paper.timer').read_text()
