
import pytest

from mi_service.store import digest, encode
from tools.local_luna import POLICY, sha
from tools.watch_replay import dispatch, recover_request
from tools.watch_replay_minutes import coverage, save, read

DAYS = [('2026-09-11','090000','153000'), ('2026-09-14','090000','153000')]
ROWS = [['090000',30,30,30,30,55],['151900',40,40,40,40,100]]


def test_unknown_request_never_automatically_retried(tmp_path, monkeypatch):
    def forbidden(*_):
        pytest.fail('duplicate model call')
    monkeypatch.setattr('tools.watch_replay.decide', forbidden)
    day = DAYS[0][0]
    item = dict(date=day, first='090000', source='KIS', rows=ROWS, ticker='005850')
    save(tmp_path/'receipts'/f'{day}.json', dict(data=item,sha256=digest(item)))
    folder = tmp_path/'blind'/DAYS[1][0]
    folder.mkdir(parents=True,mode=0o700)
    (tmp_path/'blind').chmod(0o700)
    evidence = {'PRICE': [[75.0,100.0,75.0,100.0,1.0]]}
    prompt = POLICY+'\n'+encode(evidence)
    save(folder/'request.json', dict(prompt=prompt,input_sha256=sha(prompt),web=False))
    with pytest.raises(RuntimeError, match='REQUEST_STATE_UNKNOWN'):
        dispatch('005850', tmp_path, DAYS, 1)
    assert read(tmp_path/'simulation.json')['status'] == 'BLOCKED'
    recover_request(folder.parent, folder.name, evidence)
    assert (folder.parent/'interrupted'/folder.name/'request.json').exists()
    folder.mkdir()
    with pytest.raises(ValueError):
        recover_request(folder.parent, folder.name, evidence)


def test_middle_gaps_visible_last_minute_required():
    day = DAYS[0][0]
    assert coverage([[day,ROWS]], DAYS[:1])['missingMinutes'] == 378
    for rows in [ROWS[:1], ROWS[::-1], ROWS+ROWS[-1:]]:
        with pytest.raises(ValueError):
            coverage([[day,rows]], DAYS[:1])


def test_symbol_isolation(tmp_path):
    day = DAYS[0][0]
    item = dict(date=day, first='090000', source='KIS', rows=ROWS, ticker='010060')
    save(tmp_path/'receipts'/f'{day}.json', dict(data=item,sha256=digest(item)))
    with pytest.raises(ValueError):
        dispatch('005850', tmp_path, DAYS, 0)
