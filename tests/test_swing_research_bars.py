from types import SimpleNamespace

import pytest

from research.swing_news import reconstruct
from tools import swing_health as h, swing_research_bars as b, watch_prices as w

a = b.archive
DAILY_PAGE = w.daily_page
DATES = ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-28']
CODES = b.TARGETS


class Provider:
    """Synthetic KIS client. Every request passes the bounded transport."""
    def __init__(self):
        self.calls, self.fail, self.holes, self.late = [], set(), {}, 0
        self._opener = lambda *args: self.calls.append(args)

    def ensure_token(self):
        self._opener('token')
        return 'fake'

    def fetch_session_minute_bars(self, code, day, opening, closing):
        assert (opening, closing) == ('090000', '153000')
        for _ in range(4):
            self._opener('1m', code, day)
        if code in self.fail or (code, day) in self.fail:
            raise ValueError('sensitive 12345')
        skip = self.holes.get((code, day), ())
        labels = w.labels(self.session(day), w.instant(day+'T18:00:00+09:00'))
        return [SimpleNamespace(time=t, open=7100, high=7100, low=7100, close=7100, volume=3)
                for t in [*labels, '153000'] if t not in skip]

    def daily(self, client, code, dates, name=None):
        self._opener('1d', code, tuple(dates))
        if code in self.fail:
            raise w.KISHTTPError(500, 'EGW00001')
        return {d: dict(stck_bsop_date=d.replace('-', ''), flng_cls_code='00', mod_yn='N', prtt_rate='0.00',
                        revl_issu_reas='', **dict.fromkeys(w.WIRE, str(7100+self.late))) for d in dates}


@pytest.fixture
def env(tmp_path, monkeypatch):
    root, original, watch = (tmp_path/n for n in ('research', 'original', 'watch'))
    for folder in (root, original, watch):
        folder.mkdir(mode=0o700)
        (folder/'run.lock').touch()
    (watch/'writer.lock').touch()
    monkeypatch.setattr(a, 'ROOT', original)
    monkeypatch.setattr(a, 'EVENING_ROOT', watch)
    monkeypatch.setattr(a, 'RESEARCH_ROOT', root)
    monkeypatch.setattr(w, 'HOME', watch)
    monkeypatch.setenv('PRISM_CHART_ARCHIVE', str(watch))
    clock = SimpleNamespace(at=None)
    monkeypatch.setattr(w, 'now', lambda: clock.at)
    real = w.Store

    def store(path, _clock=None):
        result = real(path)
        result.clock = w.now
        return result

    monkeypatch.setattr(w, 'Store', store)
    cfg = w.calendar(dict(source='KRX.test', coverage={'from': DATES[0], 'to': '2027-01-31'},
                          sessions=[dict(date=d, open='09:00', close='15:30') for d in DATES]), a.TICKERS)
    w.initialize(watch/'market', cfg, 'archive')
    for code in CODES:
        w.save(root/'enrolled'/(code+'.json'), dict(version=1, ticker=code, role='research',
               decisionEligible=False, registryHash=a.REGISTRY_HASH))
    kis = Provider()
    kis.session = store(watch/'market').cal.session
    monkeypatch.setattr(w, 'daily_page', kis.daily)

    def client():
        kis._opener = lambda *args: kis.calls.append(args)
        return kis

    monkeypatch.setattr(w, 'minute_client', client)

    def run(day, hm='17:35'):
        clock.at = w.instant(day+'T'+hm+':00+09:00')
        kis.calls = []
        code = b.run()
        return code, w.decode((root/b.STATUS).read_bytes())

    def rows():
        with w.Store(root/'market').read() as db:
            return [tuple(r) for r in db.execute('SELECT symbol,interval,start,ohlcv FROM db1_bars ORDER BY rowid')]
    return SimpleNamespace(root=root, watch=watch, kis=kis, run=run, rows=rows, tmp=tmp_path)


def test_daily_cost_and_second_run_adds_nothing(env, capsys):
    code, status = env.run('2026-12-23')
    assert code == 0 and len(env.kis.calls) == 16 == status['callsToday']
    assert status['callsLimit'] == 48 and not (env.root/'minute-calls').exists()
    before = env.rows()
    assert len(before) == 3*381
    assert all(r['result'] == 'OK' and r['through'] == '2026-12-23' and r['close'] == 'MATCH'
               for r in status['symbols'].values())
    assert env.run('2026-12-23', '18:00')[0] == 0
    assert env.kis.calls == [] and env.rows() == before
    # Only counts and dates leave the archive.
    text = capsys.readouterr().out+(env.root/b.STATUS).read_text()
    assert '7100' not in text and 'MATCH' in text
    assert (env.root/b.STATUS).stat().st_mode & 0o077 == 0


