"""Synthetic alert and external-watch patch tests. No broker or channel access."""
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
import subprocess

import pytest

from tools import swing_alert as alert

AT = datetime.fromisoformat('2026-12-23T09:20:00+09:00')
ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setattr(alert, 'HOME', tmp_path/'alerts')
    monkeypatch.setattr(alert, 'LIVE', tmp_path/'live')
    monkeypatch.setattr(alert, 'CONFIG', tmp_path/'absent')
    monkeypatch.setattr(alert, 'channel', lambda: None)
    monkeypatch.setattr(alert, 'feed', lambda _: {})
    monkeypatch.setattr(alert.ops_alert, 'send_ops_alert_sync', lambda *_: pytest.fail('network'))


def status(comparison, at=AT):
    alert.save(alert.LIVE/at.date().isoformat()/'status.json', dict(
        date=at.date().isoformat(), ticker=alert.h.OCI, mode='LIVE', at=at.isoformat(),
        halt=None, limits=dict(hit=None), openOrders=[], lastReconcile=comparison))


def test_unknown_requires_two_minutes_of_continuous_executor_evidence():
    comparison = dict(ok=None, since=(AT-timedelta(seconds=119)).isoformat(), at=AT.isoformat())
    status(comparison)
    assert 'live.reconcile_pending' not in alert.executor(AT, True)
    comparison['since'] = (AT-timedelta(seconds=120)).isoformat()
    status(comparison)
    assert 'live.reconcile_pending' in alert.executor(AT, True)
    assert 'live.reconcile_pending' not in alert.executor(AT, False)
    # A recovery resets the executor's clock even if the watcher missed the recovery.
    comparison['since'] = (AT-timedelta(seconds=5)).isoformat()
    status(comparison)
    assert 'live.reconcile_pending' not in alert.executor(AT, True)


@pytest.mark.parametrize('comparison', [
    None, {}, dict(ok=None, at=AT.isoformat()),
    dict(ok=None, since='bad', at=AT.isoformat()),
    dict(ok=None, since='2026-12-23T09:00:00', at=AT.isoformat()),
    dict(ok=None, since=(AT-timedelta(minutes=9)).isoformat(), at=(AT-timedelta(minutes=6)).isoformat()),
    dict(ok=None, since=(AT-timedelta(minutes=3)).isoformat(), at=(AT+timedelta(minutes=1)).isoformat()),
    dict(ok=None, since=AT.isoformat(), at=(AT-timedelta(minutes=3)).isoformat()),
    dict(ok=True, since=(AT-timedelta(minutes=3)).isoformat(), at=AT.isoformat()),
])
def test_missing_stale_or_invalid_evidence_never_claims_continuity(comparison):
    assert not alert.reconcile_unconfirmed(comparison, AT)


def test_actual_mismatch_is_immediate_without_a_clock():
    status(dict(ok=False))
    assert 'live.reconcile' in alert.executor(AT, True)
    assert alert.critical('live.reconcile')


def test_critical_incidents_bypass_routine_limit_and_recover():
    sent = []
    send = lambda msg: not sent.append(msg)
    for i in range(alert.HOURLY_LIMIT):
        assert alert.update({'health': '상태 '+str(i)}, AT+timedelta(seconds=i), send)
    assert alert.update({'health': '추가 점검'}, AT+timedelta(seconds=10), send)
    critical = {'live.halt': '정지', 'live.limit': '손실 한도', 'live.order': '주문 미확인'}
    assert alert.update(critical, AT+timedelta(seconds=11), send)
    state = alert.load()
    # The urgent message goes first. The recovery of the announced routine fault follows it.
    assert [d['kind'] for d in state['deliveries'][-2:]] == ['critical', 'fault']
    assert '추가 점검' not in ''.join(sent) and '[복구]' in sent[-1]
    assert state['suppressed'][-1]['reason'] == 'hourly_limit'
    assert state['suppressed'][-1]['keys'] == ['health']
    assert alert.routine_count(state, AT+timedelta(seconds=12)) == alert.HOURLY_LIMIT+1
    assert alert.update({}, AT+timedelta(seconds=12), send)
    assert '[복구]' in sent[-1]
    assert alert.load()['deliveries'][-1]['kind'] == 'critical'


