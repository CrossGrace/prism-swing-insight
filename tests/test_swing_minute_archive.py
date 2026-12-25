from types import SimpleNamespace

import pytest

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


DAY = '2026-12-22'
PRIOR = '2026-12-21'
NOW = w.instant(DAY+'T19:20:00+09:00')


def daily(d, px=100, flag='00'):
    return dict(stck_bsop_date=d.replace('-', ''), flng_cls_code=flag, mod_yn='N',
                prtt_rate='0.00', revl_issu_reas='', **dict.fromkeys(w.WIRE, str(px)))


@pytest.fixture
def archives(tmp_path, monkeypatch):
    cfg = w.calendar(dict(source='KRX.test', coverage={'from': PRIOR, 'to': '2026-12-31'},
                     sessions=[dict(date=d, open='09:00', close='15:30') for d in [PRIOR, DAY]]), a.TICKERS)
    w.initialize(tmp_path/'source', cfg, 'fixture')
    clock = lambda: w.now()
    source = w.Store(tmp_path/'source', clock)
    w.initialize(tmp_path/'market', dict(cfg, minute_research=1), 'fixture')
    store = w.Store(tmp_path/'market', clock)
    monkeypatch.setattr(w, 'now', lambda: NOW)
    with source.write() as db:
        db.execute('CREATE TABLE watch_closes(symbol TEXT,day TEXT,received TEXT,raw TEXT)')
    return store, source


def close(source, code, price=100, label='153000'):
    raw = dict(stck_bsop_date='20261222', stck_cntg_hour=label, stck_prpr=str(price), cntg_vol='2')
    with source.write() as db:
        db.execute('INSERT INTO watch_closes VALUES (?,?,?,?)', (code, DAY,
                   w.instant(DAY+'T16:04:00+09:00'), w.encode(raw)))


def test_aftermarket_daily_is_not_a_forward_close(archives, monkeypatch):
    store, source = archives
    for code in a.TICKERS:
        close(source, code)
        w.append(source, code, '1d', [(DAY, daily(DAY))], w.instant(DAY+'T15:40:00+09:00'))
        w.append(source, code, '1d', [(DAY, daily(DAY, 91))], w.instant(DAY+'T18:00:00+09:00'))
        w.append(store, code, '1d', [(DAY, daily(DAY, 91))], w.instant(DAY+'T18:10:00+09:00'))
    monkeypatch.setattr(w, 'daily_page', lambda *_: pytest.fail('unexpected KIS call'))
    for _ in range(2):
        assert a.collect_daily(store, source, None, [store.cal.session(DAY)], NOW) == 0
    with store.read() as db:
        assert db.execute('SELECT count(*) FROM db1_bars').fetchone()[0] == 6
        assert [r[0] for r in db.execute('SELECT price FROM research_closes')] == [100]*3
    later = w.shift(NOW, 86400)
    monkeypatch.setattr(w, 'now', lambda: later)
    revised = dict(daily(DAY), acml_vol='200')
    for code in a.TICKERS:
        w.append(source, code, '1d', [(DAY, revised)], w.shift(later, -36000))
    assert a.collect_daily(store, source, None, [store.cal.session(DAY)], later) == 0
    for code in a.TICKERS:
        row, = w.prices(store, code, '1d', later)
        assert w.decode(row['ohlcv'])['volume'] == '200'
        w.append(source, code, '1d', [(DAY, daily(DAY, 91))], later)
    assert a.collect_daily(store, source, None, [store.cal.session(DAY)], later) == 0
    with store.read() as db:
        assert db.execute('SELECT count(*) FROM research_closes WHERE price=100').fetchone()[0] == 6


@pytest.mark.parametrize('fault', ['date', 'symbol', 'close', 'auction', 'timing', 'event', 'raw'])
def test_unverified_not_published(archives, fault):
    store, source = archives
    code = a.TICKERS[0]
    stamp = w.instant(DAY+('T16:20:00+09:00' if fault == 'timing' else 'T15:40:00+09:00'))
    close(source, code, 99 if fault == 'close' else 100, '151900' if fault == 'auction' else '153000')
    d = PRIOR if fault == 'date' else DAY
    w.append(source, a.TICKERS[1] if fault == 'symbol' else code, '1d',
             [(d, daily(d, flag='01' if fault == 'event' else '00'))], stamp)
    if fault == 'raw':
        with source.write() as db:
            db.execute("UPDATE db1_raw SET hash='invalid'")
    assert a.collect_daily(store, source, None, [store.cal.session(DAY)], NOW) > 0
    with store.read() as db:
        assert db.execute('SELECT count(*) FROM db1_bars').fetchone()[0] == 0


