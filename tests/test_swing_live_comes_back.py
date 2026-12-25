"""The live path starts again by itself after a PC restart, an outage or a failed start, and the alarm says what is true.

Made-up data and clocks. No network, no broker, no systemd.
"""
from dataclasses import dataclass
from datetime import datetime, timedelta
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from types import SimpleNamespace

import pytest

from tests.test_swing_live_executor import fake_live, market, restart  # noqa: F401
from tests.test_swing_live_r5 import ANSWER, DAY, r5_market, rows  # noqa: F401
from tests.test_swing_live_sell_path import holding
from tools import (r5_session, swing_alert, swing_events, swing_health, swing_live_executor as live, swing_live_kis,
                   swing_live_r5, swing_penny_check as penny, swing_preflight, swing_session as jobs)
from tools.swing_services.units import SLOTS, WITH_PC, render

REPO = Path(__file__).resolve().parents[1]


@pytest.fixture
def pc(market, monkeypatch, tmp_path):  # noqa: F811
    """One clock for every module, a trading day, and a list of the alerts that were sent."""
    class Clock(datetime):
        @classmethod
        def now(cls, zone=None):
            return market.now

    def sleep(seconds):
        market.now += timedelta(seconds=seconds)

    @dataclass(frozen=True)
    class Here(live.Config):
        root: Path = market.cfg.root
        feed: Path = market.cfg.feed
    box = SimpleNamespace(session=lambda now: market.calendar(now)[1], running={'feed', 'live'}, timers={'live'}, sent=[])
    for module in (jobs, live):
        monkeypatch.setattr(module, 'datetime', Clock)
    monkeypatch.setattr(jobs, 'time', SimpleNamespace(sleep=sleep))
    monkeypatch.setattr(jobs, 'watchdog', lambda: None)
    monkeypatch.setattr(jobs, 'enabled', lambda job: job in box.timers)
    monkeypatch.setattr(jobs, 'active', lambda job: job in box.running)
    monkeypatch.setattr(swing_health, 'calendar_info', lambda now: ('2026-12-22', box.session(now), None))
    monkeypatch.setattr(live, 'Config', Here)
    monkeypatch.setattr(swing_alert, 'HOME', tmp_path/'alerts')
    monkeypatch.setattr(swing_alert, 'LIVE', market.cfg.root)
    monkeypatch.setattr(swing_alert, 'FEED', market.cfg.feed)
    monkeypatch.setattr(swing_alert, 'channel', lambda: None)
    monkeypatch.setattr(swing_alert, 'health', lambda at: {})
    monkeypatch.setattr(swing_alert, 'tested', lambda *a: True)
    monkeypatch.setattr(swing_alert.ops_alert, 'send_ops_alert_sync', lambda text: not box.sent.append(text))
    monkeypatch.setattr(swing_events, 'review_due', lambda *a: False)
    monkeypatch.setattr('tools.watch_prices.Store', lambda path: SimpleNamespace(cal=SimpleNamespace(sessions=[])))

    def monitor(**clock):
        market.now = market.now.replace(**{'second': 0, 'microsecond': 0, **clock})
        before = len(box.sent)
        assert jobs.main('monitor') == 0
        return box.sent[before:]
    box.monitor = monitor
    return box


def verdict(market, decision):  # noqa: F811
    folder = market.cfg.root/market.now.date().isoformat()
    live.save(folder/'preflight.json', dict(date=folder.name, decision=decision, checks=[
        dict(id='events', ok=decision == 'GO', reason='')]))
    return folder


# 1. The PC or WSL restarts

def test_every_job_of_the_day_starts_again_with_the_pc(tmp_path):
    render(tmp_path, 'a'*40)
    for job in SLOTS:
        name = job if job.startswith('kis-') else 'oci-'+job
        timer = (tmp_path/f'prism-{name}.timer').read_text().splitlines()
        assert ('OnStartupSec=60' in timer) is (job in WITH_PC) and 'Persistent=false' in timer
        assert f'OnCalendar=Mon..Fri *-*-* {SLOTS[job]}:00 Asia/Seoul' in timer
    assert set(SLOTS)-set(WITH_PC) == {'monitor', 'kis-titles', 'kis-compare', 'kis-research'}


