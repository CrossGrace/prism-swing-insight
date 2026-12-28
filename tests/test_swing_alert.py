"""No real credentials, settings or network calls."""
from datetime import datetime, timedelta

import pytest

from tools import swing_alert as a

AT = datetime.fromisoformat('2026-12-23T09:20:00+09:00')
DAY = AT.date().isoformat()


@pytest.fixture(autouse=True)
def private(tmp_path, monkeypatch):
    for module, key, name in ((a,'HOME','alerts'), (a,'LIVE','live'), (a,'CONFIG','no.conf'),
                              (a,'FEED','feed.json'), (a.h,'HOME','health')):
        monkeypatch.setattr(module, key, tmp_path/name)
    monkeypatch.setattr(a.ops_alert, 'send_ops_alert_sync', lambda *args: pytest.fail('network'))
    monkeypatch.setattr(a.ops_alert, '_target', lambda: ('',''))
    monkeypatch.delenv('PRISM_SWING_ALERTS', raising=False)


@pytest.fixture()
def sent(monkeypatch):
    monkeypatch.setattr(a, 'channel', lambda: None)
    return []


def test_disabled_and_unconfigured(monkeypatch):
    assert not a.test(AT)
    assert not a.update({'health':'고장입니다.'}, AT)
    monkeypatch.setenv('PRISM_SWING_ALERTS', 'on')
    assert not a.test(AT)
    assert a.tested(a.load(), AT) is False


def test_once_per_day_and_delivery_history(sent):
    def send(text):
        sent.append(text)
        return True
    assert a.test(AT, send) and a.test(AT, send)
    assert len(sent) == 1 and a.tested(a.load(), AT)
    assert a.tested(a.load(), AT+timedelta(days=1)) is None
    assert not a.update({'health':'장애입니다.'}, AT, lambda msg: False)
    assert a.tested(a.load(), AT) is False
    assert a.update({'health':'장애입니다.'}, AT, send)
    assert a.update({'health':'장애입니다.'}, AT+timedelta(minutes=2), send)
    assert a.update({}, AT+timedelta(minutes=3), send)
    assert len(sent) == 3 and '[복구]' in sent[-1]
    assert [d['delivered'] for d in a.load()['deliveries']] == [True,False,True,True]


def test_failure_without_exception_leak_and_rate_limit(sent):
    def send(text):
        sent.append(text)
        raise RuntimeError('private')
    for i in range(12):
        result = a.update({'health':'상태 점검을 확인하지 못했습니다.'}, AT+timedelta(minutes=i), send)
        assert result is (i >= a.HOURLY_LIMIT)
    assert len(sent) == a.HOURLY_LIMIT
    assert a.load()['suppressed'][-1]['reason'] == 'hourly_limit'
    assert 'private' not in str(a.load())


def test_executor_health_feed_and_private_text(sent):
    secret = '개인정보 12345678'
    a.save(a.h.HOME/'latest.json', dict(at=AT.isoformat(), rows={
        'collect':dict(state='error', reason='missing'), a.h.OCI:dict(state='wait',reason='emptyBook')}))
    assert list(a.health(AT)) == ['health.collect']
    a.save(a.h.HOME/'latest.json', dict(at=AT.isoformat(), rows={        # Shown on the page. No message says that it failed.
        'collect':dict(state='warn', reason='partial', values=dict(missing=['GLOBAL/domestic']))}))
    assert a.health(AT) == {}
    a.save(a.LIVE/DAY/'status.json', dict(date=DAY, ticker=a.h.OCI, mode='HALTED', at=AT.isoformat(),
        halt=dict(reason=secret), lastReconcile=dict(ok=False), openOrders=[dict(state='unknown')],
        limits=dict(hit='DAY')))
    faults = a.executor(AT, True)
    assert set(faults) == {'live.order','live.limit','live.halt','live.feed','live.reconcile'}
    a.save(a.LIVE/DAY/'preflight.json', dict(date=DAY,decision='NO_GO',checks=[dict(id='approval',ok=False,reason=secret)]))
    faults.update(a.decision(AT, True))
    assert a.update(faults, AT, lambda msg: not sent.append(msg))
    assert '개인정보' not in sent[0] and '12345678' not in str(a.load())
    a.save(a.FEED, dict(connected=True, at=AT.isoformat(),
                        symbols={a.h.OCI:dict(receivedAt=AT.isoformat(),tradeAt=AT.isoformat())}))
    assert a.feed(AT) == {}
    assert 'live.feed' in a.feed(AT+timedelta(minutes=3))


