import json
from datetime import datetime

import pytest

from tools import swing_evening as evening


def test_isolated_forward_history_and_publish_boundary(tmp_path):
    at = datetime.fromisoformat('2026-12-23T20:00:00+09:00')
    value = dict(mode='forward', digest='test', holdout='LOCKED', decisionEligible=False,
                 status='INPUT_UNAVAILABLE')
    save = lambda data, clock=at: evening.publish(tmp_path,'forward',clock,json.dumps(data))
    assert save(value)=='INPUT_UNAVAILABLE'
    save(dict(value,status='CONTINUE_CAPTURE'),at.replace(minute=1))
    path = tmp_path/'forward.json'
    assert json.loads(path.read_text())['status']=='CONTINUE_CAPTURE'
    assert path.stat().st_mode & 0o777 == 0o600
    assert len(list(tmp_path.glob('history/*/*.json')))==2
    for bad in [dict(mode='holdout'),dict(holdout='RELEASED'),dict(decisionEligible=True),dict(status='PASS')]:
        with pytest.raises(ValueError):
            save(dict(value,**bad))


@pytest.mark.parametrize('failure,mismatch,code', [(1, 0, 10), (1, 1, 1), (0, 0, 0)])
def test_partial_cli_only_after_audit(tmp_path, monkeypatch, failure, mismatch, code):
    import sys
    from types import SimpleNamespace
    from tools import swing_minute_archive as archive
    monkeypatch.setattr(sys, 'argv', ['archive', 'collect'])
    monkeypatch.setattr(archive, 'ROOT', tmp_path)
    monkeypatch.setattr(archive.w, 'Store', lambda *_: None)
    monkeypatch.setattr(archive.w, 'minute_client', lambda: None)
    monkeypatch.setattr(archive.w, 'daily_due', lambda *_: [])
    monkeypatch.setattr(archive, 'open_archive', lambda *_: None)
    store = SimpleNamespace(cal=SimpleNamespace(covers=lambda _: True))
    monkeypatch.setattr(archive, 'roll_calendar', lambda *_: store)
    monkeypatch.setattr(archive, 'collect', lambda *args, **kw: failure)
    row = dict(days={}, daily=0, complete=0, compared=1, mismatches=mismatch)
    monkeypatch.setattr(archive, 'audit', lambda *_: dict(symbols={'005850': row}))
    assert archive.main() == code
    assert (tmp_path/'coverage.json').exists()


@pytest.mark.parametrize('rc,rollover,records', [(10, False, 2), (1, False, 0), (0, True, 0)])
def test_evening_partial_and_day_boundary(tmp_path, monkeypatch, rc, rollover, records):
    from datetime import timedelta
    from types import SimpleNamespace
    from tools import swing_health
    at = datetime.fromisoformat('2026-12-23T22:50:00+09:00')
    class Clock:
        current = at

        @classmethod
        def now(cls, tz):
            return cls.current

    monkeypatch.setattr(evening, 'datetime', Clock)
    monkeypatch.setattr(evening, 'ROOT', tmp_path)
    session = dict(date='2026-12-23', close='15:30')
    monkeypatch.setattr(swing_health, 'calendar_info', lambda _: (None, session))
    monkeypatch.setattr(evening.subprocess, 'run', lambda *args, **kw: SimpleNamespace(returncode=rc))
    def study(cmd, **kwargs):
        if rollover:
            Clock.current += timedelta(hours=2)
        return json.dumps(dict(mode=cmd[-1], holdout='LOCKED', decisionEligible=False, digest='d',
                               status='CONTINUE_CAPTURE', symbols={'005850': {'results': {'R4': {}}}, '005930': {}}))
    monkeypatch.setattr(evening.subprocess, 'check_output', study)
    assert evening.main() != 0
    assert len(list(tmp_path.glob('history/*/*.json'))) == records
    if records:
        result = json.loads((tmp_path/'forward.json').read_text())
        assert result['tickerStatus'] == {'005850': 'CONTINUE_CAPTURE', '005930': 'INPUT_UNAVAILABLE'}
        Clock.current += timedelta(minutes=1)
        evening.main()
        assert len(list(tmp_path.glob('history/*/*.json'))) == records


def test_evening_rechecks_same_unit():
    from pathlib import Path
    timer = Path('tools/prism-swing-evening.timer').read_text()
    for slot in ('19:20','21:20','22:50'):
        assert 'Mon..Fri *-*-* '+slot+':00 Asia/Seoul' in timer
    assert 'Persistent=false' in timer


def test_segmented_study_keeps_available_ticker(tmp_path):
    at = datetime.fromisoformat('2026-12-23T21:20:00+09:00')
    symbols = {'005930': {'segments': [{}, {'results': {'S1': {}}}]},
               '005850': {'segments': [{'results': {}}]}}
    data = dict(mode='forward', holdout='LOCKED', decisionEligible=False,
                digest='fixture', status='CONTINUE_CAPTURE', symbols=symbols)
    evening.publish(tmp_path, 'forward', at, json.dumps(data))
    saved = json.loads((tmp_path/'forward.json').read_bytes())
    assert saved['tickerStatus'] == {'005930': 'CONTINUE_CAPTURE', '005850': 'INPUT_UNAVAILABLE'}
