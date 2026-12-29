"""Synthetic recovery wording and reminder tests. No channel, systemctl or private state."""
from datetime import datetime, timedelta
import json
from types import SimpleNamespace

import pytest

from tools import swing_alert as a

AT = datetime.fromisoformat('2026-12-23T19:20:00+09:00')
JOB = {'job.swing-evening': '야간 연구 작업이 실패했습니다.'}
FEED = {'job.oci-feed': '실시간 시세 작업이 실패했습니다.'}
EVENTS = {'events': '신규 매수 제한 일정을 갱신하십시오. 검토 기한 2026-12-31'}
OLD_TEXT = '서비스·예약: 중지된 항목이 있습니다.'


def minutes(n):
    return AT+timedelta(minutes=n)


def unit(active, result='success', sub='dead', load='loaded', exited='123'):
    return dict(LoadState=load, ActiveState=active, SubState=sub, Result=result,
                ExecMainExitTimestampMonotonic=exited)


@pytest.fixture(autouse=True)
def world(tmp_path, monkeypatch):
    """Answer systemctl at the subprocess boundary, so the query itself is covered."""
    box = SimpleNamespace(unit={}, units={}, error=None, calls=[], sent=[], ok=True, session={'close': '15:30'})

    def run(cmd, **kwargs):
        assert cmd[:3] == ['systemctl', '--user', 'show'] and kwargs['timeout'] <= 5
        box.calls.append(cmd[3])
        if box.error:
            raise box.error
        return SimpleNamespace(returncode=0, stdout=''.join(f'{k}={v}\n' for k, v in box.units.get(cmd[3], box.unit).items()))

    def calendar(_):
        if isinstance(box.session, Exception):
            raise box.session
        return '2026-12-22', box.session, None

    monkeypatch.setattr(a, 'HOME', tmp_path/'alerts')
    monkeypatch.setattr(a, 'LIVE', tmp_path/'live')
    monkeypatch.setattr(a, 'CONFIG', tmp_path/'absent')
    monkeypatch.setattr(a.h, 'HOME', tmp_path/'health')
    monkeypatch.setattr(a.h.watch, 'HOME', tmp_path/'watch')
    monkeypatch.setattr(a, 'channel', lambda: None)
    monkeypatch.setattr(a.h, 'calendar_info', calendar)
    monkeypatch.setattr(a.h.subprocess, 'run', run)
    monkeypatch.setattr(a.ops_alert, 'send_ops_alert_sync', lambda *_: pytest.fail('network'))
    return box


def update(world, faults, at):
    def send(text):
        world.sent.append(text)
        return world.ok
    return a.update(faults, at, send)


HELD = [unit(s) for s in ('activating', 'active', 'deactivating', 'reloading')] + [
    unit('failed', 'exit-code', 'failed'), unit('inactive', 'exit-code'), unit('inactive', load='not-found'),
    unit('inactive', exited='0'), {}, {'ActiveState': 'inactive'}]


@pytest.mark.parametrize('state', HELD)
def test_unfinished_or_unknown_job_is_held_then_recovers(world, state):
    assert update(world, JOB, AT)
    assert not world.calls  # Asked only when a job has something to recover.
    world.unit = state
    assert update(world, {}, minutes(1))
    assert update(world, {}, minutes(7*60))  # REPEAT and midnight do not touch a held key.
    assert len(world.sent) == 1 and list(a.load()['active']) == list(JOB)
    world.unit = unit('inactive')
    assert update(world, {}, minutes(7*60+1))
    assert world.sent[-1].endswith('\n[복구] 야간 연구 작업이 정상으로 끝났습니다.')
    assert world.calls[-1] == 'prism-swing-evening.service' and not a.load()['active']


@pytest.mark.parametrize('error', [OSError('private'), a.h.subprocess.TimeoutExpired('systemctl', 2)])
def test_unreadable_state_holds(world, error):
    update(world, JOB, AT)
    world.error = error
    assert update(world, {}, minutes(1))
    assert len(world.sent) == 1 and 'job.swing-evening' in a.load()['active']


