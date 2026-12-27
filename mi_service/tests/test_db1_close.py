"""DB1 missing daily receipts. Local HTTP doubles, real archive schema and locks."""
from datetime import date, timedelta
import fcntl
from http.client import HTTPConnection
from io import BytesIO
import shutil
import threading
from types import SimpleNamespace
from urllib.parse import urlencode

import pytest

from mi_service.dbv1.core import Fault, Store, initialize, shift
from mi_service.dbv1.market import read
from mi_service.store import decode, encode, instant
from swing_insight.kis_minutes import KISMinuteClient
from tools import db1_close as close, watch_calendar

DAY = '2026-12-21'
T = instant(DAY+'T15:45:00+09:00')


@pytest.fixture
def source(tmp_path, monkeypatch):
    config = dict(source='KRX.test', revision='fixture', coverage={'from': DAY, 'to': '2026-12-31'},
                  symbols=['010060'], kis_receipts=[{}],
                  sessions=[dict(date=DAY, sequence=0, open='09:00', close='15:30')])
    root = tmp_path/'archive'
    initialize(root, config, 'fixture')
    store = Store(root, lambda: T)
    meta = dict(rt_cd='0', msg_cd='MCA00000', output1=dict(hts_kor_isnm='OCI홀딩스', stck_shrn_iscd='010060'))
    daily = dict(**meta, output2=[dict(stck_bsop_date='20261221', stck_oprc='100', stck_hgpr='123',
                                      stck_lwpr='90', stck_clpr='105', acml_vol='50', flng_cls_code='00',
                                      prtt_rate='0.00', mod_yn='N', revl_issu_reas='')])
    minute = dict(**meta, output2=[dict(stck_bsop_date='20261221', stck_cntg_hour='153000',
                                       stck_prpr='105', cntg_vol='2')])
    requests = []

    def open_quote(req, **kwargs):
        assert req.get_method() == 'GET' and 'FID_INPUT_ISCD=010060' in req.selector
        assert 'FID_INPUT_DATE_1=20261221' in req.selector
        requests.append(req.selector)
        if 'FID_ORG_ADJ_PRC=1' in req.selector:
            assert 'FID_INPUT_DATE_2=20261221' in req.selector
            body = daily
        else:
            assert 'FID_INPUT_HOUR_1=153000' in req.selector
            body = minute
        response = BytesIO(encode(body).encode())
        response.status = 200
        return response

    monkeypatch.setattr(close, 'open_quote', open_quote)
    monkeypatch.setattr(close, 'minute_client', lambda: KISMinuteClient(
        access_token='fixture', app_key='fixture', app_secret='fixture', request_interval=0))
    return store, daily, minute, requests


def test_delayed_close_repair_replay_and_cutoff(source, tmp_path):
    store, _, _, requests = source
    assert close.sync(store, DAY, tmp_path, False) == 'VERIFIED'
    with store.read() as db:
        assert not db.execute('SELECT 1 FROM db1_bars').fetchone()
    assert close.sync(store, DAY, tmp_path, True) == 'INSERTED'
    assert close.sync(store, DAY, tmp_path, True) == 'PRESENT'
    assert len(requests) == 4
    with store.read() as db:
        assert db.execute('SELECT count(*) FROM db1_bars').fetchone()[0] == 1
        assert db.execute('SELECT count(*) FROM db1_pages').fetchone()[0] == 2
        request = decode(db.execute('SELECT request FROM db1_runs').fetchone()[0])
        for key in ('receipt', 'auction'):
            wire = db.execute('SELECT payload FROM db1_responses WHERE sha=?',
                              (request[key]['sha256'],)).fetchone()[0]
            assert decode(wire)['rt_cd'] == '0'
        observed = read(store, db, '010060', T, 'receipt', {'bars': '1'})
        assert observed['gaps'] == []
        point = observed['points'][0]
        assert point['close'] == '105' and point['ready_at'] == point['available_at'] == T
        with pytest.raises(Fault, match='NO_DATA'):
            read(store, db, '010060', shift(T, -1), 'receipt', {'bars': '1'})


