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
