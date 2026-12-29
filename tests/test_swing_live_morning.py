"""The morning of several live stocks: AI plan, pre-open check, no-buy days, start and approval. Nothing here is real.

The broker, the feed and the clock come from test_swing_live_many. The checks, approvals, executors and jobs are the real ones.
"""
from contextlib import nullcontext
from dataclasses import dataclass
from datetime import datetime, timedelta
from functools import partial
import json
from pathlib import Path
import sys
from types import SimpleNamespace

import pytest

from mi_service.store import digest
from tests import test_swing_live_many as together
from tests.test_db1 import bar
from tests.test_db1_r5 import ENTRY, MONDAY, MORNING, place, state  # noqa: F401
from tests.test_swing_live_many import DAY, NEXT, OCI, PRIOR, SAM, SL, THIRD, Enough, world  # noqa: F401
from tests.test_swing_live_r5 import ANSWER, rows
from tests.test_swing_live_symbols import DIGESTS
from tools import (db1, r5_packet, r5_session, swing_alert as alert, swing_events, swing_feed, swing_health as h,
                   swing_live_approval as approval, swing_live_executor as live, swing_live_many as many, swing_live_r5 as r5,
                   swing_live_symbols as symbols, swing_morning, swing_offline_guard as guard, swing_preflight as p, swing_session as jobs,
                   watch_prices as w)
from tools.swing_live_ledger import control
from tools.swing_live_policy import REPO, Config

PREFLIGHT, MISSING, RUN = live.preflight, symbols.missing, jobs.subprocess.run
LATE_OPEN = '2027-01-04'
OWN = {'from': '2026-12-22', 'through': '2027-02-04', 'noBuyDates': {}}


@pytest.fixture
def reviewed(monkeypatch):
    """A review of the no-buy days that only this test has."""
    stocks = {SL: dict(OWN, noBuyDates={}), SAM: dict(OWN, noBuyDates={})}
    monkeypatch.setitem(swing_events.CALENDAR, 'stocks', stocks)
    return stocks


def packet(ticker, day, missing=(), clock='08:20:30'):
    live.save(r5.path(ticker, day).parent/'packet-status.json', dict(at=f'{day}T{clock}+09:00', missing=list(missing)))


@pytest.fixture
def morning(world, monkeypatch, tmp_path, reviewed):  # noqa: F811
    """14 minutes before the open of a day on which OCI and one other stock are approved and pass every check."""
    class Clock(datetime):
        @classmethod
        def now(cls, zone=None):
            return world.now

    @dataclass(frozen=True)
    class Here(Config):
        root: Path = world.root
        feed: Path = world.feed

    def sleep(seconds):
        world.now += timedelta(seconds=seconds)
        world.quote()
    box = SimpleNamespace(world=world, calls=[], logins=0, sent=[], bars={}, restricted=set(), reviewed=reviewed, live=True,
                          login_error=None, pc=(True, '정상입니다.'))

    def answer(req):
        """The two inquiries that only the pre-open check makes, and the average price."""
        api = req.full_url.partition('?')[0].rsplit('/', 1)[1]
        ticker = next((t for t in symbols.NAMES if '='+t in req.full_url), None)
        box.calls.append((api, ticker))
        if api == 'inquire-asking-price-exp-ccn':
            return dict(rt_cd='0', output2=dict(stck_shrn_iscd=ticker))
        body = world.answer(req)
        if api == 'inquire-price':
            body['output'].update(mang_issu_cls_code='N', mrkt_warn_cls_code='01' if ticker in box.restricted else '00')
        for row in body['output1'] if api == 'inquire-balance' else ():
            row['pchs_avg_pric'] = str(world.average[row['pdno']])
        return body

    def token(client):
        box.logins += 1
        if box.login_error:
            raise box.login_error

    def counted(name):
        return lambda *_: box.calls.append((name, None)) or box.pc
    world.average = {}
    client = SimpleNamespace(app_key='a', app_secret='b', ensure_token=lambda: 'c', _get_json=answer)
    for at, name, value in (
            (jobs, 'datetime', Clock), (live, 'datetime', Clock), (jobs, 'time', SimpleNamespace(sleep=sleep)),
            (jobs, 'enabled', lambda job: job == 'live' and box.live), (jobs, 'active', lambda job: False),
            (jobs.subprocess, 'run', lambda cmd, **_: SimpleNamespace(returncode=live.main(cmd[4:]))),
            (live, 'Config', Here), (live, 'preflight', PREFLIGHT), (h, 'minute_client', lambda: client), (p, 'token', token),
            (h, 'quality', lambda code, day, at, session: box.bars.get(code) or h.result(day=day, price=1)),
            (h, 'PAPER', tmp_path/'paper'), (alert, 'LIVE', world.root), (alert, 'HOME', tmp_path/'alerts'),
            (alert, 'channel', lambda: None), (alert.ops_alert, 'send_ops_alert_sync', lambda text: not box.sent.append(text)),
            (p, 'pc_sleep', counted('sleep')), (p, 'disk', counted('disk')), (p, 'clock', counted('clock'))):
        monkeypatch.setattr(at, name, value)

    def ready(day=DAY, *shares):
        for name, status in (('collect', 'COLLECTED'), ('verify', 'VERIFIED')):
            live.save(h.PAPER/'status'/day/(name+'.json'), dict(date=day, status=status, records={'global': 'a'}))
        packet(SL, day)
        assert world.morning(day, *(shares or ((OCI, 35), (SL, 35)))) == 0
        box.calls.clear()

    def check(ticker=None):
        """One round: OCI, then the other stock. Returns both results."""
        login = p.Login()
        first = p.run(world.now, login)
        return first, p.run_other(ticker or SL, world.now, login.reader, first['checks'])
    box.ready, box.check = ready, check
    box.file = lambda ticker, name='preflight.json': world.cfg(ticker).root/world.now.date().isoformat()/name
    return box


def failures(doc):
    return {c['id'] for c in doc['checks'] if c['ok'] is not True}


def reason(doc, key):
    return next(c['reason'] for c in doc['checks'] if c['id'] == key)


# 1. The plan of another stock

def asking(folder, evidence, model, effort):
    asked.append(folder.name)
    folder.mkdir(parents=True)
    result = dict(answer=ANSWER, invalid=None)
    (folder/'answer.json').write_text(json.dumps(result))
    return result


asked = []