@pytest.mark.parametrize('flag', ['02', '05'])
def test_ex_dividend_day_keeps_its_close(source, flag, tmp_path):
    store, daily, _, _ = source
    daily['output2'][0]['flng_cls_code'] = flag
    assert close.sync(store, DAY, tmp_path, True) == 'INSERTED'
    assert close.sync(store, DAY, tmp_path, True) == 'PRESENT'
    with store.read() as db:
        assert read(store, db, '010060', T, 'receipt', {'bars': '1'})['points'][0]['close'] == '105'


@pytest.mark.parametrize('error', ['missing', 'conflict', 'issuer', 'date', 'flag', 'double', 'volume'])
def test_reject_ambiguous_or_unconfirmed(source, error, tmp_path):
    store, day, auction, _ = source
    if error == 'missing':
        auction['output2'][0]['stck_cntg_hour'] = '151900'
    if error == 'conflict':
        auction['output2'][0]['stck_prpr'] = '104'
    if error == 'issuer':
        day['output1']['stck_shrn_iscd'] = '005850'
    if error == 'date':
        day['output2'][0]['stck_bsop_date'] = '20261218'
    if error == 'flag':
        day['output2'][0]['flng_cls_code'] = '01'
    if error == 'double':
        auction['output2'] *= 2
    if error == 'volume':
        auction['output2'][0]['cntg_vol'] = '0'
    with pytest.raises(Fault):
        close.sync(store, DAY, tmp_path, True)
    with store.read() as db:
        assert not db.execute('SELECT 1 FROM db1_runs').fetchone()


def test_bounds_and_writers(source, tmp_path):
    store, _, _, requests = source
    assert close.due(store) == [DAY]
    store.clock = lambda: shift(T, -1)
    assert not close.due(store)
    with pytest.raises(Fault):
        close.sync(store, DAY, tmp_path, True)
    assert not requests
    store.clock = lambda: T
    with (store.root/'writer.lock').open() as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        with pytest.raises(BlockingIOError):
            close.sync(store, DAY, tmp_path, True)
    with store.read() as db:
        assert not db.execute('SELECT 1 FROM db1_bars').fetchone()


def test_next_morning_changed_volume_creates_one_revision(source, tmp_path):
    store, day, _, _ = source
    assert close.sync(store, DAY, tmp_path, True) == 'INSERTED'
    store.clock = lambda: shift(T, 86400)
    day['output2'][0]['acml_vol'] = '53'
    assert close.sync(store, DAY, tmp_path, True) == 'REVISED'
    assert close.sync(store, DAY, tmp_path, True) == 'PRESENT'
    with store.read() as db:
        assert db.execute('SELECT count(*) FROM db1_bars').fetchone()[0] == 2
        for t, volume in [(T, '50'), (store.clock(), '53')]:
            point = read(store, db, '010060', t, 'receipt', {'bars': '1'})['points'][0]
            assert point['volume'] == volume


