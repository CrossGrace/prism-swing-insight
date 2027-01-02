"""`prism-swing live`: the short command for what the owner types about real trading.

Made-up amounts, a pretend broker and the sessions of tests/test_swing_live_ahead.py. The release folder is a new
repository in a temporary folder and systemctl is a stand-in: no network, approval file or real program.
"""
from datetime import datetime, timedelta
from functools import partial
from pathlib import Path
from types import SimpleNamespace
import os
import re
import subprocess
import sys

import pytest

from tests.test_swing_live_ahead import ahead, move  # noqa: F401
from tests.test_swing_live_executor import market  # noqa: F401
from tests.test_swing_live_first_days import days  # noqa: F401
from tests.test_swing_live_many import DAY, NEXT, OCI, SAM, SL, below, crash, world  # noqa: F401
from tests.test_swing_live_r5 import r5_market  # noqa: F401
from tests.test_swing_live_r6 import account  # noqa: F401
from tests.test_swing_live_r7 import remembered  # noqa: F401
from tests.test_swing_live_share import FILES
from tools import swing_live_approval as approval, swing_live_command as command, swing_live_executor as live
from tools.pointb_local import save
from tools.swing_live_ledger import control
from tools.swing_live_policy import Config
from tools.swing_preflight import alert
from tools.swing_services.units import SLOTS

REPO = Path(__file__).resolve().parents[1]
LAUNCHER = REPO/'tools/swing_policy/prism-swing'
SATURDAY, MONDAY = '2026-12-26T14:00:00', '2026-12-28T'
OTHER = '매매하는 버전의 명령이 아닙니다.'
OPEN = '지금 승인을 받습니다.'