@pytest.mark.parametrize('place', ['old places'], indirect=True)
def test_the_plan_of_another_stock_uses_its_own_last_price(state, monkeypatch, capsys):  # noqa: F811
    asked.clear()
    store = w.Store(w.HOME/'market')
    seen = '2026-12-19T00:00:00.000000+00:00'
    store.clock = lambda: seen
    for day in ('2026-12-16', '2026-12-17', ENTRY):
        w.append(store, SL, '1m', [(day, [t, 5000, 5010, 4990, 5007, 10]) for t in w.labels(store.cal.session(day), seen)], seen)
    monkeypatch.setattr(r5, 'HOME', state/'prism-r5')
    monkeypatch.setattr(r5_session, 'stamp', lambda: MONDAY+'T08:22:00+09:00')
    daily = rows()[-300:]
    daily = [[(datetime.fromisoformat(ENTRY)-timedelta(days=len(daily)-1-i)).date().isoformat(), *x[1:]] for i, x in enumerate(daily)]
    data = dict(daily=daily, flow=None, kospi=None, kosdaq=None, fred=None)

    def load(ticker, day, previous, at, home):
        return dict(data, minutes=r5_packet.recent_minutes(ticker, at, home)), ['flow:OSError']
    own = p.anchor

    def start(ticker, **more):
        return swing_morning.plan(ticker, lambda: MORNING, **dict(dict(load=load, asking=asking), **more))
    with pytest.raises(OSError):
        start(SL, load=lambda *_: (_ for _ in ()).throw(OSError()))
    assert p.anchor is own and not asked
    assert start(SL) == 0 and p.anchor is own and sorted(asked) == ['h', 'l', 'm']
    assert r5.saved(SL, MONDAY)['priorClose'] == 5007 and not r5.path(OCI, MONDAY).exists()
    assert p.anchor(ENTRY, MORNING) == 1006
    assert start(SL) == 0 and len(asked) == 3       # never a second question
    assert p.packet_data(SL, MONDAY, MORNING) == (True, '오늘 아침 AI에게 준 자료가 있습니다. 빠진 참고 자료: 수급.')
    for wrong in (OCI, '000000'):
        with pytest.raises(ValueError):
            start(wrong)
        with pytest.raises(SystemExit):
            swing_morning.main(['--symbol', wrong])
    for given, code in ((0, 0), (1, 6)):
        monkeypatch.setattr(swing_morning, 'plan', lambda *_, given=given: given)
        assert swing_morning.main(['--symbol', SL]) == code


# 2. All sessions of the morning

class Child:
    """A session in a process of its own: it ends with `code` at `until`, or never."""
    def __init__(self, world, code, until=None):  # noqa: F811
        self.world, self.code, self.until, self.pid = world, code, until, 4242

    def poll(self):
        return self.code if self.until is None or self.world.now.strftime('%H:%M:%S') >= self.until else None

    def wait(self):
        return self.code


@pytest.fixture
def sessions(morning, monkeypatch):
    box, world = morning, morning.world  # noqa: F811
    box.started, box.killed, box.own, box.child = [], [], [], Child(world, 0)
    box.results = []

    def main():
        box.own.append(world.now.strftime('%H:%M:%S'))
        result = box.results.pop(0) if box.results else 0
        if isinstance(result, Exception):
            raise result
        return result

    def start(cmd, **more):
        assert more == dict(start_new_session=True) and box.own     # OCI has been asked before the others
        box.started.append(cmd[1:])
        if isinstance(box.child, Exception):
            raise box.child
        return box.child

    def kill(pid, sig):
        box.killed.append((pid, world.now.strftime('%H:%M:%S')))
        box.child.code, box.child.until = -9, None
    monkeypatch.setattr(r5_session, 'main', main)
    monkeypatch.setattr(jobs.subprocess, 'Popen', start)
    monkeypatch.setattr(jobs.os, 'killpg', kill)

    def begin(clock='08:20:00'):
        world.now = datetime.fromisoformat(f'{DAY}T{clock}+09:00')
        for path in world.root.parent.glob('prism-live-*/standing-r5.json'):       # approved on the day before
            path.write_text(path.read_text().replace(DAY+'T08:46', '2026-12-22T16:00'))
        for seen in (box.started, box.killed, box.own):
            seen.clear()
        return jobs.main('r5')
    box.begin = begin
    return box


def test_oci_alone_starts_no_process(sessions):
    box = sessions
    box.ready(DAY, (OCI, 35))
    # Shares alone need no plan, and neither does an approval that was ended.
    folder = box.world.cfg(SL).root
    folder.mkdir(exist_ok=True)
    (folder/'standing-r5.json').write_text('{}')
    for path in (r5.path(OCI, DAY), r5.path(SL, DAY)):
        assert path.exists()
    for result, code in ((0, 0), (1, 6), (OSError('page'), None)):
        box.results = [result]
        if code is None:
            with pytest.raises(OSError):
                box.begin()
        else:
            assert box.begin() == code
        assert box.own == ['08:20:00'] and not box.started
    assert box.begin('08:38:00') == 0 and not box.own
    r5.path(OCI, DAY).unlink()
    assert box.begin('08:38:00') == 6 and not box.own and not box.started


def test_two_stocks_ask_at_the_same_time(sessions, capsys):
    box, world = sessions, sessions.world  # noqa: F811
    box.ready()
    child = [['-B', '-m', 'tools.swing_morning', '--symbol', SL]]
    assert box.begin() == 0 and box.started == child and box.own == ['08:20:00']
    # A question that brought no plan is not worth another start (6). An error before the question is (1).
    for given, code in ((6, 6), (1, 1), (-11, 1)):
        box.child = Child(world, given)
        assert box.begin() == code
    box.child = OSError()
    assert box.begin() == 1 and box.own == ['08:20:00']
    box.child, box.results = Child(world, 0), [1]
    assert box.begin() == 6 and len(box.own) == 1        # nobody is running any more, so systemd decides as today
    box.child, box.results = Child(world, 0, '08:25:00'), [1]
    assert box.begin() == 6 and len(box.own) == 1        # OCI was asked. Another start would change nothing.
    box.child = Child(world, 0)
    box.results = [OSError('page')]
    with pytest.raises(OSError):
        box.begin()
    assert len(box.own) == 1


def test_oci_is_tried_again_while_the_other_still_works(sessions):
    box, world = sessions, sessions.world  # noqa: F811
    box.ready()
    box.child, box.results = Child(world, 0, '08:23:30'), [OSError('page'), OSError('page')]
    assert box.begin() == 0 and box.own == ['08:20:00', '08:21:00', '08:22:00'] and not box.killed
    box.child, box.results = Child(world, 0, '08:44:00'), [OSError('page')]*99
    with pytest.raises(OSError):
        box.begin('08:35:30')
    assert box.own == ['08:35:30', '08:36:30', '08:37:30'] and not box.killed      # no start at or after 08:38