CLOSED, NORMAL, LATE = None, ('09:00', '15:30'), ('10:00', '16:30')
IDLE = [('2026-12-26T10:05', CLOSED), ('2026-12-25T10:05', CLOSED),     # Saturday, holiday
        ('2026-12-28T00:10', NORMAL), ('2026-12-28T07:59', NORMAL),     # before every timer
        ('2026-12-28T21:00', NORMAL), ('2027-01-04T21:35', LATE)]       # after everything
BUSY = {'feed': [('2026-12-28T10:05', NORMAL, '10:05'), ('2026-12-28T08:42', NORMAL, '08:45'),
                 ('2027-01-04T09:10', LATE, '09:45')],
        'live': [('2026-12-28T10:05', NORMAL, '10:05'), ('2026-12-28T15:25', NORMAL, '15:25'),
                 ('2027-01-04T09:10', LATE, '09:51')],
        'practice': [('2026-12-28T10:05', NORMAL, '10:05')],
        'preflight': [('2026-12-28T08:52', NORMAL, '08:52'), ('2027-01-04T09:10', LATE, '09:46')],
        'r5': [('2026-12-28T08:25', NORMAL, '08:25'), ('2026-12-28T08:16', NORMAL, '08:20'), ('2027-01-04T08:30', LATE, '08:30')],
        'report': [('2026-12-28T17:00', NORMAL, '17:00')], 'flows': [('2026-12-28T17:00', NORMAL, '17:00')]}
EXTRA = {'feed': ['2026-12-28T15:30'], 'live': ['2026-12-28T08:40', '2026-12-28T15:30'], 'practice': ['2026-12-28T15:30'],
         'preflight': ['2026-12-28T09:00', '2026-12-28T10:05'], 'report': ['2026-12-28T10:05'], 'flows': ['2026-12-28T10:05'],
         'r5': ['2026-12-28T08:14', '2026-12-28T08:38', '2026-12-28T10:05']}


@pytest.fixture
def started(pc, market, monkeypatch):  # noqa: F811
    """Which job really began to work, and when."""
    from tools import swing_daily, swing_feed
    calls = []

    def work(name):
        return lambda *a, **k: calls.append((name, market.now.strftime('%H:%M'))) or 0
    monkeypatch.setattr(jobs, 'live_start', work('live'))
    monkeypatch.setattr(jobs, 'preflight_window', work('preflight'))
    monkeypatch.setattr(live, 'main', work('practice'))
    monkeypatch.setattr(swing_feed, 'main', lambda argv: work('feed' if argv[0] == 'run' else 'flows')())
    monkeypatch.setattr(swing_daily, 'report', work('report'))
    monkeypatch.setattr(r5_session, 'main', work('r5'))
    monkeypatch.setattr(swing_live_r5, 'saved', lambda *a: True)
    monkeypatch.setattr(jobs.subprocess, 'check_output', lambda *a, **k: b'')

    def begin(job, clock, hours):
        market.now = datetime.fromisoformat(clock+':00+09:00')
        pc.session = lambda now: hours and dict(date=now.date().isoformat(), open=hours[0], close=hours[1])
        before = len(calls)
        assert jobs.main(job) == 0
        return calls[before:]
    return begin


@pytest.mark.parametrize('job', WITH_PC)
def test_a_start_with_the_pc_works_in_its_hours_only(started, job):
    for clock, hours in [*IDLE, *((clock, NORMAL) for clock in EXTRA[job])]:
        assert started(job, clock, hours) == [], clock
    for clock, hours, begins in BUSY[job]:
        assert started(job, clock, hours) == [(job, begins)]


