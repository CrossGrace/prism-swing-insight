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