def test_critical_failed_delivery_retries_without_marking_resolved():
    assert not alert.update({'live.order': '주문 미확인'}, AT, lambda _: False)
    assert 'live.order' not in alert.load()['active']
    assert alert.update({'live.order': '주문 미확인'}, AT+timedelta(seconds=1), lambda _: True)
    assert 'live.order' in alert.load()['active']


def test_critical_failures_are_capped_per_incident_and_phase():
    attempts = []
    def fail(msg):
        attempts.append(msg)
        return False

    for i in range(alert.CRITICAL_ATTEMPTS):
        assert not alert.update({'live.order': '주문 미확인'}, AT+timedelta(minutes=i), fail)
    assert len(attempts) == alert.CRITICAL_ATTEMPTS
    assert alert.update({'live.order': '주문 미확인'}, AT+timedelta(minutes=3), fail)
    assert len(attempts) == alert.CRITICAL_ATTEMPTS
    assert alert.load()['suppressed'][-1]['reason'] == 'critical_retry_limit'
    # A new incident is delivered immediately while the first remains limited.
    sent = []
    assert alert.update({'live.order': '주문 미확인', 'live.halt': '정지'},
                        AT+timedelta(minutes=3), lambda msg: not sent.append(msg))
    assert '정지' in sent[0] and '주문 미확인' not in sent[0]
    assert set(alert.load()['active']) == {'live.halt'}
    # A rolling window permits a retry once the oldest failure expires.
    assert alert.update({'live.order': '주문 미확인', 'live.halt': '정지'},
                        AT+timedelta(minutes=5), lambda msg: not sent.append(msg))
    assert 'live.order' in alert.load()['active']


def test_recovered_failed_incident_can_alert_immediately_again():
    for i in range(alert.CRITICAL_ATTEMPTS):
        assert not alert.update({'live.order': '주문 미확인'}, AT+timedelta(minutes=i), lambda _: False)
    assert alert.update({}, AT+timedelta(minutes=3), lambda _: pytest.fail('no recovery was sent'))
    sent = []
    assert alert.update({'live.order': '주문 미확인'}, AT+timedelta(minutes=4), lambda m: not sent.append(m))
    assert len(sent) == 1


def test_legacy_unconfirmed_alert_is_not_reported_as_recovered():
    with alert.record() as state:
        state['active']['live.reconcile'] = dict(
            text='실전 실행기의 잔고 대조 결과를 확인하지 못했습니다.',
            day=AT.date().isoformat(), at=AT.isoformat())
    sent = []
    assert alert.update({}, AT, lambda msg: not sent.append(msg))
    assert not sent and 'live.reconcile' not in alert.load()['active']
    assert alert.update({'live.reconcile': '실제 불일치'}, AT, lambda msg: not sent.append(msg))
    assert len(sent) == 1