def test_job_that_fails_again_sends_nothing_new_and_keeps_its_key(world):
    update(world, JOB, AT)
    world.unit = unit('activating')
    update(world, {}, minutes(1))
    assert update(world, JOB, minutes(2))
    assert len(world.sent) == 1 and 'job.swing-evening' in a.load()['active']


def test_long_running_feed_recovers_when_active(world):
    update(world, FEED, AT)
    world.unit = unit('activating', sub='auto-restart')
    update(world, {}, minutes(1))
    assert len(world.sent) == 1
    world.unit = unit('active', sub='running', exited='0')
    update(world, {}, minutes(2))
    assert world.sent[-1].endswith('\n[복구] 실시간 시세 작업이 다시 실행 중입니다.')


@pytest.mark.parametrize('key', ['live.feed', 'live.stale', 'live.executor', 'live.reconcile_pending'])
@pytest.mark.parametrize('time, session, ended', [
    ('15:29', {'close': '15:30'}, False), ('15:30', {'close': '15:30'}, True),
    ('15:29', None, True), ('15:29', ValueError('calendar'), True)])
def test_market_hour_faults_end_at_the_close(world, key, time, session, ended):
    at = datetime.fromisoformat(f'2026-12-23T{time}:00+09:00')
    update(world, {key: '원래 문구입니다.'}, at-timedelta(minutes=5))
    world.session = session
    a.save(a.LIVE/at.date().isoformat()/'status.json', dict(at=at.isoformat()))       # the executor works again
    assert update(world, {}, at)
    line = '[종료] 장이 끝나 더 확인하지 않습니다: ' if ended else '[복구] 해결됨: '
    assert world.sent[-1].endswith('\n'+line+'원래 문구입니다.') and not a.load()['active']


def test_other_live_faults_keep_a_recovery_after_the_close(world):
    update(world, {'live.halt': '정지했습니다.'}, AT)
    update(world, {}, minutes(1))
    assert world.sent[-1].endswith('\n[복구] 해결됨: 정지했습니다.')


@pytest.mark.parametrize('key, source', [
    ('health.auth', 'health'), ('live.order', 'live'), ('live.halt', 'health.calendar')])
def test_unreadable_source_does_not_clear_its_faults(world, key, source):
    update(world, {key: '원래 문구입니다.'}, AT)
    update(world, {source: '읽지 못했습니다.'}, minutes(1))
    assert '[복구]' not in world.sent[-1] and key in a.load()['active']


@pytest.mark.parametrize('state, reason, over', [
    ('wait', 'waiting', False), ('wait', 'closed', False), ('unknown', 'auth', False), ('unknown', 'missing', False),
    ('wait', 'closeWait', True), ('wait', 'settling', True), ('warn', 'hold', True), ('ok', 'checked', True)])
def test_a_check_that_is_still_to_come_does_not_clear_its_fault(world, state, reason, over):
    """The next morning the row waits for its check. Nobody has looked at the login again."""
    def found(at, *row):
        a.save(a.h.HOME/'latest.json', dict(at=at.isoformat(), rows=dict(auth=a.h.result(*row))))
        return a.health(at)
    assert update(world, found(AT, 'error', 'offline'), AT)
    morning = AT+timedelta(hours=13)
    assert update(world, found(morning, state, reason), morning)
    assert len(world.sent) == 1+over and ('health.auth' in a.load()['active']) != over
    checked = morning+timedelta(minutes=10)
    assert update(world, found(checked), checked)
    assert len(world.sent) == 2 and world.sent[1].endswith('[복구] 해결됨: 한투 인증: 연결하지 못했습니다.')
    assert not a.load()['active']