@pytest.mark.parametrize('job', WITH_PC)
def test_the_timer_itself_is_never_too_early(started, job):
    """The PC clock may be put back by a few seconds right after the timer fired."""
    clock = datetime.fromisoformat(f'2026-12-28T{SLOTS[job]}:00+09:00')-timedelta(minutes=1)
    assert started(job, clock.isoformat()[:16], NORMAL)[0][0] == job


def test_a_finished_one_share_test_is_not_repeated(market, monkeypatch):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch)
    ex.tick()
    for _ in range(4):
        market.tick(ex)
    assert [o.side for o in ex.s.orders.values()] == ['buy', 'sell'] and not ex.s.qty
    ex = restart(market, ex)
    for _ in range(4):
        market.tick(ex)
    assert len(ex.s.orders) == len(ex.broker.orders(ex.day)) == 2


def test_a_busy_calendar_store_is_tried_again(pc, monkeypatch):  # noqa: F811
    import sqlite3

    def broken(error):
        def info(now):
            raise error
        return info
    for error, code in ((sqlite3.OperationalError('locked'), 1), (OSError(), 1), (ValueError('calendar'), 6)):
        monkeypatch.setattr(swing_health, 'calendar_info', broken(error))
        assert jobs.main('monitor') == code


# 4. A start that fails is repeated all day

def test_the_executor_and_the_feed_are_never_given_up(tmp_path):
    render(tmp_path, 'a'*40)
    for job in ('live', 'feed', 'practice'):
        unit = (tmp_path/f'prism-oci-{job}.service').read_text().splitlines()
        assert {'StartLimitIntervalSec=0', 'RestartSec=15', 'RestartSteps=1', 'RestartMaxDelaySec=60',
                'Restart=on-abnormal', 'RestartForceExitStatus=1', 'RestartPreventExitStatus=2 3 4 5 6'} <= set(unit)
    for job in ('preflight', 'report', 'flows', 'monitor'):
        assert 'Restart=no' in (tmp_path/f'prism-oci-{job}.service').read_text()


def test_an_outage_at_the_start_is_told_once_and_ends_by_itself(market, pc, monkeypatch):  # noqa: F811
    """The audit's case: shares are held, and no login is possible from 08:52 to 09:20."""
    ex = holding(market, monkeypatch)
    market.now = (market.now+timedelta(days=1)).replace(hour=8, minute=52)
    folder, broker = verdict(market, 'GO'), ex.broker

    class Client:
        def ensure_token(self):
            raise ValueError('KIS_TRANSPORT_FAILED')
    monkeypatch.setattr(penny.h, 'inquiry_ids', lambda: dict(CANO='x', ACNT_PRDT_CD='y'))
    monkeypatch.setattr(penny.h, 'minute_client', Client)
    monkeypatch.setitem(sys.modules, 'tools.swing_live_kis', swing_live_kis)
    sent = []
    for minute in range(28):
        with pytest.raises(ValueError, match='KIS_TRANSPORT_FAILED'):
            jobs.main('live')       # python ends with 1, so systemd starts it again
        pc.running = {'feed', 'live'} if minute % 3 else {'feed'}       # the monitor may look during any of the tries
        market.now += timedelta(minutes=1)
        market.quote()
        sent += pc.monitor()
    failing = [text for text in sent if '자동 매도가 돌고 있지 않습니다' in text]
    assert len(failing) == 1 and '기록상 보유한 주식이 있습니다' in failing[0]
    assert not any('중지되었습니다' in text or '[복구]' in text for text in sent)
    # The network is back. The same ledger goes on, and the user is told.
    nxt = live.Executor(ex.cfg, live.LIVE, broker, clock=market.clock, calendar=market.calendar, decide=market.decide)
    nxt.publish(None, market.now)
    assert nxt.s.qty or nxt.carry().qty
    pc.running = {'feed', 'live'}
    text, = pc.monitor()
    assert '[복구]' in text and '자동 매도가 돌고 있지 않습니다' in text and (folder/'status.json').exists()


