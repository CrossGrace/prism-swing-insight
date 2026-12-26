from datetime import datetime
import socket

import pytest

from tools import swing_session as jobs


def at(time):
    return datetime.fromisoformat('2027-01-04T'+time+'+09:00')


def test_calendar():
    session = dict(date='2027-01-04', open='10:00', close='15:30')
    assert jobs.window('feed', at('08:45'), None) is None
    assert jobs.window('feed', at('08:45'), session) == (at('09:45'), at('15:30'))
    assert jobs.window('practice', at('08:51'), session) == (at('09:51'), at('15:30'))
    with pytest.raises(ValueError):
        jobs.window('practice', at('08:51'), dict(session, date='2027-01-05'))
    with pytest.raises(ValueError):
        jobs.window('feed', at('08:51'), dict(session, close='09:00'))


def test_notify(tmp_path, monkeypatch):
    with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as monitor:
        path = str(tmp_path/'notify')
        monitor.bind(path)
        monitor.settimeout(1)
        monkeypatch.setenv('NOTIFY_SOCKET', path)
        jobs.watchdog()
        assert monitor.recv(128) == b'WATCHDOG=1'


def test_unit_pins_release_and_isolates_practice(tmp_path):
    from tools.swing_services.units import render
    render(tmp_path, 'a'*40)
    for job, clock in [('feed','08:45'), ('practice','08:51')]:
        base = tmp_path/('prism-oci-'+job)
        service = base.with_suffix('.service').read_text()
        assert ('RestrictAddressFamilies=AF_UNIX' in service) == (job == 'practice')
        assert 'a'*40 in service and 'origin/release' not in service
        assert 'RestartPreventExitStatus=2 3 4 5 6' in service
        assert clock in base.with_suffix('.timer').read_text()


def test_scheduled_units_keep_live_separate(tmp_path):
    from tools.swing_services.units import render
    render(tmp_path, 'b'*40)
    for name in ('live','practice','preflight','report','monitor','flows'):
        service = (tmp_path/f'prism-oci-{name}.service').read_text()
        assert 'Wants=prism-oci-live' not in service
        assert 'b'*40+' '+name in service
    assert 'Restart=no' in (tmp_path/'prism-oci-preflight.service').read_text()
    session = dict(date='2027-01-04', open='10:00', close='15:30')
    assert jobs.window('preflight',at('08:46'),session) == (at('09:46'),at('10:00'))
    assert jobs.window('flows',at('15:45'),session)[0] == at('15:40')


def test_daily_requires_every_minute_and_reconciliation():
    from tools.swing_daily import summarize
    session = dict(date='2027-01-04', open='09:00', close='15:30')
    events = [dict(type='observed', minute=i) for i in range(540,920)]
    events += [dict(type='reconcile',ok=True),dict(type='session_end')]
    for i,e in enumerate(events,1):
        e.update(seq=i,at=at('15:30').isoformat(),book='DRY_RUN/r4')
    assert summarize(events, session, False)['state']=='COMPLETE'
    assert summarize(events, session, True)['state']=='MISSING'
    events[0]['minute']=541
    assert summarize(events, session, False)['state']=='REVIEW'


def test_auction_alert_requires_depth(tmp_path,monkeypatch):
    import json
    from tools import swing_alert
    path = tmp_path/'feed'
    monkeypatch.setattr(swing_alert,'FEED',path)
    stamp = at('15:24').isoformat()
    row = dict(bookAt=stamp,vi=None,halted=False,bid1=100,bidQty1=1,ask1=101,askQty1=1)
    data = dict(at=stamp,connected=True,symbols={'010060':row},
                session=dict(date='2027-01-04',continuousEnd='15:20',close='15:30'))
    path.write_text(json.dumps(data))
    assert not swing_alert.feed(at('15:24'))
    row['bid1']=0
    path.write_text(json.dumps(data))
    assert swing_alert.feed(at('15:24'))


def test_expiry_uses_trading_days():
    from types import SimpleNamespace
    from tools import swing_events
    days=[SimpleNamespace(date=f'2026-12-{i:02d}') for i in range(16,31)]
    assert not swing_events.review_due(days,'2026-12-19')
    assert swing_events.review_due(days,'2026-12-20')


def test_the_review_of_another_live_stock_may_end_first(monkeypatch):
    from types import SimpleNamespace
    from tools import swing_events
    days, both = [SimpleNamespace(date=f'2027-01-{i:02d}') for i in range(4, 30)], ['010060', '005850']
    monkeypatch.setitem(swing_events.CALENDAR, 'through', '2027-02-04')
    monkeypatch.setitem(swing_events.CALENDAR, 'stocks', {
        '005850': {'from': '2026-12-26', 'through': '2027-01-20', 'noBuyDates': {}}})
    assert swing_events.review_due(days, '2027-01-09', both) is None
    assert swing_events.review_due(days, '2027-01-10', both) == '2027-01-20'
    assert swing_events.review_due(days, '2027-01-10') is None
    assert swing_events.review_due([], '2027-01-10', both[:1]) == '2027-02-04'


