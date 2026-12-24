"""R5.1 reads its morning inputs from DB1 only and stops when this morning's collection is not complete."""
from datetime import date, datetime, timedelta
import json

import pytest

from mi_service.dbv1.core import Fault
from tests.test_db1 import OCI, bar
from tools import r5_packet, watch_inputs, watch_prices as w

DAYS = ('2026-12-28', '2026-12-29', '2026-12-30')
LAST = DAYS[-1]
AT = datetime.fromisoformat('2027-01-04T08:20:00+09:00')


def seen(day, clock='07:30'):
    return w.instant(f'{day}T{clock}:00+09:00')


@pytest.fixture
def home(tmp_path, monkeypatch):
    source = dict(source='KRX.test', coverage={'from': '2026-12-28', 'to': '2027-12-31'},
                  sessions=[dict(date=d, open='09:00', close='15:30') for d in (*DAYS, '2027-01-04')])
    for name in ('prism-watchlist', 'prism-minute-archive'):
        (tmp_path/name).mkdir(mode=0o700)
        w.initialize(tmp_path/name/'market', w.calendar(source, [OCI]), 'archive')
    home = tmp_path/'prism-watchlist/market'
    for day, flag in zip(DAYS, ('00', '02', '00')):       # the 29th is the year-end ex-dividend day
        put(home, day, 1000, seen(LAST, '20:10'), flng_cls_code=flag)
    with w.Store(home).write() as db:
        db.execute('CREATE TABLE watch_closes(symbol TEXT,day TEXT,received TEXT,raw TEXT)')
        db.execute('INSERT INTO watch_closes VALUES(?,?,?,?)', (OCI, LAST, seen(LAST, '16:04'), json.dumps(dict(stck_prpr='990'))))
    return home


def put(root, day, price, at, **more):
    store = w.Store(root)
    store.clock = lambda: at
    w.append(store, OCI, '1d', [(day, dict(bar(price), stck_bsop_date=day.replace('-', ''), **more))], at)


def daily(home, at=AT):
    return r5_packet.daily(OCI, LAST, at, home)


def stops(code, call, *args):
    with pytest.raises(Fault) as err:
        call(*args)
    assert err.value.code == code


def test_the_last_close_must_be_the_auction_of_the_morning_check(home):
    stops('DB1_CLOSE_NOT_CONFIRMED', daily, home)           # 1000 still has the after-hours trades in it
    put(home, LAST, 990, seen('2027-01-04', '08:30'))
    stops('DB1_CLOSE_NOT_CONFIRMED', daily, home)           # received after the packet was built
    got = daily(home, AT+timedelta(hours=1))
    assert [x[0] for x in got] == list(DAYS) and [x[4] for x in got] == [1000, 1000, 990]


def test_the_newest_receipt_answers_whichever_store_has_it(home):
    archive = home.parents[1]/'prism-minute-archive/market'
    put(archive, DAYS[0], 1010, seen('2027-01-04', '07:00'))
    put(archive, LAST, 1020, seen(LAST, '19:20'))
    put(home, LAST, 990, seen('2027-01-04'))
    assert [x[4] for x in daily(home)] == [1010, 1000, 990]


def test_a_missing_or_adjusted_day_stops_the_packet(home):
    put(home, LAST, 990, seen('2027-01-04'))
    assert daily(home)
    put(home, DAYS[0], 500, seen('2027-01-04'), flng_cls_code='03')
    stops('DB1_DAILY_EXCLUDED', daily, home)
    with w.Store(home).write() as db:
        db.execute('DELETE FROM db1_bars WHERE start<?', (w.instant('2026-12-29T00:00:00+09:00'),))
    stops('DB1_DAILY_MISSING', daily, home)


# The morning collection