@pytest.fixture
def owner(ahead, monkeypatch, tmp_path):  # noqa: F811
    """What the owner types with `run`, and what happened. A test may change `answer`, `folder` and `login`."""
    m, release, programs = ahead.market, tmp_path/'release', tmp_path/'programs'
    release.mkdir()
    programs.mkdir()
    (release/'file').write_text('one')
    for args in (['init', '-q'], ['add', 'file'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one']):
        subprocess.run(['git', *args], cwd=release, check=True)
    (programs/'systemctl').write_text(
        '#!/bin/sh\n[ "$*" = "--user show prism-oci-live.service -p WorkingDirectory --value" ] || exit 1\nprintf "%s\\n" "$FAKE_FOLDER"\n')
    (programs/'systemctl').chmod(0o700)
    monkeypatch.setenv('PATH', f'{programs}:{os.environ["PATH"]}')
    monkeypatch.setenv('GIT_OPTIONAL_LOCKS', '1')
    world = SimpleNamespace(account=ahead, root=m.cfg.root, release=release, answer=None, folder=str(release), logins=0, asked=[], slept=[])

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return m.now

    def ask(text):
        world.asked.append(text)
        return re.search('“(.+?)”', text)[1] if world.answer is None else world.answer

    def login(ticker):
        world.logins += 1
        return ahead.broker

    def sleep(seconds):
        world.slept.append(f'{m.now:%H:%M:%S}')
        m.now += timedelta(seconds=seconds)
        m.quote()
    world.login = login

    def config():
        return m.cfg
    config.no_buy_dates = m.cfg.no_buy_dates
    monkeypatch.setitem(sys.modules, 'tools.swing_live_kis', SimpleNamespace(KisBroker=lambda ticker: world.login(ticker)))
    monkeypatch.setattr(alert, 'channel', lambda: '알림 발송이 꺼져 있습니다.')
    for module in (live, command):
        monkeypatch.setattr(module, 'datetime', Clock)
        monkeypatch.setattr(module, 'Config', config)
    monkeypatch.setattr(live, 'confirm', partial(live.confirm, calendar=m.calendar, ask=ask))
    monkeypatch.setattr(live, 'revoke', partial(live.revoke, ask=ask))
    monkeypatch.setattr(command, 'calendar_info', m.calendar)
    monkeypatch.setattr(command, 'time', SimpleNamespace(sleep=sleep))
    monkeypatch.setattr(command, 'REPO', release)

    def run(line, at=None):
        if at:
            move(ahead, at)
        monkeypatch.setenv('FAKE_FOLDER', world.folder)
        return command.main(line.split())
    world.run = run
    return world


def files(root):
    """All but the quotes and the book of the pretend broker, which the tests write themselves."""
    return {p.relative_to(root).as_posix(): (p.stat().st_size, p.read_bytes() if p.is_file() else None)
            for p in root.rglob('*') if 'feed' not in p.parts and p.name != 'practice-broker.json'}


def refused(owner, capsys, line, at, *shown, logins=0):
    """Nothing in the state folder changed. The broker was asked only when `logins` says so."""
    move(owner.account, at)
    before, owner.logins = files(owner.root), 0
    capsys.readouterr()
    assert owner.run(line) == 1
    out = capsys.readouterr()
    assert out.out.splitlines() == list(shown) if not logins else set(shown) <= set((out.out+out.err).splitlines())
    assert files(owner.root) == before and owner.logins == logins


# Approve

@pytest.mark.parametrize('line,same,file,row', [
    ('approve r5', ['--policy', 'r5'], FILES['r5'], 'R5 상시 승인 기록'),
    ('approve r5 50', ['--policy', 'r5', '--share', '50'], FILES['r5'], 'R5 · 계좌의 50% 상시 승인 기록'),
    ('approve R7 75%', ['--policy', 'r7', '--share', '75'], FILES['r7'], 'R7 · 계좌의 75% 상시 승인 기록'),
    ('approve r10 50', ['--policy', 'r10', '--share', '50'], FILES['r10'], 'R10O1 · 계좌의 50% 상시 승인 기록'),
    ('approve h1k20 50', ['--policy', 'r10', '--core', '20', '--share', '50'], FILES['r10'], 'H1K20 · 계좌의 50% 상시 승인 기록'),
    ('approve h1 50', ['--policy', 'r10', '--core', '20', '--share', '50'], FILES['r10'], 'H1K20 · 계좌의 50% 상시 승인 기록'),
    ('approve a1 50', ['--policy', 'a1', '--share', '50'], FILES['a1'], 'A1 · 계좌의 50% 상시 승인 기록')])
def test_the_record_is_the_one_of_the_executor(owner, capsys, line, same, file, row):
    move(owner.account, SATURDAY)
    live.main(['approve', *same])
    wanted = (owner.root/file).read_bytes()
    (owner.root/file).unlink()
    status = (owner.root/'approval-status.json').read_bytes()
    capsys.readouterr()
    assert owner.run(line) == 0
    assert (owner.root/file).read_bytes() == wanted and (owner.root/'approval-status.json').read_bytes() == status
    assert capsys.readouterr().out.splitlines()[-1] == f'휴대폰 현황의 “운영 기록과 승인”에 “{row}”이 보이면 됩니다.'
    assert owner.logins == 2 and owner.asked[0] == owner.asked[1] and not owner.slept


def test_the_change_is_named_before_the_question(owner, capsys):
    assert owner.run('approve r5 50', SATURDAY) == 0
    assert capsys.readouterr().out.splitlines()[0] == '지금 방식: 유효한 승인 없음. 승인하시면 R5(계좌의 50%)로 바뀝니다.'
    assert owner.run('approve r7') == 0
    assert capsys.readouterr().out.splitlines()[0] == '지금 방식: R5(계좌의 50%). 승인하시면 R7(계좌 전체)로 바뀝니다.'
    assert owner.asked[-1].endswith('“010060 R7 상시 승인”을 입력해 주십시오. ')


@pytest.mark.parametrize('line', ['approve', 'approve r4', 'approve one-share-test', 'approve r5 5', 'approve r5 52',
                                  'approve r5 105', 'approve r5 0', 'approve r5 050', 'approve r5 50.0', 'approve r5 half', 'approve r5 50%%',
                                  'approve r5 50 r7', 'stop', 'arm', 'prepare', 'run --live'])
def test_wrong_usage(owner, capsys, line):
    before = files(owner.root)
    with pytest.raises(SystemExit) as error:
        owner.run(line, SATURDAY)
    shown = capsys.readouterr().err
    assert error.value.code == 2 and files(owner.root) == before and not owner.logins
    if line.startswith('approve') and line != 'approve r5 50 r7':
        assert ('비중은 10부터 100까지 5 단위로' if ' r5 ' in line else '방식은 r5, r6, r7, a1, r10, h1k20 가운데 하나를') in shown


@pytest.mark.parametrize('line', ['approve r5', 'revoke', 'manual', 'acknowledge'])
@pytest.mark.parametrize('stream', ['stdin', 'stdout'])
def test_only_at_a_terminal(owner, monkeypatch, line, stream):
    monkeypatch.setattr(approval.sys, stream, SimpleNamespace(isatty=lambda: False))
    before = files(owner.root)
    with pytest.raises(SystemExit, match='대화형 터미널에서 직접'):
        owner.run(line, SATURDAY)
    assert files(owner.root) == before and not owner.logins and not owner.asked


def elsewhere(owner, how, tmp_path):
    if how == 'other folder':
        owner.folder = str(tmp_path)
    elif how == 'empty answer':
        owner.folder = ''
    elif how == 'changed file':
        (owner.release/'file').write_text('two')
    elif how == 'new file':
        (owner.release/'more.py').touch()
    elif how == 'no repository':
        (owner.release/'.git').rename(tmp_path/'away')
    else:
        (tmp_path/'programs/systemctl').write_text(f'#!/bin/sh\necho "{owner.release}"\nexit 1\n')


@pytest.mark.parametrize('how', ['other folder', 'empty answer', 'changed file', 'new file', 'no repository', 'systemctl fails'])
def test_only_the_untouched_release_approves(owner, capsys, monkeypatch, tmp_path, how):
    owner.run('approve r5', SATURDAY)
    assert command.installed()
    monkeypatch.chdir(owner.release)            # an empty answer must not mean the folder where one stands
    elsewhere(owner, how, tmp_path)
    refused(owner, capsys, 'approve r5 50', SATURDAY, OTHER+' 승인하지 않았습니다.')
    for line in ('manual', 'acknowledge'):
        refused(owner, capsys, line, SATURDAY, OTHER+' 바꾼 것은 없습니다.')
    before = files(owner.root)
    capsys.readouterr()
    assert owner.run('status') == 0
    assert capsys.readouterr().out.splitlines()[:2] == [OTHER+' 이 명령으로는 승인할 수 없습니다.', '아래 내용은 실제 매매와 다를 수 있습니다.']
    assert files(owner.root) == before and not owner.logins


def test_the_way_to_the_same_folder_does_not_matter(owner, tmp_path, monkeypatch):
    (tmp_path/'link').symlink_to(owner.release)
    monkeypatch.setenv('FAKE_FOLDER', str(tmp_path/'link'))
    assert command.installed()


def test_nothing_is_written_into_the_release_folder(owner):
    os.utime(owner.release/'file', (1, 1))      # git would like to remember this in its index
    index = (owner.release/'.git/index').read_bytes()
    owner.run('status', SATURDAY)
    owner.run('approve r5')
    assert (owner.release/'.git/index').read_bytes() == index


def test_nothing_to_do_when_the_same_one_is_valid(owner, capsys):
    owner.run('approve r5 50', SATURDAY)
    for at in (SATURDAY, MONDAY+'10:00:00'):    # also while no approval is taken
        before = files(owner.root)
        capsys.readouterr()
        assert owner.run('approve r5 50%', at) == 0
        assert capsys.readouterr().out == '이미 R5(계좌의 50%)로 승인되어 있습니다. 더 할 일이 없습니다.\n'
        assert files(owner.root) == before and owner.logins == 1


@pytest.mark.parametrize('how', ['share', 'whole', 'policy', 'later', 'revoked', 'damaged', 'rules'])
def test_what_is_not_the_same_is_asked(owner, how):
    owner.run('approve r5 50', SATURDAY)
    path, line = owner.root/FILES['r5'], 'approve r5 50'
    move(owner.account, '2026-12-26T14:10:00')
    if how in ('share', 'whole', 'policy'):
        line = dict(share='approve r5 45', whole='approve r5', policy='approve r7 50')[how]
    elif how == 'later':
        owner.run('approve r7 50')
        move(owner.account, '2026-12-26T14:20:00')
    elif how == 'revoked':
        owner.run('revoke')
        move(owner.account, '2026-12-26T14:20:00')
    elif how == 'damaged':
        path.write_text('{')
        path.chmod(0o600)
        with pytest.raises(ValueError):
            live.standing_policy(owner.root, owner.account.market.clock)
    else:
        record = control(path)
        save(path, dict(record, rules=dict(record['rules'], revision='0'*64)))
    logins = owner.logins
    assert owner.run(line) == 0 and owner.logins == logins+1
    assert command.present(owner.account.market.cfg, owner.account.market.now)[:2] == (line.split()[1], int((line+' 100').split()[2]))


# The times

@pytest.mark.parametrize('at,ready', [
    (MONDAY+'00:00:00', None), (MONDAY+'08:39:59', None), (MONDAY+'08:40:00', '15:45'), (MONDAY+'15:44:59', '15:45'), (MONDAY+'15:45:00', None),
    ('2026-12-25T10:00:00', None), ('2027-01-04T08:45:00', None), ('2027-01-04T09:39:59', None), ('2027-01-04T09:40:00', '15:45'),
    ('2027-01-04T15:44:59', '15:45'), ('2027-01-04T15:45:00', None)])
def test_when_an_approval_is_taken(owner, capsys, at, ready):
    owner.run('approve r5', '2026-12-24T20:00:00')
    move(owner.account, at)
    assert command.shut(owner.account.market.now) == ready
    capsys.readouterr()
    owner.run('status')
    assert capsys.readouterr().out.splitlines()[-1] == (f'지금은 승인을 받지 않습니다. {ready}부터 됩니다.' if ready else OPEN)
    if ready:
        end = '15:45부터 다시 하시면 다음 거래일부터 적용됩니다.'
        refused(owner, capsys, 'approve r7', at, '지금은 승인을 받지 않습니다. 오늘은 R5(계좌 전체)로 진행됩니다. '+end)
        (owner.root/FILES['r5']).unlink()
        refused(owner, capsys, 'approve r7', at, '지금은 승인을 받지 않습니다. 오늘은 새로 사지 않습니다. '+end)
    else:
        assert owner.run('approve r7') == 0


@pytest.mark.parametrize('at,until', [
    ('07:16:59', None), ('07:17:00', '07:21:00'), ('07:20:59', '07:21:29'), ('07:21:00', None), ('07:28:59', None), ('07:29:00', '07:33:00'), ('07:33:00', None),
    ('07:53:10', '07:57:10'), ('07:57:00', None),
    ('08:26:59', None), ('08:28:00', '08:31:00'), ('08:31:00', None), ('08:32:00', '08:36:00'), ('08:36:00', None)])
def test_it_waits_while_a_job_logs_in(owner, capsys, at, until):
    seen, login = [], owner.login
    owner.login = lambda ticker: seen.append(f'{owner.account.market.now:%H:%M:%S}') or login(ticker)
    assert owner.run('approve r5', MONDAY+at) == 0
    assert seen == [until or at] and bool(owner.slept) is bool(until)
    assert capsys.readouterr().out.count('다른 자동 작업이 끝날 때까지 기다립니다 (최대 4분).') == bool(until)


def test_it_does_not_wait_on_a_closed_day(owner):
    assert owner.run('approve r5', '2026-12-27T08:28:00') == 0 and not owner.slept


def test_the_logins_are_the_times_of_the_units():
    for unit in set(command.LOGINS.values()):
        mine = {at for at, name in command.LOGINS.items() if name == unit}
        if unit == 'prism-kis-titles':
            assert mine == {SLOTS['kis-titles']}
        else:
            times = re.findall(r'^OnCalendar=.* (\d\d:\d\d):00 Asia/Seoul$', (REPO/f'tools/{unit}.timer').read_text(), re.M)
            assert mine == {at for at in times if at < '08:40'}


# The executor refuses

@pytest.mark.parametrize('at,more', [
    (SATURDAY, ()), (MONDAY+'08:10:00', ('08:40까지 승인되지 않으면 오늘은 앞의 상태로 진행됩니다.',)),
    ('2027-01-04T09:30:00', ('09:40까지 승인되지 않으면 오늘은 앞의 상태로 진행됩니다.',)), (MONDAY+'16:00:00', ())])
@pytest.mark.parametrize('why', ['phrase', 'broker'])
def test_a_refusal_leaves_the_old_approval(owner, capsys, at, more, why):
    owner.run('approve r5', '2026-12-24T20:00:00')
    if why == 'phrase':
        owner.answer, text = '010060 R7 상시 승인', '승인하지 않았습니다.'
    else:
        def down(ticker):
            owner.logins += 1
            raise TimeoutError
        owner.login, text = down, live.NO_LOGIN
    refused(owner, capsys, 'approve r7 75', at, text, '승인되지 않았습니다. 앞의 상태 그대로입니다: R5(계좌 전체).', *more, logins=1)
    move(owner.account, at)
    owner.run('approve r7 75')
    shown = capsys.readouterr()
    assert shown.err == text+'\n' and ('까지 승인되지 않으면' in shown.out) is bool(more) and '이 보이면 됩니다' not in shown.out


@pytest.mark.parametrize('stop', [KeyboardInterrupt, EOFError])
def test_whoever_stops_at_the_question_reads_a_sentence(owner, capsys, monkeypatch, stop):
    owner.run('approve r5', SATURDAY)

    def leave(text):
        raise stop
    monkeypatch.setattr(live, 'confirm', partial(live.confirm, ask=leave))
    monkeypatch.setattr(live, 'revoke', partial(live.revoke, ask=leave))
    refused(owner, capsys, 'approve r7 75', SATURDAY, '중간에 멈추셨습니다.', '승인되지 않았습니다. 앞의 상태 그대로입니다: R5(계좌 전체).', logins=1)
    before = files(owner.root)
    with pytest.raises(SystemExit, match='중간에 멈추셨습니다. 지금 상태는 prism-swing live 로'):
        owner.run('revoke')
    assert files(owner.root) == before


def test_whoever_stops_after_the_record_is_not_told_the_opposite(owner, capsys, monkeypatch):
    executor = command.executor

    def late(line):
        executor(line)
        raise KeyboardInterrupt
    monkeypatch.setattr(command, 'executor', late)
    assert owner.run('approve r5 50', SATURDAY) == 0
    assert capsys.readouterr().out.splitlines()[-1] == 'R5(계좌의 50%) 승인은 이미 기록됐습니다.'


def test_a_refusal_without_an_old_approval(owner, capsys):
    owner.answer = ''
    assert owner.run('approve r5', SATURDAY) == 1
    assert '승인되지 않았습니다. 앞의 상태 그대로입니다: 유효한 승인 없음.' in capsys.readouterr().out.splitlines()


def test_an_unexpected_error_is_not_hidden(owner):
    def wrong(ticker):
        raise ValueError('settlement')
    owner.login = wrong
    with pytest.raises(ValueError, match='settlement'):
        owner.run('approve r5', SATURDAY)


# Status

@pytest.mark.parametrize('line', ['', 'status'])
def test_the_status_only_reads(owner, capsys, monkeypatch, line):
    head = subprocess.run(['git', 'rev-parse', '--short=8', 'HEAD'], cwd=owner.release, capture_output=True, text=True).stdout.strip()
    monkeypatch.setattr(approval, 'sys', SimpleNamespace(stdin=None, stdout=None))      # it needs no terminal
    none = '새로 사지 않습니다. 보유한 주식은 계속 관리합니다.'
    assert owner.run(line, SATURDAY) == 0
    assert capsys.readouterr().out.splitlines() == [f'운영 버전 {head} · 지금 새로 사는 방식: 유효한 승인 없음', none, OPEN]
    monkeypatch.setattr(approval, 'interactive', lambda: None)
    monkeypatch.setattr(command, 'interactive', lambda: None)
    monkeypatch.setattr(live, 'interactive', lambda: None)
    for approved, name in (('r5', 'R5(계좌 전체)'), ('r7 75', 'R7(계좌의 75%)')):
        owner.run('approve '+approved)
        before, owner.logins = files(owner.root), 0
        capsys.readouterr()
        assert owner.run(line) == 0
        assert capsys.readouterr().out.splitlines() == [f'운영 버전 {head} · 지금 새로 사는 방식: {name}', '승인한 때: 2026-12-26 14:00', OPEN]
        assert files(owner.root) == before and not owner.logins
        move(owner.account, SATURDAY)
    (owner.root/'KILL').touch()
    owner.run(line)
    assert '유효한 승인 없음' in capsys.readouterr().out


# The stopping side

def test_revoke_works_anywhere_and_at_any_time(owner, capsys, tmp_path):
    owner.run('approve r5', SATURDAY)
    owner.logins = 0
    owner.folder = str(tmp_path)
    (owner.release/'file').write_text('two')
    assert owner.run('revoke', MONDAY+'10:00:00') == 0
    assert '신규 매수 승인을 해제했습니다.' in capsys.readouterr().out
    assert control(owner.root/'revoked.json')['reason'] == 'REVOKED' and not owner.logins
    assert command.present(owner.account.market.cfg, owner.account.market.now) is None


def test_a_wrong_phrase_revokes_nothing(owner):
    owner.run('approve r5', SATURDAY)
    before, owner.answer = files(owner.root), 'yes'
    with pytest.raises(SystemExit, match='승인을 변경하지 않았습니다'):
        owner.run('revoke')
    assert files(owner.root) == before


@pytest.mark.parametrize('line', ['manual', 'acknowledge'])
def test_after_a_halt_the_executor_reviews(owner, monkeypatch, line):
    seen = []
    monkeypatch.setattr(live, line, lambda cfg, broker, clock: seen.append((line, broker)))
    assert owner.run(line, MONDAY+'10:00:00') == 0 and seen == [(line, owner.account.broker)]


# Several stocks

@pytest.fixture
def desk(world, monkeypatch):  # noqa: F811
    """The same command with several live stocks, each with its real folder. `answers` are typed one after the other."""
    box = SimpleNamespace(world=world, root=world.root, asked=[], answers=[])
    world.now = datetime.fromisoformat('2026-12-23T18:00:00+09:00')

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return world.now

    def ask(text):
        box.asked.append(text)
        return box.answers.pop(0) if box.answers else re.search('“(.+?)”', text)[1]

    def config():
        return world.cfg(OCI)
    config.no_buy_dates = live.Config.no_buy_dates
    monkeypatch.setattr(alert, 'channel', lambda: '알림 발송이 꺼져 있습니다.')
    for module in (live, command):
        monkeypatch.setattr(module, 'datetime', Clock)
        monkeypatch.setattr(module, 'Config', config)
    monkeypatch.setattr(live, 'confirm', partial(live.confirm, calendar=world.calendar, ask=ask))
    monkeypatch.setattr(live, 'revoke', partial(live.revoke, ask=ask))
    for name, value in (('calendar_info', world.calendar), ('installed', lambda: True), ('interactive', lambda: None)):
        monkeypatch.setattr(command, name, value)

    def approved(*tickers):
        return [ticker for ticker in tickers if command.present(world.cfg(ticker), world.now)]
    box.run, box.approved = lambda line: command.main(line.split()), approved
    return box


@pytest.mark.parametrize('word', ['에스엘', SL])
def test_a_second_stock_is_approved_by_name_or_number(desk, capsys, word):
    assert desk.run('approve r5 65') == 0
    assert '종목' not in capsys.readouterr().out.splitlines()[0]
    assert desk.run(f'approve r5 35 {word}') == 0
    out = capsys.readouterr().out.splitlines()
    assert out[:2] == ['종목: 에스엘', '지금 방식: 유효한 승인 없음. 승인하시면 R5(계좌의 35%)로 바뀝니다.']
    assert out[-1] == '휴대폰 현황의 “운영 기록과 승인”에 “R5 · 계좌의 35% 상시 승인 기록”이 보이면 됩니다.'
    assert '“005850 R5 35% 상시 승인”' in desk.asked[-1] and '“010060 R5 65% 상시 승인”' in desk.asked[0]
    assert command.present(desk.world.cfg(SL), desk.world.now)[:2] == ('r5', 35)
    assert command.present(desk.world.cfg(OCI), desk.world.now)[:2] == ('r5', 65)
    assert desk.run(f'approve r5 35 {word}') == 0
    assert capsys.readouterr().out.splitlines()[1] == '이미 R5(계좌의 35%)로 승인되어 있습니다. 더 할 일이 없습니다.'


def test_more_than_the_whole_account_is_refused(desk, capsys):
    desk.run('approve r5 70')
    capsys.readouterr()
    assert desk.run('approve r5 35 에스엘') == 1
    out = capsys.readouterr()
    assert 'OCI홀딩스 70% + 에스엘 35% = 105%입니다. 먼저 OCI홀딩스의 비중을 줄여 다시 승인해 주십시오.' in out.err
    assert desk.approved(OCI, SL) == [OCI] and '지금 방식: 유효한 승인 없음' in out.out


@pytest.mark.parametrize('line', ['approve r5 35 없는종목', 'revoke 삼천리', 'manual 1', 'acknowledge x',
                                  'approve r5 35 에스엘 005930'])
def test_an_unknown_stock_is_refused(desk, line):
    with pytest.raises(SystemExit) as stopped:
        desk.run(line)
    assert stopped.value.code == 2 and not desk.asked


def test_the_status_lists_every_stock(desk, capsys):
    desk.run('approve r5 35')
    desk.run('approve r7 40 에스엘')
    capsys.readouterr()
    assert desk.run('') == 0
    out = capsys.readouterr().out.splitlines()
    assert out[0].startswith('운영 버전 ') and '지금' not in out[0]
    assert out[1:] == ['OCI홀딩스: R5(계좌의 35%) · 승인한 때 2026-12-23 18:00', '에스엘: R7(계좌의 40%) · 승인한 때 2026-12-23 18:00',
                       '비중 합계 75% · 나머지 25%는 새로 쓰지 않습니다.', OPEN]
    desk.run('approve r5 60 에스엘')
    (desk.root/'KILL').touch()
    capsys.readouterr()
    desk.run('')
    out = capsys.readouterr().out.splitlines()
    stop = '비상 정지가 켜져 있습니다. 사고파는 일을 모두 멈춥니다.'
    none = '유효한 승인 없음 · 새로 사지 않습니다. 보유한 주식은 계속 관리합니다.'
    assert out[1:] == [f'OCI홀딩스: {none}', f'에스엘: {none}', '비중 합계 0% · 나머지 100%는 새로 쓰지 않습니다.',
                       f'OCI홀딩스: {stop}', f'에스엘: {stop}', OPEN]


@pytest.mark.parametrize('answers,left,code', [
    (['', '005850 승인 해제', '005930 승인 해제'], [OCI], 0), (['010060 승인 해제', '', ''], [SL, SAM], 0),
    (['', '', ''], [OCI, SL, SAM], 1), ([], [], 0), (['', '에스엘', '005930 승인 해제'], [OCI, SL], 0)])
def test_revoke_asks_for_every_approved_stock(desk, capsys, answers, left, code):
    for line in ('approve r5 30', 'approve r5 30 에스엘', 'approve r5 30 삼성전자'):
        desk.run(line)
    desk.asked.clear()
    desk.answers = list(answers)
    capsys.readouterr()
    assert desk.run('revoke') == code
    assert [re.search('“(.+?)”', text)[1] for text in desk.asked] == [f'{t} 승인 해제' for t in (OCI, SL, SAM)]
    assert desk.approved(OCI, SL, SAM) == left
    out = capsys.readouterr().out
    assert out.count('승인을 변경하지 않았습니다.') == len(left) and out.count('\n[') == 3


def test_a_stock_that_cannot_be_ended_does_not_keep_the_next(desk, capsys, monkeypatch):
    desk.run('approve r5 30')
    desk.run('approve r5 30 에스엘')
    real = approval.invalidate

    def broken(root, *rest):
        if root == desk.root:
            raise OSError('disk')
        return real(root, *rest)
    monkeypatch.setattr(approval, 'invalidate', broken)
    assert desk.run('revoke') == 0 and desk.approved(OCI, SL) == [OCI]
    assert 'OCI홀딩스의 승인을 해제하지 못했습니다. PC에서 기록을 확인해 주십시오. OSError' in capsys.readouterr().out


def test_revoke_with_a_name_asks_only_for_this_one(desk):
    desk.run('approve r5 30')
    desk.run('approve r5 30 에스엘')
    desk.asked.clear()
    assert desk.run('revoke 에스엘') == 0 and len(desk.asked) == 1 and desk.approved(OCI, SL) == [OCI]
    assert desk.run('revoke') == 0 and len(desk.asked) == 2 and not desk.approved(OCI, SL)       # OCI alone again


@pytest.mark.parametrize('line', ['manual', 'acknowledge'])
def test_a_review_takes_the_stock_too(desk, monkeypatch, line):
    seen = []
    monkeypatch.setattr(live, line, lambda cfg, broker, clock: seen.append((cfg.ticker, cfg.root.name, broker.ticker)))
    desk.run('approve r5 30 에스엘')
    desk.run(line)
    desk.run(line+' 에스엘')
    assert seen == [(OCI, 'prism-live-oci', OCI), (SL, 'prism-live-005850', SL)]


# Approve again after a change of the program

HINT = '다시 승인하시려면 prism-swing live approve 를 입력해 주십시오.'
LOGIN = '증권사 접속은 1분에 한 번만 됩니다. 1분쯤 기다릴 수 있습니다.'
NOTHING = '새로 승인할 것이 없습니다.'


def later(desk, **more):
    desk.world.now += timedelta(**(more or dict(minutes=10)))


def change(desk):
    """Another version of a file that every approval is bound to."""
    with (approval.REPO/'tools/swing_live_policy.py').open('a') as file:
        file.write('\n# another version\n')
    later(desk)


def end(desk, ticker, reason):
    approval.invalidate(desk.world.cfg(ticker).root, desk.world.now, reason)
    later(desk)


def phrases(desk):
    return [re.search('“(.+?)”', text)[1] for text in desk.asked]


def both(desk, first='r5 40', second='r7 50'):
    desk.run('approve '+first)
    desk.run(f'approve {second} 에스엘')
    later(desk)
    desk.asked.clear()


def no_terminal():
    raise SystemExit('terminal')


def renewed(desk, capsys, line='approve'):
    """What it returned and printed."""
    capsys.readouterr()
    code = desk.run(line)
    return code, capsys.readouterr().out.splitlines()


@pytest.mark.parametrize('how', ['nothing written', 'morning', 'CONFIG', 'CONFIG_OR_REVOKED'])
def test_both_are_asked_again_in_their_order(desk, capsys, how):
    both(desk)
    change(desk)
    if how == 'morning':
        for ticker in (OCI, SL):
            with pytest.raises(SystemExit, match='유효하지 않습니다'):
                live.preparable(desk.world.cfg(ticker), desk.world.clock)
            assert control(desk.world.cfg(ticker).root/'revoked.json')['reason'] == 'CONFIG_OR_REVOKED'
        later(desk)
    elif how != 'nothing written':
        for ticker in (OCI, SL):
            end(desk, ticker, how)
    code, out = renewed(desk, capsys)
    assert code == 0 and phrases(desk) == ['010060 R5 40% 상시 승인', '005850 R7 50% 상시 승인'] and desk.approved(OCI, SL) == [OCI, SL]
    assert out[:6] == ['프로그램이 바뀌어 승인이 끝난 종목을 다시 승인합니다. 방식과 비중은 전과 같습니다.', 'OCI홀딩스: R5(계좌의 40%)', '에스엘: R7(계좌의 50%)',
                       '종목마다 문구를 한 번씩 직접 입력하셔야 합니다. 그만두려면 Ctrl+C를 누르십시오.', '', '[OCI홀딩스]']
    second = out.index('[에스엘]')
    assert out[second+1:second+3] == [LOGIN, '종목: 에스엘'] and out.count(LOGIN) == 1
    assert out[-4:-1] == ['', *(f'{name} · 승인한 때 {desk.world.now:%Y-%m-%d %H:%M}' for name in ('OCI홀딩스: R5(계좌의 40%)', '에스엘: R7(계좌의 50%)'))]
    assert renewed(desk, capsys) == (0, ['OCI홀딩스: R5(계좌의 40%)로 이미 승인되어 있습니다.', '에스엘: R7(계좌의 50%)로 이미 승인되어 있습니다.', NOTHING])
    assert len(desk.asked) == 2


@pytest.mark.parametrize('answers,left', [(['', '005850 R7 50% 상시 승인'], [SL]), (['010060 R5 상시 승인', '005850 R7 50% 상시 승인'], [SL]),
                                          (['010060 R5 40% 상시 승인', 'yes'], [OCI]), (['', ''], [])])
def test_a_wrong_phrase_does_not_keep_the_next_stock(desk, capsys, answers, left):
    both(desk)
    change(desk)
    desk.answers = list(answers)
    code, out = renewed(desk, capsys)
    assert code == 1 and len(desk.asked) == 2 and desk.approved(OCI, SL) == left
    assert sum('유효한 승인 없음 · 새로 사지 않습니다.' in line for line in out) == 2-len(left)


@pytest.mark.parametrize('where,stop', [('phrase', KeyboardInterrupt), ('phrase', EOFError), ('login', KeyboardInterrupt), ('wait', KeyboardInterrupt)])
def test_whoever_stops_is_not_asked_for_the_next_stock(desk, capsys, monkeypatch, stop, where):
    both(desk)
    change(desk)
    seen, before = [], files(desk.root.parent)

    def leave(*_, **__):
        seen.append(1)
        raise stop
    at, name = dict(phrase=(live, 'confirm'), login=(live, 'taking_part'), wait=(command, 'wait'))[where]
    monkeypatch.setattr(at, name, leave)
    capsys.readouterr()
    assert desk.run('approve') == 1
    shown = capsys.readouterr()
    assert len(seen) == 1 and '[에스엘]' not in shown.out and shown.err == '\n중간에 멈추셨습니다.\n' and files(desk.root.parent) == before
    assert shown.out.count('유효한 승인 없음 · 새로 사지 않습니다.') == 2


def test_an_error_does_not_keep_the_next_stock(desk, capsys, monkeypatch):
    both(desk)
    change(desk)
    real = command.executor

    def broken(line):
        if '--symbol' not in line:
            raise ValueError('settlement')
        return real(line)
    monkeypatch.setattr(command, 'executor', broken)
    code, out = renewed(desk, capsys)
    assert code == 1 and desk.approved(OCI, SL) == [SL] and 'OCI홀딩스의 승인을 마치지 못했습니다. PC에서 기록을 확인해 주십시오. ValueError' in out


def test_a_valid_stock_is_not_asked(desk, capsys):
    both(desk)
    change(desk)
    desk.run('approve r6 40')
    later(desk)
    desk.asked.clear()
    code, out = renewed(desk, capsys)
    assert code == 0 and phrases(desk) == ['005850 R7 50% 상시 승인'] and LOGIN not in out
    assert out[0] == 'OCI홀딩스: R6(계좌의 40%)로 이미 승인되어 있습니다.' and out[2:4] == ['에스엘: R7(계좌의 50%)', out[3]] and desk.approved(OCI, SL) == [OCI, SL]


WHYS = [('REVOKED', '승인을 해제하셨습니다.'), ('TOTAL_LOSS', '누적 손실 한도에 닿아 승인이 풀렸습니다.'), ('KILL_SWITCH', '비상 정지로 승인이 풀렸습니다.'),
        ('MISMATCH', '승인이 풀렸습니다. 증권사 기록과 내부 기록이 다릅니다. 증권사 화면을 확인해 주십시오.'), ('ACCOUNT', '승인한 계좌가 달라 승인이 풀렸습니다.'),
        ('REVIEWED', '정지를 확인하신 뒤 아직 다시 승인하지 않으셨습니다.'), ('A_NEW_ONE', '승인이 풀렸습니다. 이유는 확인되지 않았습니다.')]


@pytest.mark.parametrize('order', ['before the change', 'after the change'])
@pytest.mark.parametrize('reason,text', WHYS)
def test_what_ended_for_another_reason_is_never_asked(desk, capsys, reason, text, order):
    both(desk)
    if order == 'after the change':
        change(desk)
    end(desk, OCI, reason)
    if order == 'before the change':
        change(desk)
        with pytest.raises(SystemExit):         # the next morning
            live.preparable(desk.world.cfg(OCI), desk.world.clock)
        later(desk)
    code, out = renewed(desk, capsys)
    assert code == 0 and phrases(desk) == ['005850 R7 50% 상시 승인'] and desk.approved(OCI, SL) == [SL]
    assert out[0] == f'OCI홀딩스: {text} 다시 사시려면 prism-swing live approve r5 40 을 입력해 주십시오.'
    end(desk, SL, 'MISMATCH')
    code, out = renewed(desk, capsys)
    assert code == 1 and len(desk.asked) == 1 and out[-1] == NOTHING and HINT not in out
    assert out[1].endswith('다시 사시려면 prism-swing live approve r7 50 에스엘 을 입력해 주십시오.')
    assert HINT not in renewed(desk, capsys, 'status')[1]


@pytest.mark.parametrize('reason', ['CONFIG', 'CONFIG_OR_REVOKED'])
def test_the_same_rules_are_no_change_of_the_program(desk, capsys, reason):
    """The executor writes these also when the account differs or an emergency stop was there in the morning."""
    both(desk)
    end(desk, OCI, reason)
    code, out = renewed(desk, capsys)
    assert code == 0 and not desk.asked and out == [
        'OCI홀딩스: 승인이 풀렸습니다. 이유는 확인되지 않았습니다. 다시 사시려면 prism-swing live approve r5 40 을 입력해 주십시오.',
        '에스엘: R7(계좌의 50%)로 이미 승인되어 있습니다.', NOTHING]


def test_an_older_end_does_not_count(desk, capsys):
    both(desk)
    end(desk, OCI, 'REVOKED')
    desk.run('approve r6 40')
    change(desk)
    desk.asked.clear()
    assert renewed(desk, capsys)[0] == 0 and phrases(desk) == ['010060 R6 40% 상시 승인', '005850 R7 50% 상시 승인']


def test_a_loss_of_the_other_stock_counts_for_both(desk, capsys, monkeypatch):
    """A stock that did not run when the common limit was reached has no record of it in its own folder."""
    both(desk)
    hit = desk.world.now.isoformat()
    change(desk)
    monkeypatch.setattr(command, 'history', lambda root, clock: (None, {1: hit} if root == desk.root else {}))
    code, out = renewed(desk, capsys)
    assert code == 1 and not desk.asked and [WHYS[1][1] in line for line in out] == [True, True, False]
    monkeypatch.setattr(command, 'history', lambda root, clock: (None, {1: '2026-12-23T17:00:00+09:00'}))      # approved again since
    assert renewed(desk, capsys)[0] == 0 and len(desk.asked) == 2


def test_the_common_limit_in_the_real_records(desk, capsys, monkeypatch):
    """As in test_a_stock_that_did_not_run_when_the_limit_was_reached_needs_a_new_approval, then the program changes."""
    w = desk.world
    with monkeypatch.context() as scene:
        scene.setattr(live, 'Config', Config)       # the executor makes its own ones
        assert w.morning(DAY, (OCI, 45), (SL, 30), (SAM, 20)) == 0
        w.at('09:01:00')
        w.run()
        assert w.morning(NEXT) == 0
        w.go.remove(SAM)
        crash(w, 25)
        w.at('09:04:00', w.move, OCI, below(OCI, 29))
        w.at('09:05:00')
        w.run()
    assert not (w.cfg(SAM).root/'revoked.json').exists()
    w.now = datetime.fromisoformat(NEXT+'T18:00:00+09:00')
    change(desk)
    code, out = renewed(desk, capsys)
    assert code == 1 and not desk.asked and [WHYS[1][1] in line for line in out] == [True, True, True, False]


@pytest.mark.parametrize('where', [OCI, SL])
def test_the_emergency_stop(desk, capsys, where):
    both(desk)
    change(desk)
    (desk.world.cfg(where).root/'KILL').touch()
    code, out = renewed(desk, capsys)
    stop = '비상 정지가 켜져 있습니다. 먼저 비상 정지를 끝내셔야 합니다. 다시 사시려면 prism-swing live approve '
    assert ('OCI홀딩스: '+stop+'r5 40 을 입력해 주십시오.' in out) is (where == OCI) and '에스엘: '+stop+'r7 50 에스엘 을 입력해 주십시오.' in out
    assert (code, desk.approved(OCI, SL), len(desk.asked)) == ((1, [], 0) if where == OCI else (0, [OCI], 1))


def test_nothing_was_ever_approved(desk, capsys):
    with pytest.raises(SystemExit) as stopped:
        desk.run('approve')
    assert stopped.value.code == 2 and '처음 승인하실 때는 방식과 비중을 적어 주십시오. 예: prism-swing live approve r6 50' in capsys.readouterr().err
    with pytest.raises(SystemExit) as stopped:          # the first word stays the policy
        desk.run('approve 에스엘')
    assert stopped.value.code == 2 and '처음' not in capsys.readouterr().err and not desk.asked


def test_one_stock_alone(owner, capsys):
    owner.run('approve r5 50', SATURDAY)
    path = owner.root/FILES['r5']
    record = control(path)
    save(path, dict(record, rules=dict(record['rules'], revision='0'*64)))
    move(owner.account, '2026-12-26T14:10:00')
    capsys.readouterr()
    owner.run('')
    assert capsys.readouterr().out.splitlines()[-2:] == [OPEN, HINT]
    assert owner.run('approve') == 0 and control(path)['rules'] == record['rules']
    out = capsys.readouterr().out.splitlines()
    assert out[1:3] == ['OCI홀딩스: R5(계좌의 50%)', '종목마다 문구를 한 번씩 직접 입력하셔야 합니다. 그만두려면 Ctrl+C를 누르십시오.']
    assert LOGIN not in out and out[-2] == 'OCI홀딩스: R5(계좌의 50%) · 승인한 때 2026-12-26 14:10'
    owner.run('')
    assert HINT not in capsys.readouterr().out


@pytest.mark.parametrize('newer', ['r5', 'r4'])
def test_r4_beside_r5(desk, capsys, newer):
    for policy in ('r4', 'r5') if newer == 'r5' else ('r5', 'r4'):
        live.main(['approve', '--policy', policy])
        later(desk)
    change(desk)
    desk.asked.clear()
    if newer == 'r5':
        assert renewed(desk, capsys)[0] == 0 and phrases(desk) == ['010060 R5 상시 승인']
    else:
        code, out = renewed(desk, capsys)
        assert code == 1 and not desk.asked and out == [
            'OCI홀딩스: 프로그램이 바뀌어 승인이 끝났습니다. 마지막에 승인하신 방식은 R4이고 이 명령으로는 승인할 수 없습니다. '
            '방식을 골라 적어 주십시오. 예: prism-swing live approve r6 100', NOTHING]


@pytest.mark.parametrize('line,phrase', [(('r5 30', 'r7 40'), 'R7 40%'), (('r7 40', 'r5 30'), 'R5 30%')])
def test_the_newest_of_two_records_counts(desk, capsys, line, phrase):
    for one in line:
        desk.run('approve '+one)
        later(desk)
    change(desk)
    desk.asked.clear()
    assert renewed(desk, capsys)[0] == 0 and phrases(desk) == [f'010060 {phrase} 상시 승인']


def damage(path, how):
    record = control(path)
    if how == 'text':
        path.write_text('{')
    elif how == 'mode':
        path.chmod(0o644)
    elif how == 'link':
        path.rename(path.with_name('elsewhere'))
        path.symlink_to(path.with_name('elsewhere'))
    elif how == 'revoked':
        (path.parent/'revoked.json').write_text('{')
        (path.parent/'revoked.json').chmod(0o600)
    else:
        save(path, dict(record, **dict(version=dict(version=2), time=dict(at='2027-01-01T00:00:00+09:00'), stock=dict(
            rules=dict(record['rules'], ticker=SL)), share=dict(rules=dict(record['rules'], share=33)))[how]))


@pytest.mark.parametrize('how', ['text', 'mode', 'link', 'revoked', 'version', 'time', 'stock', 'share'])
def test_a_damaged_record_is_named_and_left_out(desk, capsys, how):
    both(desk)
    change(desk)
    damage(desk.root/FILES['r5'], how)
    code, out = renewed(desk, capsys)
    assert out[0].startswith('OCI홀딩스: 승인 기록을 읽지 못했습니다. 이 종목은 묻지 않습니다. PC에서 기록을 확인해 주십시오.')
    assert code == 0 and phrases(desk) == ['005850 R7 50% 상시 승인'] and desk.approved(OCI, SL) == [SL]


def test_the_guards_come_first(desk, capsys, monkeypatch):
    both(desk)
    change(desk)
    before = files(desk.root.parent)
    desk.world.now = datetime.fromisoformat(MONDAY+'10:00:00+09:00')
    assert renewed(desk, capsys) == (1, ['지금은 승인을 받지 않습니다. 15:45부터 다시 하시면 다음 거래일부터 적용됩니다.'])
    assert HINT not in renewed(desk, capsys, '')[1]
    monkeypatch.setattr(command, 'installed', lambda: False)
    assert renewed(desk, capsys) == (1, [OTHER+' 승인하지 않았습니다.'])
    monkeypatch.setattr(command, 'interactive', no_terminal)
    with pytest.raises(SystemExit, match='terminal'):
        desk.run('approve')
    assert not desk.asked and files(desk.root.parent) == before


def test_the_status_says_how(desk, capsys, monkeypatch):
    both(desk)
    assert HINT not in renewed(desk, capsys, '')[1]
    change(desk)
    before, logins = files(desk.root.parent), desk.world.logins
    monkeypatch.setattr(command, 'interactive', no_terminal)
    out = renewed(desk, capsys, '')[1]
    assert out[-2:] == [OPEN, HINT] and files(desk.root.parent) == before and desk.world.logins == logins
    monkeypatch.setattr(command, 'sorted_out', lambda *_: 1/0)
    assert renewed(desk, capsys, '') == (0, out[:-1])


def test_the_status_of_another_version_does_not_say_it(desk, capsys, monkeypatch):
    both(desk)
    change(desk)
    monkeypatch.setattr(command, 'installed', lambda: False)
    assert HINT not in renewed(desk, capsys, '')[1]


# The shell file

@pytest.mark.parametrize('typed,module,left', [
    (['live'], 'swing_live_command', []), (['live', 'approve', 'r5', '50 %'], 'swing_live_command', ['approve', 'r5', '50 %']),
    (['live', 'live', '', '*'], 'swing_live_command', ['live', '', '*']), ([], 'swing_policy', []), (['alive'], 'swing_policy', ['alive']),
    (['policy', 'register', 'a b.json', 'live', ''], 'swing_policy', ['policy', 'register', 'a b.json', 'live', ''])])
def test_the_launcher(tmp_path, typed, module, left):
    (tmp_path/'python3').write_text('#!/bin/sh\nprintf "%s\\n" "$PWD" "$PRISM_SWING_CWD"\nprintf "<%s>\\n" "$@"\n')
    (tmp_path/'python3').chmod(0o700)
    done = subprocess.run([str(LAUNCHER), *typed], cwd=tmp_path, env=dict(PATH=f'{tmp_path}:/usr/bin:/bin'), capture_output=True, text=True)
    assert (done.returncode, done.stderr) == (0, '')
    assert done.stdout.splitlines() == [str(REPO), str(tmp_path), *(f'<{arg}>' for arg in ('-B', '-m', 'tools.'+module, *left))]
