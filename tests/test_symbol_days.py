"""tools.symbol_days on small synthetic stores. No network, no real prices."""
from contextlib import closing
from datetime import date, datetime, timedelta
import json
import sqlite3

import pytest

from mi_service.store import digest, encode
from research.swing_news.store import KST
from tests.test_db1 import CHART, HYNIX, OCI, bar, quiet
from tests.test_db1_gather import fred, rebuilt, receipt
from tools import company_filings, db1, db1_gather, kis_titles, swing_feed_flow, symbol_days as d, watch_prices as w

SAMSUNG = '005930'
START = date(2026, 11, 23)
# 23 sessions up to Thursday 24 December. Friday the 25th is a holiday, Monday the 28th is the next session.
DAYS = [x.isoformat() for n in range(32) if (x := START+timedelta(n)).weekday() < 5][:24]
PRIOR, DAY, NEXT = '2026-12-23', '2026-12-24', '2026-12-28'
SEEN = '2026-12-24T11:10:00.000000+00:00'
EVENING, MORNING = '2026-12-24T11:47:00.000000+00:00', '2026-12-27T23:36:00.000000+00:00'
SECRET = 11509371.95        # stands for every amount in the source files


def write(file, value):
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(json.dumps(value, ensure_ascii=False))


def add(state, code, days, price, seen=SEEN, store='prism-watchlist'):
    store = w.Store(state/store/'market')
    store.clock = lambda: seen
    w.append(store, code, '1d', [(day, dict(bar(price), stck_bsop_date=day.replace('-', ''))) for day in days], seen)


@pytest.fixture
def state(tmp_path):
    state = tmp_path/'state'
    source = dict(source='KRX.test', coverage={'from': DAYS[0], 'to': '2026-12-30'},
                  sessions=[dict(date=x, open='09:00', close='15:30') for x in (*DAYS, NEXT)])
    for name, codes in (('prism-watchlist', [OCI, SAMSUNG]), ('prism-minute-archive', [OCI, SAMSUNG]),
                        ('prism-minute-archive-research', [HYNIX])):
        (state/name).mkdir(parents=True, mode=0o700)
        w.initialize(state/name/'market', w.calendar(source, codes), 'archive')
    for root in (state/'prism-agent-db1/archive', state/'prism-agent-db1/local-feed/reference', state/CHART):
        root.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        w.initialize(root, w.calendar(source, [OCI]), 'archive')
    (state/'prism-feed').mkdir(mode=0o700)
    flows = swing_feed_flow.Store(state/'prism-feed/flows.sqlite3')
    flows.add(SAMSUNG, 'investor_daily', [(DAY, '', dict(foreignQty=-5, institutionQty=7, foreignAmount=SECRET))],
              datetime.fromisoformat(SEEN).astimezone(KST), 'broker')
    write(state/'prism-watchlist/symbols.json', {OCI: 'OCI홀딩스', SAMSUNG: '삼성전자'})
    add(state, SAMSUNG, DAYS[:-1], 100)
    add(state, SAMSUNG, [DAY], 110)
    add(state, OCI, DAYS, 200)
    add(state, HYNIX, DAYS, 888, store='prism-minute-archive-research')
    db1.copy(state, state/CHART, True, quiet)
    db1.on(state, state/CHART, True, quiet, versions=list)
    seal(state, OCI, '2026-12-14', '2026-12-18')
    fred(state, '2026-12-24T01:18:00Z', SP500=[])
    return state


def seal(state, code, *period):
    registry = json.loads((state/db1.REGISTRY).read_bytes())
    registry['symbols'][code]['sealed'] = [list(period)]
    write(state/db1.REGISTRY, registry)


def opinion(state, day, action='ALLOW', risk='LOW', factor=1.0):
    folder, answer = state/'prism-watchlist'/SAMSUNG/'forward/morning'/day, dict(action=action, risk=risk, entryFactor=factor)
    write(folder/'answer.json', dict(answer=answer))
    write(folder/'plan.json', dict(ticker=SAMSUNG, ids=['PRICE'], source=digest(dict(answer=answer)), answer=answer, date=day,
                                   mode='PAPER_ONLY', decisionEligible=False, priorClose=100, completed=day+'T08:12:00+09:00'))