def test_test_period_is_closed_to_this_path(env):
    assert (reconstruct.FIRST, reconstruct.LAST) == ('2026-08-11', '2026-12-22')
    assert a.FORWARD_BASE == reconstruct.LAST < b.FIRST == '2026-12-23'
    code, status = env.run('2026-12-22')
    assert code == 0 and env.kis.calls == [] and env.rows() == []
    assert all(r['through'] is None and r['pending'] == [] for r in status['symbols'].values())
    _, status = env.run('2026-12-24')
    asked = {d for c in env.kis.calls if c[0] == '1m' for d in c[2:]} | {
        d for c in env.kis.calls if c[0] == '1d' for d in c[2]}
    assert asked == {'2026-12-23', '2026-12-24'} and status['first'] == '2026-12-23'
    assert min(w.local_day(r[2]) for r in env.rows()) == '2026-12-23'


def test_one_symbol_failure_keeps_the_rest_and_recovers(env, capsys):
    env.kis.fail = {CODES[0]}
    code, status = env.run('2026-12-23')
    assert code == 1
    assert status['symbols'][CODES[0]]['pending'] == ['2026-12-23']
    assert status['symbols'][CODES[0]]['error'] == 'ValueError'
    assert all(status['symbols'][c]['result'] == 'OK' for c in CODES[1:])
    assert {r[0] for r in env.rows()} == set(CODES[1:])
    assert 'sensitive' not in capsys.readouterr().out
    env.kis.fail = set()
    code, status = env.run('2026-12-24')
    assert code == 0 and len(env.kis.calls) == 16+4
    # The latest session comes first. The missed day follows for the failed symbol only.
    assert [c[1:] for c in env.kis.calls if c[0] == '1m'][::4] == [
        *((c, '2026-12-24') for c in CODES), (CODES[0], '2026-12-23')]
    assert all(r['pending'] == [] and r['through'] == '2026-12-24' for r in status['symbols'].values())


def test_missed_evening_is_collected_next_time(env):
    env.run('2026-12-23')
    code, status = env.run('2026-12-28')
    assert code == 0 and len(env.kis.calls) == 1+3+4*6
    for symbol in CODES:
        assert {w.local_day(r[2]) for r in env.rows() if r[0] == symbol and r[1] == '1m'} == set(DATES[2:])


def test_provisional_daily_bar_is_revised_and_close_is_only_compared(env):
    env.kis.late = 50
    _, status = env.run('2026-12-23')
    assert {r['close'] for r in status['symbols'].values()} == {'MISMATCH'}
    env.kis.late = 0
    env.run('2026-12-24')
    revised = [w.decode(r[3])['close'] for r in env.rows()
               if r[0] == CODES[0] and r[1] == '1d' and w.local_day(r[2]) == '2026-12-23']
    assert revised == ['7150', '7100']


def test_holes_stay_missing_after_one_later_recheck(env):
    env.kis.holes = {(CODES[1], '2026-12-23'): {'100000', '100100'}}
    code, status = env.run('2026-12-23')
    assert code == 0 and status['symbols'][CODES[1]]['result'] == 'PARTIAL'
    assert status['symbols'][CODES[1]]['gaps'] == {'2026-12-23': dict(minutes=2, checked=['2026-12-23'])}
    assert env.run('2026-12-23', '18:00')[1] and env.kis.calls == []
    _, status = env.run('2026-12-24')
    assert len(env.kis.calls) == 16+4
    assert status['symbols'][CODES[1]]['gaps']['2026-12-23']['checked'] == ['2026-12-23', '2026-12-24']
    _, status = env.run('2026-12-28')
    assert len(env.kis.calls) == 16
    assert status['symbols'][CODES[1]]['gaps']['2026-12-23']['minutes'] == 2


@pytest.mark.parametrize('case,reason', [('window', 'RESEARCH_WINDOW'),
                                         ('no_archive', 'CHART_ARCHIVE_REQUIRED'),
                                         ('relative_archive', 'CHART_ARCHIVE_REQUIRED'),
                                         ('archive_locked', 'SHARED_LOCK_UNAVAILABLE'),
                                         ('daily', 'DAILY_ALLOWANCE'), ('evening', 'SHARED_LOCK_UNAVAILABLE')])
