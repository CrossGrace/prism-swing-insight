"""Offline clock and fully stubbed launchers for the live preflight window."""
from datetime import datetime, timedelta

import pytest

from tools import swing_session as jobs


def at(time):
    return datetime.fromisoformat('2027-01-04T'+time+'+09:00')


def install_clock(monkeypatch, start):
    class Clock(datetime):
        current = start

        @classmethod
        def now(cls, zone):
            return cls.current

        @classmethod
        def sleep(cls, seconds):
            cls.current += timedelta(seconds=seconds)

    monkeypatch.setattr(jobs, "datetime", Clock)
    monkeypatch.setattr(jobs.time, "sleep", Clock.sleep)
    return Clock


@pytest.mark.parametrize("hour", [9, 10])
def test_preflight_recovers_before_open_without_creating_approval(hour, monkeypatch):
    from tools import swing_health, swing_preflight
    opened = at(f"{hour:02}:00")
    times = []
    session = dict(date="2027-01-04", open=f"{hour:02}:00", close="15:30", continuousEnd="15:20")

    install_clock(monkeypatch, opened-timedelta(minutes=14))
    monkeypatch.setattr(jobs, "watchdog", lambda: None)
    monkeypatch.setattr(jobs, "enabled", lambda job: job == "live")
    monkeypatch.setattr(jobs, "active", lambda job: False)
    monkeypatch.setattr(swing_health, "calendar_info", lambda _: (None, session, None))
    prepared = []
    monkeypatch.setattr(jobs.subprocess, "run", lambda cmd, **kwargs: prepared.append(cmd[-1]))

    def check(now):
        times.append(int((opened-now).total_seconds()/60))
        return dict(date=session["date"], decision="GO" if len(times) == 4 else "NO_GO")

    monkeypatch.setattr(swing_preflight, "run", check)
    assert jobs.main("preflight") == 0
    assert times == [14, 9, 5, 2]
    assert prepared == ["prepare"]


@pytest.mark.parametrize("hour", [9,10])
@pytest.mark.parametrize("case", ["late", "blocked", "exposure", "disabled", "restart"])
def test_live_service_waits_for_preflight_except_for_existing_exposure(hour, case, monkeypatch):
    from tools import swing_live_executor as live, swing_health
    opened = at(f"{hour:02}:00")
    session = dict(date="2027-01-04", open=f"{hour:02}:00", close="15:30", continuousEnd="15:20")
    start = opened + timedelta(minutes=15 if case == "restart" else -9)
    calls, beats = [], []

    Clock = install_clock(monkeypatch, start)
    monkeypatch.setattr(jobs, "watchdog", lambda: beats.append(Clock.current))
    monkeypatch.setattr(jobs, "enabled", lambda job: job == "live" and case != "disabled")
    monkeypatch.setattr(jobs, "active", lambda _: False)
    monkeypatch.setattr(swing_health, "calendar_info", lambda _: (None, session, None))
    monkeypatch.setattr(live, "exposed", lambda *_: case == "exposure")
    monkeypatch.setattr(live, "preflight", lambda now, _: case in ("late", "restart") and
                        now >= opened-timedelta(seconds=90))
    monkeypatch.setattr(live, "main", lambda argv: calls.append((Clock.current, argv)) or 0)
    result = jobs.main("live")
    if case in ("disabled", "blocked"):
        # NO_GO without shares is a normal day without work, not a failed service.
        assert result == (6 if case == "disabled" else 0) and not calls
    else:
        expected = opened-timedelta(seconds=90) if case == "late" else start
        assert result == 0 and calls == [(expected, ["run", "--live"])]
    if case in ("late", "blocked"):
        assert len(beats) >= 45 and Clock.current <= opened


@pytest.mark.parametrize("enabled,decision", [(False, "NO_GO"), (True, "GO")])
def test_no_extra_preflight_on_success_or_disabled_timer(enabled, decision, monkeypatch):
    from tools import swing_preflight
    calls = []
    monkeypatch.setattr(jobs, "live_enabled", lambda: enabled)
    monkeypatch.setattr(jobs.subprocess, "run", lambda cmd, **kwargs: calls.append(cmd[-1]))
    monkeypatch.setattr(swing_preflight,"run",lambda now: calls.append("preflight") or
                        dict(date=now.date().isoformat(),decision=decision))
    assert jobs.preflight_window(datetime.now(jobs.KST)+timedelta(minutes=14)) == 0
    assert calls == (["prepare","preflight"] if enabled else ["preflight"])


@pytest.mark.parametrize('code,start,expected', [(75, '08:46', 3), (75, '08:59', 1), (1, '08:46', 1)])
def test_retry_only_preparation_read_failure(monkeypatch, code, start, expected):
    from types import SimpleNamespace
    from tools import swing_preflight
    clock = install_clock(monkeypatch, at(start))
    calls = []
    monkeypatch.setattr(jobs, 'live_enabled', lambda: True)
    monkeypatch.setattr(jobs, 'watchdog', lambda: None)
    monkeypatch.setattr(swing_preflight, 'run', lambda now: dict(date='fixture', decision='GO'))

    def run(cmd, **kwargs):
        assert cmd[-1] == 'prepare'
        calls.append(clock.current)
        return SimpleNamespace(returncode=code if len(calls) < 3 else 0)

    monkeypatch.setattr(jobs.subprocess, 'run', run)
    jobs.preflight_window(at('09:00'))
    assert calls == [at(start)+timedelta(minutes=i) for i in range(expected)]