def r5(state, day, other=None):
    write(state/'prism-r5'/OCI/day/'plan.json', dict(
        policy='r5', ticker=OCI, date=day, completed=day+'T08:23:00+09:00', status='ALLOW', veto=True, levels=[6.666, 8, 11, 14, 18, 24],
        weights=[7, 7, 8, 11, 12, 10], targets=[], stop=6.5, stopFrom=6, hold=10, exitAt='close', priorClose=SECRET))
    if other:
        paper = state/'prism-agent-db1/paper'
        write(paper/'status'/day/'decision.json', dict(date=day, status='PAPER_READY'))
        write(paper/'sessions'/day/'plan.json', dict(mode='PAPER_ONLY', decisionEligible=False, date=day, ids=['PRICE'],
                                                    completed=day+'T08:41:00+09:00', answer=other))


def book(state, code, name, days, fills=(), **extra):
    write(state/'prism-watchlist'/code/'forward'/(name+'.json'), dict(
        ticker=code, policy=name, mode='PAPER_ONLY', cash=SECRET, equity=SECRET, fills=[dict(date=x, cash=SECRET) for x in fills],
        days=[dict(date=day, net=net, status=status, cash=SECRET, equity=SECRET) for day, net, status in days], **extra))


def packet(state, day, previous, titles, value=5000.0, code=SAMSUNG):
    rows = [dict(id=str(n), publishedAt=previous+'T10:00:00+09:00', title=f'삼성전자 {n}', tagged=True) for n in range(titles)]
    write(state/'prism-kis-titles'/day/(code+'.json'), kis_titles.packet(code, day, previous, rows, value, (1, 2), live=True))


def filings(state, rows, ran):
    with closing(company_filings.store(state/company_filings.FILE)) as db, db:
        for receipt, day, title in rows:
            db.execute('INSERT INTO filings VALUES(?,?,?,?,?,?,?)', (receipt, SAMSUNG, title, '삼성전자', day, '', ran))
        db.execute("INSERT INTO runs VALUES(?,?,'OK',1,1,1)", (SAMSUNG, ran))


def collected(state, at):
    """The gathering job runs before the summary, as its timer does."""
    db1_gather.sync(state)
    return d.sync(state, at)


def read(state, code, day=None):
    with closing(sqlite3.connect(state/d.FILE)) as db:
        rows = {x: json.loads(body) for x, body in db.execute('SELECT day,body FROM latest WHERE symbol=?', (code,))}
    return rows[day] if day else rows


def test_a_full_day_and_every_unknown_part_is_named(state):
    opinion(state, DAY, action='WAIT', risk='MEDIUM', factor=1.1)
    book(state, SAMSUNG, 's1', [(PRIOR, 2.0, 'MARKED'), (DAY, 1.0, 'MARKED')], fills=[DAY, DAY], historyThrough=PRIOR)
    packet(state, DAY, PRIOR, 3)
    filings(state, [('20261224000001', DAY, '임원ㆍ주요주주특정증권등소유상황보고서'), ('20261224000002', DAY, '분기보고서')],
            '2026-12-24T10:08:00.000000+00:00')
    assert collected(state, EVENING) == 0
    row = read(state, SAMSUNG, DAY)
    assert row['price'] == dict(open=110, high=110, low=110, close=110, volume=110, change=10.0, volumeRatio=1.1)
    assert row['flow'] == dict(foreign=-5, institution=7) and row['news'] == dict(count=3)
    assert row['filings'] == dict(count=2, ownership=1, titles=[dict(receipt='20261224000002', title='분기보고서')])
    assert row['plan'] == dict(policy='s1', stance='WAIT', risk='MEDIUM', allow=True, weights=[10, 10, 10, 20, 20, 30],
                               levels=[7.7, 8.39, 9.08, 9.76, 10.44, 11.11])
    assert row['paper'] == dict(policy='s1', basis='FORWARD', fills=2, change=-.98)
    assert row['kospi'] is None and row['us'] is None and row['missing'] == ['kospi', 'us']
    before = read(state, SAMSUNG, PRIOR)
    assert before['kospi'] == dict(close=5000.0, change=None) and before['flow'] == dict(foreign=1, institution=2)
    assert before['paper'] == dict(policy='s1', basis='REPLAY', fills=0, change=2.0)
    assert before['filings'] == dict(count=0, ownership=0, titles=[])           # A run after the day proves that there was none.
    assert before['missing'] == ['us', 'news', 'plan', 'kospi.change']
    assert read(state, SAMSUNG, DAYS[0])['price']['change'] is None