def answers(until=LAST, count=30, **broken):
    def fetch(api, tr, output, **params):
        calls.append((tr, params.get('FID_INPUT_ISCD')))
        if tr in broken:
            raise broken[tr]
        if tr == 'FHKUP03500100':
            first, last = (datetime.strptime(params['FID_INPUT_DATE_'+n], '%Y%m%d').date() for n in '12')
            assert (last-first).days == 69
            return [dict(stck_bsop_date=f'{first+timedelta(days=i):%Y%m%d}', bstp_nmix_prpr='2700.55') for i in range(70)]
        days = [f'{date.fromisoformat(until)-timedelta(days=i):%Y%m%d}' for i in range(count)]
        if tr == 'FHPTJ04160001':
            return [dict(stck_bsop_date=d, stck_clpr='100', frgn_ntby_qty='-5', orgn_ntby_qty='3', prsn_ntby_qty='2') for d in days]
        assert tr == 'FHKST01010400'
        return [dict(stck_bsop_date='20270104', hts_frgn_ehrt='')]+[dict(stck_bsop_date=d, hts_frgn_ehrt='14.93') for d in days]
    calls = []
    fetch.calls = calls
    return fetch


def saved(home, at=AT):
    return lambda symbol, item: watch_inputs.read(w.Store(home), symbol, item, LAST, at)


def test_collection_adds_only_news_and_proves_the_second_look(home, monkeypatch):
    store = w.Store(home)

    def collect(at, **more):
        monkeypatch.setattr(watch_inputs, 'now', lambda: at)
        return watch_inputs.collect(store, answers(**more), OCI, LAST)

    def count():
        with store.read() as db:
            return db.execute('SELECT count(*) FROM watch_inputs').fetchone()[0]
    assert saved(home)(OCI, 'foreignQty') == {}             # nothing was ever collected
    assert collect(seen(LAST, '16:00')) == []
    first = count()
    assert first == 2*140 + 3*30 + 30
    assert saved(home)(OCI, 'foreignQty') == {}             # the evening figures are not final
    assert collect(seen('2027-01-04')) == [] and count() == first+6
    values = saved(home)
    days = [f'{date.fromisoformat(LAST)-timedelta(days=i)}' for i in range(20)][::-1]
    flow = r5_packet.flow(OCI, days, dict.fromkeys(days, 7), values)
    assert flow[LAST] == dict(foreign=-5, institution=3, person=2, volume=7, foreignPct=14.93) and list(flow) == days
    assert r5_packet.index('KOSDAQ', days, values)[-1] == [LAST, 2700.55]
    assert saved(home, AT-timedelta(hours=1))('KOSPI', 'close') == {}       # not yet known at 07:20


def test_one_failure_is_tried_again_and_does_not_stop_the_rest(home, monkeypatch, capsys):
    monkeypatch.setattr(watch_inputs, 'now', lambda: seen('2027-01-04'))
    fetch = answers(FHPTJ04160001=ValueError('secret payload'))
    assert watch_inputs.collect(w.Store(home), fetch, OCI, LAST) == ['investors']
    assert [tr for tr, _ in fetch.calls].count('FHPTJ04160001') == 2 and 'secret' not in capsys.readouterr().out
    values = saved(home)
    stops('DB1_FLOW_STALE', r5_packet.flow, OCI, [LAST], {LAST: 1}, values)
    assert r5_packet.index('KOSPI', [LAST], values)
    # An answer that ends before the previous session is not this morning's answer.
    monkeypatch.setattr(watch_inputs, 'now', lambda: seen('2027-01-04', '07:40'))
    assert watch_inputs.collect(w.Store(home), answers(until='2026-12-29'), OCI, LAST) == ['investors', 'ownership']


def test_an_unknown_ownership_ratio_is_missing_and_not_zero():
    rows = [[str(i), 1, 1, 1, 1, 10] for i in range(20)]
    day = dict(foreign=1, institution=1, person=1, volume=10, foreignPct=None)
    assert r5_packet.flows(rows, {str(i): day for i in range(20)})['foreignOwnershipChange20'] == 'MISSING'


def test_no_buy_dates_follow_the_official_calendar():
    """The last session before a closure of four days or more, and the ex-dividend day."""
    from tools.swing_events import CALENDAR
    closed = {'2026-12-31', '2027-01-01', '2027-02-08', '2027-02-09', '2027-03-01'}
    first, last = (date.fromisoformat(CALENDAR[k]) for k in ('from', 'through'))
    days = [first+timedelta(days=i) for i in range((last-first).days+1)]
    days = [d for d in days if d.weekday() < 5 and d.isoformat() not in closed]
    before = {a.isoformat() for a, b in zip(days, days[1:]) if (b-a).days > 4}
    assert set(CALENDAR['noBuyDates']) == before | {'2026-12-29'} and last.isoformat() == '2027-03-31'
