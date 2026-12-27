"""The exchange opens or closes a day that is stored already: the look, the correction, and what the phone says.

Made-up data and clocks. No network, no broker, no systemd.
"""
from datetime import date, datetime, timedelta, timezone
import fcntl
import json
import sys
from types import SimpleNamespace

import pytest

from mi_service.dbv1.core import Store, initialize, shift
from mi_service.store import decode, encode, instant
from tests.test_swing_alert import private  # noqa: F401
from tests.test_swing_live_many import world  # noqa: F401
from tests.test_swing_live_several_messages import DAY, OCI, SL, at, body, clock, desk, fine  # noqa: F401
from tests.test_swing_preflight import case, row  # noqa: F401
from tools import swing_alert, swing_events, swing_health, swing_preflight, watch_calendar, watch_prices

OLD = '거래소 개장일을 닷새 넘게 다시 확인하지 못했습니다.'
BY_HAND = ' 스스로 고칠 수 없는 경우라 달력을 직접 고쳐야 합니다.'
MON, TUE, WED = '2026-12-28', '2026-12-29', '2026-12-30'


def utc(day, clock='07:30'):
    return datetime.fromisoformat(f'{day}T{clock}:00+09:00').astimezone(timezone.utc).isoformat(timespec='microseconds')


@pytest.fixture
def register(monkeypatch, tmp_path):
    """A calendar stored through February 2027, and the register's answer. Monday to Friday are open but New Year."""
    box = SimpleNamespace(now=utc(MON, '17:00'), asked=[], flip=set(), fail=False, silent=set(), drop=None, quiet=set(),
                          path=tmp_path/'calendar-check.json')
    first, last = date(2026, 12, 21), date(2027, 2, 26)
    dates = [first+timedelta(days=n) for n in range((last-first).days+1)]
    saved = [d.isoformat() for d in dates if d.weekday() < 5 and d.isoformat() != '2027-01-01']
    special = {d: dict(start=d+'T10:00:00+09:00', end=d+'T15:20:00+09:00') for d in ['2027-01-04']}
    box.config = dict(source='KRX.test', revision='watch.test', watch_prices=1, symbols=['005850', '010060'],
                      coverage={'from': first.isoformat(), 'to': last.isoformat()}, continuous=special,
                      sessions=[dict(date=d, sequence=n, open='10:00' if d in special else '09:00', close='15:30')
                                for n, d in enumerate(saved)])
    initialize(tmp_path/'market', box.config, 'archive')
    box.store = Store(tmp_path/'market')
    monkeypatch.setattr(watch_calendar, 'now', lambda: box.now)
    monkeypatch.setattr(swing_health.watch, 'HOME', tmp_path)
    monkeypatch.setattr(watch_prices, 'HOME', tmp_path)

    class Client:
        app_key = app_secret = 'fixture'

        def _get_json(self, request):
            box.asked.append(request.full_url.split('BASS_DT=')[1][:8])
            if box.fail or box.asked[-1] in box.silent:
                raise OSError
            start = datetime.strptime(box.asked[-1], '%Y%m%d').date()
            page = [start+timedelta(days=n) for n in range(24)]
            opened = {d: d.weekday() < 5 and d != date(2027, 1, 1) for d in page}
            rows = [dict(bass_dt=d.strftime('%Y%m%d'), bzdy_yn='Y',
                         opnd_yn='NY'[opened[d] != (d.isoformat() in box.flip)]) for d in page]
            if box.drop is not None:
                del rows[box.drop]
            return dict(rt_cd='0', msg_cd='KIOK0500', output=rows)

    def bar(day, symbol='005850', interval='1d'):
        end = instant(day+'T09:01:00+09:00')
        with box.store.write() as db:
            key = f'{symbol}/{interval}/{day}'
            db.execute('INSERT OR IGNORE INTO db1_raw(id) VALUES(?)', (key,))
            db.execute('INSERT OR IGNORE INTO db1_bars(id,symbol,interval,start,end) VALUES(?,?,?,?,?)',
                       (key, symbol, interval, shift(end, -60), end))

    def look(day=None, clock='07:30'):
        """One collection. Every past day has a bar unless it is in `quiet`."""
        if day:
            box.now = utc(day, clock)
        today = watch_calendar.local_day(box.now)
        for session in box.store.cal.sessions:
            if session.date < today and session.date not in box.quiet:
                bar(session.date)
        box.store = watch_calendar.maintain(box.store, Client(), lambda client: 'fixture', box.path)
        return json.loads(box.path.read_text())

    def pages():
        with box.store.read() as db:
            if not db.execute("SELECT 1 FROM sqlite_master WHERE name='watch_calendar'").fetchone():
                return []
            return [(received, decode(page)) for received, page in
                    db.execute('SELECT received,page FROM watch_calendar ORDER BY received')]
    box.look, box.client, box.bar, box.pages = look, Client, bar, pages
    box.open = lambda day: bool(Store(tmp_path/'market').cal.session(day))
    return box


