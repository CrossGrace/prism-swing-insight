from datetime import datetime, timedelta
import json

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


# The PC was off when the report of the day was due.

NEXT = '2027-01-05'
MORNING = datetime.fromisoformat(NEXT + 'T09:00:05+09:00')


def cut_day(root, *more):
    """A day that ends in the middle: one filled order and one that the executor closes the next morning."""
    def order(name):
        return [dict(type='intent', id=name, side='buy', stage=1, limit=100, qty=1, reason=None, plan=1), dict(type='accepted', id=name)]
    rows = [dict(type='session', date=SESSION['date'], policy='r5', beforeOpen=True, cash=1000, realized=0, position=None, fee=0, tax=0),
            dict(rec(True), problems=[]), *order('a'), *order('b'), dict(type='fill', id='a', filled=1, amount=100)]
    rows = [dict(e, at=f"{SESSION['date']}T10:00:{i:02}+09:00") for i, e in enumerate(rows)]
    rows += [dict(type='closed', id='b', state='cancelled', reason='EXPIRED', at=NEXT + 'T08:52:00+09:00'), *more]
    folder = root / SESSION['date']
    folder.mkdir(parents=True, exist_ok=True)
    (folder / 'events.jsonl').write_text(''.join(
        json.dumps(dict(e, seq=i, book='LIVE/r5')) + '\n' for i, e in enumerate(rows, 1)))
    return folder / 'daily.json'


def test_the_missed_report_is_made_once_and_says_so(tmp_path):
    path = cut_day(tmp_path)
    swing_daily.report_late(tmp_path, SESSION, MORNING, tmp_path / 'paper')
    data = json.loads(path.read_text())
    assert (data['date'], data['at'], data['late'], data['state']) == (SESSION['date'], MORNING.isoformat(), True, 'REVIEW')
    assert data['books']['LIVE/r5']['reasons'] == ['SESSION_NOT_ENDED']     # the order that was open has its end
    assert (data['share']['orders'], data['share']['percent'], data['share']['hand']) == (2, 100, [])
    before = path.read_bytes()
    swing_daily.report_late(tmp_path, SESSION, MORNING + timedelta(minutes=1), tmp_path / 'paper')
    assert path.read_bytes() == before
    # The report of the day itself still refuses rows of another day, and has no such mark.
    path.unlink()
    swing_daily.report(tmp_path, SESSION, START, tmp_path / 'paper')
    data = json.loads(path.read_text())
    assert data['state'] == 'MISSING' and 'late' not in data


@pytest.mark.parametrize('content', [None, b'', b'{"seq":'])
def test_a_day_without_a_record_gets_no_late_report(tmp_path, content):
    folder = tmp_path / SESSION['date']
    folder.mkdir()
    if content is not None:
        (folder / 'events.jsonl').write_bytes(content)
    swing_daily.report_late(tmp_path, SESSION, MORNING, tmp_path / 'paper')
    swing_daily.report_late(tmp_path / 'nowhere', SESSION, MORNING, tmp_path / 'paper')
    assert not (folder / 'daily.json').exists() and not (tmp_path / 'nowhere').exists()


@pytest.mark.parametrize('damage', ['damaged\n', '{"seq":1}\n', '{"seq":1,"at":"2027-01-04T10:00:00+09:00","book":"?","type":"x"}\n'])
def test_a_damaged_record_is_tried_once(tmp_path, capsys, damage):
    path = cut_day(tmp_path)
    (path.parent / 'events.jsonl').write_text(damage)
    for _ in range(3):
        swing_daily.report_late(tmp_path, SESSION, MORNING, tmp_path / 'paper')
    data = json.loads(path.read_text())
    assert (data['state'], data['late'], data['share'], data['paperDiff']['state']) == ('MISSING', True, None, 'UNKNOWN')
    assert capsys.readouterr().out.count('unreadable') == 1


def test_what_was_typed_in_the_evening_of_the_cut_day_counts_once_on_the_next_day(tmp_path):
    path = cut_day(tmp_path, dict(type='halt', reason='KILL_SWITCH', at=NEXT + 'T08:53:00+09:00'))
    approval = tmp_path / 'standing-r5.json'

    def steps(at):
        """In the late report, and in that of the next day."""
        approval.write_text(json.dumps(dict(at=at)))
        path.unlink(missing_ok=True)
        swing_daily.report_late(tmp_path, SESSION, MORNING, tmp_path / 'paper')
        (tmp_path / NEXT).mkdir(exist_ok=True)
        return [[(h['time'], h['step']) for h in hand] for hand in (
            json.loads(path.read_text())['share']['hand'], swing_daily.by_hand(tmp_path / NEXT, [], 540))]
    assert steps('2027-01-04T20:10:00+09:00') == [[], [('20:10', '상시 승인 입력(1월 4일)')]]
    assert steps('2027-01-04T08:10:00+09:00') == [[('08:10', '상시 승인 입력')], []]
    assert steps('2027-01-05T08:10:00+09:00') == [[], [('08:10', '상시 승인 입력')]]