def test_refusals_stop_before_the_request_and_stay_visible(env, monkeypatch, case, reason):
    held = None
    if case == 'daily':
        monkeypatch.setattr(b, 'DAILY_CALLS', 0)
    if case == 'no_archive':
        monkeypatch.delenv('PRISM_CHART_ARCHIVE')
    if case == 'relative_archive':
        monkeypatch.setenv('PRISM_CHART_ARCHIVE', 'archive')
    if case in ('evening', 'archive_locked'):
        held = (env.watch/('run.lock' if case == 'evening' else 'writer.lock')).open()
        a.fcntl.flock(held, a.fcntl.LOCK_EX)
    code, status = env.run('2026-12-23', '19:20' if case == 'window' else '17:35')
    assert code == 1 and env.kis.calls == [] and env.rows() == []
    assert {r['error'] for r in status['symbols'].values()} == {reason}
    assert all(r['pending'] == ['2026-12-23'] for r in status['symbols'].values())
    assert status['callsToday'] == 0
    if held:
        held.close()


def test_used_up_backfill_total_does_not_stop_or_grow(env):
    # The one-time backfill keeps its own lifetime total. Daily collection must outlive it.
    ledger = env.root/'minute-calls'
    ledger.write_bytes(b'1'*2200)
    for day in DATES[2:5]:
        code, status = env.run(day)
        assert code == 0 and 0 < status['callsToday'] == len(env.kis.calls) <= 48
    assert ledger.stat().st_size == 2200


def test_daily_allowance_saves_the_latest_day_first(env, monkeypatch):
    monkeypatch.setattr(b, 'DAILY_CALLS', 16)
    code, status = env.run('2026-12-24')
    assert code == 1 and len(env.kis.calls) == 16 == status['callsToday'] == status['callsLimit']
    for row in status['symbols'].values():
        assert row['pending'] == ['2026-12-23'] and row['error'] == 'DAILY_ALLOWANCE'
        assert row['through'] == '2026-12-24'
    code, status = env.run('2026-12-28', '06:00')
    assert code == 0 and len(env.kis.calls) == 13


def test_real_client_pages_through_the_bounded_transport(env, monkeypatch):
    import io
    import json
    from datetime import datetime
    from urllib.parse import parse_qs, urlparse
    from swing_insight import kis_minutes

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime.fromisoformat('2026-12-23T17:35:00+09:00')

    labels = [f'{m//60:02d}{m%60:02d}00' for m in [*range(540, 920), 930]]
    seen = []

    def opener(request, timeout):
        assert (env.root/'daily-calls/2026-12-23/minute-calls').stat().st_size == len(seen)+1
        url = urlparse(request.full_url)
        seen.append(url.path.rsplit('/', 1)[-1])
        if request.data:
            return io.BytesIO(b'{"access_token":"fixture"}')
        query = {key: v[0] for key, v in parse_qs(url.query).items()}
        code = query['FID_INPUT_ISCD']
        if url.path == w.DAILY:
            assert query['FID_INPUT_DATE_1'] == query['FID_INPUT_DATE_2'] == '20261223'
            row = dict(stck_bsop_date='20261223', flng_cls_code='00', prtt_rate='0.00', mod_yn='N',
                       **dict.fromkeys(w.WIRE, '7100'))
            return io.BytesIO(json.dumps(dict(rt_cd='0', msg_cd='MCA00000', output1=dict(stck_shrn_iscd=code),
                                              output2=[row])).encode())
        page = [t for t in labels if t <= query['FID_INPUT_HOUR_1']][-120:]
        return io.BytesIO(json.dumps(dict(rt_cd='0', output2=[dict(
            stck_bsop_date='20261223', stck_cntg_hour=t, stck_oprc='7100', stck_hgpr='7100', stck_lwpr='7100',
            stck_prpr='7100', cntg_vol='3') for t in page])).encode())

    monkeypatch.setattr(kis_minutes, 'datetime', Clock)
    monkeypatch.setattr(w, 'daily_page', DAILY_PAGE)
    monkeypatch.setattr(w, 'minute_client', lambda: kis_minutes.KISMinuteClient(
        app_key='fixture', app_secret='fixture', access_token='', opener=opener, request_interval=0))
    code, status = env.run('2026-12-23')
    assert code == 0 and status['callsToday'] == len(seen) == 16
    assert {r['close'] for r in status['symbols'].values()} == {'MATCH'} and len(env.rows()) == 3*381