def test_verified_calendar_extension_preserves_pins_and_hours(source, tmp_path):
    from mi_service.store import digest

    store, _, _, requests = source
    base = dict(store.config, watch_prices=1)
    del base['kis_receipts']
    start = date(2026, 12, 28)
    rows = [dict(bass_dt=(start+timedelta(days=i)).strftime('%Y%m%d'),
                 opnd_yn='Y' if i == 7 else 'N') for i in range(8)]
    extended = watch_calendar.extend(base, rows)
    root = tmp_path/'market'
    initialize(root, extended, 'fixture')
    watch = Store(root, store.clock)
    with watch.write() as db:
        db.execute('CREATE TABLE watch_calendar(revision TEXT PRIMARY KEY, received TEXT, page TEXT)')
        db.execute('INSERT INTO watch_calendar VALUES (?,?,?)', (watch.rev, T, encode(rows)))
        db.execute('CREATE TABLE watch_versions(revision TEXT PRIMARY KEY, config TEXT)')
        db.execute('INSERT INTO watch_versions VALUES (?,?)', (digest(base), encode(base)))
    with watch.write() as db:
        db.execute('UPDATE watch_calendar SET received=?', (shift(T, 1),))
    with pytest.raises(Fault):
        close.extend_calendar(store, watch, tmp_path, True)
    with watch.write() as db:
        db.execute('UPDATE watch_calendar SET received=?, page=?', (T, encode(rows[:-1])))
    with pytest.raises(Fault):
        close.extend_calendar(store, watch, tmp_path, True)
    with watch.write() as db:
        db.execute('UPDATE watch_calendar SET page=?', (encode(rows),))
    assert close.extend_calendar(store, watch, tmp_path, False) == 'VERIFIED'
    assert Store(store.root).rev == store.rev
    assert close.extend_calendar(store, watch, tmp_path, True) == 'EXTENDED'
    current = Store(store.root, store.clock)
    assert close.extend_calendar(current, watch, tmp_path, True) == 'PRESENT'
    assert not requests and current.config['kis_receipts'] == store.config['kis_receipts']
    assert current.cal.session('2027-01-04').open == '10:00'
    assert current.cal.last == '2027-01-04' and not current.cal.session('2027-01-01')


def weekdays(first, last):
    days = [date.fromisoformat(first)+timedelta(days=n) for n in range((date.fromisoformat(last)-date.fromisoformat(first)).days+1)]
    return [d.isoformat() for d in days if d.weekday() < 5 and d.isoformat() != '2027-01-04']


def page(first, days, closed=()):
    """A page of the register that opens Monday to Friday but the days of `closed`."""
    days = [date.fromisoformat(first)+timedelta(days=n) for n in range(days)]
    return [dict(bass_dt=d.strftime('%Y%m%d'), opnd_yn='NY'[d.weekday() < 5 and d.isoformat() not in closed]) for d in days]


@pytest.fixture
def calendars(tmp_path, monkeypatch):
    """DB1's archive through 1/29 and a watch store through 1/8. `put` writes a page as the daily collection does."""
    late = {'2027-01-04': dict(start='2027-01-04T10:00:00+09:00', end='2027-01-04T15:20:00+09:00')}

    def config(last, **more):
        days = sorted([*weekdays(DAY, last), *late])
        return dict(source='KRX.test', revision='fixture', coverage={'from': DAY, 'to': last}, symbols=['010060'], continuous=late,
                    sessions=[dict(date=d, sequence=n, open='10:00' if d in late else '09:00', close='15:30')
                              for n, d in enumerate(days)], **more)
    box = SimpleNamespace(now=T, config=config, last='2027-01-29')
    monkeypatch.setattr(watch_calendar, 'now', lambda: box.now)
    monkeypatch.setattr(close, 'ROOT', tmp_path)
    monkeypatch.setattr(close, 'HOME', tmp_path)
    initialize(tmp_path/'archive', config(box.last, kis_receipts=[{}]), 'fixture')
    initialize(tmp_path/'market', config('2027-01-08', watch_prices=1), 'fixture')
    clock = lambda: shift(box.now, 60)
    box.archive, box.watch = (lambda: Store(tmp_path/'archive', clock)), (lambda: Store(tmp_path/'market', clock))

    def put(change, opened=None):
        store = box.watch()
        store.lane = 'archive'
        if opened is not None:
            change = dict(date=change, opened=opened, first=T, after=store.config['revision'])
        watch_calendar.write(store, change)

    def follow(apply=True):
        return close.correct_calendar(box.archive(), box.watch(), tmp_path, apply)
    box.put, box.follow = put, follow
    box.history = lambda: decode_all(box.archive())
    return box


