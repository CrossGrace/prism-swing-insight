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