def test_a_session_that_hangs_is_stopped_and_oci_keeps_its_plan(sessions):
    box, world = sessions, sessions.world  # noqa: F811
    box.ready()
    before = r5.path(OCI, DAY).read_bytes()
    box.child = Child(world, 0, '23:00:00')
    assert box.begin() == 6 and box.killed == [(4242, '08:45:10')] and box.own == ['08:20:00']
    assert r5.path(OCI, DAY).read_bytes() == before


def test_a_late_start_only_looks(sessions):
    box = sessions
    box.ready()
    assert box.begin('08:38:00') == 0
    r5.path(SL, DAY).write_text('{')
    assert box.begin('08:38:00') == 6
    r5.path(SL, DAY).unlink()
    assert box.begin('08:38:00') == 6 and not box.own and not box.started


def test_a_stopped_child_takes_its_ai_sessions_along(monkeypatch, tmp_path):
    """Real processes: the group of the child is stopped, not only the child."""
    import os
    import time
    day = datetime.now(jobs.KST).date().isoformat()
    monkeypatch.setattr(r5_session, 'main', lambda: 0)
    monkeypatch.setattr(r5_session, 'LAST_START', '00:00')
    monkeypatch.setattr(r5_session, 'TIMEOUT', -86430+2)        # the limit is long over
    real, note = jobs.subprocess.Popen, tmp_path/'pid'
    code = f"import subprocess,sys,time; c=subprocess.Popen(['sleep','60']); open({str(note)!r},'w').write(str(c.pid)); time.sleep(60)"

    def start(cmd, **more):
        child = real([sys.executable, '-c', code], **more)
        for _ in range(200):
            if note.exists() and note.read_text():
                return child
            time.sleep(.05)
        raise AssertionError
    monkeypatch.setattr(jobs.subprocess, 'Popen', start)
    assert jobs.r5_together(day, [symbols.config(SL)]) == 6
    pid = int(note.read_text())
    for _ in range(100):
        try:
            if Path(f'/proc/{pid}/stat').read_text().split()[2] == 'Z':
                break
            os.kill(pid, 0)
        except (OSError, FileNotFoundError):
            break
        time.sleep(.05)
    else:
        raise AssertionError('still running')


# 3. The check of another stock

def test_both_pass_with_one_login(morning):
    box, world = morning, morning.world  # noqa: F811
    box.ready()
    logins = box.logins
    first, second = box.check()
    assert (first['decision'], second['decision']) == ('GO', 'GO'), (failures(first), failures(second))
    assert box.logins == logins+1 and len(box.sent) == 1
    assert [name for name, _ in box.calls if name in ('sleep', 'disk', 'clock')] == ['sleep', 'disk', 'clock']
    assert p.decision(world.now) == p.decision(world.now, world.cfg(SL).root) == 'GO'
    assert 'OCI' not in json.dumps(second, ensure_ascii=False)
    assert {t for api, t in box.calls if api in ('inquire-price', 'inquire-psbl-order')} == {OCI, SL}


def broken(box, key):
    """Break one thing of the second stock only. Returns the check that must fail."""
    world, sl = box.world, box.world.cfg(SL).root  # noqa: F811
    if key == 'approval':
        (sl/'standing-r5.json').unlink()
        return {'approval', 'system_ready', 'ai_decision'}
    if key == 'events':
        del box.reviewed[SL]
    if key == 'daily_bar':
        box.bars[SL] = h.result('warn', 'incomplete')
        return {'daily_bar', 'ai_decision'}
    if key == 'preopen_data':
        (r5.path(SL, DAY).parent/'packet-status.json').unlink()
    if key == 'ai_decision':
        r5.path(SL, DAY).unlink()
    if key == 'stock':
        box.restricted.add(SL)
    if key == 'broker_balance':
        world.held[SL], world.average[SL] = 3, 60000
        return {'broker_balance', 'reconcile'}
    if key == 'reconcile':
        world.add(ticker=SL, side='02', qty=1, limit=50000, rest=1)
    if key == 'kill_switch':
        (sl/'KILL').touch()
        return {'kill_switch', 'approval', 'system_ready', 'ai_decision'}
    return {key}


@pytest.mark.parametrize('key', ['approval', 'events', 'daily_bar', 'preopen_data', 'ai_decision', 'stock', 'broker_balance',
                                 'reconcile', 'kill_switch'])
def test_one_problem_of_the_other_stock_leaves_oci_alone(morning, key):
    box, world = morning, morning.world  # noqa: F811
    box.ready()
    if key not in ('broker_balance', 'reconcile'):      # those two change the account itself
        p.run(world.now)
        before = box.file(OCI).read_bytes()
    expected = broken(box, key)
    first, second = box.check()
    assert failures(second) == expected and second['decision'] == 'NO_GO' == p.decision(world.now, world.cfg(SL).root)
    assert first['decision'] == 'GO' == p.decision(world.now), failures(first)
    if key not in ('broker_balance', 'reconcile'):
        assert box.file(OCI).read_bytes() == before


def test_an_error_in_the_check_of_one_stock_stays_there(morning, monkeypatch, capsys):
    box, world = morning, morning.world  # noqa: F811
    box.ready(DAY, (OCI, 35), (SL, 35), (SAM, 30))
    packet(SAM, DAY)
    real = p.evaluate

    def evaluate(at, connect, root, ticker=OCI, shared=()):
        if ticker == SL:
            raise RuntimeError
        return real(at, connect, root, ticker, shared)
    monkeypatch.setattr(p, 'evaluate', evaluate)
    assert jobs.main('preflight') == 0
    assert [p.decision(world.now, world.cfg(t).root) for t in (OCI, SL, SAM)] == ['GO', 'NO_GO', 'GO']
    assert '에스엘 check failed RuntimeError' in capsys.readouterr().err


def test_a_failed_login_is_not_repeated_for_the_other_stock(morning):
    box = morning
    box.ready()
    logins, box.login_error = box.logins, TimeoutError()
    first, second = box.check()
    assert box.logins == logins+1 and first['decision'] == second['decision'] == 'NO_GO'
    assert not [c for c in box.calls if c[1] or c[0].startswith('inquire')]
    for key in ('broker_login', 'stock', 'broker_balance', 'broker_cash', 'broker_orders'):
        assert reason(second, key) == '한투에 접속하지 않아 확인하지 못했습니다.'