def decode_all(store):
    with store.read() as db:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='db1_calendar_history'").fetchone():
            return []
        return [(rev, decode(calendar), decode(proof)) for rev, calendar, proof in
                db.execute('SELECT revision,calendar,proof FROM db1_calendar_history ORDER BY rowid')]


def same(calendars):
    """Both calendars agree as far as the shorter one reaches."""
    archive, watch = calendars.archive().cal, calendars.watch().cal
    last = min(archive.last, watch.last)
    return archive.between(DAY, last) == watch.between(DAY, last)


def test_the_archive_takes_over_only_the_last_correction_of_a_day(calendars, tmp_path, monkeypatch):
    with monkeypatch.context() as quiet:
        quiet.setattr(close, 'backup', lambda *a: pytest.fail('copy'))
        assert calendars.follow() == 'PRESENT'                          # no page at all
        calendars.put(page('2027-01-05', 20))
        calendars.put('2027-01-14', False)
        calendars.put('2027-01-14', True)
        assert calendars.follow() == 'PRESENT'                          # nothing is different in the end
    calendars.put('2027-01-13', False)
    calendars.put('2027-01-15', False)
    before = calendars.archive()
    assert calendars.follow(apply=False) == 'VERIFIED' and calendars.archive().rev == before.rev
    assert calendars.follow() == 'CORRECTED' and calendars.follow() == 'PRESENT' and same(calendars)
    after = calendars.archive()
    assert after.cal.last == '2027-01-29' and not after.cal.session('2027-01-13') and after.cal.session('2027-01-14')
    (rev, config, proof), = calendars.history()
    assert (rev, config) == (before.rev, before.config) and [p['rows']['date'] for p in proof] == ['2027-01-13', '2027-01-15']
    assert after.config['revision'] == 'krx.'+close.digest([before.rev, proof])
    assert {k: v for k, v in after.config.items() if k not in ('sessions', 'revision')} == {
        k: v for k, v in before.config.items() if k not in ('sessions', 'revision')}
    calendars.put('2027-01-13', True)
    assert calendars.follow() == 'CORRECTED' and same(calendars) and len(calendars.history()) == 2


def test_the_archive_takes_over_closed_days_that_came_with_an_extension(calendars, monkeypatch):
    """A holiday that is declared long before is closed in the page that extends the watch calendar. No correction follows."""
    monkeypatch.setattr(watch_calendar, 'HOURS_THROUGH', '2027-01-20')
    calendars.put(page('2027-01-05', 20, {'2027-01-13', '2027-01-18', '2027-01-22'}))
    calendars.put('2027-01-18', True)
    assert calendars.watch().cal.last == '2027-01-20'
    assert calendars.follow() == 'CORRECTED' and calendars.follow() == 'PRESENT' and same(calendars)
    after = calendars.archive().cal
    assert not after.session('2027-01-13') and after.session('2027-01-18') and after.session('2027-01-22')
    (_, _, proof), = calendars.history()
    assert [(p['rows']['date'], p['rows']['opened']) for p in proof] == [('2027-01-13', False)]


def test_the_archive_refuses_a_correction_that_its_own_bars_deny(calendars):
    calendars.put(DAY, False)
    store = calendars.archive()
    with store.write() as db:
        db.execute("INSERT INTO db1_raw(id) VALUES('x')")
        db.execute("INSERT INTO db1_bars(id,symbol,interval,end) VALUES('x','010060','1d',?)", (store.cal.session(DAY).close_at,))
    with pytest.raises(Fault, match='CALENDAR_BARS'):
        calendars.follow()
    assert calendars.archive().cal.session(DAY)