def test_unenrolled_symbol_is_reported_not_collected(env):
    (env.root/'enrolled'/(CODES[2]+'.json')).unlink()
    code, status = env.run('2026-12-23')
    assert code == 1 and status['symbols'][CODES[2]]['result'] == 'NOT_ENROLLED'
    assert {r[0] for r in env.rows()} == set(CODES[:2])


def test_research_calendar_follows_the_watch_calendar(env, monkeypatch):
    env.run('2026-12-23')
    source = w.Store(env.watch/'market')
    page = [dict(bass_dt=d.replace('-', ''), opnd_yn=o) for d, o in [
        ('2027-01-28', 'N'), ('2027-01-29', 'N'), ('2027-01-30', 'N'), ('2027-01-31', 'N'), ('2027-02-01', 'Y')]]
    cfg = w.watch_calendar.extend(source.config, page)
    with source.write() as db:
        db.execute('CREATE TABLE watch_calendar(revision TEXT PRIMARY KEY, received TEXT, page TEXT)')
        db.execute('INSERT INTO watch_calendar VALUES(?,?,?)',
                   (w.digest(cfg), w.instant('2026-12-23T18:00:00+09:00'), w.encode(page)))
        db.execute('UPDATE db1_config SET calendar=?,revision=?', (w.encode(cfg), w.digest(cfg)))
    env.run('2026-12-24')
    config = w.Store(env.root/'market').config
    assert config['coverage']['to'] == '2027-02-01'
    assert config['symbols'] == sorted(CODES) and config['research_only'] == 1
    source = w.Store(source.root)
    change = dict(date='2027-02-01', opened=False, first=w.instant('2026-12-23T18:00:00+09:00'), after=source.config['revision'])
    monkeypatch.setattr(w.watch_calendar, 'now', w.now)
    w.watch_calendar.write(source, change)
    env.run('2026-12-24')
    config = w.Store(env.root/'market').config
    assert config['revision'] == w.Store(source.root).config['revision'] != source.config['revision']
    assert config['coverage']['to'] == '2027-02-01' and config['sessions'][-1]['date'] < '2027-02-01'


def test_health_warns_when_collection_stops(env, monkeypatch):
    titles = env.tmp/'titles'
    monkeypatch.setattr(h, 'RESEARCH', env.root/b.STATUS)
    monkeypatch.setattr(h, 'TITLES', titles)

    def packets(day, codes=CODES):
        (titles/day).mkdir(parents=True)
        for code in codes:
            (titles/day/(code+'.json')).touch()

    assert h.research(None, None)['state'] == 'unknown'
    assert h.research('2026-12-22', '2026-12-23')['state'] == 'wait'
    row = h.research('2026-12-23', '2026-12-23')
    assert (row['state'], row['reason']) == ('warn', 'missing')
    env.kis.holes = {(CODES[1], '2026-12-23'): {'100000'}}
    env.run('2026-12-23')
    packets('2026-12-23', CODES[:2])
    row = h.research('2026-12-23', '2026-12-23')
    assert (row['state'], row['values']['count']) == ('warn', 2)
    packets('2026-12-24')
    row = h.research('2026-12-23', '2026-12-24')
    assert (row['state'], row['reason'], row['values']['count']) == ('ok', 'partial', 3)
    assert row['values']['symbols'][CODES[1]] == dict(through='2026-12-23', pending=0, result='PARTIAL',
                                                      error=None, missing=1, titles=True)
    # The evening run never happened: the old report stays valid but the row turns to a warning.
    row = h.research('2026-12-24', '2026-12-24')
    assert (row['state'], row['reason'], row['values']['day']) == ('warn', 'incomplete', '2026-12-23')
    # An evening cut short by the daily limit is visible as a day still waiting.
    monkeypatch.setattr(b, 'DAILY_CALLS', 0)
    env.run('2026-12-24')
    row = h.research('2026-12-24', '2026-12-24')
    assert (row['state'], row['reason']) == ('warn', 'incomplete')
    assert row['values']['symbols'][CODES[0]]['error'] == 'DAILY_ALLOWANCE'
    (env.root/b.STATUS).write_text('[]')
    assert h.research('2026-12-24', '2026-12-24')['state'] == 'warn'