def test_calendar_reminder_is_a_daily_notice(world):
    assert update(world, EVENTS, AT)
    assert world.sent[0].endswith('\n[안내] '+EVENTS['events'])
    for i in range(1, 9):  # The monitor passes the key. The other timer does not.
        assert update(world, EVENTS if i % 2 else {}, minutes(i))
    assert len(world.sent) == 1 and not a.load()['active']
    assert update(world, EVENTS, AT+timedelta(days=1))
    assert len(world.sent) == 2 and '[장애]' not in ''.join(world.sent)


def test_the_close_report_asks_for_a_look_and_is_no_fault(world):
    day = a.LIVE/AT.date().isoformat()
    day.mkdir(parents=True)
    difference = dict(attention=True, summary='모의는 1차 매수, 실제는 미체결(주문이 늦음)')
    (day/'daily.json').write_text(json.dumps(dict(date=day.name, state='REVIEW', paperDiff=difference)))
    for i in range(3):
        assert update(world, a.daily_review(AT), minutes(60*i))
    assert update(world, {}, minutes(200)) and len(world.sent) == 1
    assert world.sent[0].splitlines()[1:] == ['[확인] OCI 마감 보고에 확인할 항목이 있습니다. 잔고와 주문 기록을 확인하십시오.',
                                              '[확인] OCI 모의와 실제가 다릅니다. '+difference['summary']+'.']


def test_failed_reminder_is_retried_within_the_hourly_limit(world):
    world.ok = False
    for i in range(a.HOURLY_LIMIT+2):
        assert update(world, EVENTS, minutes(i)) is (i >= a.HOURLY_LIMIT)
    assert len(world.sent) == a.HOURLY_LIMIT and all('[안내]' in m for m in world.sent)
    assert a.load()['suppressed'][-1]['keys'] == ['events']
    world.ok = True
    assert update(world, EVENTS, minutes(61)) and update(world, EVENTS, minutes(62))
    assert len(world.sent) == a.HOURLY_LIMIT+1


def test_reminder_does_not_hide_or_delay_a_fault(world):
    faults = {**EVENTS, 'health': '고장입니다.'}
    assert update(world, faults, AT)
    assert '[장애] 고장입니다.' in world.sent[0] and '[안내]' in world.sent[1]
    assert 'events' in faults


def test_old_active_reminder_is_dropped_silently(world):
    with a.record() as state:
        state['active']['events'] = dict(text=EVENTS['events'], day=AT.date().isoformat(), at=AT.isoformat())
    assert update(world, {}, minutes(1))
    assert not world.sent and not a.load()['active']


def snapshot(**values):
    a.save(a.h.HOME/'latest.json', dict(at=AT.isoformat(), rows=dict(
        services=a.h.result('error', 'service', count=1, total=2, **values))))
    return a.health(AT)


def test_little_room_is_told_once_a_day_and_too_little_is_a_fault(world):
    def found(at, state, free):
        a.save(a.h.HOME/'latest.json', dict(at=at.isoformat(), rows=dict(
            disk=a.h.result(state, *['space']*(state != 'ok'), free=free))))
        return a.health(at)
    assert found(AT, 'ok', 23) == {}
    for i, free in enumerate((14, 13, 9)):
        assert update(world, found(minutes(60*i), 'warn', free), minutes(60*i))
    assert len(world.sent) == 1 and '[안내] PC 디스크에 남은 공간이 15GB보다 적습니다.' in world.sent[0]
    low = found(minutes(200), 'error', 4)
    assert list(low) == ['health.disk'] and update(world, low, minutes(200))
    assert '[장애] 디스크 여유: 남은 공간이 5GB보다 적습니다.' in world.sent[1]
    assert update(world, found(minutes(260), 'warn', 6), minutes(260))
    assert '[복구]' in world.sent[2] and '[안내]' not in world.sent[2]
    # The next day tells it again while it lasts. More room is no news.
    later = AT+timedelta(days=1)
    assert update(world, found(later, 'warn', 6), later) and '[안내]' in world.sent[3]
    assert update(world, found(later, 'ok', 90), later) and len(world.sent) == 4