@pytest.mark.parametrize('damage,code', [('page', 'CALENDAR_PAGE'), ('time', 'CALENDAR_PAGE'), ('drift', 'DRIFT')])
def test_the_archive_takes_over_nothing_that_the_watch_calendar_denies(calendars, tmp_path, damage, code):
    calendars.put('2027-01-07', False)
    watch = calendars.watch()
    with watch.write() as db:
        if damage == 'page':
            db.execute("UPDATE watch_calendar SET page=replace(page,'01-07','01-06')")
        elif damage == 'time':
            db.execute('UPDATE watch_calendar SET received=?', (shift(T, 61),))
        else:
            db.execute("UPDATE db1_config SET revision='other'")
    with pytest.raises(Fault, match=code):
        close.correct_calendar(calendars.archive(), watch, tmp_path, True)
    assert calendars.history() == []


@pytest.mark.parametrize('ends', ['2027-01-08', '2027-01-24', '2027-02-10'])
def test_the_archive_is_extended_over_corrected_days(calendars, tmp_path, ends):
    """Wherever the archive ends, with corrections before and after, in the overlap of two pages, and taken back."""
    calendars.put(page('2027-01-05', 20))                               # through 1/24
    calendars.put('2027-01-22', False)
    calendars.put('2027-01-07', False)
    calendars.put(page('2027-01-21', 21, {'2027-01-22'}))               # through 2/10
    calendars.put('2027-01-22', True)
    calendars.put('2027-01-21', False)
    calendars.put(page('2027-02-07', 10))                               # through 2/16
    calendars.put('2027-02-09', False)
    calendars.put('2027-02-15', False)
    shutil.rmtree(tmp_path/'archive')
    initialize(tmp_path/'archive', calendars.config(ends, kis_receipts=[{}]), 'fixture')
    with pytest.raises(Fault, match='CALENDAR_BASE'):
        close.extend_calendar(calendars.archive(), calendars.watch(), tmp_path, True)
    assert calendars.follow() == 'CORRECTED'
    assert close.extend_calendar(calendars.archive(), calendars.watch(), tmp_path, True) == 'EXTENDED'
    archive, watch = calendars.archive(), calendars.watch()
    assert archive.cal.sessions == watch.cal.sessions and archive.cal.last == '2027-02-16' and 'watch_prices' not in archive.config
    assert close.extend_calendar(archive, watch, tmp_path, True) == calendars.follow() == 'PRESENT'


@pytest.fixture
def served(calendars, monkeypatch):
    """A running reader on the archive, which has daily bars of 12/21 and 12/23 but none of 12/22."""
    from mi_service.api import Server
    from mi_service.dbv1 import api
    with calendars.archive().write() as db:
        for n, day in enumerate((DAY, '2026-12-23')):
            start, end = instant(day+'T09:00:00+09:00'), instant(day+'T15:30:00+09:00')
            db.execute('INSERT INTO db1_raw(id,source,seen,available,origin) VALUES(?,?,?,?,?)', (str(n), 'kis', end, end, 'receipt'))
            db.execute('INSERT INTO db1_bars VALUES(?,?,?,?,?,?,?,?,1,?,?,?)', (
                str(n), '010060', '1d', start, end, 'unadjusted', 'fixture',
                encode(dict(open='10', high='10', low='10', close='10', volume='1')), end, 'receipt', end))
    calendars.now = instant('2026-12-24T07:30:00+09:00')
    opened = []

    class Counted(Store):
        def __init__(self, *args):
            opened.append(args)
            super().__init__(*args)
    monkeypatch.setattr(api, 'Store', Counted)
    with Server(calendars.archive().root, 0) as server:
        server.RequestHandlerClass = api.Handler
        server.store, server.worker, server.reader, server.writer = calendars.archive(), None, 'read', 'write'
        server.reference_root = calendars.archive().root
        thread = threading.Thread(target=server.serve_forever, args=(.02,), daemon=True)
        thread.start()

        def ask():
            conn = HTTPConnection('127.0.0.1', server.server_port, timeout=5)
            conn.request('GET', '/api/market/read?'+urlencode(dict(symbol='010060', as_of=calendars.now, origin='receipt', bars=3)),
                         headers={'Authorization': 'Bearer read'})
            answer = conn.getresponse()
            body = decode(answer.read())
            conn.close()
            return answer.status, body
        try:
            yield SimpleNamespace(ask=ask, opened=opened, server=server)
        finally:
            server.shutdown()
            thread.join(2)