def test_a_wrong_clock_is_told_with_the_way_to_mend_it(sent):
    def told(at, **checks):
        a.save(a.LIVE/DAY/'preflight.json', dict(date=DAY, at=DAY+'T08:46:10+09:00', decision='NO_GO', checks=[
            dict(id='session', ok=True), *(dict(id=key, ok=ok, reason='비공개') for key, ok in checks.items())]))
        a.update(a.decision(at, at.hour >= 9), at, lambda text: not sent.append(text))
        return sent[-1].split('\n', 1)[1]
    usual, early = '[장전 판정] 실행 금지. 다음 항목을 확인하십시오.\n', AT.replace(hour=8, minute=47)
    text = told(early, disk=False, clock=False)
    assert text == usual+'디스크 여유, 시계 오차'+a.SET_CLOCK and '"지금 동기화"를 한 번' in text and a.clean(text) == text
    assert told(AT, disk=False, clock=False) == text and len(sent) == 1      # not again after the open
    assert told(AT, disk=False) == usual+'디스크 여유'
    # Nobody knows the difference without a recent answer of the time server. One click does not mend that.
    assert told(AT, clock=None) == usual+'시계 오차'
    assert told(AT, clock=False) == usual+'시계 오차'+a.SET_CLOCK


def test_a_windows_that_does_not_answer_is_told_with_what_helps(sent):
    def told(at, **checks):
        a.save(a.LIVE/DAY/'preflight.json', dict(date=DAY, at=DAY+'T08:46:10+09:00', decision='NO_GO', checks=[
            dict(id='session', ok=True), *(dict(id=key, ok=ok, reason='비공개') for key, ok in checks.items())]))
        a.update(a.decision(at, at.hour >= 9), at, lambda text: not sent.append(text))
        return sent[-1].split('\n', 1)[1]
    usual, early = '[장전 판정] 실행 금지. 다음 항목을 확인하십시오.\n', AT.replace(hour=8, minute=47)
    text = told(early, sleep=None, disk=None)
    assert text == usual+'절전·로그인, 디스크 여유'+a.FREE_MEMORY and '닫아 주십시오' in text and a.clean(text) == text
    assert told(AT, sleep=None, disk=None) == text and len(sent) == 1      # not again after the open
    assert told(AT, disk=None) == usual+'디스크 여유'+a.FREE_MEMORY
    # A real answer is something else: the PC would go to sleep, or the disk is full.
    assert told(AT, sleep=False) == usual+'절전·로그인'
    assert told(AT, sleep=None, clock=False) == usual+'절전·로그인, 시계 오차'+a.SET_CLOCK+a.FREE_MEMORY


def test_the_old_paper_plan_is_not_called_the_decision_of_the_day():
    """The page 작업 일정 has the names. The live plan is the job 아침 AI 판단."""
    from pathlib import Path
    page = (Path(__file__).parents[1]/'server/handlers/pipelines.mjs').read_text()
    for key, unit in (('collect', 'agent-reference-refresh'), ('verify', 'agent-reference-verify'),
                      ('decision', 'agent-reference-decision'), ('final', 'watch@preopen')):
        assert f"'{key}','{unit}','{a.LABELS[key]}'," in page


def test_missing_decision_cannot_announce_go(sent):
    a.save(a.LIVE/DAY/'preflight.json', dict(date=DAY,decision='GO',checks=[]))
    assert '실행 금지' in a.decision(AT, True)['preflight']


@pytest.mark.parametrize('event,reason,at,told', [
    (None, None, None, '실행 금지'),                                   # no such record
    ('PREPARED', None, '08:46:02', '실행 금지'),                       # the approval is still the one of the morning
    ('INVALIDATED', 'TOTAL_LOSS', '08:00:00', '실행 금지'),            # older than the verdict
    ('INVALIDATED', 'TOTAL_LOSS', '10:00:00', '[승인]'),
    ('INVALIDATED', None, '10:00:00', '[승인]'),
    ('INVALIDATED', 'REVOKED', '10:00:00', None),                      # the user did it and was told at once
    ('STANDING', None, '15:50:00', None)])
def test_what_happened_to_the_approval_after_the_verdict(monkeypatch, event, reason, at, told):
    from tools import swing_preflight
    monkeypatch.setattr(swing_preflight, 'decision', lambda *_: 'NO_GO')
    a.save(a.LIVE/DAY/'preflight.json', dict(date=DAY, at=DAY+'T08:46:20+09:00', decision='GO', checks=[]))
    if event:
        a.save(a.LIVE/'approval-status.json', dict(event=event, at=f'{DAY}T{at}+09:00', **(dict(reason=reason) if reason else {})))
    said = a.decision(AT.replace(hour=16), True)
    assert said == {} if told is None else told in said['preflight']
    monkeypatch.setattr(swing_preflight, 'decision', lambda *_: 'GO')
    assert '실행 가능' in a.decision(AT, True)['preflight']