def test_monitor_after_close_skips_intraday_services(monkeypatch, tmp_path):
    from types import SimpleNamespace
    from tools import swing_alert, swing_health, swing_events, watch_prices
    monkeypatch.setattr(swing_alert, 'LIVE', tmp_path)      # the monitor also completes the close reports in it
    install_clock(monkeypatch, at('23:59'))
    session = dict(date='2027-01-04', open='09:00', close='15:30')
    monkeypatch.setattr(swing_health, 'calendar_info', lambda _: (None, session, None))
    monkeypatch.setattr(jobs, 'active', lambda _: pytest.fail('intraday check'))
    monkeypatch.setattr(watch_prices, 'Store', lambda _: SimpleNamespace(cal=SimpleNamespace(sessions=[])))
    monkeypatch.setattr(swing_events, 'review_due', lambda *_: False)
    monkeypatch.setattr(swing_alert, 'faults', lambda _: {'evening': 'failed'})
    monkeypatch.setattr(swing_alert, 'channel', lambda: None)
    monkeypatch.setattr(swing_alert, 'load', lambda: {})
    monkeypatch.setattr(swing_alert, 'tested', lambda *_: True)
    seen = []
    monkeypatch.setattr(swing_alert, 'update', lambda faults, _: not seen.append(faults))
    monkeypatch.setattr(swing_alert, 'fills', lambda _: not seen.append('fills'))
    assert jobs.main('monitor') == 0
    assert seen == [{'evening': 'failed'}, 'fills']
    # A failure there neither hides the faults nor passes as success.
    monkeypatch.setattr(swing_alert, 'fills', lambda _: {}['damaged'])
    assert jobs.main('monitor') == 1
    assert seen[-1] == {'evening': 'failed'}


def test_prepare_timeout_never_repeats(monkeypatch):
    from tools import swing_preflight
    install_clock(monkeypatch, at('08:59:45'))
    monkeypatch.setattr(jobs, 'live_enabled', lambda: True)
    monkeypatch.setattr(swing_preflight, 'run', lambda _: dict(date='fixture', decision='NO_GO'))
    calls = []

    def timeout(cmd, **kwargs):
        calls.append((cmd[-1], kwargs['timeout']))
        raise jobs.subprocess.TimeoutExpired(cmd, kwargs['timeout'])

    monkeypatch.setattr(jobs.subprocess, 'run', timeout)
    jobs.preflight_window(at('09:00'))
    assert calls == [('prepare', 15)]


def window(monkeypatch, opened, codes, go=99, disabled=0):
    """Every call as (what, minutes before the open, time limit). Code None is a timeout, `go` the check that passes."""
    from types import SimpleNamespace
    from tools import swing_preflight
    clock = install_clock(monkeypatch, opened-timedelta(minutes=14))
    calls, codes = [], iter(codes)

    def left():
        return (opened-clock.current).total_seconds()/60

    def run(cmd, timeout, **kwargs):
        calls.append((cmd[-1], left(), timeout))
        code = next(codes)
        if code is None:
            clock.sleep(timeout)
            raise jobs.subprocess.TimeoutExpired(cmd, timeout)
        return SimpleNamespace(returncode=code)

    def check(now):
        calls.append(('check', left(), None))
        return dict(date='fixture', decision='GO' if sum(c[0] == 'check' for c in calls) == go else 'NO_GO')

    monkeypatch.setattr(jobs, 'live_enabled', lambda: left() > disabled)
    monkeypatch.setattr(jobs, 'watchdog', lambda: None)
    monkeypatch.setattr(jobs.subprocess, 'run', run)
    monkeypatch.setattr(swing_preflight, 'run', check)
    assert jobs.preflight_window(opened) == 0
    return calls


FAILED_READS = [('prepare', 14, 90), ('prepare', 13, 90), ('prepare', 12, 90), ('check', 12, None)]


@pytest.mark.parametrize('opened', ['09:00', '10:00'])
def test_preparation_goes_on_when_the_broker_comes_back_late(monkeypatch, opened):
    assert window(monkeypatch, at(opened), [75, 75, 75, 0], go=2) == FAILED_READS+[
        ('prepare', 9, 40), ('check', 9, None)]


@pytest.mark.parametrize('code', [0, 1])
def test_a_final_answer_ends_the_preparation(monkeypatch, code):
    assert window(monkeypatch, at('09:00'), [code]) == [
        ('prepare', 14, 90), *(('check', left, None) for left in (14, 9, 5, 2))]
    assert window(monkeypatch, at('09:00'), [75, 75, 75, code]) == FAILED_READS+[
        ('prepare', 9, 40), *(('check', left, None) for left in (9, 5, 2))]


def test_prepare_timeout_is_repeated_only_before_the_next_check(monkeypatch):
    assert window(monkeypatch, at('09:00'), [None, 0], go=2) == [
        ('prepare', 14, 90), ('check', 12.5, None), ('prepare', 9, 40), ('check', 9, None)]
    # Even the last slow attempt leaves time for its check.
    calls = window(monkeypatch, at('09:00'), [None]*4)
    assert [c[1:] for c in calls if c[0] == 'prepare'] == [(14, 90), (9, 40), (5, 40), (2, 40)]
    assert [round(c[1]*60) for c in calls if c[0] == 'check'] == [750, 500, 260, 80]


def test_no_late_preparation_after_live_is_switched_off(monkeypatch):
    assert window(monkeypatch, at('09:00'), [75]*3, disabled=10) == FAILED_READS