def entry(day, now, first, **more):
    return dict(date=day, stored=not now, now=now, first=first, **more)


# 1. The look

def test_an_unchanged_register_is_asked_once_a_day(register):
    assert register.look() == {'version': 1, 'at': register.now, 'from': MON, 'through': '2027-01-20',
                               'changed': [], 'corrected': []}
    assert register.path.stat().st_mode & 0o777 == 0o600
    assert register.asked == ['20261228']
    register.look(MON, '23:59')
    assert len(register.asked) == 1
    assert register.look(TUE, '00:01')['from'] == TUE and register.asked[1:] == ['20261229']


@pytest.mark.parametrize('at,asked', [
    ('07:59', 1), ('08:00', 0), ('08:46', 0), ('09:51', 0), ('15:44', 0), ('15:45', 1)])
def test_a_question_never_takes_the_permission_of_the_live_logins(register, at, asked):
    """The preparation and the executor log in between 08:46 and the close. A second login in the same minute is refused."""
    register.fail = True                                    # nothing was answered yet: the next collection would ask again
    with pytest.raises(FileNotFoundError):
        register.look(MON, at)
    assert len(register.asked) == asked


def test_a_failed_question_is_repeated_and_keeps_the_record(register):
    register.flip = {'2027-01-14'}
    before = register.look()
    register.fail = True
    for _ in range(2):
        assert register.look(TUE) == before
    register.fail = False
    assert register.look()['at'] == register.now and len(register.asked) == 4


def test_an_answer_with_a_missing_day_is_refused(register, capsys):
    register.drop = 5
    with pytest.raises(FileNotFoundError):
        register.look()
    assert json.loads(capsys.readouterr().out) == {'calendar-check': 'ERROR', 'reason': 'CALENDAR_SEQUENCE'}


@pytest.mark.parametrize('day,now', [('2027-01-14', False), ('2027-01-01', True)])
def test_a_coming_day_is_corrected_when_two_days_say_the_same(register, day, now):
    register.flip = {day}
    first = register.now
    assert register.look()['changed'] == [entry(day, now, first)]
    assert register.look(MON, '23:50')['changed'] and register.open(day) is not now       # still the same day
    look = register.look(TUE)
    assert look['changed'] == [] and look['corrected'] == [dict(date=day, opened=now, at=register.now)]
    assert register.open(day) is now and bool(register.store.cal.session(day)) is now   # the same run goes on with it
    assert register.pages() == [(register.now, dict(date=day, opened=now, first=first, after='watch.test'))]
    with register.store.read() as db:
        assert [decode(c) for c, in db.execute('SELECT config FROM watch_versions')] == [register.config]
    rev = register.store.rev
    assert register.look(WED)['changed'] == [] and register.store.rev == rev and len(register.pages()) == 1


def test_the_second_look_starts_anew_after_a_day_without_the_difference(register):
    register.flip = {'2027-01-14'}
    register.look()
    register.flip = set()
    assert register.look(TUE)['changed'] == []
    register.flip = {'2027-01-14'}
    assert register.look(WED)['changed'][0]['first'] == register.now and not register.pages()
    register.look('2026-12-31')
    assert not register.open('2027-01-14')


@pytest.mark.parametrize('damage', [
    '{', '[]', '{}', '{"at":"x","changed":[]}', '{"at":"2026-12-28T08:00:00.000000+00:00","changed":[{}]}',
    '{"at":"2026-12-28T08:00:00.000000+00:00","changed":[{"date":"2027-01-14","now":false,"first":"2026"}]}'])
def test_a_damaged_record_proves_nothing_and_is_replaced(register, damage):
    register.flip = {'2027-01-14'}
    register.path.write_text(damage)
    assert register.look(TUE)['changed'] == [entry('2027-01-14', False, register.now)] and not register.pages()