def test_a_planned_day_without_buying_is_not_told_as_a_fault(monkeypatch):
    from tools import swing_preflight
    day = '2026-12-29'
    monkeypatch.setitem(a.CALENDAR, 'noBuyDates', {day: '12월 결산 배당락일입니다. 더 긴 설명.'})
    at = datetime.fromisoformat(day+'T08:52:00+09:00')
    path = a.LIVE/day/'preflight.json'
    ok, events = dict(id='session', ok=True), dict(id='events', ok=False, reason='비공개')

    def told(decision, *checks):
        a.save(path, dict(date=day, decision=decision, checks=list(checks)))
        return a.decision(at, False)['preflight']
    # No shares: the calendar alone stops the day.
    text = told('NO_GO', ok, events)
    assert '새로 사지 않는 날' in text and '하실 일은 없습니다' in text and '배당락일입니다.' in text
    assert '실행 금지' not in text and '비공개' not in text
    # Anything else that failed is still named.
    text = told('NO_GO', events, dict(id='disk', ok=False))
    assert '실행 금지' in text and a.CHECK_NAMES['disk'] in text
    # Shares are held: everything passed, and still nothing is bought.
    monkeypatch.setattr(swing_preflight, 'decision', lambda *_: 'GO')
    text = told('GO', ok)
    assert '통과' in text and '새로 사지 않고' in text and '실행 가능' not in text


def test_halted_practice_is_never_reported_as_real():
    a.save(a.LIVE/DAY/'status.json', dict(date=DAY, ticker=a.h.OCI, mode='HALTED', at=AT.isoformat(),
        halt=dict(reason='[연습] 중단했습니다.'), lastReconcile=dict(ok=False),
        openOrders=[dict(state='unknown')], limits=dict(hit='TOTAL')))
    faults = a.executor(AT, False)
    assert len(faults) == 4
    assert all('연습' in text and '실전' not in text and '증권사 앱' not in text for text in faults.values())


@pytest.mark.parametrize('received', [None, (AT-timedelta(seconds=61)).isoformat(), (AT+timedelta(minutes=1)).isoformat()])
def test_new_heartbeat_does_not_refresh_a_missing_or_stale_trade(received):
    a.save(a.FEED, dict(connected=True, at=AT.isoformat(), symbols={a.h.OCI:dict(receivedAt=received,tradeAt=AT.isoformat())}))
    assert 'live.feed' in a.feed(AT)


def test_the_first_trade_of_the_day_has_two_minutes_to_arrive():
    def look(clock, **change):
        at = datetime.fromisoformat(DAY+'T'+clock+'+09:00')
        a.save(a.FEED, {**dict(connected=True, at=at.isoformat(), symbols={a.h.OCI:dict(receivedAt=None,tradeAt=None)},
                               session=dict(date=DAY, open='09:00', continuousEnd='15:20', close='15:30')), **change})
        return list(a.feed(at))
    assert look('09:00:00') == look('09:01:59') == []
    assert look('08:59:59') == look('09:02:00') == ['live.feed']
    assert look('09:00:30', connected=False) == look('09:00:30', session=None) == ['live.feed']
    late = dict(date=DAY, open='10:00', continuousEnd='15:20', close='15:30')
    assert look('10:01:00', session=late) == [] and look('09:01:00', session=late) == ['live.feed']


def test_recovery_is_not_held_by_the_hourly_limit(sent):
    send = lambda msg: not sent.append(msg)
    assert a.update({'health.archive': '보관소'}, AT, send)
    for i in range(1, a.HOURLY_LIMIT):
        assert a.update({'health.archive': '보관소', 'health.disk': f'디스크 {i}'}, AT+timedelta(minutes=i), send)
    assert len(sent) == a.HOURLY_LIMIT
    # A new routine fault still waits. The announced one is closed at once.
    outcome = {}
    now = AT+timedelta(minutes=10)
    assert a.update({'health.disk': '디스크 5', 'health.storage': '저장소'}, now, send, outcome=outcome)
    assert len(sent) == a.HOURLY_LIMIT+1 and '[복구]' in sent[-1] and '저장소' not in sent[-1]
    assert outcome['limited'] and a.load()['suppressed'][-1]['keys'] == ['health.storage']
    assert set(a.load()['active']) == {'health.disk'}


