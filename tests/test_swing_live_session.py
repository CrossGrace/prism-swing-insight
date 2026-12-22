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
        assert result == 6 and not calls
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