def test_watch_patch_routes_critical_without_ai_or_routine_budget(tmp_path):
    # This fixture contains only the non-secret run boundary of the external watcher.
    fixture = ROOT/'tests/fixtures/swing_ai_watch_run_1223.py.txt'
    patch = ROOT/'docs/patches/swing-ai-watch-alert-1223.patch'
    target = tmp_path/'watch.py'
    target.write_text(fixture.read_text())
    subprocess.run(['patch', '--dry-run', '--forward', '--fuzz=0', '-p1', '-i', str(patch)],
                   cwd=tmp_path, check=True, capture_output=True)
    for args in (['git', 'apply', '--check', str(patch)], ['git', 'apply', str(patch)]):
        subprocess.run(args, cwd=tmp_path, check=True, capture_output=True)
    found = {
        'health': ('일반 점검', []),
        'live.halt': ('정지', []),
        'live.order': ('주문 미확인', []),
    }
    asks, sent = [], []
    namespace = dict(
        datetime=datetime, timedelta=timedelta, SETTLE=timedelta(seconds=90), HOURLY=5, DAILY=30,
        explain=lambda *args: asks.append(args) or '설명',
        current=lambda *_: dict(found), snapshot=lambda *_: {}, write_log=lambda *_: None,
        tidy=lambda _, body: body,
    )
    exec(compile(target.read_text(), str(target), 'exec'), namespace)
    fake = SimpleNamespace(critical=alert.critical, suppress=alert.suppress, clean=lambda s: s,
                           critical_ready=alert.critical_ready, critical_result=alert.critical_result,
                           reset_critical_attempts=alert.reset_critical_attempts,
                           legacy_reconcile=alert.legacy_reconcile, channel=lambda: None,
                           h=SimpleNamespace(calendar_info=lambda _: (None, None)))
    state = dict(calls=[AT.isoformat()]*5)
    send = lambda msg: not sent.append(msg)
    namespace['run'](fake, AT, state, sender=send)
    assert len(sent) == 1 and '정지' in sent[0] and '주문 미확인' in sent[0]
    assert not asks and len(state['calls']) == 5
    del found['live.halt']
    del found['live.order']
    namespace['run'](fake, AT+timedelta(seconds=91), state, sender=send)
    assert len(sent) == 2 and '[복구]' in sent[1] and not asks
    assert state['suppressed'][-1]['keys'] == ['health']
    namespace['run'](fake, AT+timedelta(hours=1), state, sender=send)
    assert len(sent) == 3 and len(asks) == 1

    found.clear()
    found['live.order'] = ('주문 미확인', [])
    retry_state, attempts = {}, []
    def fail(msg):
        attempts.append(msg)
        return False
    for i in range(alert.CRITICAL_ATTEMPTS):
        namespace['run'](fake, AT+timedelta(minutes=i), retry_state, sender=fail)
    namespace['run'](fake, AT+timedelta(minutes=3), retry_state, sender=fail)
    assert len(attempts) == alert.CRITICAL_ATTEMPTS
    assert retry_state['suppressed'][-1]['reason'] == 'critical_retry_limit'
    found['live.limit'] = ('손실 한도', [])
    namespace['run'](fake, AT+timedelta(minutes=3), retry_state, sender=send)
    assert 'live.limit' in retry_state['active'] and 'live.order' not in retry_state['active']
    assert '손실 한도' in sent[-1] and '주문 미확인' not in sent[-1]


@pytest.mark.parametrize('key', ['live', 'live.stale', 'live.error'])
def test_new_live_critical_bypasses_routine_limit_and_caps_its_own_retries(key):
    sent = []
    for i in range(alert.HOURLY_LIMIT):
        assert alert.update({'health': str(i)}, AT+timedelta(seconds=i), lambda m: not sent.append(m))
    assert len(sent) == alert.HOURLY_LIMIT
    assert alert.critical(key)
    attempts = []
    def fail(message):
        attempts.append(message)
        return False
    for i in range(alert.CRITICAL_ATTEMPTS):
        assert not alert.update({key: '실전 상태 확인 필요'}, AT+timedelta(minutes=i), fail)
    assert alert.update({key: '실전 상태 확인 필요'}, AT+timedelta(minutes=3), fail)
    assert len(attempts) == alert.CRITICAL_ATTEMPTS
    assert any(s['reason'] == 'critical_retry_limit' and key in s['keys']
               for s in alert.load()['suppressed'])
    assert not alert.critical('live.feed')
    assert not alert.critical('live.reconcile_pending')


def test_check_cli_reports_rate_limited_alerts_without_claiming_delivery(monkeypatch, capsys):
    class Frozen(datetime):
        @classmethod
        def now(cls, tz):
            return AT
    monkeypatch.setattr(alert, 'datetime', Frozen)
    monkeypatch.setattr(alert.os, 'umask', lambda _: 0)
    monkeypatch.setattr(alert, 'faults', lambda _: {'health': '새 점검'})
    monkeypatch.setattr(alert, 'tested', lambda *_: None)
    monkeypatch.setattr(alert.ops_alert, 'send_ops_alert_sync', lambda _: True)
    monkeypatch.setattr('sys.argv', ['swing-alert', 'check'])
    for i in range(alert.HOURLY_LIMIT):
        assert alert.update({'health': str(i)}, AT-timedelta(minutes=10-i), lambda _: True)
    assert alert.main() == 0
    output = capsys.readouterr().out
    assert '한도 때문에 보내지 않은 알림이 있습니다' in output
    assert '알림 전송을 확인했습니다' not in output