def services(monkeypatch, bad, drop=0):
    def run(cmd, **_):
        lines = [bad.get(u, 'inactive' if u.endswith('.service') else 'active') for u in cmd[3:]]
        return SimpleNamespace(stdout='\n'.join(lines[:len(lines)-drop]))
    monkeypatch.setattr(a.h.subprocess, 'run', run)
    return a.h.services()['values']


def test_stopped_unit_is_named(monkeypatch):
    values = services(monkeypatch, {'prism-tailscale-web': 'failed'})
    assert values['stopped'] == ['tailscale-web'] and values['failedJobs'] == []
    assert values['count'] == values['total']-1
    assert snapshot(failedJobs=[], stopped=values['stopped']) == {
        'health.services': '서비스·예약: 중지된 항목이 있습니다(tailscale-web).'}
    # The closed public tunnel is no longer expected to run.
    assert 'stopped' not in services(monkeypatch, {'prism-quick-access': 'inactive'})
    # Short systemctl output cannot be matched to units, so it names nothing.
    assert 'stopped' not in services(monkeypatch, {}, drop=1)


def test_every_expected_name_survives_the_last_filter(monkeypatch):
    path = a.h.watch.HOME/a.h.OCI/'forward/selection.json'
    path.parent.mkdir(parents=True)
    path.write_text('{}')
    units = []
    monkeypatch.setattr(a.h.subprocess, 'run', lambda cmd, **_: units.extend(cmd[3:]) or SimpleNamespace(stdout=''))
    a.h.services()
    names = [u.removeprefix('prism-') for u in units if not u.endswith('.service')]
    labels = [a.unit_label(n) for n in names]
    assert len(set(labels)) == len(names)
    assert 'paper-morning@에스엘.timer' in labels and 'paper-morning@삼성전자.timer' in labels
    text = snapshot(failedJobs=[], stopped=names)['health.services']
    assert a.clean(text) == text and '확인 필요' not in text


def test_unsafe_name_never_reaches_a_message():
    text = snapshot(failedJobs=[], stopped=['quick-access', '비밀 문구', 'a\nb', 7])['health.services']
    assert text == '서비스·예약: 중지된 항목이 있습니다(quick-access, 이름 확인 필요, 이름 확인 필요, 이름 확인 필요).'


def test_old_snapshot_keeps_the_old_text_until_the_new_version_writes():
    assert snapshot(failedJobs=['db1-close']) == {
        'health.services': OLD_TEXT, 'job.db1-close': 'DB1 마감 작업이 실패했습니다.'}
    assert snapshot(failedJobs=['db1-close'], stopped=['quick-access'])['health.services'] != OLD_TEXT


def test_only_failed_jobs_have_no_second_line(monkeypatch):
    values = services(monkeypatch, {'prism-db1-close.service': 'failed'})
    assert values['stopped'] == [] and values['failedJobs'] == ['db1-close']
    assert snapshot(failedJobs=['db1-close'], stopped=[]) == {'job.db1-close': 'DB1 마감 작업이 실패했습니다.'}
    # A job without its own line must not disappear.
    assert snapshot(failedJobs=['other'], stopped=[]) == {'health.services': OLD_TEXT}


DB1 = {'job.db1-close': 'DB1 마감 작업이 실패했습니다.'}


def db1(world, started, retry):
    world.units = {'prism-db1-close.service': {**unit('failed', 'exit-code', 'failed'), 'ExecMainStartTimestamp': started},
                   'prism-db1-close.timer': {'NextElapseUSecRealtime': retry}}


def kst(text):
    return datetime.fromisoformat(text+':00+09:00')


