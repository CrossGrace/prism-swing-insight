"""Rare conditions that nobody told the user about: a day the PC was off, and an opening day that was changed.

Made-up data and clocks. No network, no broker, no systemd.
"""
from datetime import date, datetime, timedelta, timezone
import json
import shutil
import sys
from types import SimpleNamespace

import pytest

from tests.test_swing_alert import private  # noqa: F401
from tests.test_swing_live_comes_back import pc  # noqa: F401
from tests.test_swing_live_executor import fake_live, market  # noqa: F401
from tests.test_swing_live_many import (DAY, NEXT, OCI, SL, THIRD, below, damage, two, world)  # noqa: F401
from tests.test_swing_live_sell_path import holding
from tests.test_watch_prices import store  # noqa: F401
from tools import swing_alert, swing_health, swing_live_executor as live, swing_live_r5 as r5, watch_calendar, watch_prices
from tools.swing_live_ledger import control
from tools.swing_live_policy import R4

OLD = '거래소 개장일을 닷새 넘게 다시 확인하지 못했습니다.'
REST = ' 손절과 매도 판단이 없었습니다. 남은 주식은 오늘 이어서 관리합니다.'


# 1. The last trading day did not reach its close

@pytest.fixture
def days(market, pc, monkeypatch):  # noqa: F811
    """Trading days from Monday to Friday. `shut` holds the holidays, `hours` the days with other hours."""
    box = SimpleNamespace(shut=set(), hours={})

    def opened(day):
        return day.weekday() < 5 and day.isoformat() not in box.shut

    def info(now):
        day = now.date()
        before = next(d for d in (day-timedelta(days=n) for n in range(1, 30)) if opened(d)).isoformat()
        start, close = box.hours.get(day.isoformat(), ('09:00', '15:30'))
        return before, dict(date=day.isoformat(), open=start, close=close) if opened(day) else None, None
    monkeypatch.setattr(swing_health, 'calendar_info', info)
    return box


def stop(ex, clock):
    """The last record of an executor that ended with the PC."""
    ex.publish(None, ex.clock().replace(hour=int(clock[:2]), minute=int(clock[3:]), second=0))


def morning(market, pc, day):  # noqa: F811
    market.now = datetime.fromisoformat(day+'T08:46:00+09:00')
    return told(pc.monitor())


def told(sent):
    return [line for text in sent for line in text.split('\n') if '지난 거래일' in line]