def test_historical_corporate_action_is_reported_once(archives, monkeypatch):
    store, source = archives
    calls = []

    def page(client, code, dates):
        assert dates == [PRIOR]
        calls.append(code)
        return {PRIOR: daily(PRIOR, flag='01' if code == a.TICKERS[0] else '00')}

    monkeypatch.setattr(w, 'daily_page', page)
    sessions = [store.cal.session(PRIOR)]
    for _ in range(2):
        assert a.collect_daily(store, source, None, sessions, w.shift(NOW, 2)) == 0
    assert calls == list(a.TICKERS)
    data = a.audit(store, source, sessions, w.shift(NOW, 2))['symbols']
    assert data[a.TICKERS[0]]['dailyExcluded'] == [PRIOR]
    assert data[a.TICKERS[0]]['daily'] == 0
    assert data[a.TICKERS[1]]['daily'] == 1


def test_ex_dividend_day_left_empty_earlier_is_read_again_once(archives, monkeypatch):
    store, source = archives
    calls = []

    def page(client, code, dates):
        calls.append(code)
        return {PRIOR: daily(PRIOR, flag='02')}

    monkeypatch.setattr(w, 'daily_page', page)
    sessions = [store.cal.session(PRIOR)]
    with monkeypatch.context() as earlier:
        earlier.setattr(w, 'TRADED', ('00', '05'))
        assert a.collect_daily(store, source, None, sessions, w.shift(NOW, 2)) == 0
    assert not w.prices(store, a.TICKERS[0], '1d', NOW)
    monkeypatch.setattr(w, 'now', lambda: w.shift(NOW, 60))
    for _ in range(2):
        assert a.collect_daily(store, source, None, sessions, w.shift(NOW, 60)) == 0
    assert calls == list(a.TICKERS)*2
    assert len(w.prices(store, a.TICKERS[0], '1d', w.shift(NOW, 60))) == 1


def test_roll_calendar_replays_verified_prefix_only(archives):
    store, source = archives
    rows = [dict(bass_dt=(a.date(2026, 12, 28)+a.timedelta(days=i)).strftime('%Y%m%d'),
                 opnd_yn='Y' if i == 7 else 'N') for i in range(8)]
    cfg = w.watch_calendar.extend(source.config, rows)
    with source.write() as db:
        db.execute('CREATE TABLE watch_calendar(revision TEXT PRIMARY KEY, received TEXT, page TEXT)')
        db.execute('UPDATE db1_config SET calendar=?,revision=?', (w.encode(cfg), w.digest(cfg)))
    source = w.Store(source.root, source.clock)
    with pytest.raises(w.Fault):
        a.roll_calendar(store, source)
    with source.write() as db:
        db.execute('INSERT INTO watch_calendar VALUES(?,?,?)', (source.rev, NOW, w.encode(rows)))
    revised = a.roll_calendar(store, source)
    assert revised.config['minute_research'] == 1
    assert revised.cal.sessions[:-1] == store.cal.sessions
    assert revised.cal.session('2027-01-04').open == '10:00'
    assert a.roll_calendar(revised, source).rev == revised.rev
    with source.write() as db:
        cfg['sessions'][0]['open'] = '09:30'
        db.execute('UPDATE db1_config SET calendar=?,revision=?', (w.encode(cfg), w.digest(cfg)))
    with pytest.raises(w.Fault):
        a.roll_calendar(revised, w.Store(source.root, source.clock))


def test_collection_continues_after_one_issuer_error(archives, monkeypatch):
    store, source = archives

    def page(client, code, dates):
        if code == a.TICKERS[0]:
            raise w.Fault('ISSUER_MISMATCH')
        return {PRIOR: daily(PRIOR)}

    monkeypatch.setattr(w, 'daily_page', page)
    for code in a.TICKERS:
        close(source, code)
        w.append(source, code, '1d', [(DAY, daily(DAY))], w.instant(DAY+'T15:40:00+09:00'))
    client = SimpleNamespace(ensure_token=lambda: 'fake', fetch_session_minute_bars=lambda *_, **kw: [])
    assert a.collect(store, client, store.cal.sessions, NOW, source=source) == 1
    assert [a._daily_dates(store, code, NOW)[0] for code in a.TICKERS] == [{DAY}, {PRIOR, DAY}, {PRIOR, DAY}]
    assert not a._daily_dates(store, a.TICKERS[0], w.shift(NOW, -1))[0]