def test_common_rows_are_copied(morning):
    box = morning
    box.ready()
    box.pc = (False, '절전입니다.')
    first, second = box.check()
    assert failures(first) == failures(second) == {'sleep', 'disk', 'clock'}


def test_the_packet_of_the_other_stock(morning):
    box, world = morning, morning.world  # noqa: F811
    box.ready()
    packet(SL, DAY, ['flow:OSError', 'kospi:OSError', 'kosdaq:ValueError', 'fred:KeyError'])
    second = box.check()[1]
    assert second['decision'] == 'GO' and reason(second, 'preopen_data').endswith('빠진 참고 자료: 수급, 코스피, 코스닥, 미국 자료.')
    for change in (dict(clock='08:59:00'), dict(missing=['prices:OSError'])):
        packet(SL, DAY, **change)
        assert failures(box.check()[1]) == {'preopen_data'}
    live.save(r5.path(SL, DAY).parent/'packet-status.json', dict(at='2026-12-22T08:20:00+09:00', missing=[]))
    assert failures(box.check()[1]) == {'preopen_data'}
    assert p.ai_decision(DAY, world.now, 60000, 'r4', SL)[0] is False


def test_the_common_loss_limit_leaves_no_approval_of_the_day(morning):
    """The amount of the day is refused after the total limit of all stocks, so the check cannot be GO."""
    box, world = morning, morning.world  # noqa: F811
    box.ready()
    world.now = datetime.fromisoformat(DAY+'T08:52:00+09:00')
    first, second = box.check()
    assert first['decision'] == second['decision'] == 'GO'
    together.crash(world)
    world.run()
    assert 'TOTAL' in world.book(SL).state.hits
    assert world.morning('2026-12-24') == 1 and not world.arm(SL)
    packet(SL, '2026-12-24')
    assert {'approval', 'loss_limit'} <= failures(box.check()[1])


# 4. OCI does not notice

def test_oci_is_checked_as_if_it_were_alone(morning, monkeypatch):
    box, world = morning, morning.world  # noqa: F811
    box.ready()
    start = world.now
    seen = []
    for alone in (True, False):
        with monkeypatch.context() as patch:
            if alone:
                patch.setattr(symbols, 'taking_part', lambda root, clock, **_: [world.cfg()])
            world.now = start
            box.calls.clear()
            assert jobs.main('preflight') == 0
        doc = alert.read(box.file(OCI))
        seen.append((doc, box.calls[:]))
    (doc, calls), (other, more) = seen
    assert doc == other and doc['decision'] == 'GO'
    assert more[:len(calls)] == calls and len(more) > len(calls) and OCI not in {t for _, t in more[len(calls):]}


def test_the_texts_about_oci_stay(morning):
    box, world = morning, morning.world  # noqa: F811
    box.ready()
    first, second = box.check()
    assert [reason(first, key) for key in ('stock', 'reconcile')] == [
        'OCI에 거래정지나 투자경고가 없습니다.', '증권사 보유분과 미체결 주문이 실행기 기록과 같습니다.']
    assert reason(second, 'stock') == '에스엘 종목에 거래정지나 투자경고가 없습니다.'
    box.restricted |= {OCI, SL}
    first, second = box.check()
    assert reason(first, 'stock') == 'OCI가 거래정지, 관리종목 또는 투자경고 대상입니다.'
    assert reason(second, 'stock') == '에스엘 종목이 거래정지, 관리종목 또는 투자경고 대상입니다.'
    record = dict(position=None, openOrders=[])
    for ticker, name in ((OCI, 'OCI'), (SL, '에스엘')):
        assert p.reconcile((1, 10.0), 0, record, DAY, ticker)[1] == f'증권사의 {name} 보유 수량이 실행기 기록과 다릅니다.'
        assert p.reconcile((0, None), 1, record, DAY, ticker)[1] == f'증권사의 {name} 미체결 주문이 실행기 기록과 다릅니다.'
        assert p.reconcile((1, 10.0), 0, dict(record, position=dict(qty=1, avg=20)), DAY, ticker)[1] == (
            f'증권사의 {name} 평균 매수가가 실행기 기록과 다릅니다.')


# 5. The no-buy days

def test_the_own_days_of_a_stock(morning, monkeypatch):
    box, world = morning, morning.world  # noqa: F811
    common = Config().no_buy_dates
    assert symbols.config(SL).no_buy_dates == common
    before = approval.rules(symbols.config(SL, policy='r5'), 35)
    box.reviewed[SL]['noBuyDates'] = {DAY: '배당락일입니다.'}
    after = approval.rules(symbols.config(SL, policy='r5'), 35)
    assert after['noBuyDates'] == [DAY, *common] and dict(before, noBuyDates=0) == dict(after, noBuyDates=0)
    assert approval.rules(symbols.config(SAM, policy='r5'), 35)['noBuyDates'] == list(common)
    assert {policy: digest(approval.rules(Config(policy=policy)))[:16] for policy in DIGESTS} == DIGESTS
    assert symbols.config(OCI) == Config()
    # Neither the options of a command nor the daily preparation lose them.
    box.ready()
    assert world.arm(SL)['noBuyDates'] == [DAY, *common] and world.arm(OCI)['noBuyDates'] == list(common)
    seen = []
    monkeypatch.setattr(many, 'prepare', lambda cfgs, clock: seen.extend(cfgs))
    monkeypatch.setattr(live, 'confirm', lambda cfg, *_, **__: seen.append(cfg) or DAY)
    monkeypatch.setattr(live, 'announce', lambda text: None)
    live.main(['prepare', '--no-buy-dates', '2026-12-28'])
    live.main(['approve', '--policy', 'r5', '--symbol', SL])
    assert [cfg.no_buy_dates for cfg in seen] == [
        ('2026-12-28', *common), (DAY, '2026-12-28', *common), (DAY, *common)]
    # OCI is GO, the other stock is not, and a date that comes later ends its approval only.
    first, second = box.check()
    assert first['decision'] == 'GO' and failures(second) == {'events'} and reason(second, 'events') == '배당락일입니다. 신규 매수를 중지합니다.'
    box.reviewed[SL]['noBuyDates'] = {DAY: '배당락일입니다.', '2027-01-05': '배당락일입니다.'}
    assert live.part_of(world.cfg(SL), world.now, world.clock) == 0 and not live.approval(box.file(SL).parent, world.now, SL)
    assert live.part_of(world.cfg(OCI), world.now, world.clock) == 35 and live.approval(box.file(OCI).parent, world.now, OCI)