def test_nothing_known_is_unknown_and_not_zero(state):
    packet(state, DAY, PRIOR, 0)
    book(state, SAMSUNG, 's1', [(PRIOR, 0, 'MARKED'), (DAY, 0, 'INTRADAY')])
    assert collected(state, EVENING) == 0
    row = read(state, SAMSUNG, DAY)
    assert all(row[part] is None for part in ('kospi', 'us', 'filings', 'news', 'plan', 'paper'))
    assert row['missing'] == ['kospi', 'us', 'filings', 'news', 'plan', 'paper']
    filings(state, [], '2026-12-24T03:00:00.000000+00:00')                      # Noon: more can still be filed today.
    d.sync(state, EVENING)
    assert read(state, SAMSUNG, DAY)['filings'] is None and read(state, SAMSUNG, PRIOR)['filings']['count'] == 0


def test_a_repeated_run_adds_nothing_and_a_late_value_is_a_new_revision(state):
    assert d.sync(state, EVENING) == 0
    assert d.sync(state, EVENING) == 0
    with closing(sqlite3.connect(state/d.FILE)) as db:
        assert db.execute('SELECT max(revision) FROM days').fetchone()[0] == 1
        assert db.execute('SELECT added,revised FROM runs').fetchall()[1] == (0, 0)
    add(state, SAMSUNG, [DAY], 111, '2026-12-27T22:30:00.000000+00:00')
    packet(state, NEXT, DAY, 4)
    assert collected(state, MORNING) == 0
    with closing(sqlite3.connect(state/d.FILE)) as db:
        rows = db.execute('SELECT revision,body,changed FROM days WHERE symbol=? AND day=?', (SAMSUNG, DAY)).fetchall()
    assert [(r, json.loads(body)['price']['close'], json.loads(changed)) for r, body, changed in rows] == [
        (1, 110, []), (2, 111, ['price', 'kospi'])]
    assert NEXT not in read(state, SAMSUNG)


def test_us_values_are_those_known_before_the_open(state):
    fred(state, '2026-12-24T01:18:00Z', SP500=[(PRIOR, 7100.0), ('2026-12-22', 7000.0), ('2026-12-21', 6900.0)],
         DEXKOUS=[('2026-12-18', 1340.0), ('2026-12-16', 1356.0), ('2026-12-15', 1300.0)])
    receipt(state, '2026-12-22T23:28:00Z', 'SP500', '2026-12-22', 7001.0)
    receipt(state, '2026-12-23T23:28:00Z', 'SP500', PRIOR, 7101.0)
    receipt(state, '2026-12-24T00:30:00Z', 'SP500', PRIOR, 7105.0)         # 09:30 in Seoul: after the open
    assert collected(state, EVENING) == 0
    row = read(state, SAMSUNG, DAY)
    assert row['us'] == dict(sp500=dict(day=PRIOR, value=7101.0, change=1.43, basis='KNOWN'), nasdaq=None, vix=None,
                             usdkrw=dict(day='2026-12-16', value=1356.0, change=4.31, basis='LATER'))
    assert row['missing'][:4] == ['kospi', 'filings', 'news', 'plan'] and row['missing'][-2:] == ['us.nasdaq', 'us.vix']
    # Nothing had been received on that computer by the 22nd: the value that was public by then, marked as later.
    assert read(state, SAMSUNG, '2026-12-22')['us']['sp500'] == dict(day='2026-12-21', value=6900.0, change=None, basis='LATER')
    assert read(state, SAMSUNG, DAYS[0])['us'] is None