@pytest.mark.parametrize('now, started, retry', [
    ('2026-12-23T16:20', 'Wed 2026-12-23 16:12:00 KST', 'Wed 2026-12-23 17:12:00 KST'),
    ('2026-12-23T17:20', 'Wed 2026-12-23 17:12:00 KST', 'Thu 2026-12-24 07:18:00 KST'),
    ('2026-12-27T12:00', 'Fri 2026-12-25 17:12:00 KST', 'Mon 2026-12-28 07:18:00 KST')])
def test_db1_close_waits_silently_then_a_failed_morning_run_is_new(world, now, started, retry):
    db1(world, started, retry)
    with a.record() as state:  # Announced by the old version.
        state['active']['job.db1-close'] = dict(text=DB1['job.db1-close'], day=now[:10], at=kst(now).isoformat())
    assert update(world, DB1, kst(now)) and update(world, DB1, kst(now)+timedelta(minutes=1))
    assert not world.sent and not a.load()['active']
    world.units['prism-db1-close.service'] = unit('inactive')
    assert update(world, {}, kst(now)+timedelta(minutes=2))
    assert not world.sent
    db1(world, 'Mon 2026-12-28 07:18:00 KST', 'Mon 2026-12-28 16:12:00 KST')
    assert update(world, DB1, kst('2026-12-28T08:45'))
    assert len(world.sent) == 1 and world.sent[0].endswith('\n[장애] '+DB1['job.db1-close'])


GOOD = ('Wed 2026-12-23 17:12:00 KST', 'Thu 2026-12-24 07:18:00 KST')


@pytest.mark.parametrize('started, retry', [
    ('Wed 2026-12-23 07:18:00 KST', GOOD[1]), ('Wed 2026-12-23 15:59:00 KST', GOOD[1]),
    (GOOD[0], 'Thu 2026-12-24 16:12:00 KST'), (GOOD[0], 'Wed 2026-12-23 17:12:00 KST'),
    ('Fri 2026-12-18 17:12:00 KST', GOOD[1]), ('Wed 2026-12-23 21:00:00 KST', GOOD[1]),
    ('', GOOD[1]), (GOOD[0], ''), ('n/a', GOOD[1]), (GOOD[0], 'Thu 2026-12-24 07:18:00 UTC')])
def test_db1_close_without_a_confirmed_retry_is_a_fault(world, started, retry):
    db1(world, *GOOD)
    assert update(world, DB1, AT) and not world.sent
    db1(world, started, retry)
    assert update(world, DB1, minutes(1)) and len(world.sent) == 1


def test_db1_close_unreadable_systemd_is_a_fault(world):
    db1(world, *GOOD)
    assert update(world, DB1, AT) and not world.sent
    world.error = OSError('private')
    assert update(world, DB1, minutes(1)) and len(world.sent) == 1


def test_waiting_db1_close_hides_neither_a_line_nor_another_fault(world):
    db1(world, *GOOD)
    assert update(world, snapshot(failedJobs=['db1-close'], stopped=[]), AT) and not world.sent
    found = snapshot(failedJobs=['db1-close', 'oci-flows'], stopped=['quick-access'])
    assert update(world, found, AT)
    assert '수급 저장' in world.sent[0] and '(quick-access)' in world.sent[0] and 'DB1' not in world.sent[0]


@pytest.mark.parametrize('key', ['daily.review', 'daily.read'])
def test_daily_report_alert_is_sent_once_a_day(world, key):
    at, found = kst('2026-12-23T15:45'), {key: '보고 문구입니다.'}
    world.ok = False
    assert not update(world, found, at)
    world.ok = True
    assert update(world, found, at+timedelta(minutes=1))
    for faults, hours in ((found, 7), ({}, 7.5), (found, 8), ({}, 9)):
        assert update(world, faults, at+timedelta(hours=hours))
    assert len(world.sent) == 2 and ('[장애]' in world.sent[-1]) is (key == 'daily.read')   # a review is no fault
    assert update(world, found, at+timedelta(days=1))
    assert len(world.sent) == 3 and '[복구]' not in ''.join(world.sent)