def test_a_record_of_the_old_version_and_one_from_the_future_are_no_first_look(register):
    register.flip = {'2027-01-14'}
    for first in ({}, dict(first=utc('2027-01-10'))):
        register.path.write_text(encode(dict(version=1, at=utc(MON), changed=[
            dict(date='2027-01-14', stored=True, now=False, **first)])))
        assert register.look(TUE)['changed'] == [entry('2027-01-14', False, register.now)]


def test_two_days_are_corrected_and_three_are_left_to_a_person(register):
    register.flip = {'2027-01-12', '2027-01-13', '2027-01-14'}
    for day in (MON, TUE, WED):
        assert [r['stuck'] for r in register.look(day)['changed']] == [True]*3
    assert not register.pages()
    register.flip.remove('2027-01-13')
    assert register.look('2026-12-31')['changed'] == []
    (one, first), (two, second) = register.pages()          # one row a day, on one clock
    assert one < two == shift(one, 1e-6) and [first['date'], second['date']] == ['2027-01-12', '2027-01-14']
    assert second['after'] == watch_calendar.correct(register.config, first)['revision']


@pytest.mark.parametrize('day', ['2027-01-04', '2027-01-09'])       # a day of special hours, a Saturday
def test_a_day_that_cannot_be_corrected_is_left_to_a_person(register, day):
    register.flip = {day}
    register.look()
    assert register.look(TUE)['changed'][0]['stuck'] and not register.pages()


def test_today_is_only_recorded(register):
    register.flip = {TUE}
    assert register.look()['changed'] == [entry(TUE, False, register.now)]
    look = register.look(TUE)
    assert look['changed'] == [entry(TUE, False, utc(MON, '17:00'))] and register.open(TUE)


# 2. The day that has passed

def test_a_passed_day_without_bars_that_the_last_look_called_closed(register):
    register.flip = register.quiet = {TUE}
    register.look(TUE)
    look = register.look(WED)
    assert register.asked == ['20261229', '20261230'] and not register.open(TUE)
    assert look['changed'] == [] and look['corrected'] == [dict(date=TUE, opened=False, at=register.now)]


def test_a_passed_day_with_a_bar_stays_whatever_the_register_said(register):
    register.flip = {TUE}
    register.look(TUE)
    assert register.look(WED)['changed'] == [] and register.open(TUE) and len(register.asked) == 2


@pytest.mark.parametrize('symbol,interval,day', [('005850', '1d', TUE), ('010060', '1m', TUE), ('010060', '1m', MON)])
def test_any_bar_of_that_day_counts_and_none_of_another(register, symbol, interval, day):
    register.flip, register.quiet = {TUE}, {MON, TUE}
    register.look(TUE)
    register.bar(day, symbol, interval)
    register.look(WED)
    assert register.open(TUE) is (day == TUE)


@pytest.mark.parametrize('answer', ['closed', 'open', 'none'])
def test_a_passed_day_without_bars_is_asked_when_nothing_is_recorded(register, capsys, answer):
    register.quiet = {TUE}
    register.flip = {TUE} if answer == 'closed' else set()
    register.silent = {'20261229'} if answer == 'none' else set()
    look = register.look(WED)
    assert register.asked == ['20261230', '20261229'] and register.open(TUE) is (answer != 'closed')
    assert look['at'] == register.now and look['changed'] == []         # the look of today stands
    assert ('ERROR' in capsys.readouterr().out) is (answer == 'none')
    register.look(WED, '16:00')
    assert len(register.asked) == 2


def test_the_answer_for_a_passed_day_must_begin_with_that_day(register):
    register.drop = 0
    with pytest.raises(watch_calendar.Fault, match='SEQUENCE'):
        watch_calendar.says(register.client(), lambda client: 'fixture', TUE)


def test_a_passed_day_over_a_holiday_and_a_weekend(register):
    """12/31 was closed. The next open day is Monday 1/4, and the collection runs in between."""
    register.quiet = register.flip = {'2026-12-31'}
    register.silent = {'20261231'}
    register.look('2027-01-01')
    assert register.open('2026-12-31')
    register.silent = set()
    register.look('2027-01-03')
    assert register.asked == ['20270101', '20261231', '20270103', '20261231'] and not register.open('2026-12-31')
    register.look('2027-01-04')                                         # the last open day is 12/30 now
    assert len(register.asked) == 5


