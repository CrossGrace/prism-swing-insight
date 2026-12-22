from types import SimpleNamespace

from tools import swing_minute_archive as a
from tools import watch_prices as w


def test_archive(tmp_path, monkeypatch):
    dates = ['2025-12-22','2025-12-23','2026-12-22']
    cfg = w.calendar(dict(source='KRX.test', coverage={'from': dates[0], 'to': dates[-1]},
                          sessions=[dict(date=d, open='09:00', close='15:30') for d in dates]), a.TICKERS)
    w.initialize(tmp_path/'source', cfg, 'fixture')
    source = w.Store(tmp_path/'source')
    store = a.open_archive(tmp_path, source)
    calls = []

    def fetch(code, day, **kw):
        calls.append((code, day))
        assert kw == dict(opening='090000', closing='151900')
        return [SimpleNamespace(time=t, open=10, high=10, low=10, close=10, volume=1)
                for t in w.labels(store.cal.session(day), at) if t != '112500']

    client = SimpleNamespace(ensure_token=lambda: 'fake', fetch_session_minute_bars=fetch)
    at = '2026-12-22T08:00:00.000000+00:00'
    sessions = w.daily_due(store, at)
    a.collect(store, client, sessions, at, limit=3)
    assert calls == [(code, dates[0]) for code in a.TICKERS]
    assert not w.inventory(source, a.TICKERS[0], w.now())
    a.collect(store, client, sessions, at, limit=1)
    with store.read() as db:
        assert db.execute('select count(*) from db1_bars').fetchone()[0] == 379*3
    for result in a.audit(store, source, sessions, w.now())['symbols'].values():
        assert result['days'][dates[0]] == dict(expected=380, received=379, missing=['112500'])
        assert result['days'][dates[1]]['received'] == 0