def test_a_rebuilt_packet_without_titles_is_a_day_without_news(state):
    rebuilt(state, (SAMSUNG, PRIOR, '2026-12-22', 0, 4900.0))
    packet(state, PRIOR, '2026-12-22', 0, None)                            # The live query may have failed.
    assert collected(state, EVENING) == 0
    row = read(state, SAMSUNG, PRIOR)
    assert row['news'] == dict(count=0) and 'news' not in row['missing']
    assert read(state, SAMSUNG, '2026-12-22')['kospi']['close'] == 4900.0


def test_an_empty_live_packet_is_0_only_with_the_recorded_answer(state):
    packet(state, DAY, PRIOR, 0)
    collected(state, EVENING)
    assert read(state, SAMSUNG, DAY)['news'] is None and 'news' in read(state, SAMSUNG, DAY)['missing']
    folder = state/'prism-kis-titles'
    hash = json.loads((folder/DAY/(SAMSUNG+'.json')).read_bytes())['inputHash']
    write(folder/'answered'/(DAY+'.json'), dict(version=1, day=DAY, answered={SAMSUNG: hash}))
    collected(state, EVENING)
    assert read(state, SAMSUNG, DAY)['news'] == dict(count=0) and 'news' not in read(state, SAMSUNG, DAY)['missing']


def test_values_stay_when_the_gathered_store_is_missing_and_an_old_row_gets_the_new_part(state):
    packet(state, DAY, PRIOR, 3)
    assert collected(state, EVENING) == 0
    before = read(state, SAMSUNG)
    (state/db1_gather.FILE).unlink()
    assert d.sync(state, EVENING) == 0 and read(state, SAMSUNG) == before
    with closing(sqlite3.connect(state/d.FILE)) as db, db:                  # A row written before the part `us` existed.
        old = {k: v for k, v in before[PRIOR].items() if k != 'us'} | dict(missing=['news'])
        db.execute('UPDATE days SET body=? WHERE symbol=? AND day=?', (encode(old), SAMSUNG, PRIOR))
    assert d.sync(state, EVENING) == d.sync(state, EVENING) == 0
    assert read(state, SAMSUNG) == before
    with closing(sqlite3.connect(state/d.FILE)) as db:
        assert db.execute('SELECT day,changed FROM days WHERE revision>1').fetchall() == [(PRIOR, '["us"]')]


def test_the_regular_close_counts_and_not_the_after_hours_price(state):
    store = w.Store(state/'prism-watchlist/market')
    with store.write() as db:
        db.execute('CREATE TABLE watch_closes(symbol TEXT,day TEXT,received TEXT,raw TEXT)')
        db.execute('INSERT INTO watch_closes VALUES(?,?,?,?)', (SAMSUNG, DAY, SEEN, encode(dict(stck_prpr='110'))))
    late = dict(bar(110), stck_clpr='112', stck_hgpr='113', stck_bsop_date='20261224')
    store.clock = lambda: EVENING
    w.append(store, SAMSUNG, '1d', [(DAY, late)], EVENING)
    d.sync(state, EVENING)
    price = read(state, SAMSUNG, DAY)['price']
    assert (price['high'], price['close'], price['change']) == (113, 110, 10.0)


def test_sealed_days_have_no_row_and_leave_no_trace_after_them(state):
    assert d.sync(state, EVENING) == 0
    rows = read(state, OCI)
    assert set(rows) == {x for x in DAYS if not '2026-12-14' <= x <= '2026-12-18'}
    after = rows['2026-12-21']['price']
    assert after['close'] == 200 and after['change'] is None and after['volumeRatio'] is None
    assert not read(state, HYNIX)           # A research symbol is not on the watchlist.