def test_a_recorded_day_is_corrected_also_when_other_days_have_passed(register):
    register.quiet = register.flip = {TUE}
    register.look(TUE)
    register.look('2027-01-05')
    assert not register.open(TUE) and register.asked == ['20261229', '20270105']


@pytest.mark.parametrize('answer,later,closed', [
    ('none', '1d', True), ('none', None, False), ('none', '1m', False), ('open', '1d', False), ('closed', None, True)])
@pytest.mark.parametrize('by_hand', [False, True])
def test_the_bars_around_a_passed_day_decide_only_when_the_register_is_silent(register, hand, answer, later, closed, by_hand):
    """TUE has no bar. WED was open, and Thursday morning is the look."""
    thursday = '2026-12-31'
    for day in ('2026-12-24', '2026-12-25', MON):
        register.bar(day)
    register.quiet = {TUE, WED}
    register.silent = {'20261229', '20261230'} if answer == 'none' else set()
    register.flip = {TUE} if answer == 'closed' else set()
    if later:
        register.bar(WED, interval=later)
    if by_hand:
        register.now = utc(thursday)
        code, out = hand('--day', TUE, '--closed', '--apply')
        assert code == (not closed) and ('CALENDAR_REGISTER' in out) is not closed
        assert ('"calendar-check":"ERROR"' in out) is (answer == 'none')
    else:
        register.look(thursday)
        # The answer for one day is asked once, and WED only when it has no bar either.
        assert register.asked == ['20261231', *([] if later else ['20261230']), '20261229']
    assert register.open(TUE) is not closed and register.open(WED)


def test_a_day_before_the_first_collection_is_not_closed_by_later_bars(register, hand):
    register.silent, register.now = {'20261222'}, utc(WED)
    register.bar(MON)
    assert hand('--day', '2026-12-22', '--closed', '--apply')[0] == 1 and register.open('2026-12-22')
    register.bar('2026-12-21')
    assert hand('--day', '2026-12-22', '--closed', '--apply')[0] == 0


def test_a_passed_day_is_opened_by_hand_only_by_the_register(register, hand):
    register.now, register.silent = utc('2027-01-06'), {'20270101'}
    register.bar('2026-12-31')
    register.bar('2027-01-05')
    assert hand('--day', '2027-01-01', '--open', '--apply')[0] == 1 and not register.open('2027-01-01')
    register.silent, register.flip = set(), {'2027-01-01'}
    assert hand('--day', '2027-01-01', '--open', '--apply')[0] == 0 and register.open('2027-01-01')


@pytest.mark.parametrize('days', [4, 7])
def test_a_pc_that_was_off_over_trading_days_closes_none_and_asks_five_times_at_most(register, days):
    passed = [s.date for s in register.store.cal.sessions if s.date < '2027-01-13']
    register.quiet = set(passed[-days:])
    assert register.look('2027-01-13')['changed'] == [] and not register.pages()
    assert register.asked == ['20270113', *(d.replace('-', '') for d in passed[:-6:-1] if d in register.quiet)]
    assert len(register.asked) == 1+min(days, 5)


# 3. The correction must not disturb anything else

@pytest.mark.parametrize('fails', ['changed store', 'no file'])
def test_a_failed_correction_leaves_the_calendar_and_the_collection(register, monkeypatch, capsys, fails):
    register.flip = {'2027-01-14'}
    register.look()
    stale = register.store
    if fails == 'no file':
        save, left = watch_calendar.save, [1]
        monkeypatch.setattr(watch_calendar, 'save', lambda *a: save(*a) if left and left.pop() else (_ for _ in ()).throw(OSError()))
        register.look(TUE)
        assert not register.open('2027-01-14') and 'OSError' in capsys.readouterr().out
        monkeypatch.setattr(watch_calendar, 'save', save)
        assert register.look(WED)['changed'] == [] and len(register.pages()) == 1
        return
    with stale.write() as db:
        config = dict(stale.config, symbols=['005850', '010060', '010120'])
        db.execute('UPDATE db1_config SET calendar=?,revision=?', (encode(config), watch_calendar.digest(config)))
    register.bar(MON)
    register.now = utc(TUE)
    assert watch_calendar.maintain(stale, register.client(), lambda client: 'fixture', register.path) is stale
    assert 'CALENDAR_CHANGED' in capsys.readouterr().out and register.open('2027-01-14')
    assert json.loads(register.path.read_text())['changed'][0]['stuck']     # told, and tried again tomorrow
    register.store = Store(stale.root)
    register.look(WED)
    assert not register.open('2027-01-14') and register.store.config['symbols'][-1] == '010120'


