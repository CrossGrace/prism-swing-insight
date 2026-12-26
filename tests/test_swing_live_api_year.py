"""The broker grants its API for one year. What the phone says before that year ends and when the key is refused.

Made-up answers and dates. No broker, no channel.
"""
from datetime import date, datetime, timedelta

import pytest

from tests.test_swing_live_several_messages import clock, desk, fine  # noqa: F401
from tests.test_swing_live_many import two, world  # noqa: F401
from tools import swing_alert as alert, swing_events, swing_health as h

DAY = '2027-01-05'
END = date(2027, 12, 17)        # a Friday
AT = datetime.fromisoformat(DAY+'T08:05:10+09:00')
CALENDAR = '신규 매수 제한 일정을 갱신하십시오. 검토 기한 2027-01-20'


def refuse(status, code):
    raise h.KISHTTPError(status, code)


def rejected(code):
    raise ValueError('KIS_TOKEN_REJECTED_'+code)


@pytest.mark.parametrize('answer,text', [
    (lambda: refuse(403, 'EGW00103'), alert.KEY_REFUSED),
    (lambda: refuse(401, 'EGW00105'), alert.KEY_REFUSED),
    (lambda: rejected('EGW00103'), alert.KEY_REFUSED),
    (lambda: refuse(403, 'EGW00133'), alert.REASONS['invalid']),       # one login a minute
    (lambda: rejected('EGW00133'), alert.REASONS['invalid']),
    (lambda: refuse(403, 'EGW00201'), alert.REASONS['invalid']),       # too many inquiries
    (lambda: refuse(403, 'UNKNOWN'), alert.REASONS['invalid']),        # perhaps a firewall
    (lambda: rejected('UNKNOWN'), alert.REASONS['invalid']),
    (lambda: refuse(500, 'EGW00002'), alert.REASONS['invalid']),
    (lambda: (_ for _ in ()).throw(TimeoutError()), alert.REASONS['timeout'])])
def test_a_refused_key_is_told_in_words_and_a_passing_fault_is_not(tmp_path, monkeypatch, answer, text):
    monkeypatch.setattr(h, 'HOME', tmp_path/'health')
    monkeypatch.setattr(h.watch, 'HOME', tmp_path/'watch')
    alert.save(h.HOME/'latest.json', dict(at=AT.isoformat(), rows=dict(firstAuth=h.measure(answer, AT, {}))))
    found = alert.health(AT)
    assert found['health.firstAuth'] == f'08:05 한투 인증: {text}.'
    assert alert.clean(found['health.firstAuth']) == found['health.firstAuth']      # nothing of it is hidden on the way


@pytest.mark.parametrize('left,weekday,text', [
    (31, None, None), (400, None, None),
    (28, 'Fri', None), (25, 'Mon', '25일 남았습니다(12/17까지)'), (24, 'Tue', None), (18, 'Mon', '18일 남았습니다(12/17까지)'),
    (11, 'Mon', '11일 남았습니다(12/17까지)'), (8, 'Thu', None), (7, 'Fri', '7일 남았습니다(12/17까지)'),
    (3, 'Tue', '3일 남았습니다(12/17까지)'), (1, 'Thu', '1일 남았습니다(12/17까지)'), (0, 'Fri', '오늘 끝납니다'),
    (-3, 'Mon', '12/17에 끝난 것으로 적혀 있습니다'), (-100, None, '12/17에 끝난 것으로 적혀 있습니다')])
def test_the_end_of_the_year_is_told_weekly_and_then_daily(tmp_path, monkeypatch, left, weekday, text):
    monkeypatch.setattr(alert, 'SERVICE_END', tmp_path/'service-end')
    alert.SERVICE_END.write_text(END.isoformat()+'\n')
    at = datetime.combine(END-timedelta(days=left), AT.timetz())
    assert weekday in (None, f'{at:%a}')
    said = alert.service_year(at)
    assert said is None if text is None else text in said
    assert not said or alert.clean(said) == said and ('손절이 모두 멈춥니다' in said) == (left >= 0)


def test_at_least_one_warning_a_week_in_the_last_month(tmp_path, monkeypatch):
    monkeypatch.setattr(alert, 'SERVICE_END', tmp_path/'service-end')
    for shift in range(7):
        end = END+timedelta(days=shift)
        alert.SERVICE_END.write_text(end.isoformat())
        told = [left for left in range(45, -1, -1)
                if alert.service_year(datetime.combine(end-timedelta(days=left), AT.timetz()))]
        assert 24 <= told[0] <= 30 and max(a-b for a, b in zip(told, told[1:])) <= 7 and set(range(8)) <= set(told)


def test_nothing_is_said_without_a_recorded_day_and_a_damaged_record_is(tmp_path, monkeypatch):
    monkeypatch.setattr(alert, 'SERVICE_END', tmp_path/'service-end')
    assert alert.service_year(AT) is None
    for text in ('', '내년 12월', '2027-13-01'):
        alert.SERVICE_END.write_text(text)
        assert alert.service_year(AT) == '한국투자증권 API 이용 기간의 기록을 읽지 못했습니다.'
    alert.SERVICE_END.write_bytes(b'\xff\xfe')
    assert '읽지 못했습니다' in alert.service_year(AT)


def test_the_monitor_sends_both_reminders_in_one_message_once_a_day(desk, clock, monkeypatch, tmp_path):  # noqa: F811
    monkeypatch.setattr(alert, 'SERVICE_END', tmp_path/'service-end')
    monkeypatch.setattr(swing_events, 'review_due', lambda *_: None)
    now = datetime.fromisoformat(DAY+'T10:01:00+09:00')
    fine(desk, now)
    assert not any('안내' in text for text in clock.run('monitor', '10:01:00')[1])
    alert.SERVICE_END.write_text('2027-01-08')
    fine(desk, now+timedelta(minutes=1))
    text = clock.run('monitor', '10:02:00')[1][-1]
    assert text.split('\n', 1)[1] == ('[안내] 한국투자증권 API 이용 기간이 3일 남았습니다(1/8까지). 끝나면 조회와 주문, 손절이 모두 멈춥니다. '
                                      '연장하면 키가 바뀌므로 장이 끝난 뒤에 하십시오.')
    fine(desk, now+timedelta(minutes=2))
    assert not clock.run('monitor', '10:03:00')[1]
    monkeypatch.setattr(swing_events, 'review_due', lambda *_: '2027-01-20')
    with alert.record() as state:
        state.pop('noticeDay')
    fine(desk, now+timedelta(minutes=3))
    lines = clock.run('monitor', '10:04:00')[1][-1].splitlines()[1:]
    assert lines[0] == '[안내] '+CALENDAR and lines[1].startswith('[안내] 한국투자증권 API 이용 기간이 3일') and len(lines) == 2