def test_a_running_reader_follows_a_corrected_calendar(calendars, served):
    before = calendars.archive().rev
    for _ in range(2):
        code, data = served.ask()
        assert code == 200 and data['calendar'] == before and '2026-12-22' in data['gaps']
    assert served.opened == []
    calendars.put('2026-12-22', False)
    assert calendars.follow() == 'CORRECTED'
    for _ in range(2):
        code, data = served.ask()
        assert code == 200 and data['calendar'] == calendars.archive().rev != before
        assert '2026-12-22' not in data['gaps'] and '2026-12-23' not in data['gaps']
    assert len(served.opened) == 1 and served.server.store.rev == calendars.archive().rev


def test_a_reader_that_cannot_open_the_new_calendar_does_not_answer_with_the_old(calendars, served):
    before = calendars.archive()
    with before.write() as db:
        db.execute("UPDATE db1_config SET revision='damaged'")
    for _ in range(2):
        code, data = served.ask()
        assert code == 503 and data['error_code'] == 'STORAGE'
    with before.write() as db:
        db.execute('UPDATE db1_config SET revision=?', (before.rev,))
    assert served.ask()[0] == 200


@pytest.mark.parametrize('case', ['nothing', 'corrected', 'refused', 'no watch store'])
def test_the_evening_corrects_the_calendar_before_the_days(calendars, tmp_path, monkeypatch, capsys, case):
    if case in ('corrected', 'refused'):
        calendars.put('2027-01-07', False)
    if case == 'refused':
        monkeypatch.setattr(close, '_rehearse', lambda *a: close.check(False, 'SPACE'))
    if case == 'no watch store':
        shutil.rmtree(tmp_path/'market')
    done = []
    real = close.Store

    def opened(root, clock=lambda: shift(T, 60)):
        store = real(root, clock)
        store.lane = 'archive'
        return store
    monkeypatch.setattr(close, 'Store', opened)
    monkeypatch.setattr(close, 'due', lambda store: [DAY])
    monkeypatch.setattr(close, 'attempt', lambda store, day, *a, **k: done.append(bool(store.cal.session('2027-01-07'))) or 'PRESENT')
    monkeypatch.setattr('sys.argv', ['db1_close', '--apply'])
    assert close.main() == (case in ('refused', 'no watch store'))
    out = capsys.readouterr().out.splitlines()
    assert done == [case != 'corrected'] and out[-1] == DAY+' PRESENT'
    assert out[:-1] == {'nothing': [], 'corrected': ['calendar CORRECTED'], 'refused': ['DB1_CLOSE_FAILED SPACE'],
                        'no watch store': ['DB1_CLOSE_FAILED STORAGE']}[case]


@pytest.mark.parametrize('case,code', [
    ('empty', 'CLOSE_DAILY_RESPONSE'),
    ('duplicate', 'CLOSE_DAILY_RESPONSE'),
    ('flag', 'CLOSE_DAILY_RESPONSE'),
    ('missing_flag', 'CLOSE_DAILY_RESPONSE'),
    ('price', 'CLOSE_PRICE_MISMATCH'),
    ('volume', 'CLOSE_VOLUME_MISMATCH'),
    ('invalid_volume', 'CLOSE_VOLUME_MISMATCH'),
])
def test_close_failure_reasons_remain_strict(source, tmp_path, case, code):
    store, daily, auction, _ = source
    rows = daily['output2']
    if case == 'empty':
        rows.clear()
    elif case == 'duplicate':
        rows.append(dict(rows[0]))
    elif case == 'flag':
        rows[0]['flng_cls_code'] = '01'
    elif case == 'missing_flag':
        del rows[0]['flng_cls_code']
    elif case == 'price':
        rows[0]['stck_clpr'] = '104'
    elif case == 'volume':
        rows[0]['acml_vol'] = '1'
    elif case == 'invalid_volume':
        rows[0]['acml_vol'] = 'invalid'
    with pytest.raises(Fault) as failure:
        close.sync(store, DAY, tmp_path, False)
    assert failure.value.code == code
    with store.read() as db:
        assert not db.execute('SELECT 1 FROM db1_runs').fetchone()