def test_a_common_no_buy_day_holds_for_another_stock(morning, monkeypatch):
    """The real calendar has no common day now, so the tests above would not notice when it no longer counted."""
    box, world = morning, morning.world  # noqa: F811
    later = '2027-01-05'
    box.ready()
    assert live.part_of(world.cfg(SL), world.now, world.clock) == 35 and live.approval(box.file(SL).parent, world.now, SL)
    monkeypatch.setattr(Config, 'no_buy_dates', (later,))
    assert symbols.config(SL).no_buy_dates == (later,)
    assert live.part_of(world.cfg(SL), world.now, world.clock) == 0 and not live.approval(box.file(SL).parent, world.now, SL)
    box.reviewed[SL]['noBuyDates'] = {DAY: '배당락일입니다.'}
    assert symbols.config(SL).no_buy_dates == (DAY, later)


def test_a_no_buy_day_of_one_stock_stops_only_its_buys(morning):
    box, world = morning, morning.world  # noqa: F811
    box.reviewed[SL]['noBuyDates'] = {DAY: '배당락일입니다.'}
    box.ready()
    box.check()
    world.at('09:01:00')
    assert world.run() is None
    assert world.buys(OCI) and not [ticker for _, ticker, _ in world.sent if ticker == SL]


@pytest.mark.parametrize('own', [None, 'text', {}, dict(OWN, through='2026-12-22'), dict(OWN, noBuyDates=[]),
                                 dict(OWN, noBuyDates={DAY: ''}), dict(OWN, **{'from': 'x'}), dict(OWN, laterNoBuyDates=None),
                                 dict(OWN, laterNoBuyDates={DAY: ' '}), dict(OWN, laterNoBuyDates={'2027-02-05': 'x'})])
def test_a_missing_or_damaged_review(morning, own):
    box = morning
    box.ready()
    if own is None:
        del box.reviewed[SL]
    else:
        box.reviewed[SL] = own
    first, second = box.check()
    assert first['decision'] == 'GO' and failures(second) == {'events'}
    assert reason(second, 'events') == '이 종목의 배당락일과 행사 일정을 아직 확인하지 않았습니다.'


def test_the_file_of_the_events_has_a_whole_review_of_every_stock_in_it():
    stocks = json.loads((REPO/'tools/swing_events.json').read_text())['stocks']
    assert SL in stocks and set(stocks) <= set(symbols.NAMES)-{OCI}
    for ticker in stocks:
        own = swing_events.reviewed(ticker)
        assert own and symbols.config(ticker).no_buy_dates == tuple(sorted({*Config().no_buy_dates, *own['noBuyDates']}))


# 5b. The days that no approval records

LATER = '나중에 정한 날입니다.'


@pytest.fixture(params=['common', 'own'])
def later(request, reviewed, monkeypatch):
    """later(day) adds a day without new buys after the approval: for every stock, or for the other stock only."""
    common, own = {}, reviewed[SL].setdefault('laterNoBuyDates', {})
    monkeypatch.setitem(swing_events.CALENDAR, 'laterNoBuyDates', common)

    def add(day):
        (common if request.param == 'common' else own)[day] = LATER+' 더 긴 설명.'
    add.stocks = {OCI, SL} if request.param == 'common' else {SL}
    return add


def test_the_later_days_of_the_file_are_empty():
    data = json.loads((REPO/'tools/swing_events.json').read_text())
    assert data['laterNoBuyDates'] == data['stocks'][SL]['laterNoBuyDates'] == {}
    for ticker in symbols.NAMES:
        own = data['stocks'].get(ticker, {}).get('noBuyDates', {})
        assert swing_events.no_buy_days(ticker) == {**own, **data['noBuyDates']} and swing_events.later_days(ticker) == {}
        assert set(swing_events.no_buy_days(ticker)) == set(symbols.config(ticker).no_buy_dates)


def test_which_reason_of_a_day_is_told(reviewed, monkeypatch):
    lists = [(reviewed[SL], 'laterNoBuyDates'), (swing_events.CALENDAR, 'laterNoBuyDates'), (reviewed[SL], 'noBuyDates'),
             (swing_events.CALENDAR, 'noBuyDates')]
    monkeypatch.setitem(swing_events.CALENDAR, 'noBuyDates', {})
    for n, (review, name) in enumerate(lists):
        monkeypatch.setitem(review, name, {DAY: str(n)})
        assert swing_events.no_buy_days(SL) == {DAY: str(n)}
    assert swing_events.later_days(SL) == swing_events.later_days(OCI) == {DAY: '1'}
    # OCI has only the common days, and so has a stock whose review is damaged.
    reviewed[OCI] = dict(OWN, noBuyDates={NEXT: 'x'}, laterNoBuyDates={NEXT: 'x'})
    reviewed[SL] = dict(OWN, noBuyDates={NEXT: 'x'}, laterNoBuyDates=[])
    assert swing_events.no_buy_days(OCI) == swing_events.no_buy_days(SL) == {DAY: '3'}


@pytest.mark.parametrize('days', [None, [], {'2027-02-05': 'x'}, {'2026-12-21': 'x'}, {'x': 'x'}, {DAY: ''}, {DAY: 1}, {DAY: 'x'}])
def test_the_loader_refuses_damaged_later_days(tmp_path, monkeypatch, days):
    data = json.loads((REPO/'tools/swing_events.json').read_text())
    monkeypatch.setattr(swing_events, '__file__', str(tmp_path/'events.py'))
    (tmp_path/'events.json').write_text(json.dumps(dict(data, laterNoBuyDates=days)))
    if days == {DAY: 'x'}:
        assert swing_events.load()['laterNoBuyDates'] == days
    else:
        with pytest.raises(ValueError):
            swing_events.load()