def test_the_r5_plan_with_and_without_its_confirmation(state):
    r5(state, DAY)
    book(state, OCI, 'r5', [(DAY, 0, 'MARKED')])
    d.sync(state, EVENING)
    row = read(state, OCI, DAY)
    assert row['plan']['levels'][0] == 6.67 and row['plan']['allow'] is True and 'plan.confirm' in row['missing']
    assert row['paper'] == dict(policy='r5', basis='FORWARD', fills=0, change=0)
    r5(state, DAY, dict(action='AVOID', risk='HIGH'))
    d.sync(state, EVENING)
    row = read(state, OCI, DAY)
    assert row['plan']['confirm'] == dict(stance='AVOID', risk='HIGH', blocked=True) and row['plan']['allow'] is False
    assert 'plan.confirm' not in row['missing']


@pytest.mark.parametrize('name', ['noBuyDates', 'laterNoBuyDates'])
def test_the_r5_plan_of_a_day_without_new_buys(state, monkeypatch, name):
    from tools.swing_events import CALENDAR
    r5(state, DAY)
    d.sync(state, EVENING)
    assert read(state, OCI, DAY)['plan']['allow'] is True
    monkeypatch.setitem(CALENDAR[name], DAY, 'example')
    d.sync(state, EVENING)
    assert read(state, OCI, DAY)['plan']['allow'] is False


def test_a_damaged_or_removed_file_is_reported_and_known_values_stay(state, capsys):
    opinion(state, DAY)
    d.sync(state, EVENING)
    file = state/'prism-watchlist'/SAMSUNG/'forward/morning'/DAY/'plan.json'
    file.write_text('{')
    assert d.sync(state, EVENING) == 1
    assert 'UNREADABLE plan 2026-12-24 005930' in capsys.readouterr().err
    file.unlink()
    assert d.sync(state, EVENING) == 0
    row = read(state, SAMSUNG, DAY)
    assert row['plan']['policy'] == 's1' and 'plan' not in row['missing']


def test_no_amount_of_any_account_or_practice_book_is_stored(state):
    opinion(state, DAY)
    r5(state, DAY, dict(action='ALLOW', risk='LOW'))
    book(state, SAMSUNG, 's1', [(DAY, 15.09, 'MARKED')], fills=[DAY])
    write(state/'prism-live-oci'/DAY/'status.json', dict(cash=SECRET))
    assert d.sync(state, EVENING) == 0
    raw = (state/d.FILE).read_bytes()
    assert b'11509371' not in raw and not any(word in raw for word in (b'cash', b'equity', b'shares', b'Amount', b'live-oci'))


def test_a_holiday_run_ends_quietly_and_an_expired_calendar_stops(state):
    d.sync(state, EVENING)
    before = read(state, SAMSUNG)
    assert d.sync(state, '2026-12-25T11:47:00.000000+00:00') == 0 and read(state, SAMSUNG) == before
    with pytest.raises(d.Stopped, match='CALENDAR_EXPIRED'):
        d.sync(state, '2027-01-05T00:00:00.000000+00:00')


def test_connect_offers_the_rows_and_the_store_is_private(state):
    d.sync(state, EVENING)
    assert (state/d.FILE).stat().st_mode & 0o077 == 0
    with db1.connect(state) as db:
        assert db.execute('SELECT count(*) FROM summary.latest WHERE symbol=?', (SAMSUNG,)).fetchone()[0] == len(DAYS)


def test_the_ladder_constants_are_those_of_the_practice_engine():
    text = (db1.Path(d.__file__).parent/'oci_r4.mjs').read_text()
    assert 'plan:{dip:10,gap:.75,weight:[10,10,10,20,20,30,0]' in text and 'S1 = {dip:7,gap:.75,weight:R4.plan.weight' in text
    assert d.LADDERS == {'r4': (10, .75), 's1': (7, .75)} and d.WEIGHTS == [10, 10, 10, 20, 20, 30]