def test_recovery_waits_while_the_channel_is_failing(sent):
    assert a.update({'health.archive': '보관소'}, AT, lambda _: True)
    fail = lambda msg: sent.append(msg)
    for i in range(1, 12):
        a.update({}, AT+timedelta(minutes=i), fail)
    assert len(sent) == a.HOURLY_LIMIT-1
    assert a.load()['suppressed'][-1]['keys'] == ['health.archive']


def test_failed_alert_needs_explicit_test_before_recovery(sent):
    assert a.test(AT, lambda _: True)
    assert not a.update({"live": "오류입니다."}, AT, lambda _: False)
    assert a.update({"live": "오류입니다."}, AT, lambda _: True)
    assert a.tested(a.load(), AT) is False
    assert a.test(AT, lambda _: True)
    assert a.tested(a.load(), AT) is True


def test_check_retries_failed_test_but_never_starts_it(sent, monkeypatch):
    monkeypatch.setattr(a, "faults", lambda _: {})
    send = lambda msg: not sent.append(msg)
    assert a.check(AT, send) and not sent
    assert not a.test(AT, lambda _: False)
    assert a.check(AT, send)
    assert len(sent) == 1 and a.tested(a.load(), AT)
    assert a.check(AT, send) and len(sent) == 1
    monkeypatch.setattr(a, "channel", lambda: "disabled")
    assert not a.check(AT, send) and len(sent) == 1


def test_evening_job_failure_alert_once(sent, monkeypatch, tmp_path):
    from types import SimpleNamespace
    monkeypatch.setattr(a.h.watch, 'HOME', tmp_path)
    at = AT.replace(hour=22)
    jobs = ['swing-evening','oci-feed','oci-report','oci-flows','db1-close']

    def states(cmd, **kwargs):
        names = cmd[3:]
        assert all('prism-'+job+suffix in names for job in jobs for suffix in ('.timer','.service'))
        return SimpleNamespace(stdout=''.join(
            'failed\n' if name == 'prism-swing-evening.service' else
            'inactive\n' if name.endswith('.service') else 'active\n' for name in names))
    monkeypatch.setattr(a.h.subprocess, 'run', states)
    row = a.h.services()
    assert row['state'] == 'error'
    assert row['values']['failedJobs'] == jobs[:1]
    a.save(a.h.HOME/'latest.json', dict(at=at.isoformat(), rows=dict(services=row)))
    for t in (at, at+timedelta(minutes=1)):
        assert a.update(a.health(t), t, lambda msg: not sent.append(msg))
    assert len(sent) == 1 and '야간 연구' in sent[0]
    monkeypatch.setattr(a.h.subprocess, 'run', lambda cmd, **kw: SimpleNamespace(
        stdout=''.join('inactive\n' if n.endswith('.service') else 'active\n' for n in cmd[3:])))
    assert a.h.services()['state'] == 'ok'


def test_extra_file_alert_and_executor_status(monkeypatch):
    monkeypatch.setattr(a.h, 'calendar_info', lambda _: (None, None))
    monkeypatch.setenv('PRISM_SWING_UNTRACKED', '1')
    assert 'release.extra' in a.faults(AT)
    a.save(a.LIVE/DAY/'status.json', dict(date=DAY, ticker=a.h.OCI, mode='DRY_RUN', halt=None,
           buyBlocks=['UNTRACKED_FILES'], limits={'hit': None}, lastReconcile=None,
           openOrders=[], at=AT.isoformat()))
    assert 'release.extra' in a.executor(AT, False)


def test_refused_buys_are_reported_without_a_halt():
    status = dict(date=DAY, ticker=a.h.OCI, mode='LIVE', halt=None, buyBlocks=['BUY_REJECTED'], limits={'hit': None},
                  lastReconcile=None, openOrders=[], at=AT.isoformat())
    a.save(a.LIVE/DAY/'status.json', status)
    assert set(a.executor(AT, False)) == {'live.rejected'}


def test_shares_left_after_the_close_are_reported():
    status = dict(date=DAY, ticker=a.h.OCI, mode='LIVE', halt=None, buyBlocks=['HOURS'], limits={'hit': None},
                  lastReconcile=None, openOrders=[], at=AT.isoformat())
    for unsold, found in ((True, {'live.unsold'}), (False, set())):
        a.save(a.LIVE/DAY/'status.json', dict(status, unsold=unsold))
        assert set(a.executor(AT, False)) == found