@pytest.fixture
def holiday(source):
    """Friday 25 December is closed and the market opens again on Monday the 28th."""
    store, *rest = source
    with store.write() as db:
        cfg = dict(store.config, sessions=[
            dict(date=d, sequence=i, open='09:00', close='15:30')
            for i, d in enumerate(('2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-28'))])
        db.execute('UPDATE db1_config SET calendar=?, revision=?', (encode(cfg), close.digest(cfg)))
    return store.root, *rest


def test_an_after_hours_price_waits_that_evening_and_fails_the_next_session(holiday, tmp_path):
    root, daily, _, _ = holiday
    evening = Store(root, lambda: T)
    morning = Store(root, lambda: instant('2026-12-22T07:18:00+09:00'))
    row = daily['output2'][0]
    row['stck_clpr'] = '104'
    assert close.attempt(evening, DAY, tmp_path, True) == 'WAITING_NEXT_SESSION'
    with pytest.raises(Fault, match='CLOSE_PRICE_MISMATCH'):
        close.attempt(morning, DAY, tmp_path, True)
    with evening.read() as db:
        assert not db.execute('SELECT 1 FROM db1_runs').fetchone()
    row['acml_vol'] = '1'
    row['stck_clpr'] = '105'
    with pytest.raises(Fault, match='CLOSE_VOLUME_MISMATCH'):
        close.attempt(evening, DAY, tmp_path, True)
    row['acml_vol'] = '50'
    assert close.attempt(morning, DAY, tmp_path, True) == 'INSERTED'


@pytest.mark.parametrize('at,waits', [
    ('2026-12-24T17:12:00+09:00', True), ('2026-12-25T07:18:00+09:00', True),
    ('2026-12-25T17:12:00+09:00', True), ('2026-12-27T12:00:00+09:00', True),
    ('2026-12-28T07:18:00+09:00', False), ('2026-12-28T16:12:00+09:00', False),
])
def test_the_wait_lasts_until_the_next_session_not_the_next_day(holiday, tmp_path, monkeypatch, at, waits):
    store = Store(holiday[0], lambda: instant(at))
    assert '2026-12-24' in close.due(store)

    def refuse(*args, **kwargs):
        raise Fault('CLOSE_PRICE_MISMATCH')
    monkeypatch.setattr(close, 'sync', refuse)
    if waits:
        assert close.attempt(store, '2026-12-24', tmp_path, True) == 'WAITING_NEXT_SESSION'
        # An older day had its next session already.
        with pytest.raises(Fault, match='CLOSE_PRICE_MISMATCH'):
            close.attempt(store, '2026-12-23', tmp_path, True)
    else:
        with pytest.raises(Fault, match='CLOSE_PRICE_MISMATCH'):
            close.attempt(store, '2026-12-24', tmp_path, True)


def test_close_volume_equal_to_auction_is_valid(source, tmp_path):
    store, daily, auction, _ = source
    daily['output2'][0]['acml_vol'] = auction['output2'][0]['cntg_vol']
    assert close.sync(store, DAY, tmp_path, False) == 'VERIFIED'
    with store.read() as db:
        assert not db.execute('SELECT 1 FROM db1_runs').fetchone()
