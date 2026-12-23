from datetime import datetime, timedelta

import pytest

from tools import swing_daily

SESSION = dict(date='2027-01-04', open='09:00', close='15:30')
START = datetime.fromisoformat('2027-01-04T15:30:00+09:00')


def events(items, book='LIVE/r4'):
    return [dict(item, seq=i, book=book, at=(START + timedelta(seconds=i)).isoformat())
            for i, item in enumerate(items, 1)]


def check(items, book='LIVE/r4'):
    return swing_daily.summarize(events(items, book), SESSION, False)


def rec(ok):
    return dict(type='reconcile', ok=ok)


END = dict(type='session_end')


def test_recovered_inquiries_are_counted_without_review():
    result = check([rec(None), rec(None), rec(True), END])
    assert result['state'] == 'COMPLETE'
    book = result['books']['LIVE/r4']
    assert book['failed'] == 0
    assert book['unconfirmed'] == 2
    assert book['recoveredSeconds'] == 2
    assert book['longestRecoveredSeconds'] == 2
    assert book['reasons'] == []


@pytest.mark.parametrize('items,reason', [
    ([rec(False), rec(True), END], 'RECONCILE_FAILED'),
    ([rec(True), rec(None), END], 'LAST_RECONCILE'),
    ([rec(True)], 'SESSION_NOT_ENDED'),
    ([rec(True), dict(type='halt'), END], 'HALT'),
    ([rec(True), dict(type='error'), END], 'ERROR'),
    ([rec(True), dict(type='unknown'), END], 'UNKNOWN_ORDER'),
    ([rec(1), END], 'RECONCILE_FAILED'),
])
def test_real_problems_still_require_review(items, reason):
    result = check(items)
    assert result['state'] == 'REVIEW'
    assert reason in result['books']['LIVE/r4']['reasons']


def test_practice_missing_minutes_remain_review():
    result = check([dict(type='observed', minute=540), rec(True), END], 'DRY_RUN/r4')
    assert result['state'] == 'REVIEW'
    assert 'MISSING_MINUTES' in result['books']['DRY_RUN/r4']['reasons']


def test_unknown_cancel_requires_resolution():
    intent = dict(type='intent', id='a', side='buy', stage=1, limit=100, qty=1, reason=None, plan=1)
    cancel = dict(type='cancel_unknown', id='a')
    closed = dict(type='closed', id='a', state='cancelled')
    result = check([intent, cancel, rec(True), END])
    assert result['state'] == 'REVIEW'
    assert 'OPEN_ORDER' in result['books']['LIVE/r4']['reasons']
    result = check([intent, cancel, closed, rec(True), END])
    assert result['state'] == 'COMPLETE'


def test_report_success_means_created_even_when_review(tmp_path, monkeypatch):
    rows = events([rec(False), rec(True), END])
    monkeypatch.setattr(swing_daily, 'read_lines', lambda path: (rows, False))
    assert swing_daily.report(tmp_path, SESSION, START) == 0
    assert (tmp_path / SESSION['date'] / 'daily.json').is_file()
    monkeypatch.setattr(swing_daily, 'read_lines', lambda path: ([], False))
    assert swing_daily.report(tmp_path, SESSION, START) != 0
    monkeypatch.setattr(swing_daily, 'save', lambda *a: (_ for _ in ()).throw(OSError('synthetic')))
    with pytest.raises(OSError):
        swing_daily.report(tmp_path, SESSION, START)


def test_review_alert_uses_only_current_report_and_safe_reasons(tmp_path, monkeypatch):
    from tools import swing_alert
    monkeypatch.setattr(swing_alert, 'LIVE', tmp_path)
    folder = tmp_path / SESSION['date']
    folder.mkdir()
    path = folder / 'daily.json'
    assert swing_alert.daily_review(START) == {}
    path.write_text('{"date":"2027-01-04","state":"REVIEW","books":{"private":{"reasons":["HALT"]}}}')
    found = swing_alert.daily_review(START)
    assert set(found) == {'daily.review'}
    assert '확인' in found['daily.review'] and 'private' not in found['daily.review']
    path.write_text('{"date":"2027-01-03","state":"REVIEW"}')
    assert swing_alert.daily_review(START) == {}


def test_recovery_intervals_and_books_do_not_mix():
    first = events([rec(None), rec(True), rec(None), rec(True), END])
    result = swing_daily.summarize(first, SESSION, False)
    book = result['books']['LIVE/r4']
    assert book['unconfirmed'] == 2 and book['recoveredSeconds'] == 2
    first[1]['at'] = (START - timedelta(seconds=1)).isoformat()
    result = swing_daily.summarize(first, SESSION, False)
    assert result['state'] == 'REVIEW'
    assert 'LEDGER_INVALID' in result['books']['LIVE/r4']['reasons']


def test_alert_read_error_is_visible_without_private_details(tmp_path, monkeypatch):
    from tools import swing_alert
    monkeypatch.setattr(swing_alert, 'LIVE', tmp_path)
    folder = tmp_path / SESSION['date']
    folder.mkdir()
    (folder / 'daily.json').write_text('invalid private bytes')
    assert set(swing_alert.daily_review(START)) == {'daily.read'}