def test_orders_left_by_a_cut_day_are_no_fault_before_the_open(monkeypatch):
    """The record of the day on which the PC went off holds an open order until the executor settles it at 08:51."""
    import json
    from types import SimpleNamespace
    opens = {DAY: '09:00'}
    monkeypatch.setattr(a.h, 'opening', opens.get)
    folder = a.LIVE/'2026-12-22'
    order = [dict(type='intent', id='a', side='buy', stage=1, limit=100, qty=1, reason=None, plan=1), dict(type='accepted', id='a')]
    closed = dict(type='closed', id='a', state='cancelled', reason='EXPIRED', at=DAY+'T08:52:00+09:00')

    def ledger(*events, book='LIVE/r5', folder=folder):
        folder.mkdir(parents=True, exist_ok=True)
        (folder/'events.jsonl').write_text(''.join(json.dumps(
            {'seq': i, 'book': book, 'at': '2026-12-22T12:00:00+09:00', **e})+'\n' for i, e in enumerate(events, 1)))

    def told(clock, *failed, opened=False, cfg=None, checked='08:46:10'):
        a.save(a.folder_of(cfg)/DAY/'preflight.json', dict(date=DAY, at=f'{DAY}T{checked}+09:00', decision='NO_GO', checks=[
            dict(id='session', ok=True), *(dict(id=key, ok=False, reason='비공개') for key in failed)]))
        return a.decision(datetime.fromisoformat(f'{DAY}T{clock}+09:00'), opened, cfg)['preflight']
    usual = '[장전 판정] 실행 금지. 다음 항목을 확인하십시오.\n보유분 대조'
    softer = ('[장전 판정] 아직 실행 금지입니다. 지난 거래일에 남은 주문을 실행기가 정리한 뒤 08:55에 다시 점검합니다.')
    assert told('08:47:00', 'reconcile') == usual       # no record at all
    ledger(*order)
    assert told('08:47:00', 'reconcile') == softer
    # The executor has settled it, and the check of 08:55 is still to come. No second message until then.
    ledger(*order, closed)
    assert told('08:53:00', 'reconcile') == softer
    assert told('08:55:30', 'reconcile', checked='08:55:05') == usual       # the difference has another reason
    ledger(*order)
    assert told('09:00:00', 'reconcile', opened=True) == usual
    assert told('08:47:00', 'reconcile', 'disk') == usual+', '+a.CHECK_NAMES['disk']
    assert told('08:47:00', 'disk').endswith(a.CHECK_NAMES['disk'])
    # The first trading day of the year opens an hour later.
    opens[DAY] = '10:00'
    assert '09:55에 다시' in told('09:47:00', 'reconcile', checked='09:46:10')
    opens.clear()
    assert told('08:47:00', 'reconcile') == usual       # nobody knows when the market opens
    opens[DAY] = '09:00'
    # Only the last live day counts. Practice, a day without open orders and a damaged record change nothing.
    ledger(*order, dict(closed, at='2026-12-22T13:00:00+09:00'))
    ledger(*order, folder=a.LIVE/'2026-12-21')
    assert told('08:47:00', 'reconcile') == usual
    ledger(*order, book='DRY_RUN/r5')
    assert told('08:47:00', 'reconcile') == softer      # of 12/21
    (a.LIVE/'2026-12-21/events.jsonl').write_text('damaged\n')
    assert told('08:47:00', 'reconcile') == usual
    # Another stock has its own record, and its name stands in front.
    cfg = SimpleNamespace(root=a.LIVE.parent/'other', ticker='005850', name='에스엘')
    ledger(*order, folder=cfg.root/'2026-12-22')
    assert told('08:47:00', 'reconcile', cfg=cfg) == softer
    found = a.about(datetime.fromisoformat(DAY+'T08:47:00+09:00'), dict(date=DAY, open='09:00', close='15:30'), cfg)
    assert found['preflight@005850'] == '[에스엘] '+softer


def test_only_a_day_cut_short_is_shared_and_keeps_its_own_label():
    assert a.worded({'live.lastday': '[OCI홀딩스] 같은 글', 'live.halt': '[OCI홀딩스] 정지', 'live.halt@005850': '[에스엘] 정지',
                     'live.lastday@005850': '[에스엘] 같은 글', 'preflight': '[장전 판정] 가능'}) == [
        '[안내] [OCI홀딩스, 에스엘] 같은 글', '[장애] [OCI홀딩스] 정지', '[장애] [에스엘] 정지', '[장전 판정] 가능']
    assert a.worded({'live.lastday': '[OCI홀딩스] 가', 'live.lastday@005850': '[에스엘] 나'}) == [
        '[안내] [OCI홀딩스] 가', '[안내] [에스엘] 나']
    assert a.worded({'live.cut': '이름 없는 글', 'health.a': '같음', 'health.b': '같음'}) == [
        '[장애] 이름 없는 글', '[장애] 같음', '[장애] 같음']