def test_nothing_is_half_written(register, monkeypatch):
    register.flip = {'2027-01-14'}
    register.look()
    before = register.store.rev
    with register.store.write() as db:
        db.execute("CREATE TRIGGER stop BEFORE UPDATE ON db1_config BEGIN SELECT RAISE(ABORT,'stop'); END")
    register.look(TUE)
    assert Store(register.store.root).rev == before and register.pages() == []


def test_corrected_days_leave_the_record_after_two_weeks(register):
    register.flip = {'2027-01-14'}
    register.look()
    register.look(TUE)
    assert register.look('2027-01-12', '07:29')['corrected'] and not register.look('2027-01-13')['corrected']


@pytest.mark.parametrize('sure', [True, False])
def test_the_days_near_the_end_are_corrected_before_the_extension(register, sure):
    """Less than 30 days are left. The first days of the extension's page are the last stored ones."""
    register.flip = {'2027-02-25'}
    if sure:
        register.path.write_text(encode(dict(version=1, at=utc('2027-02-04'), changed=[
            entry('2027-02-25', False, utc('2027-02-04'))])))
        register.look('2027-02-05')
        assert register.store.cal.last == '2027-03-18' and not register.open('2027-02-25')
        assert [type(page) for _, page in register.pages()] == [dict, list]
    else:
        with pytest.raises(watch_calendar.Fault, match='CONFLICT'):
            register.look('2027-02-05')
        assert not register.pages()
    assert register.asked == ['20270205', '20270223']


@pytest.mark.parametrize('extending', [False, True])
def test_only_a_failed_extension_fails_the_collection(register, monkeypatch, capsys, extending):
    """The morning practice asks for this collection and stops with it (tools/paper_supplement.py)."""
    register.fail = True
    if extending:
        register.now = utc('2027-02-01')
    done = []
    monkeypatch.setattr(sys, 'argv', ['watch_prices', 'sync', '005850'])
    monkeypatch.setattr(watch_prices, 'open_store', lambda *_: register.store)
    monkeypatch.setattr(watch_prices, 'minute_client', register.client)
    monkeypatch.setattr(watch_prices, 'token', lambda client: 'fixture')
    monkeypatch.setattr(watch_prices, 'synchronize', lambda *a: done.append(a[2]) or dict(symbol=a[2]))
    monkeypatch.setitem(sys.modules, 'tools.watch_paper', SimpleNamespace(publish=lambda *a: None))
    if extending:
        with pytest.raises(SystemExit, match='FAILED: calendar'):
            watch_prices.main()
    else:
        watch_prices.main()
    out = capsys.readouterr().out.replace(' ', '')
    assert done == ['005850'] and len(register.asked) == 1+extending
    assert ('"calendar":"ERROR"' in out) is extending and '"calendar-check":"ERROR"' in out


# 4. The phone and the pre-open check

def fault(day, clock='09:20'):
    at = datetime.fromisoformat(f'{day}T{clock}:00+09:00')
    swing_alert.save(swing_health.HOME/'latest.json', dict(at=at.isoformat(), rows={}))
    return swing_alert.health(at).get('health.opening')


def notes(day, clock='09:20', before=None):
    """`before` is the trading day before, here the last day that is no Saturday or Sunday."""
    at = datetime.fromisoformat(f'{day}T{clock}:00+09:00')
    before = before or next(d for d in (at.date()-timedelta(days=n) for n in range(1, 4)) if d.weekday() < 5).isoformat()
    return swing_alert.corrected_days(at, datetime.fromisoformat(before+'T08:00:00+09:00'))


def test_a_day_that_corrects_itself_is_told_once_as_a_reminder(register, private):  # noqa: F811
    register.flip = {'2027-01-14'}
    register.look()
    assert fault(MON, '17:20') is None and notes(MON, '17:20') == [] and fault(TUE, '07:00') is None
    register.look(TUE)
    assert fault(TUE) is None and notes(TUE) == notes(TUE, '23:59') == [
        '거래소가 1/14을 쉬는 날로 바꿔 저장한 개장일을 고쳤습니다. 그날은 매매하지 않습니다.']
    assert notes(WED, '08:00') == [] and fault(WED) is None and notes(TUE, '07:29') == []