def test_an_approval_outlives_a_later_day_but_no_other(morning, later, monkeypatch):
    box, world = morning, morning.world  # noqa: F811
    box.ready()

    def accepted(ticker):
        """The approval itself, that of the day, and the check of a deployment."""
        cfg = world.cfg(ticker, policy='r5')
        approval.standing(cfg, world.now)
        assert live.approval(box.file(ticker).parent, world.now, ticker)
        guard.approved(cfg.root, world.now, None if ticker == OCI else ticker)
        return approval.rules(cfg, 35)
    before = [accepted(OCI), accepted(SL)]
    later(DAY)
    later('2027-01-05')
    assert [accepted(OCI), accepted(SL)] == before
    # One more day in the list that the approval records still ends it, in both checks.
    box.reviewed[SL]['noBuyDates'] = {'2027-01-05': 'x'}
    accepted(OCI)
    for days, ticker in ((None, SL), (('2027-01-05', *Config.no_buy_dates), OCI)):
        if days:
            monkeypatch.setattr(Config, 'no_buy_dates', days)
        cfg = world.cfg(ticker, policy='r5', **(dict(no_buy_dates=days) if days else {}))
        with pytest.raises(ValueError):
            approval.standing(cfg, world.now)
        with pytest.raises(guard.GuardError, match='STANDING_DATES'):
            guard.approved(cfg.root, world.now, None if ticker == OCI else ticker)


def test_the_executor_does_not_buy_on_a_later_day(world, later):  # noqa: F811
    """With an approval and a GO for both stocks. What is held keeps its stop, and the day after buys again."""
    def sides(day):
        return {(o['ticker'], o['side']) for o in world.orders if o['day'] == day.replace('-', '') and 'of' not in o}

    def close():
        for clock in ('15:20:05', '15:32:05', '15:33:00'):
            world.at(clock)
        world.run()
    world.morning(DAY, (OCI, 35), (SL, 35))
    world.at('09:01:00', world.move, SL, together.below(SL, 8))
    close()
    assert world.held[SL] and not world.held[OCI]
    later(NEXT)
    assert world.morning(NEXT) == 0
    world.at('09:03:00', world.move, SL, 45000)
    close()
    assert not world.held[SL] and sides(NEXT) == {(SL, '01')} | {(t, '02') for t in {OCI, SL}-later.stocks}
    for ticker in (OCI, SL):
        session, common = world.book(ticker).state.session, list(Config().no_buy_dates)
        assert session['noBuyDates'] == ([NEXT, *common] if ticker in later.stocks else common)
        assert world.arm(ticker)['noBuyDates'] == common
        assert ('DATE' in control(world.cfg(ticker).root/NEXT/'status.json')['buyBlocks']) is (ticker in later.stocks)
    world.prices.update(PRIOR)
    assert world.morning(THIRD) == 0
    world.at('09:03:00')
    world.run()
    assert sides(THIRD) == {(OCI, '02'), (SL, '02')}
    assert world.book(SL).state.session['noBuyDates'] == sorted({*common, *swing_events.later_days(SL)})


def test_the_approval_says_that_a_later_day_does_not_buy(world, later, capsys):  # noqa: F811
    later(DAY)
    for ticker in (OCI, SL):
        capsys.readouterr()
        world.morning(DAY, (ticker, 35))
        assert ('오늘은 신규 매수를 막은 날입니다. 보유분만 관리합니다.' in capsys.readouterr().out) is (ticker in later.stocks)


def test_the_check_before_the_open_on_a_later_day(morning, later):
    box, world = morning, morning.world  # noqa: F811
    box.ready()
    later(DAY)
    for ticker, doc in zip((OCI, SL), box.check()):
        assert doc['decision'] == ('NO_GO' if ticker in later.stocks else 'GO')
        assert failures(doc) == ({'events'} if ticker in later.stocks else set())
        if ticker in later.stocks:
            assert reason(doc, 'events') == LATER+' 더 긴 설명. 신규 매수를 중지합니다.'


def test_held_shares_are_managed_on_a_later_day(morning, later):
    """The approval of the day does not hold this day. The executor adds it by itself, so the answer is GO."""
    box, world = morning, morning.world  # noqa: F811
    box.ready()
    box.check()
    world.at('09:01:00', world.move, SL, together.below(SL, 8))
    for clock in ('15:20:05', '15:32:05', '15:33:00'):
        world.at(clock)
    world.run()
    world.average[SL] = world.book(SL).state.position['avg']
    later(NEXT)
    box.ready(NEXT)
    first, second = box.check()
    assert first['decision'] == ('NO_GO' if OCI in later.stocks else 'GO')
    assert failures(second) == set() and second['decision'] == 'GO'
    assert reason(second, 'events') == LATER+' 더 긴 설명. 보유분 관리만 허용합니다.'
    assert NEXT not in world.arm(SL)['noBuyDates']


# 6. The repeats before the open

def rounds(box, monkeypatch, verdicts, slow=None):
    """Which stock was checked when, in minutes before the open. `verdicts`: what each check of a stock says."""
    world, calls = box.world, []  # noqa: F811
    opened = datetime.fromisoformat(DAY+'T09:00:00+09:00')

    def verdict(ticker, at, reader=None):
        calls.append((ticker, round((opened-at).total_seconds()/60, 1), reader))
        given = verdicts[ticker]
        return dict(date=DAY, checks=[], decision='GO' if (given.pop(0) if given else False) else 'NO_GO')

    def run(at, connect=None):
        if connect:
            connect.reader = f'login {len(calls)}'
        return verdict(OCI, at)

    def other(ticker, at, reader, shared):
        result = verdict(ticker, at, reader)
        if slow:
            jobs.time.sleep(slow)
        return result
    monkeypatch.setattr(p, 'run', run)
    monkeypatch.setattr(p, 'run_other', other)
    assert jobs.main('preflight') == 0
    assert world.now < opened or slow
    return calls


def test_only_the_stock_without_a_go_is_checked_again(morning, monkeypatch):
    morning.ready()
    calls = rounds(morning, monkeypatch, {OCI: [1], SL: [0, 0, 1]})
    assert calls == [(OCI, 14, None), *((SL, left, 'login 0') for left in (14, 9, 5))]


def test_the_other_way_round(morning, monkeypatch):
    morning.ready()
    calls = rounds(morning, monkeypatch, {OCI: [], SL: [1]})
    assert calls == [(OCI, 14, None), (SL, 14, 'login 0'), *((OCI, left, None) for left in (9, 5, 2))]


def test_slow_checks_of_others_take_no_check_from_oci(morning, monkeypatch):
    morning.ready()
    calls = rounds(morning, monkeypatch, {OCI: [], SL: []}, slow=200)
    assert [(t, left) for t, left, _ in calls] == [
        (OCI, 14), (SL, 14), (OCI, 9), (SL, 9), (OCI, 5), (SL, 5), (OCI, 1.7), (SL, 1.7)]
    assert all(left > 0 for _, left, _ in calls)