@pytest.fixture
def cut(tmp_path, monkeypatch):
    """The last day of both stocks closed one hour later than today and has a record but no report."""
    from types import SimpleNamespace
    from tools import swing_alert, swing_daily, swing_health
    days = {'2026-12-29': dict(date='2026-12-29', open='10:00', close='16:30'), '2026-12-30': dict(date='2026-12-30', open='09:00', close='15:30'),
            '2027-01-04': dict(date='2027-01-04', open='10:00', close='15:30')}

    def info(now):
        day = now.date().isoformat()
        return max((d for d in days if d < day), default=None), days.get(day), None
    monkeypatch.setattr(swing_health, 'calendar_info', info)
    monkeypatch.setattr(swing_alert, 'LIVE', tmp_path/'oci')
    made, real = [], swing_daily.report_late

    def spy(root, session, now, paper):
        made.append((root.name, session, paper))
        real(root, session, now, paper)
    monkeypatch.setattr(swing_daily, 'report_late', spy)
    other = SimpleNamespace(root=tmp_path/'other', ticker='005850', name='에스엘')

    def record(name, day):
        folder = tmp_path/name/day
        folder.mkdir(parents=True)
        (folder/'events.jsonl').write_text('{"seq":1,"at":"%sT10:01:00+09:00","book":"LIVE/r5","type":"reconcile","ok":true,"problems":[]}\n' % day)
        return folder/'daily.json'
    return SimpleNamespace(days=days, made=made, other=other, record=record, root=tmp_path,
                           run=lambda time: jobs.late_reports([other], at(time), days['2027-01-04']))


def test_the_missed_report_waits_for_the_open_and_uses_the_hours_of_its_day(cut):
    from tools import swing_daily
    for name in ('oci', 'other'):
        cut.record(name, '2026-12-29')
    cut.record('oci', '2027-01-04')     # of today
    cut.run('09:59')
    assert cut.made == []
    cut.run('10:00')
    assert [(name, session) for name, session, _ in cut.made] == [('oci', cut.days['2026-12-29']), ('other', cut.days['2026-12-29'])]
    assert cut.made[0][2] == swing_daily.PAPER and cut.made[1][2] == jobs.paper_of(cut.other)
    assert not (cut.root/'oci/2027-01-04/daily.json').exists()


def test_after_two_days_off_the_day_with_a_record_gets_its_report_once(cut):
    """The PC went off on 12/29 and came back on 1/4. Each stock has its own last day."""
    import json
    first, second = cut.record('oci', '2026-12-29'), cut.record('other', '2026-12-30')
    (cut.root/'oci/2026-12-30').mkdir()     # a folder without a record gets nothing
    cut.run('10:00')
    assert [json.loads(path.read_text())['late'] for path in (first, second)] == [True, True]
    assert [(name, session['date']) for name, session, _ in cut.made] == [('oci', '2026-12-29'), ('other', '2026-12-30')]
    before = first.read_bytes(), second.read_bytes()
    cut.run('10:01')
    assert len(cut.made) == 2 and before == (first.read_bytes(), second.read_bytes())
    assert list((cut.root/'oci/2026-12-30').iterdir()) == []


def test_a_last_day_with_its_report_is_left_alone(cut):
    old, last = cut.record('oci', '2026-12-29'), cut.record('oci', '2026-12-30')
    last.write_text('the report of the day')
    cut.run('10:00')
    assert cut.made == [] and last.read_text() == 'the report of the day' and not old.exists()


def test_a_missed_report_that_fails_never_stops_the_monitor(cut, monkeypatch, capsys):
    from tools import swing_daily, swing_health
    paths = [cut.record(name, '2026-12-29') for name in ('oci', 'other')]
    spy = swing_daily.report_late

    def fails(root, *rest):
        if root.name == 'oci':
            raise OSError('disk')
        spy(root, *rest)
    monkeypatch.setattr(swing_daily, 'report_late', fails)
    cut.run('10:00')
    assert [path.exists() for path in paths] == [False, True]
    monkeypatch.setattr(swing_health, 'calendar_info', lambda _: {}['calendar'])
    cut.run('10:01')
    assert len(cut.made) == 1 and capsys.readouterr().err.count('late report failed') == 2


def test_the_monitor_makes_the_missed_report(cut, monkeypatch):
    from types import SimpleNamespace
    from tools import swing_alert, swing_events, watch_prices
    for name in ('oci', 'other'):
        cut.record(name, '2026-12-29')
    monkeypatch.setattr(jobs, 'wait_until', lambda start: at('10:00'))
    monkeypatch.setattr(jobs, 'datetime', type('Clock', (datetime,), dict(now=classmethod(lambda cls, zone=None: at('10:00')))))
    monkeypatch.setattr(jobs, 'recorded', lambda: [cut.other])
    monkeypatch.setattr(jobs, 'active', lambda _: True)
    monkeypatch.setattr(jobs, 'enabled', lambda _: True)
    monkeypatch.setattr(watch_prices, 'Store', lambda _: SimpleNamespace(cal=SimpleNamespace(sessions=[])))
    monkeypatch.setattr(swing_events, 'review_due', lambda *_: False)
    monkeypatch.setattr(swing_alert, 'stocks', lambda _: [None])
    monkeypatch.setattr(swing_alert, 'faults', lambda _: {})
    monkeypatch.setattr(swing_alert, 'channel', lambda: 'off')
    assert jobs.main('monitor') == 0
    assert [name for name, *_ in cut.made] == ['oci', 'other']