def test_the_reminder_for_an_opened_and_for_a_passed_day(register):
    register.flip = {'2027-01-01', TUE}
    register.quiet = {TUE}
    register.look(TUE)
    register.look(WED)
    assert notes(WED) == ['12/29에 거래소가 쉰 것을 확인해 저장한 개장일을 고쳤습니다.',
                          '거래소가 1/1을 여는 날로 바꿔 저장한 개장일을 고쳤습니다. 그날도 매매합니다.']
    for text in notes(WED):
        assert swing_alert.clean(text) == text


@pytest.mark.parametrize('damage', ['{', '[]', '{"corrected":3}', '{"corrected":[{}]}', None])
def test_a_damaged_record_has_no_reminder_and_stops_no_check(register, damage):
    if damage:
        register.path.write_text(damage)
    assert notes(MON) == []


def test_a_day_for_a_person_is_a_fault_until_it_is_settled(register, private):  # noqa: F811
    register.flip = {'2027-01-01', '2027-01-12', '2027-01-13', '2027-01-14', '2027-01-15'}
    register.look()
    text = ('거래소 개장일이 저장한 달력과 다릅니다(1/1 개장으로 바뀜, 1/12 휴장으로 바뀜, 1/13 휴장으로 바뀜 외 2일).'+BY_HAND)
    assert fault(TUE) == text and swing_alert.clean(text) == text and notes(TUE) == []
    assert fault('2027-01-15') == '거래소 개장일이 저장한 달력과 다릅니다(1/15 휴장으로 바뀜).'+BY_HAND+' '+OLD
    register.flip = set()
    register.look(TUE)
    assert fault(TUE) is None


def test_a_passed_day_for_a_person_stays_a_fault(register, private):  # noqa: F811
    register.flip = register.quiet = {'2027-01-04'}
    register.look('2027-01-04')
    register.look('2027-01-05')
    text = '거래소 개장일이 저장한 달력과 다릅니다(1/4 휴장으로 바뀜).'+BY_HAND
    assert fault('2027-01-05') == text
    register.look('2027-01-06')
    assert fault('2027-01-06') == text


def test_an_entry_of_the_old_version_is_told_as_before(register, private):  # noqa: F811
    register.path.write_text(encode(dict(version=1, at=utc(MON), changed=[dict(date='2027-01-14', stored=True, now=False)])))
    assert fault(TUE) == '거래소 개장일이 저장한 달력과 다릅니다(1/14 휴장으로 바뀜).'+BY_HAND
    assert notes(TUE) == []
    register.path.write_text('{')
    assert fault(TUE) is None


def test_a_comparison_that_is_older_than_five_days_is_told(register, private):  # noqa: F811
    assert fault('2027-01-15') is None                      # never compared: nothing to tell
    register.look()                                         # 12/28 17:00
    assert fault('2027-01-02', '17:00') is None
    assert fault('2027-01-02', '17:01') == OLD


@pytest.mark.parametrize('before,written,told', [
    ('2027-01-04', '2027-01-05T07:30', True), ('2027-01-04', '2027-01-04T07:30', False),
    ('2027-01-04', '2027-01-04T16:00', True),           # after the reminder of that day
    ('2026-12-31', '2027-01-01T07:30', True),           # on a closed weekday
    ('2027-01-04', '2027-01-05T10:02', False)])         # not yet written
def test_the_monitor_sends_the_reminder_once(register, desk, clock, monkeypatch, tmp_path, before, written, told):  # noqa: F811
    day = '2027-01-05'
    monkeypatch.setattr(watch_prices, 'Store', lambda _: SimpleNamespace(cal=SimpleNamespace(sessions=[
        SimpleNamespace(date=d) for d in ('2026-12-30', before, day, '2027-01-06')])))
    monkeypatch.setattr(swing_alert, 'SERVICE_END', tmp_path/'service-end')
    monkeypatch.setattr(swing_events, 'review_due', lambda *_: None)
    now = datetime.fromisoformat(day+'T10:01:00+09:00')
    register.path.write_text(encode(dict(version=1, at=utc(day), changed=[], corrected=[
        dict(date='2027-01-14', opened=False, at=utc(*written.split('T')))])))
    fine(desk, now)
    sent = clock.run('monitor', '10:01:00')[1]
    if not told:
        assert not any('개장일' in text for text in sent)
        return
    text = sent[-1]
    assert text.split('\n', 1)[1] == '[안내] 거래소가 1/14을 쉬는 날로 바꿔 저장한 개장일을 고쳤습니다. 그날은 매매하지 않습니다.'
    fine(desk, now+timedelta(minutes=1))
    assert not clock.run('monitor', '10:02:00')[1]