def test_no_check_begins_at_the_open(morning, monkeypatch):
    morning.ready(DAY, (OCI, 35), (SL, 35), (SAM, 30))
    calls = rounds(morning, monkeypatch, {OCI: [], SL: [], SAM: []}, slow=15*60)
    assert [(t, left) for t, left, _ in calls] == [(OCI, 14), (SL, 14)]


# 7. The start of the executor

@pytest.mark.parametrize('case', ['other go', 'nothing', 'other holds', 'other damaged'])
def test_when_the_executor_starts(morning, monkeypatch, case):
    box, world = morning, morning.world  # noqa: F811
    box.ready()
    world.now = datetime.fromisoformat(DAY+'T08:51:00+09:00')
    if case in ('nothing', 'other holds', 'other damaged'):
        del box.reviewed[SL]
    if case == 'other go':
        r5.path(OCI, DAY).unlink()
        assert [doc['decision'] for doc in box.check()] == ['NO_GO', 'GO']
    if case == 'other holds':
        monkeypatch.setattr(live, 'exposed', lambda root, *_, **__: ['LIVE/r5'] if root == world.cfg(SL).root else [])
    if case == 'other damaged':
        (world.cfg(SL).root/DAY/'events.jsonl').write_text('damaged\n')
    started = []
    monkeypatch.setattr(live, 'main', lambda argv: started.append((world.now.strftime('%H:%M'), argv)) or 7)
    code = jobs.main('live')
    assert (code, started) == ((0, []) if case == 'nothing' else (7, [('08:51', ['run', '--live'])]))
    assert world.now.strftime('%H:%M') == ('09:00' if case == 'nothing' else '08:51')


def test_oci_without_a_go_buys_nothing_while_the_other_trades(morning):
    box, world = morning, morning.world  # noqa: F811
    box.ready()
    r5.path(OCI, DAY).unlink()
    assert [doc['decision'] for doc in box.check()] == ['NO_GO', 'GO']
    world.now = datetime.fromisoformat(DAY+'T08:51:00+09:00')
    world.at('09:01:00')
    with pytest.raises(Enough):
        jobs.main('live')
    assert {ticker for _, ticker, _ in world.sent} == {SL}


def test_held_shares_are_sold_without_a_go(morning):
    """The next morning the other stock has neither a plan nor a review, but its shares reach their stop."""
    box, world = morning, morning.world  # noqa: F811
    box.ready()
    box.check()
    world.at('09:01:00', world.move, SL, together.below(SL, 8))
    world.at('15:20:05')
    world.at('15:32:05')
    world.at('15:33:00')
    world.run()
    held = world.held[SL]
    assert held and world.book(SL).state.position['stage'] == 6
    del box.reviewed[SL]
    world.average[SL] = world.book(SL).state.position['avg']
    assert world.morning('2026-12-24') == 0
    r5.path(SL, '2026-12-24').unlink()
    r5.path(OCI, '2026-12-24').unlink()
    assert [doc['decision'] for doc in box.check()] == ['NO_GO', 'NO_GO']
    world.now = datetime.fromisoformat('2026-12-24T08:51:00+09:00')
    sent = len(world.sent)
    world.at('09:01:00', world.move, SL, 45000)
    world.at('09:03:00')
    with pytest.raises(Enough):
        jobs.main('live')
    assert not world.held[SL] and {(o['ticker'], o['side']) for o in world.orders if o['day'] == '20261224'} == {(SL, '01')}
    assert len(world.sent) == sent+1


# 8. The feed

def test_the_arguments_of_the_feed(morning, monkeypatch, tmp_path):
    box, world = morning, morning.world  # noqa: F811
    seen = []
    monkeypatch.setattr(swing_feed, 'ROOT', tmp_path/'feed-root')
    monkeypatch.setattr(swing_feed, 'main', lambda argv: seen.append(argv) or 0)
    monkeypatch.setattr(jobs.subprocess, 'check_output', lambda *_, **__: b'')
    world.now = datetime.fromisoformat(DAY+'T08:45:00+09:00')
    assert jobs.main('feed') == 0
    box.ready()
    assert jobs.main('feed') == 0
    # A problem while the other stocks are looked up leaves the prices of OCI.
    monkeypatch.setattr(symbols, 'taking_part', lambda *_, **__: 1/0)
    assert jobs.main('feed') == 0
    assert seen == [['run', '--symbols', OCI], ['run', '--symbols', OCI, SL], ['run', '--symbols', OCI]]


# 9. The approval pins the morning session

def test_the_rules_pin_the_morning_session(world):  # noqa: F811
    cfg = symbols.config(SL, policy='r5')
    before = approval.rules(cfg)
    path = approval.REPO/'tools/swing_morning.py'
    assert path.read_bytes() == (REPO/'tools/swing_morning.py').read_bytes()
    path.write_text(path.read_text()+' ')
    after = approval.rules(cfg)
    assert after['revision'] != before['revision'] and dict(after, revision=0) == dict(before, revision=0)
    assert digest(approval.rules(Config(policy='r5')))[:16] == DIGESTS['r5']


# 10. A whole morning that opens at 10:00

def test_a_whole_morning_with_a_late_open(morning, monkeypatch, tmp_path):
    box, world = morning, morning.world  # noqa: F811
    session = dict(date=LATE_OPEN, open='10:00', continuousEnd='15:20', close='15:30')
    monkeypatch.setattr(h, 'calendar_info', lambda now: ('2026-12-30', dict(session), '2027-01-05'))
    world.calendar = h.calendar_info
    monkeypatch.setattr(swing_feed, 'ROOT', tmp_path/'feed-root')
    monkeypatch.setattr(jobs.subprocess, 'check_output', lambda *_, **__: b'')
    began = []
    monkeypatch.setattr(swing_feed, 'main', lambda argv: began.append(('feed', world.now.strftime('%H:%M'), argv[2:])) or 0)
    # The approvals exist, the amounts of the day do not yet.
    box.ready(LATE_OPEN)
    for ticker in (OCI, SL):
        box.file(ticker, 'arm.json').unlink()

    def start(job, clock):
        world.now = datetime.fromisoformat(f'{LATE_OPEN}T{clock}:00+09:00')
        return jobs.main(job)
    assert start('feed', '08:45') == 0 and began == [('feed', '09:45', [OCI, SL])]
    prepared = []
    prepare = many.prepare
    monkeypatch.setattr(many, 'prepare', lambda *a: prepared.append(world.now.strftime('%H:%M')) or prepare(*a))
    logins = box.logins
    assert start('preflight', '08:46') == 0
    assert prepared == ['09:46'] and box.logins == logins+1 and world.now.strftime('%H:%M') == '09:46'
    assert [p.decision(world.now, world.cfg(t).root) for t in (OCI, SL)] == ['GO', 'GO']
    run = live.main
    monkeypatch.setattr(live, 'main', lambda argv: began.append(('live', world.now.strftime('%H:%M'), argv)) or run(argv))
    world.now = datetime.fromisoformat(LATE_OPEN+'T08:51:00+09:00')
    for clock in ('09:59:50', '10:00:01', '10:01:00'):
        world.at(clock)
    with pytest.raises(Enough):
        jobs.main('live')
    assert began[-1] == ('live', '09:51', ['run', '--live'])
    first = {ticker: min(at for _, t, at in world.sent if t == ticker).strftime('%H:%M') for ticker in (OCI, SL)}
    assert first == {OCI: '10:00', SL: '10:00'}