def test_a_day_that_was_cut_short_is_told_once(market, pc, days, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    stop(ex, '13:20')
    assert morning(market, pc, '2026-12-24') == [
        '[안내] 지난 거래일(12/23)에 실전 프로그램이 13:20까지만 돌았습니다. 그 뒤로는'+REST]
    # The next checks say nothing more, also when the shares are gone.
    assert not told(pc.monitor(minute=47)) and not told(pc.monitor(hour=15, minute=10))
    monkeypatch.setattr(swing_alert, 'last_day', lambda *_: {})
    assert not any('지난 거래일' in text for text in pc.monitor(hour=15, minute=11))


@pytest.mark.parametrize('shut,day,name', [
    ((), '2026-12-25', '12/24'),
    (('2026-12-25',), '2026-12-28', '12/24'),           # a holiday and a weekend in between
    (('2026-12-24',), '2026-12-28', '12/25')])          # Friday was missed, today is Monday
def test_a_whole_day_that_was_missed_is_told(market, pc, days, monkeypatch, shut, day, name):  # noqa: F811
    ex = holding(market, monkeypatch)
    ex.ledger.log('session_end')
    days.shut.update(shut)
    assert morning(market, pc, day) == [
        f'[안내] 지난 거래일({name})에 실전 프로그램이 돌지 않았습니다. 그날은'+REST]


def test_a_holiday_alone_is_not_a_missed_day(market, pc, days, monkeypatch):  # noqa: F811
    stop(holding(market, monkeypatch), '13:20')
    days.shut.update(('2026-12-24', '2026-12-25'))
    assert '(12/23)' in morning(market, pc, '2026-12-28')[0]


@pytest.mark.parametrize('case', ['ended', 'after the close', 'halted', 'nothing left', 'practice'])
def test_other_days_are_quiet(market, pc, days, monkeypatch, case):  # noqa: F811
    if case == 'practice':
        ex = market.start()
        ex.tick()
        market.tick(ex, 158000)
        assert ex.s.qty
    elif case == 'nothing left':
        ex, _ = fake_live(market, monkeypatch, R4)
        ex.tick()
        for o in ex.s.open():
            ex.ledger.log('closed', id=o.id, state='cancelled')
        assert ex.s.session and not ex.s.qty and not ex.s.open()
    else:
        ex = holding(market, monkeypatch)
    at = datetime.fromisoformat('2026-12-24T08:46:00+09:00')
    stop(ex, '13:20')
    assert bool(swing_alert.last_day(at, '2026-12-23')) is (case not in ('practice', 'nothing left'))
    if case == 'ended':
        ex.ledger.log('session_end')
    if case == 'halted':
        ex.ledger.log('halt', reason='MISMATCH')
    stop(ex, '15:31' if case == 'after the close' else '13:20')
    assert morning(market, pc, '2026-12-24') == []


def cut(ran):
    return (f'[장애] 오늘 실전 프로그램이 {ran}까지만 돌았습니다. 그 뒤로는 손절과 매도 판단이 없었습니다. '
            '가진 주식은 다음 거래일 아침부터 이어서 관리합니다.')


def tonight(pc, *clocks):  # noqa: F811
    """What the monitor says about today at these times."""
    return [text for clock in clocks for sent in pc.monitor(hour=int(clock[:2]), minute=int(clock[3:]))
            for text in sent.split('\n') if '오늘 실전 프로그램' in text]


@pytest.fixture
def evening(market, pc, days, monkeypatch):  # noqa: F811
    """The executor of the day bought and ended with the PC at 12:59. `unit` is the state of its service."""
    ex, unit = holding(market, monkeypatch), {'ActiveState': 'inactive'}
    monkeypatch.setattr(swing_alert, 'unit_state', lambda *_: unit)
    stop(ex, '12:59')
    pc.running.clear()
    return SimpleNamespace(ex=ex, unit=unit)


def test_a_day_that_was_cut_short_is_told_that_evening_and_the_next_morning(market, pc, evening):  # noqa: F811
    assert tonight(pc, '15:31', '15:32') == []
    assert tonight(pc, '15:33', '15:34', '20:50', '23:59') == [cut('12:59')]
    assert morning(market, pc, '2026-12-24') == [
        '[안내] 지난 거래일(12/23)에 실전 프로그램이 12:59까지만 돌았습니다. 그 뒤로는'+REST]


def test_the_evening_message_is_never_taken_back(pc, evening):  # noqa: F811
    assert tonight(pc, '20:50') == [cut('12:59')]
    evening.ex.ledger.log('session_end')
    assert pc.monitor(minute=51) == []


def test_an_open_order_without_shares_is_told_too(market, pc, days, monkeypatch):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    monkeypatch.setattr(swing_alert, 'unit_state', lambda *_: {})
    ex.tick()
    assert ex.s.open() and not ex.s.qty
    stop(ex, '12:59')
    assert tonight(pc, '20:50') == [cut('12:59')]


@pytest.mark.parametrize('case', ['ended', 'after the close', 'halted', 'nothing left', 'practice', 'failing', 'unreadable', 'running'])
def test_other_evenings_are_quiet(market, pc, evening, case):  # noqa: F811
    path = evening.ex.folder/'status.json'
    if case == 'ended':
        evening.ex.ledger.log('session_end')
    elif case == 'after the close':
        stop(evening.ex, '15:30')
    elif case == 'halted':
        evening.ex.ledger.log('halt', reason='MISMATCH')
    elif case == 'nothing left':
        shutil.rmtree(evening.ex.folder)
        evening.ex.folder.mkdir()
        live.save(path, dict(date=evening.ex.day, mode='LIVE', at=evening.ex.day+'T12:59:00+09:00'))
    elif case == 'unreadable':
        path.write_text('{')
    elif case == 'running':
        evening.unit['ActiveState'] = 'active'
    else:
        live.save(path, dict(control(path), **(dict(mode='DRY_RUN') if case == 'practice' else dict(failing=True))))
    assert tonight(pc, '20:50') == []


def test_a_stop_that_was_told_during_the_session_is_not_told_again(pc, evening):  # noqa: F811
    sent = pc.monitor(hour=13, minute=0)+pc.monitor(hour=13, minute=5)
    assert any('실행기가 중지되었습니다' in text for text in sent)
    assert tonight(pc, '15:30', '15:33', '20:50') == []


@pytest.mark.parametrize('clock', ['12:30', '12:59'])
def test_an_earlier_stop_does_not_hide_that_the_pc_went_off(pc, evening, clock):  # noqa: F811
    """It ran again after that message, or the PC went off right after it: nobody has told the time."""
    with swing_alert.record() as state:
        state['deliveries'] = [dict(at=f'{evening.ex.day}T{clock}:30+09:00', kind='critical', keys=['live.executor'], delivered=True)]
    assert tonight(pc, '20:50', '20:51') == [cut('12:59')]


def test_an_unsent_evening_message_is_tried_again(pc, evening, monkeypatch):  # noqa: F811
    good = swing_alert.ops_alert.send_ops_alert_sync
    monkeypatch.setattr(swing_alert.ops_alert, 'send_ops_alert_sync', lambda text: False)
    now = datetime.fromisoformat(evening.ex.day+'T20:50:00+09:00')
    assert not swing_alert.update(swing_alert.faults(now), now)
    monkeypatch.setattr(swing_alert.ops_alert, 'send_ops_alert_sync', good)
    assert tonight(pc, '20:51', '20:52') == [cut('12:59')]


def test_the_close_is_that_of_the_day_itself(market, pc, days, monkeypatch):  # noqa: F811
    days.hours['2026-12-23'] = '10:00', '16:30'
    ex, at = holding(market, monkeypatch), datetime.fromisoformat('2026-12-24T08:46:00+09:00')
    stop(ex, '16:30')
    assert swing_alert.last_day(at, '2026-12-23') == {}
    stop(ex, '15:45')
    assert '15:45까지만' in morning(market, pc, '2026-12-24')[0]


@pytest.mark.parametrize('damage', ['missing', 'unreadable', 'no time'])
def test_a_day_without_its_last_record_has_no_time(market, pc, days, monkeypatch, damage):  # noqa: F811
    ex = holding(market, monkeypatch)
    stop(ex, '13:20')
    path = ex.folder/'status.json'
    if damage == 'missing':
        path.unlink()
    else:
        path.write_text('{' if damage == 'unreadable' else '{}')
    assert morning(market, pc, '2026-12-24') == [
        '[안내] 지난 거래일(12/23)에 실전 프로그램이 마감까지 돌지 못했습니다. 그 뒤로는'+REST]


def test_a_damaged_ledger_does_not_stop_the_other_alerts(market, pc, days, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    stop(ex, '13:20')
    market.now = datetime.fromisoformat('2026-12-24T08:46:00+09:00')
    assert 'live.lastday' in swing_alert.faults(market.now)
    ex.ledger.path.write_text('damaged\n')
    monkeypatch.setattr(swing_alert, 'health', lambda at: {'health.disk': '디스크'})
    sent = pc.monitor()
    assert any('디스크' in text for text in sent) and not told(sent)


# 2. The register changes a day that is already saved

@pytest.fixture
def register(store, monkeypatch, tmp_path):  # noqa: F811
    """A calendar saved through February 2027, and the register's answer from tomorrow on."""
    box = SimpleNamespace(now='2026-12-28T08:00:00.000000+00:00', asked=[], flip=set(), fail=False, drop=None,
                          path=tmp_path/'calendar-check.json')
    first, last = date(2026, 12, 21), date(2027, 2, 26)
    dates = [first+timedelta(days=n) for n in range((last-first).days+1)]
    saved = {d.isoformat() for d in dates if d.weekday() < 5 and d.isoformat() != '2027-01-01'}
    old = store.config['sessions']
    config = dict(store.config, coverage=dict(store.config['coverage'], to=last.isoformat()), sessions=[
        *old, *(dict(date=d, sequence=len(old)+n, open='09:00', close='15:30') for n, d in enumerate(sorted(saved)))])
    box.config = config
    box.store = SimpleNamespace(config=config, cal=watch_calendar.SessionCalendar(config))
    monkeypatch.setattr(watch_calendar, 'now', lambda: box.now)
    monkeypatch.setattr(swing_health.watch, 'HOME', tmp_path)
    monkeypatch.setattr(watch_prices, 'HOME', tmp_path)

    class Client:
        app_key = app_secret = 'fixture'

        def _get_json(self, request):
            box.asked.append(request.full_url)
            if box.fail:
                raise OSError
            start = datetime.strptime(request.full_url.split('BASS_DT=')[1][:8], '%Y%m%d').date()
            page = [start+timedelta(days=n) for n in range(24)]
            rows = [dict(bass_dt=d.strftime('%Y%m%d'), bzdy_yn='Y',
                         opnd_yn='NY'[(d.isoformat() in saved) != (d.isoformat() in box.flip)]) for d in page]
            if box.drop is not None:
                del rows[box.drop]
            return dict(rt_cd='0', msg_cd='KIOK0500', output=rows)

    def run():
        assert watch_calendar.maintain(box.store, Client(), lambda client: 'fixture', box.path) is box.store
        return json.loads(box.path.read_text())
    box.run, box.client = run, Client
    return box


def test_an_unchanged_register_is_asked_once_a_day(register):
    assert register.run() == {'version': 1, 'at': register.now, 'from': '2026-12-29', 'through': '2027-01-21', 'changed': []}
    assert register.path.stat().st_mode & 0o777 == 0o600
    assert len(register.asked) == 1 and 'chk-holiday' in register.asked[0] and 'BASS_DT=20261229' in register.asked[0]
    register.now = '2026-12-28T14:59:00.000000+00:00'       # 23:59 in Seoul
    register.run()
    assert len(register.asked) == 1
    register.now = '2026-12-28T15:01:00.000000+00:00'
    assert register.run()['from'] == '2026-12-30' and len(register.asked) == 2


@pytest.mark.parametrize('at,asked', [
    ('2026-12-28T07:59:59+09:00', 1), ('2026-12-28T08:00:00+09:00', 0), ('2026-12-28T08:46:00+09:00', 0),
    ('2027-01-04T09:51:00+09:00', 0), ('2026-12-28T15:44:59+09:00', 0), ('2026-12-28T15:45:00+09:00', 1)])
def test_a_question_never_takes_the_permission_of_the_live_logins(register, at, asked):
    """The preparation and the executor log in between 08:46 and the close. A second login in the same minute is refused."""
    register.now = datetime.fromisoformat(at).astimezone(timezone.utc).isoformat(timespec='microseconds')
    register.fail = True                                    # nothing was answered yet: the next collection would ask again
    assert watch_calendar.maintain(register.store, register.client(), lambda client: 'fixture', register.path) is register.store
    assert len(register.asked) == asked


def test_changed_days_are_recorded_and_the_calendar_stays(register):
    before = json.dumps(register.config)
    register.flip = {'2027-01-14', '2027-01-01'}
    assert register.run()['changed'] == [dict(date='2027-01-01', stored=False, now=True),
                                         dict(date='2027-01-14', stored=True, now=False)]
    assert json.dumps(register.config) == before


def test_a_failed_question_is_repeated_and_keeps_the_record(register):
    register.flip = {'2027-01-14'}
    before = register.run()
    register.now, register.fail = '2026-12-29T08:00:00.000000+00:00', True
    for _ in range(2):
        assert register.run() == before
    register.fail = False
    assert register.run()['at'] == register.now and len(register.asked) == 4


def test_an_answer_with_a_missing_day_is_refused(register, capsys):
    register.drop = 5
    with pytest.raises(FileNotFoundError):
        register.run()
    assert json.loads(capsys.readouterr().out) == {'calendar-check': 'ERROR', 'reason': 'CALENDAR_SEQUENCE'}


def test_an_extension_needs_no_second_question(register, monkeypatch):
    """Less than 30 days are left. The page of the extension compares the last saved days itself."""
    register.now = '2027-02-01T08:00:00.000000+00:00'
    def extend(config, rows):
        raise ValueError(rows[0]['bass_dt'])
    monkeypatch.setattr(watch_calendar, 'extend', extend)
    with pytest.raises(ValueError, match='20270223'):
        register.run()
    assert len(register.asked) == 1 and not register.path.exists()


@pytest.mark.parametrize('extending', [False, True])
def test_only_a_failed_extension_fails_the_collection(register, monkeypatch, capsys, extending):
    """The morning practice asks for this collection and stops with it (tools/paper_supplement.py)."""
    register.fail = True
    if extending:
        register.now = '2027-02-01T08:00:00.000000+00:00'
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
    assert done == ['005850'] and len(register.asked) == 1
    assert ('"calendar":"ERROR"' in out) is extending and ('"calendar-check":"ERROR"' in out) is not extending


def test_the_alert_names_the_days_ahead(register, private):  # noqa: F811
    def text(day):
        at = datetime.fromisoformat(day+'T09:20:00+09:00')
        swing_alert.save(swing_health.HOME/'latest.json', dict(at=at.isoformat(), rows={}))
        found = swing_alert.health(at).get('health.opening')
        return found and found.removesuffix(' '+OLD)
    assert text('2026-12-29') is None
    register.flip = {'2027-01-14'}
    register.run()
    assert text('2027-01-14') == ('거래소 개장일이 저장한 달력과 다릅니다(1/14 휴장으로 바뀜). '
                                  '그날이 오기 전에 달력을 고쳐야 합니다.')
    assert text('2027-01-15') == OLD
    register.path.unlink()
    register.flip = {'2027-01-01', '2027-01-12', '2027-01-13', '2027-01-14', '2027-01-15'}
    register.run()
    assert '(1/1 개장으로 바뀜, 1/12 휴장으로 바뀜, 1/13 휴장으로 바뀜 외 2일)' in text('2026-12-29')
    register.path.write_text('{')
    assert text('2026-12-29') is None


def test_a_comparison_that_is_older_than_five_days_is_told(register, private):  # noqa: F811
    def text(at):
        swing_alert.save(swing_health.HOME/'latest.json', dict(at=at, rows={}))
        return swing_alert.health(datetime.fromisoformat(at)).get('health.opening')
    assert text('2027-01-15T09:20:00+09:00') is None        # never compared: nothing to tell
    register.run()                                          # 12/28 17:00 in Seoul
    assert text('2027-01-02T17:00:00+09:00') is None
    assert text('2027-01-02T17:01:00+09:00') == OLD


# Several stocks in one process. The real executors write the records of the day, and the next morning reads them.

@pytest.fixture
def pair(world, monkeypatch):  # noqa: F811
    """`world` with the alerts of the next morning. Both stocks are approved, OCI and 에스엘 buy one step each."""
    for name, value in (('LIVE', world.root), ('FEED', world.feed), ('health', lambda _: {})):
        monkeypatch.setattr(swing_alert, name, value)
    monkeypatch.setattr(swing_health, 'calendar_info', world.calendar)

    def tomorrow(day=NEXT, clock='08:46:00'):
        """What the phone would get about the last trading day."""
        found = swing_alert.faults(datetime.fromisoformat(f'{day}T{clock}+09:00'))
        return {k: text for k, text in found.items() if swing_alert.plain(k) == 'live.lastday'}

    def buy(*tickers):
        for n, ticker in enumerate(tickers):
            world.at(f'09:0{n+1}:00', world.move, ticker, below(ticker, 2))

    def evening():
        """Until every executor has ended by itself."""
        for clock in ('15:00:00', '15:29:00', '15:31:59', '15:40:00', '15:59:50', '16:00:10', '16:01:00'):
            world.at(clock)
        return world.run()

    def cut(clock):
        """The PC goes off."""
        world.at(clock)
        assert world.run() is None

    def last(ticker, day=DAY):
        """How the day of one stock ended: whether it was ended, and the time of the last status."""
        status = control(world.cfg(ticker).root/day/'status.json')
        return world.book(ticker, day).state.ended, status and status['at'][11:16]
    world.tomorrow, world.buy, world.evening, world.cut, world.last = tomorrow, buy, evening, cut, last
    return world


def line(name, ran, since='그 뒤로는', day='12/23'):
    return f'[{name}] 지난 거래일({day})에 실전 프로그램이 {ran}. {since}'+REST


def test_a_normal_day_of_two_stocks_is_quiet(pair):
    two(pair)
    pair.buy(OCI, SL)
    assert pair.evening() == 0 and pair.held[OCI] and pair.held[SL]
    assert pair.last(OCI) == pair.last(SL) == (True, '15:32') and pair.tomorrow() == {}


def test_both_stocks_are_told_once_when_the_pc_went_off(pair, monkeypatch, tmp_path):
    two(pair)
    pair.buy(OCI, SL)
    pair.cut('13:20:00')
    assert pair.last(OCI) == pair.last(SL) == (False, '13:20')
    assert pair.tomorrow() == {'live.lastday': line('OCI홀딩스', '13:20까지만 돌았습니다'),
                               'live.lastday@005850': line('에스엘', '13:20까지만 돌았습니다')}
    sent = []
    for name, value in (('HOME', tmp_path/'alerts'), ('channel', lambda: None), ('tested', lambda *_: True)):
        monkeypatch.setattr(swing_alert, name, value)
    monkeypatch.setattr(swing_alert.ops_alert, 'send_ops_alert_sync', lambda text: not sent.append(text))
    for clock in ('08:46', '08:47', '15:10', '15:40'):
        at = datetime.fromisoformat(f'{NEXT}T{clock}:00+09:00')
        swing_alert.update(swing_alert.faults(at), at)
    at += timedelta(minutes=1)
    swing_alert.update({k: v for k, v in swing_alert.faults(at).items() if 'lastday' not in k}, at)
    assert told(sent) == ['[안내] '+line('OCI홀딩스, 에스엘', '13:20까지만 돌았습니다')]
    assert not any('지난 거래일' in text for text in sent[1:])


def test_only_the_stock_with_shares_is_told(pair):
    two(pair, SL=dict(status='VETO', veto=True))
    pair.buy(OCI)
    pair.cut('13:20:00')
    assert pair.held[OCI] and not pair.held[SL] and pair.last(SL) == (False, '13:20')
    assert pair.tomorrow() == {'live.lastday': line('OCI홀딩스', '13:20까지만 돌았습니다')}


def test_only_the_stock_that_was_missed_is_told(pair):
    two(pair)
    pair.buy(OCI, SL)
    assert pair.evening() == 0
    pair.morning(NEXT)
    pair.evening()
    shutil.rmtree(pair.cfg(SL).root/NEXT)
    assert pair.tomorrow(THIRD) == {'live.lastday@005850': line('에스엘', '돌지 않았습니다', '그날은', '12/24')}


def test_a_whole_day_off_is_told_after_the_holiday(pair):
    two(pair)
    pair.buy(OCI, SL)
    pair.evening()
    assert set(pair.tomorrow(THIRD)) == {'live.lastday', 'live.lastday@005850'}
    pair.morning(NEXT)
    pair.evening()
    assert pair.last(OCI, NEXT) == pair.last(SL, NEXT) == (True, '15:32') and pair.tomorrow(THIRD) == {}


def test_a_stock_that_waited_all_day_without_plan_or_shares_is_quiet(pair):
    pair.morning(DAY, (OCI, 35), (SL, 35))
    r5.path(SL, DAY).unlink()
    pair.buy(OCI)
    pair.evening()
    assert pair.book(SL, DAY).state.session is None and pair.last(SL) == (False, '16:00')
    assert pair.last(OCI) == (True, '15:32') and pair.tomorrow() == {}


@pytest.mark.parametrize('cut', [False, True])
def test_a_day_without_new_buys_is_like_any_other(pair, cut):
    two(pair)
    pair.buy(OCI, SL)
    pair.evening()
    pair.morning(NEXT)
    pair.go.clear()         # neither stock may buy, the shares are managed
    pair.cut('13:20:00') if cut else pair.evening()
    assert pair.last(OCI, NEXT) == pair.last(SL, NEXT) == ((False, '13:20') if cut else (True, '15:32'))
    assert set(pair.tomorrow(THIRD)) == ({'live.lastday', 'live.lastday@005850'} if cut else set())


@pytest.mark.parametrize('cut', [False, True])
def test_a_halted_stock_is_quiet_and_the_other_is_not(pair, cut):
    two(pair)
    pair.buy(OCI, SL)
    pair.at('11:00:00', lambda: pair.held.update({SL: 1}))      # one share that the ledger does not know
    pair.cut('13:20:00') if cut else pair.evening()
    assert pair.book(SL, DAY).state.halt and not pair.book(OCI, DAY).state.halt
    assert pair.last(SL)[1] == ('13:20' if cut else '16:00')
    assert set(pair.tomorrow()) == ({'live.lastday'} if cut else set())


def test_a_halt_of_the_next_morning_does_not_hide_the_day_before(pair):
    """That executor closes the orders of the day before and can halt the old ledger."""
    two(pair)
    pair.buy(OCI, SL)
    pair.cut('13:20:00')
    old = pair.book(SL, DAY)
    pair.now = datetime.fromisoformat(NEXT+'T08:50:30+09:00')
    old.log('halt', reason='MISMATCH')
    assert set(pair.tomorrow(clock='08:51:00')) == {'live.lastday', 'live.lastday@005850'}


@pytest.mark.parametrize('failing', [False, True])
def test_a_day_that_never_began(pair, failing):
    """Waiting until the end has been told that day. A program that could not start did not run, whatever its time says."""
    two(pair)
    pair.buy(OCI, SL)
    pair.evening()
    shutil.copytree(pair.cfg(SL).root/DAY, pair.cfg(SL).root/NEXT)
    (pair.cfg(SL).root/NEXT/'events.jsonl').unlink()
    path = pair.cfg(SL).root/NEXT/'status.json'
    live.save(path, dict(control(path), at=NEXT+'T16:00:00+09:00', **(dict(failing=True) if failing else {})))
    found = pair.tomorrow(THIRD)
    assert found.get('live.lastday@005850') == (line('에스엘', '돌지 않았습니다', '그날은', '12/24') if failing else None)


def test_a_stock_without_approval_and_shares_is_not_mentioned(pair):
    assert pair.morning(DAY, (OCI, 35)) == 0
    pair.buy(OCI)
    pair.cut('13:20:00')
    assert pair.tomorrow() == {'live.lastday': line('OCI홀딩스', '13:20까지만 돌았습니다').removeprefix('[OCI홀딩스] ')}


def test_a_damaged_record_of_the_other_stock_is_told_during_the_session(pair):
    two(pair)
    pair.buy(OCI, SL)
    pair.at('09:30:00', damage, pair, SL)
    pair.at('09:30:05', pair.move, SL, below(SL, 4))
    pair.at('09:33:00')
    pair.run()
    text = ('다른 종목의 거래 기록을 읽지 못해 새로 사지 않습니다. 가진 주식의 매도는 계속합니다. '
            'PC에서 기록을 확인하십시오.')
    found = swing_alert.faults(pair.now)
    assert found['live.other'] == '[OCI홀딩스] '+text and 'live.other@005850' not in found
    assert not swing_alert.critical('live.other', True)
    late = pair.now.replace(hour=15, minute=31)
    assert 'live.other' not in swing_alert.faults(late)
    assert swing_alert.recovery('live.other', text, {}, late).startswith('[종료]')


def test_the_evening_names_both_stocks_in_one_line(pair, monkeypatch, tmp_path):
    two(pair)
    pair.buy(OCI, SL)
    pair.cut('13:20:00')
    sent = []
    for name, value in (('HOME', tmp_path/'alerts'), ('channel', lambda: None), ('unit_state', lambda *_: {})):
        monkeypatch.setattr(swing_alert, name, value)
    monkeypatch.setattr(swing_alert.ops_alert, 'send_ops_alert_sync', lambda text: not sent.append(text))
    for clock in ('20:50', '20:51', '23:59'):
        at = datetime.fromisoformat(f'{DAY}T{clock}:00+09:00')
        swing_alert.update(swing_alert.faults(at), at)
    assert [text for text in '\n'.join(sent).split('\n') if '실전 프로그램' in text] == [
        cut('13:20').replace('[장애] ', '[장애] [OCI홀딩스, 에스엘] ')]