@pytest.mark.parametrize('at,changed,closed', [
    ('2026-12-23', [('2026-12-23', False)], True), ('2026-12-22', [('2026-12-23', False)], False),
    ('2026-12-23', [('2026-12-23', True)], False), ('2026-12-23', [('2026-12-24', False)], False),
    ('2026-12-23', [], False), (None, None, False), ('damaged', None, False)])
def test_the_pre_open_check_stops_new_buys_on_a_day_that_closed_too_late(case, monkeypatch, tmp_path, at, changed, closed):  # noqa: F811
    monkeypatch.setattr(swing_health.watch, 'HOME', tmp_path)
    before = case.run()
    assert before['decision'] == 'GO'
    if at:
        (tmp_path/'calendar-check.json').write_text('{' if changed is None else encode(dict(
            version=1, at=utc(at), changed=[entry(d, now, utc(at)) for d, now in changed])))
    doc = case.run()
    session = row(doc, 'session')
    assert (session['ok'] is False) is closed is (doc['decision'] == 'NO_GO')
    if closed:
        assert session['reason'] == '증권사의 개장일 안내에 따르면 오늘은 거래소가 쉬는 날입니다.'
    assert [c for c in doc['checks'] if c['id'] != 'session'] == [c for c in before['checks'] if c['id'] != 'session']


@pytest.mark.parametrize('seen,hit,before,ok', [
    ('2026-12-22', None, 0, True), ('2026-12-22', None, -1000, False), ('2026-12-22', 'TOTAL', 0, False),
    ('2026-12-21', None, 0, None)])     # an open day without a price stays unknown
def test_the_result_before_a_day_off_stands(case, monkeypatch, seen, hit, before, ok):  # noqa: F811
    """12/22 was run as an open day and saw no price. The corrected calendar goes from 12/21 to 12/23."""
    def last(root, day, **_):
        date, total, reached = (seen, None, hit) if day == '2026-12-23' else (day, before, None)
        return dict(date=date, position=None, openOrders=[], pnl=dict(day=None, total=total),
                    limits=dict(totalLoss=1000, dayLoss=500, hit=reached))
    monkeypatch.setattr(swing_health, 'calendar_info', lambda now: (
        '2026-12-21', dict(date='2026-12-23', open='09:00', close='15:30'), None))
    monkeypatch.setattr(swing_preflight, 'last_live', last)
    assert row(case.run(), 'loss_limit')['ok'] is ok


@pytest.mark.parametrize('alone', [False, True])
def test_the_phone_names_the_day_off_and_misses_no_price(desk, monkeypatch, tmp_path, alone):  # noqa: F811
    monkeypatch.setattr(swing_health.watch, 'HOME', tmp_path)
    off = '[장전 판정] 증권사의 안내에 따르면 오늘은 거래소가 쉬는 날입니다. 새로 사지 않습니다.'
    tickers = (OCI,) if alone else (OCI, SL)
    if not alone:
        desk.join(SL)
    desk.hold(OCI)

    def morning(clock, connected=True):
        fine(desk, at(clock), *tickers)
        for ticker in tickers:
            swing_alert.save(desk.folder(ticker)/DAY/'preflight.json', dict(
                date=DAY, at=DAY+'T08:46:10+09:00', decision='NO_GO',
                checks=[dict(id='alert', ok=True, reason='x'), dict(id='session', ok=False, reason='x')]))
        nothing = dict(receivedAt=None, tradeAt=None, bookAt=None, price=None)
        desk.feed(at(clock), connected=connected, oci=nothing, sl=nothing)
        # The shares were bought in a made-up yesterday without an end. That line is not the matter here.
        return [line for text in desk.look(at(clock)) for line in body(text).split('\n') if '지난 거래일(1/4)' not in line]
    (tmp_path/'calendar-check.json').write_text(encode(dict(version=1, at=utc(DAY), changed=[entry(DAY, False, utc(DAY))])))
    assert morning('09:05:00') == ([off] if alone else ['[OCI홀딩스] '+off, '[에스엘] '+off])
    assert not [key for key in swing_alert.load()['active'] if 'feed' in key]
    # A lost connection is still a fault. Yesterday's look says nothing about today.
    assert '끊겼습니다' in ''.join(morning('09:06:00', connected=False))
    (tmp_path/'calendar-check.json').write_text(encode(dict(
        version=1, at=utc('2027-01-04'), changed=[entry(DAY, False, utc('2027-01-04'))])))
    assert '실행 금지' in ''.join(morning('09:12:00'))
    assert len([key for key in swing_alert.load()['active'] if 'feed' in key]) == len(tickers)