# 11. Before the approval

@pytest.fixture
def stored(world, monkeypatch, reviewed):  # noqa: F811
    """Everything that an approval needs is stored."""
    box = SimpleNamespace(active={SL: '에스엘'}, bars=[f'2024-{i:03}' for i in range(300)]+['2026-12-22'], minutes={'x': []}, anchor=60000)

    def given(name):
        value = getattr(box, name)
        if isinstance(value, Exception):
            raise value
        return value
    from tools.swing_policy import lab
    monkeypatch.setattr(h.watch, 'active', lambda: given('active'))
    monkeypatch.setattr(db1, 'connect', lambda: nullcontext())
    monkeypatch.setattr(lab, 'daily', lambda db, ticker, seen, bars: dict.fromkeys(given('bars')))
    monkeypatch.setattr(r5_packet, 'recent_minutes', lambda *_: given('minutes'))
    monkeypatch.setattr(p, 'anchor', lambda *_: given('anchor'))
    box.reviewed = reviewed
    return box


ITEMS = dict(
    active=({OCI: 'OCI홀딩스'}, '관심종목에 등록되어 있지 않습니다.'),
    bars=([f'2024-{i:03}' for i in range(300)], '지난 거래일의 일봉이 저장되어 있지 않습니다.'),
    few=([f'2024-{i:03}' for i in range(279)]+['2026-12-22', DAY], '저장된 일봉이 280개입니다. AI에게 줄 자료에는 280개보다 많이 필요합니다.'),
    anchor=(ValueError(), '지난 거래일의 분봉이 빠짐없이 저장되어 있지 않습니다.'),
    minutes=(ValueError(), '최근 5거래일 중 3거래일 이상의 분봉이 없어 AI에게 줄 자료를 만들 수 없습니다.'),
    review=(None, f'{DAY}의 배당락일과 행사 일정을 아직 확인하지 않았습니다.'))


@pytest.mark.parametrize('item', ITEMS)
def test_every_missing_thing_is_named_and_refuses_the_approval(world, stored, monkeypatch, item):  # noqa: F811
    monkeypatch.setattr(live, 'missing', MISSING)
    at = datetime.fromisoformat(DAY+'T08:10:00+09:00')
    assert MISSING(SL, at) == []
    value, text = ITEMS[item]
    if item == 'review':
        del stored.reviewed[SL]
    else:
        setattr(stored, dict(few='bars').get(item, item), value)
    assert MISSING(SL, at) == [text]
    world.now = at
    asked = []
    monkeypatch.setattr(live, 'approve', lambda *_, **__: asked.append(1))
    with pytest.raises(SystemExit) as error:
        world.approve(SL, 35)
    assert str(error.value) == '에스엘에 아직 없는 것이 있어 승인할 수 없습니다.\n- '+text and not asked
    assert not world.cfg(SL).root.exists()
    world.approve(OCI, 35)      # OCI is not asked for any of it
    assert asked == [1]


def test_the_review_must_cover_the_first_day(world, stored, monkeypatch):  # noqa: F811
    monkeypatch.setattr(live, 'missing', MISSING)
    stored.reviewed[SL]['through'] = DAY
    world.now = datetime.fromisoformat(DAY+'T16:00:00+09:00')       # given ahead, for the next trading day
    with pytest.raises(SystemExit, match='2026-12-24의 배당락일'):
        world.approve(SL, 35)
    assert MISSING(SL, world.now) == [] and MISSING(SL, world.now, '2027-02-05')


def test_the_stored_data_are_read_without_a_network(state, place, monkeypatch, reviewed):  # noqa: F811
    monkeypatch.setattr(r5_packet, 'get', lambda *_: pytest.fail('network'))
    monkeypatch.setattr(h.watch, 'REGISTRY', state/'prism-watchlist/symbols.json')
    store = w.Store(w.HOME/'market')
    store.clock = lambda: '2026-12-19T00:00:00.000000+00:00'
    for day in ('2026-12-16', '2026-12-17', ENTRY):
        w.append(store, SL, '1m', [(day, [t, 5000, 5010, 4990, 5007, 10]) for t in w.labels(store.cal.session(day), store.clock())], store.clock())
        w.append(store, SL, '1d', [(day, dict(bar(5007), stck_bsop_date=day.replace('-', '')))], store.clock())
    if place != 'old places':
        for other in ('archive', 'local-feed/reference'):       # both exist on a PC with DB1
            (state/'prism-agent-db1'/other).parent.mkdir(mode=0o700, exist_ok=True)
            w.initialize(state/'prism-agent-db1'/other, store.config, 'archive')
        monkeypatch.setattr(db1, 'connect', partial(db1.connect, state))
    found = MISSING(SL, MORNING, '2026-12-24')
    if place == 'old places':       # the long daily history is only in DB1
        assert found.pop(0) == '지난 거래일의 일봉이 저장되어 있지 않습니다.'
    count = 0 if place == 'old places' else 3
    assert found == [f'저장된 일봉이 {count}개입니다. AI에게 줄 자료에는 280개보다 많이 필요합니다.']


@pytest.mark.parametrize('clock,plan,said', [('08:19', False, False), ('08:20', False, True), ('10:00', False, True), ('10:00', True, False),
                                             ('16:00', False, False)])
def test_an_approval_after_the_question_says_when_it_starts(world, capsys, clock, plan, said):  # noqa: F811
    world.morning(DAY)
    if not plan:
        r5.path(SL, DAY).unlink()
    world.now = datetime.fromisoformat(f'{DAY}T{clock}:00+09:00')
    world.approve(SL, 35)
    assert ('오늘 아침 AI 판단이 없어 다음 거래일부터 삽니다.' in capsys.readouterr().out.splitlines()) is said