def test_a_crash_in_the_day_is_one_alarm_until_the_executor_publishes_again(market, pc, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    verdict(market, 'GO')
    assert not any('실행기가 중지' in text for text in pc.monitor())
    sent = []
    for minute in range(6):
        pc.running = {'feed', 'live'} if minute % 2 else {'feed'}
        market.now += timedelta(minutes=1)
        market.quote()
        sent += pc.monitor()
    assert sum('실행기가 중지되었습니다' in text for text in sent) == 1 and not any('[복구]' in text for text in sent)
    pc.running = {'feed', 'live'}
    ex.publish(None, market.now)
    text, = pc.monitor()
    assert '[복구] 해결됨: OCI 실행기가 중지되었습니다.' in text


# 8. A lost feed while shares are held

def spend_the_hour(at):
    state = swing_alert.load()
    state['deliveries'] += [dict(at=(at-timedelta(minutes=30)).isoformat(), kind='fault', keys=['health'], delivered=True)
                            ]*swing_alert.HOURLY_LIMIT
    swing_alert.save(swing_alert.HOME/'state.json', state)


@pytest.mark.parametrize('lost', ['service', 'connection', 'executor'])
@pytest.mark.parametrize('held', [True, False])
def test_losing_the_feed_or_the_executor_is_urgent_with_shares(market, pc, monkeypatch, lost, held):  # noqa: F811
    if held:
        ex = holding(market, monkeypatch)
        ex.publish(None, market.now)
    else:
        live.save(market.cfg.root/market.now.date().isoformat()/'status.json', dict(
            version=1, date=market.now.date().isoformat(), ticker='010060', mode='LIVE', at=market.now.isoformat(),
            halt=None, limits=dict(hit=None), openOrders=[], lastReconcile=None, position=None))
    verdict(market, 'GO')
    market.quote()
    assert pc.monitor()[0].count('\n') == 1       # the verdict only
    spend_the_hour(market.now)
    if lost == 'connection':
        feed = json.loads(market.cfg.feed.read_text())
        live.save(market.cfg.feed, dict(feed, connected=False))
    else:
        pc.running = {'live'} if lost == 'service' else {'feed'}
    texts = pc.monitor()
    assert len(texts) == held and pc.monitor() == []
    kinds = [d['kind'] for d in swing_alert.load()['deliveries']]
    assert kinds.count('critical') == held
    reasons = {s['reason'] for s in swing_alert.load().get('suppressed', [])}
    assert reasons == (set() if held else {'hourly_limit'})


def test_a_pause_in_trading_is_never_urgent(market, pc, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    ex.publish(None, market.now)
    old, at = (market.now-timedelta(seconds=90)).isoformat(), market.now.isoformat()
    market.quote(receivedAt=old, tradeAt=old, bookAt=at)
    faults = swing_alert.executor(market.now, True)
    assert list(faults) == ['live.trades'] and not swing_alert.critical('live.trades', held=True)
    market.quote(receivedAt=old, tradeAt=old, bookAt=old)
    assert list(swing_alert.executor(market.now, True)) == ['live.feed']
    assert swing_alert.recovery('live.trades', '멈췄습니다.', {}, market.now.replace(hour=15, minute=31)).startswith('[종료]')


def test_unreadable_books_count_as_held(market, monkeypatch):  # noqa: F811
    monkeypatch.setattr(swing_alert, 'LIVE', market.cfg.root)
    assert swing_alert.exposed(market.now) is False
    folder = market.cfg.root/market.now.date().isoformat()
    folder.mkdir(parents=True)
    (folder/'events.jsonl').write_text('{"broken\n')
    assert swing_alert.exposed(market.now) is True


# 11. A planned day without trades

def test_a_planned_day_without_trades_is_quiet(market, pc, monkeypatch):  # noqa: F811
    """NO_GO and no shares: the executor ends at the open. It used to be reported as stopped every such day."""
    market.now = market.now.replace(hour=8, minute=51)
    folder = verdict(market, 'NO_GO')
    live.save(folder/'arm.json', dict(date=folder.name))        # the daily preparation has fixed the amount as always
    monkeypatch.setattr(live, 'preflight', lambda now, root: False)
    monkeypatch.setattr(live, 'main', lambda argv: pytest.fail('executor'))
    assert jobs.main('live') == 0 and market.now.strftime('%H:%M') == '09:00'
    pc.running = {'feed'}
    sent = []
    for hour, minute in ((9, 0), (9, 1), (9, 3), (9, 30), (15, 29)):
        market.now = market.now.replace(hour=hour, minute=minute, second=0)
        market.quote()
        sent += pc.monitor()
    assert len(sent) == 1 and '실행 금지' in sent[0]        # the verdict itself, once
    market.now = market.now.replace(hour=15, minute=42)
    assert jobs.main('report') == 0


@pytest.mark.parametrize('case', ['held', 'go', 'no verdict', 'broken verdict', 'practice'])
def test_a_missing_executor_is_still_reported_when_it_is_needed(market, pc, monkeypatch, case):  # noqa: F811
    if case == 'held':
        holding(market, monkeypatch)
    folder = verdict(market, 'GO' if case == 'go' else 'NO_GO')
    if case == 'no verdict':
        (folder/'preflight.json').unlink()
    if case == 'broken verdict':
        (folder/'preflight.json').write_text('{')
    if case == 'practice':
        pc.timers = {'practice'}
    pc.running = {'feed'}
    market.quote()
    assert any('OCI 실행기가 중지되었습니다' in text for text in pc.monitor(hour=10, minute=0))


# 10. The R5 morning session

def test_r5_repeats_a_failed_start_but_never_a_question(r5_market, pc, monkeypatch):  # noqa: F811
    monkeypatch.setattr(swing_preflight, 'anchor', lambda *a: 182600.0)
    monkeypatch.setattr(r5_session, 'datetime', jobs.datetime)
    monkeypatch.setattr(r5_session, 'stamp', lambda: DAY+'T08:22:00+09:00')
    monkeypatch.setattr(os, 'umask', lambda mask: 0)
    data = dict(daily=rows(), flow=None, kospi=None, kosdaq=None, fred=None, minutes={
        '2026-12-22': [dict(minute=540+i, open=100, high=101+i % 7, low=99-i % 5, close=100, volume=1) for i in range(380)]})
    pages, asked = [OSError('page'), OSError('page'), (data, [])], []

    def load(*a):
        page = pages.pop(0)
        if isinstance(page, Exception):
            raise page
        return page

    def ask(folder, evidence, model, effort):
        asked.append(folder.name)
        folder.mkdir(parents=True)
        result = dict(answer=ANSWER, invalid=None)
        if folder.name == 'h':      # answered, but not usable: this must not be asked again
            result = dict(answer=dict(ANSWER, stop=99), invalid='EXITS')
        (folder/'answer.json').write_text(json.dumps(result))
        return result
    run = r5_session.run
    monkeypatch.setattr(r5_session, 'run', lambda ticker, clock: run(ticker, clock, load=load, asking=ask))
    r5_market.now = r5_market.now.replace(hour=8, minute=20)
    for _ in range(2):
        with pytest.raises(OSError):
            jobs.main('r5')         # python ends with 1, so systemd starts it again
        assert not asked
        r5_market.now += timedelta(minutes=1)
    assert jobs.main('r5') == 6 and sorted(asked) == ['h', 'l', 'm']
    for minute in (23, 30, 37, 38, 50):         # whoever starts it again, for example the PC
        r5_market.now = r5_market.now.replace(minute=minute)
        assert jobs.main('r5') == 6 and len(asked) == 3
    assert not swing_live_r5.path('010060', DAY).exists()


def test_r5_unit_is_tried_again_after_a_minute(tmp_path):
    render(tmp_path, 'a'*40)
    unit = (tmp_path/'prism-oci-r5.service').read_text().splitlines()
    assert {'Restart=on-failure', 'RestartSec=60', 'RestartPreventExitStatus=2 3 4 5 6', 'RuntimeMaxSec=28min'} <= set(unit)
    assert not any(line.startswith('RestartForce') for line in unit)


# 3. Commands that a person types in the release folder

@pytest.mark.parametrize('command', ['revoke', 'acknowledge', 'approve --policy r5'])
def test_a_typed_command_leaves_no_cache_behind(tmp_path, command):
    """launch.sh refuses every job of the day when the release folder holds a cache file."""
    skip = shutil.ignore_patterns('__pycache__')
    for name in ('tools', 'mi_service', 'cores', 'prism_core', 'swing_insight', 'dashboard/swing/policy-lab/runtime'):
        shutil.copytree(REPO/name, tmp_path/'release'/name, ignore=skip)
    env = {k: v for k, v in os.environ.items() if not k.startswith('PYTHON')}
    done = subprocess.run([sys.executable, '-m', 'tools.swing_live_executor', *command.split()], cwd=tmp_path/'release',
                          env=dict(env, HOME=str(tmp_path)), stdin=subprocess.DEVNULL, capture_output=True, text=True)
    assert '대화형 터미널' in done.stderr
    assert not [p for p in (tmp_path/'release').rglob('*') if p.suffix == '.pyc']


def test_documented_commands_do_not_write_a_cache():
    found = []
    for path in [REPO/'CODEX.MD', *(REPO/'docs').glob('*.md'), *(REPO/'mi_service').rglob('*.md'), *(REPO/'tools').rglob('*.md')]:
        found += [f'{path.name}: {line.strip()[:80]}' for line in path.read_text(errors='replace').splitlines()
                  if re.search(r'python3? -m (tools|mi_service)', line)]
    assert [line for line in found if 'tools.status_mcp.server' not in line] == []      # a service with its own folder


def test_the_emergency_page_uses_real_commands(tmp_path):
    """Both programs are stand-ins. The real executor and systemd are never reached."""
    page = (REPO/'docs/EMERGENCY_ko.md').read_text()
    blocks = [part.split('```')[0] for part in page.split('```bash\n')[1:]]
    assert all(len(line) <= 48 for block in blocks for line in block.splitlines())       # a phone shows it whole
    typed = [line.removeprefix('prism-swing live ') for block in blocks for line in block.splitlines() if line.startswith('prism-swing')]
    assert typed == ['revoke', 'manual', 'acknowledge', 'approve r5'] and '`prism-swing live approve r5 50`' in page
    assert '`live approve --policy r5`' in page         # the function below reaches the executor, which knows only this form
    python, release = tmp_path/'.local/share/prism-swing/venv/bin/python', tmp_path/'release dir'
    python.parent.mkdir(parents=True)
    release.mkdir()
    python.write_text('#!/bin/sh\necho "$PWD $*"\n')
    (tmp_path/'systemctl').write_text('#!/bin/sh\n[ "$3" = prism-oci-live.service ] && printf "%s\\n" "$FAKE"\n')
    for file in (python, tmp_path/'systemctl'):
        file.chmod(0o700)

    def run(folder):
        return subprocess.run(['/bin/bash', '--noprofile', '--norc', '-c', blocks[0]+'live approve --policy r5'], cwd=tmp_path,
                              env=dict(HOME=str(tmp_path), PATH=f'{tmp_path}:/usr/bin:/bin', FAKE=folder), capture_output=True, text=True)
    assert run(str(release)).stdout == f'{release} -B -m tools.swing_live_executor approve --policy r5\n'
    assert run('').returncode and not run('').stdout
    assert str(live.Config().root).endswith('.local/state/prism-live-oci') and page.count('~/.local/state/prism-live-oci/KILL') == 2