# 5. By hand

@pytest.fixture
def hand(register, monkeypatch, capsys):
    monkeypatch.setattr(watch_prices, 'minute_client', register.client)
    monkeypatch.setattr(watch_prices, 'token', lambda client: 'fixture')

    def run(*argv):
        monkeypatch.setattr(sys, 'argv', ['watch_calendar', *argv])
        code = watch_calendar.main()
        return code, capsys.readouterr().out.strip()
    return run


def test_a_stuck_day_is_corrected_by_hand(register, hand, private):  # noqa: F811
    register.flip = {'2027-01-12', '2027-01-13', '2027-01-14'}
    register.look()
    first, register.now = register.now, utc(TUE)
    shown = dict(day='2027-01-13', stored=True, now=False, sessions=[49, 48], written=False)
    assert hand('--day', '2027-01-13', '--closed') == (0, encode(shown))
    assert register.open('2027-01-13') and register.asked[1:] == ['20270113']
    assert hand('--day', '2027-01-13', '--closed', '--apply') == (0, encode(dict(shown, written=True)))
    assert not register.open('2027-01-13') and register.pages()[0][1]['first'] == first
    look = json.loads(register.path.read_text())
    assert [r['date'] for r in look['changed']] == ['2027-01-12', '2027-01-14'] and look['at'] == first
    assert notes(TUE)[0].startswith('거래소가 1/13을 쉬는 날로')
    assert hand('--day', '2027-01-13', '--closed', '--apply')[1].endswith('CALENDAR_UNCHANGED')
    register.flip = set()
    assert hand('--day', '2027-01-13', '--open', '--apply')[0] == 0 and register.open('2027-01-13')


@pytest.mark.parametrize('day,state,at,code', [
    ('2027-01-14', '--closed', '08:00', 'CALENDAR_HOURS'), ('2027-01-14', '--closed', '15:44', 'CALENDAR_HOURS'),
    ('2027-01-14', '--open', '07:30', 'CALENDAR_UNCHANGED'), ('2027-01-09', '--open', '07:30', 'CALENDAR_WEEKEND'),
    ('2027-01-04', '--closed', '07:30', 'CALENDAR_SPECIAL'), ('2027-03-04', '--closed', '07:30', 'CALENDAR_COVERAGE'),
    (TUE, '--closed', '07:30', 'CALENDAR_TODAY'), (MON, '--closed', '07:30', 'CALENDAR_BARS'),
    ('2027-01-14', '--closed', '07:30', 'CALENDAR_REGISTER')])
def test_by_hand_refuses(register, hand, day, state, at, code):
    register.now = utc(TUE, at)
    register.bar(MON)
    if code != 'CALENDAR_REGISTER':
        register.flip = {day}
    assert hand('--day', day, state, '--apply') == (1, 'CALENDAR_CORRECTION_FAILED '+code)
    assert not register.pages() and len(register.asked) == (code == 'CALENDAR_REGISTER')


def test_by_hand_waits_for_nobody_and_takes_a_passed_day_without_bars(register, hand):
    register.flip, register.now = {TUE}, utc(WED)
    with (register.path.parent/'watch-prices.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        assert hand('--day', TUE, '--closed', '--apply') == (1, 'CALENDAR_CORRECTION_FAILED BlockingIOError')
    assert hand('--day', TUE, '--closed', '--apply')[0] == 0 and not register.open(TUE)
    assert not register.path.exists()                       # no look yet: the next one makes the record
