"""R10: the nine lines, where the first buy goes, the money and the places of the later ones, and the sale in parts.

Made-up prices. No network, model, store or approval file.
"""
from datetime import date, timedelta
import json
import math
from pathlib import Path
import re
import sqlite3

import pytest

from tools import swing_live_a1 as a1, swing_live_r10 as r10
from tools.swing_live_ledger import State, apply

DAYS = [(date(2026, 1, 1)+timedelta(n)).isoformat() for n in range(130)]
NONE = dict.fromkeys(r10.LINES)


def bars(closes, wide=0):
    return {day: (c+wide, c-wide, c) for day, c in zip(DAYS[-len(closes):], closes)}


def lines(width=10, **values):
    return dict(close=100000, width=width, values={**NONE, **values}, why={})


# The lines

def test_the_averages_and_the_width():
    out = r10.found(DAYS, set(), bars([1000]*10+[2000/2]*60+[1200]*40+[1300]*20, 13))
    assert out['close'] == 1300 and out['width'] == pytest.approx(2) and not out['why']
    assert (out['values']['ma20'], out['values']['ma60']) == (1300, pytest.approx((1200*40+1300*20)/60))
    assert out['values']['ma120'] == pytest.approx((1000*60+1200*40+1300*20)/120)


def test_the_middle_lines():
    """Highs 10 above and lows 10 below the closes, which rise by one a day: every middle is known by hand."""
    out = r10.found(DAYS, set(), bars([1000+n for n in range(130)], 10))['values']      # the last close is 1129
    assert out['base'] == (1129+1104)/2
    # 26 sessions back the last bar is 1104: (1104+1096)/2, (1104+1079)/2 and (1104+1053)/2
    assert out['cloudTop'] == ((1104+1096)/2+(1104+1079)/2)/2 and out['cloudBottom'] == (1104+1053)/2


def test_the_straight_line_goes_on_to_today():
    out = r10.found(DAYS, set(), bars([1000*math.exp(.002*n) for n in range(130)]))['values']
    assert out['channel60'] == out['channel120'] == pytest.approx(1000*math.exp(.002*130))


def test_the_tenth_percentile_is_cut_between_two_neighbours():
    # Flat closes with one low one in the middle of 11: the slope is zero, and a tenth of the way is the second lowest.
    closes = [100]*5+[90]+[100]*5
    mean = (10*math.log(100)+math.log(90))/11
    assert r10.channel(closes) == pytest.approx(math.exp(mean+math.log(100)-mean)) == pytest.approx(100)
    closes = [100]*3+[90]+[100]*3       # 7 values: .6 of the way from the lowest to the next
    assert r10.channel(closes) == pytest.approx(90*(100/90)**.6)


def test_the_fan_starts_21_sessions_ago():
    closes = [1000*(1.01 if n % 2 else 1) for n in range(110)]       # the last one is the session 21 before today
    out = r10.found(DAYS, set(), bars(closes+[1100]*20))['values']
    s = math.log(1.01)      # the moves change between plus and minus this, so their mean is zero
    assert out['fan'] == pytest.approx(1010*math.exp(-1.2816*s*math.sqrt(20)))


@pytest.mark.parametrize('back,gone', [
    (1, {'ma20', 'ma60', 'ma120', 'channel120', 'channel60', 'base'}), (20, {'ma20', 'ma60', 'ma120', 'channel120', 'channel60', 'base'}),
    (21, {'ma60', 'ma120', 'channel120', 'channel60', 'base', 'fan'}), (26, {'ma60', 'ma120', 'channel120', 'channel60', 'base', 'fan', 'cloudTop', 'cloudBottom'}),
    (61, {'ma120', 'channel120', 'fan', 'cloudTop', 'cloudBottom'}), (77, {'ma120', 'channel120', 'fan', 'cloudTop', 'cloudBottom'}),
    (78, {'ma120', 'channel120', 'fan'}), (81, {'ma120', 'channel120', 'fan'}), (82, {'ma120', 'channel120'}), (120, {'ma120', 'channel120'}), (121, set())])
def test_a_sealed_or_missing_day_takes_its_lines_away(back, gone):
    prices = bars([1000+n for n in range(130)], 10)
    whole = r10.found(DAYS, set(), prices)['values']
    out = r10.found(DAYS, {DAYS[-back]}, {**prices, DAYS[-back]: (9e9, 1, 5e8)})      # its price is there and must not be used
    if back == 1:       # without the last close no line stands
        gone = set(r10.LINES)
    assert {n for n, v in out['values'].items() if v is None} == gone == set(out['why'])
    assert all(v is None or v == whole[n] for n, v in out['values'].items()) and (out['width'] is None) == (back <= 14)
    del prices[DAYS[-back]]
    out = r10.found(DAYS, set(), prices)
    assert {n for n, v in out['values'].items() if v is None} == gone and set(out['why'].values()) <= {'MISSING'}


def test_a_jump_takes_every_line_in_old_money_away():
    out = r10.found(DAYS, set(), bars([2000]*120+[1000]*10))
    assert set(out['values'].values()) == {None} and set(out['why'].values()) == {'JUMP'} and out['width'] is None
    out = r10.found(DAYS, set(), bars([2000]*65+[1000]*65))
    assert {n for n, v in out['values'].items() if v} == {'ma20', 'ma60', 'channel60', 'base'}


def test_a_short_history():
    assert {n for n, v in r10.found(DAYS[-30:], set(), bars([1000]*30))['values'].items() if v} == {'ma20', 'base'}


# The first price

@pytest.mark.parametrize('values,price,by', [
    # A is 10,000, so lines within 5,000 are one place
    (dict(ma20=95000, fan=93000, base=90000), 95000, 'THREE'),
    (dict(ma20=95000, fan=93000, base=89900), 95000, 'TWO'),                    # the third is too far below
    (dict(ma20=98000, ma60=97000, base=91000, fan=90500), 91000, 'TWO'),        # two averages are one kind
    (dict(ma20=99000, fan=98000, base=92000, ma60=91500, channel60=91000), 92000, 'THREE'),      # three goes before two
    (dict(ma20=100000, fan=99000, base=98000), 99000, 'TWO'),                   # not below the last close
    (dict(ma20=95000), 98000, 'AI'), ({}, 98000, 'AI'),
    # A place more than 10% down is no price for today
    (dict(ma20=94000, fan=93000, base=82000, ma60=81000, channel60=80000), 94000, 'TWO'),
    (dict(ma20=88000, fan=87000, base=82000, ma60=81000, channel60=80000), 98000, 'AI'),
    (dict(ma20=90000, fan=89000, base=88000), 90000, 'THREE'), (dict(ma20=90000, fan=89000), 90000, 'TWO'),
    (dict(ma20=89999, fan=89000, base=88000), 98000, 'AI'),
    (dict(ma20=94987, fan=93000, base=91000), 94900, 'THREE')])
def test_where_the_first_buy_goes(values, price, by):
    assert r10.first(2, 100000, lines(**values)) == (price, by)


def test_without_the_width_or_the_lines_the_morning_plan_decides():
    assert r10.first(2, 100000, lines(None, ma20=95000, fan=93000, base=90000)) == (98000, 'AI')
    assert r10.first(2, 100000, None) == (98000, 'AI')


# The money and the places

def held(*steps, stage=None, amount=10_000_000, sold=0):
    """Shares of R10 from (stage, qty, price)."""
    qty, paid = sum(q for _, q, _ in steps), sum(q*p for _, q, p in steps)
    return dict(qty=qty, avg=paid/qty, stage=stage or max(n for n, *_ in steps), sold=sold, anchor=100000, entry='2026-05-01',
                r5=dict(policy='r10', levels=[2], amount=amount, by='AI'), steps=[[n, q, q*p] for n, q, p in steps])


def test_seven_percent_below_the_last_buy_without_a_line():
    buys = r10.places(held((1, 10, 100000)), 100000, 9_000_000, 0, 0, None)
    assert [(b['stage'], b['limit']) for b in buys] == [(2, 93000), (3, 86400), (4, 80300), (5, 74600)]     # 69,300 is below 0.7
    # 21% less 1,000,000 is 1,100,000: 11 shares. The rest of 77,000 goes to the next place, and so on.
    assert [b['qty'] for b in buys] == [11, 14, 18, 21]
    left = 0
    for b, part in zip(buys, r10.PARTS[1:]):
        assert b['money'] == pytest.approx(left+part*100_000)
        left = b['money']-b['qty']*b['limit']


def test_the_highest_line_4_to_10_percent_below():
    position = held((1, 10, 100000))
    near = lambda **v: [b['limit'] for b in r10.places(position, 100000, 9_000_000, 0, 0, lines(**v))]
    assert near(ma20=96100, ma60=96000, fan=95000)[0] == 96000
    assert near(ma20=96100, fan=90000)[0] == 90000 and near(fan=89900)[0] == 93000
    # The next place counts from the order before it: 86,000 is 6.5% below 92,000, and from there on without a line
    assert near(base=92000, fan=86000) == [92000, 86000, 79900, 74300]
    assert near(base=92000, fan=88500) == [92000, 85500, 79500, 73900]


def test_a_place_that_pays_no_share_is_left_out_and_its_money_goes_on():
    position = held((1, 1, 100000), amount=1_000_000)
    buys = r10.places(position, 100000, 900_000, 0, 0, None)
    assert [b['qty'] for b in buys] == [1, 1, 2, 2]
    position = held((1, 1, 100000), amount=700_000)
    buys = r10.places(position, 100000, 600_000, 0, 0, None)       # 47,000 for the second place, 131,000 for the third
    assert [b['qty'] for b in buys] == [0, 1, 1, 2]
    row = r10.ladder(None, position, 100000, 0, 600_000, 1, 0, 0)
    assert [b['stage'] for b in row['buys']] == [3, 4, 5] and row['r5']['amount'] == 700_000


def test_the_amount_is_that_of_the_first_day_and_the_cash_caps_it():
    position = held((1, 10, 100000), (2, 11, 90000))
    assert r10.places(position, 90000, 1_000_000, 0, 0, None)[0]['money'] == 1_000_000
    more = r10.places(position, 90000, 50_000_000, 0, 0, None)       # a deposit waits until the seventh place
    assert more[0]['money'] == pytest.approx(3_300_000-1_990_000)
    assert sum(b['qty']*b['limit'] for b in r10.places(position, 90000, 2_000_000, 0, 0, None)) <= 2_000_000
    assert not any(b['qty'] for b in r10.places(position, 90000, 0, 0, 0, None))


def test_what_was_sold_is_not_spent_again():
    position = held((1, 10, 100000))
    position['qty'] = 6
    assert r10.places(position, 100000, 9_000_000, 0, 0, None)[0]['money'] == pytest.approx(1_100_000)


def test_the_costs_are_in_the_money():
    buy = r10.places(held((1, 10, 100000)), 100000, 9_000_000, .01, .02, None)[0]
    assert buy['money'] == pytest.approx(2_100_000-1_010_000) and buy['qty'] == int(buy['money']//(93000*1.03))


def test_three_places_for_new_money_after_the_seventh():
    position = held(*((n, 10, 100000) for n in range(1, 8)))
    buys = r10.places(position, 100000, 6_000_000, 0, 0, None)
    assert [(b['stage'], b['money']) for b in buys] == [(8, 2_000_000), (9, 2_000_000), (10, 2_000_000)]
    assert [b['stage'] for b in r10.places(held((8, 10, 100000)), 100000, 6_000_000, 0, 0, None)] == [9, 10]
    assert r10.places(held((10, 10, 100000)), 100000, 6_000_000, 0, 0, None) == []


def test_a_place_far_above_the_market_stays_inside_the_daily_limit():
    assert [b['limit'] for b in r10.places(held((1, 10, 100000)), 60000, 9_000_000, 0, 0, None)][:2] == [72000, 66900]


def test_no_places_on_the_first_day_and_none_without_known_steps():
    position = held((1, 10, 100000))
    assert r10.ladder(None, position, 100000, 0, 9_000_000, 0, 0, 0)['buys'] == []
    assert r10.places(dict(position, steps=[[0, 10, 1_000_000]]), 100000, 9_000_000, 0, 0, None) == []


def test_the_first_buy_keeps_the_amount_and_the_reason():
    row = dict(plan=dict(policy='r10', levels=[2]))
    out = r10.ladder(row, None, 100000, 10_000_000, 10_000_000, None, 0, 0, lines(ma20=95000, fan=93000, base=91000))
    assert out['buys'] == [dict(stage=1, limit=95000, qty=10)] and out['r5'] == dict(row['plan'], amount=10_000_000, by='THREE')


# The sales

def test_a_third_then_a_half_then_the_rest():
    have = dict(avg=100000, cost=1.0025, stage=3, age=5)
    assert [r10.exits({}, qty=q, sold=n, **have)['target'] for n, q in enumerate((10, 6, 3, 1))] == [
        dict(stage=1, price=110300, qty=4), dict(stage=2, price=120300, qty=3), dict(stage=3, price=130400, qty=3), dict(stage=3, price=130400, qty=1)]
    out = r10.exits({}, qty=10, sold=0, **have)
    assert (out['stop'], out['lastDay'], out['atOpen']) == (None, False, False)


def test_one_line_makes_the_sale_that_of_a1(monkeypatch):
    monkeypatch.setattr(r10, 'SALES', ((205, 1),))
    for sold in (0, 1):
        have = dict(cost=1.0025, avg=90000, qty=100, sold=sold, stage=2, age=3)
        assert r10.exits({}, **have) == a1.exits(dict(policy='a1'), **have)
        assert r10.ending(dict(sold=sold)) == a1.ending(dict(sold=sold)) == bool(sold)


def test_the_ledger_keeps_every_stage_and_starts_the_sales_anew():
    at, s = '2026-05-01T09:00:00+09:00', State()

    def log(kind, **data):
        apply(s, dict(type=kind, at=at, **data))

    def fill(name, side, stage, qty, price, reason=None):
        log('intent', id=name, side=side, stage=stage, limit=price, qty=qty, reason=reason, plan=1)
        log('fill', id=name, filled=qty, amount=qty*price)
    log('session', cash=10_000_000, realized=0, position=None, policy='r10', date='2026-05-01', fee=0, tax=0)
    log('plan', signal=1, anchor=100, buys=[], r5=dict(policy='r10', amount=1, levels=[2]))
    fill('a', 'buy', 1, 10, 100)
    fill('b', 'buy', 1, 2, 90)
    fill('c', 'buy', 2, 5, 80)
    assert s.position['steps'] == [[1, 12, 1180], [2, 5, 400]] and r10.last_buy(s.position) == 80
    fill('d', 'sell', 1, 6, 110, 'TARGET')
    fill('e', 'sell', 2, 5, 120, 'TARGET')
    assert s.position['sold'] == 2 and s.position['steps'] == [[1, 12, 1180], [2, 5, 400]]
    fill('f', 'buy', 3, 4, 70)
    assert s.position['sold'] == 0 and s.position['stage'] == 3 and r10.last_buy(s.position) == 70


def test_the_way_of_the_shares_goes_before_the_approval():
    mine, other = held((1, 10, 100000)), dict(r5=dict(policy='r7'))
    assert r10.way(mine, 'r7') is r10 and r10.way(dict(r5=dict(policy='a1')), 'r10') is a1
    assert r10.way(None, 'r10') is r10 and r10.way(None, 'a1') is a1 and r10.way(other) is a1
    assert a1.holds(mine) and a1.keeps(mine) and not a1.holds(other)


# The parts of a stock

def test_the_parts_of_every_stock_are_the_whole_amount():
    for parts in (r10.PARTS, *(parts for _, parts in r10.OWN.values())):
        assert sum(parts) == 100 and len(parts) == len(r10.PARTS)
    assert (r10.name('010060'), r10.parts_of('010060')) == ('R10O1', (30, 9, 10, 11, 12, 14, 14))
    assert (r10.name('005850'), r10.parts_of('005850')) == ('R10', r10.PARTS)


def test_the_plan_says_which_parts_count():
    position = held((1, 30, 100000))
    position['r5']['parts'] = [30, 9, 10, 11, 12, 14, 14]
    buys = r10.places(position, 100000, 7_000_000, 0, 0, None)
    assert buys[0]['money'] == pytest.approx(900_000) and buys[1]['money'] == pytest.approx(900_000-buys[0]['qty']*93000+1_000_000)
    row, day = dict(plan=dict(policy='r10', levels=[2], parts=[30, 9])), dict(priorClose=100000, capitalCap=10_000_000, cash=10_000_000, fee=0, slip=0)
    assert r10.ladder(row, None, 100000, 10_000_000, 10_000_000, None, 0, 0)['buys'][0]['qty'] == int(3_000_000//98000)
    late = r10.late(row, day, 10_000_000, 101000)
    assert late['buys'][0]['qty'] == int(3_000_000//101000) and late['r5']['parts'] == [30, 9] and late['r5']['by'] == 'LATE'
    del row['plan']['parts']
    assert r10.late(row, day, 10_000_000, 101000)['buys'][0]['qty'] == int(1_000_000//101000)


# Sealed days that the user opened for the lines

OPEN_DAYS = [f'2026-08-{n:02}' for n in range(3, 8)]
SEAL = {*OPEN_DAYS, '2026-07-10', '2026-09-11'}      # the two at the ends lie outside the opened period


def store(rows, table='db1_received'):
    """The daily bars of the store `watch` with made-up prices: (day, high, low, close, confirmed, available)."""
    db = sqlite3.connect(':memory:')
    db.execute("ATTACH ':memory:' AS watch")
    db.execute(f'CREATE TABLE watch.{table}(seq INTEGER PRIMARY KEY,symbol,interval,start,end,ohlcv,confirmed,available,origin,written)')
    for symbol in ('010060', '005850', '000660'):
        for day, high, low, close, confirmed, available in rows:
            db.execute(f'INSERT INTO watch.{table}(symbol,interval,start,end,ohlcv,confirmed,available,origin,written) VALUES(?,?,?,?,?,?,?,?,?)', (
                symbol, '1d', day+'T00:00:00.000000+00:00', day+'T06:30:00.000000+00:00',
                json.dumps(dict(high=high, low=low, close=close)), confirmed, available, 'receipt', available))
    return db


EARLY, LATER, SEEN = '2026-10-01', '2026-10-02', '2026-10-03'


@pytest.mark.parametrize('table', ['db1_received', 'db1_bars'])
def test_only_the_opened_days_of_two_stocks_are_read(table):
    db = store([(d, 12, 8, 10, 1, EARLY) for d in (*sorted(SEAL), '2026-08-10')], table)       # 08-10 is not sealed
    for ticker in ('010060', '005850'):
        assert r10.opened(db, ticker, SEEN, SEAL) == dict.fromkeys(OPEN_DAYS, (12, 8, 10))
    assert r10.opened(db, '000660', SEEN, SEAL) == {} == r10.opened(db, '010060', SEEN, set())
    assert r10.opened(db, '010060', '2026-09-30', SEAL) == {}      # not received by then


@pytest.mark.parametrize('bar', [(8, 12, 10), (12, 0, 10), (12, -1, 10), (12, 8, 13), (12, 8, 'x'), (12, 8, None), (float('inf'), 8, 10), (float('nan'), 8, 10)])
def test_an_impossible_opened_day_stays_sealed(bar):
    db = store([(OPEN_DAYS[0], *bar, 1, EARLY), (OPEN_DAYS[1], 12, 8, 10, 1, EARLY)])
    assert list(r10.opened(db, '010060', SEEN, SEAL)) == [OPEN_DAYS[1]]


def test_the_newest_version_of_an_opened_day_counts_and_an_excluded_one_is_not_brought_back():
    first, second = OPEN_DAYS[:2]
    db = store([(first, 12, 8, 10, 1, EARLY), (first, 22, 18, 20, 1, LATER), (second, 12, 8, 10, 1, EARLY), (second, 12, 8, 10, 0, LATER)])
    assert r10.opened(db, '010060', SEEN, SEAL) == {first: (22, 18, 20)}


def test_the_lines_use_opened_days_and_one_that_lacks_takes_its_lines_away():
    prices, seal = bars([1000+n for n in range(130)], 10), set(DAYS[-100:-50])
    whole = r10.found(DAYS, set(), prices)
    free, extra = {d: b for d, b in prices.items() if d not in seal}, {d: prices[d] for d in seal}
    assert r10.found(DAYS, seal, free, extra) == whole and not whole['why']
    shut = r10.found(DAYS, seal, free)
    assert set(shut['why'].values()) == {'SEALED'} and shut['values']['ma20'] == whole['values']['ma20']
    del extra[DAYS[-100]]
    out = r10.found(DAYS, seal, free, extra)
    assert out['why'] == dict.fromkeys(('ma120', 'channel120'), 'SEALED') and out['values']['cloudTop'] == whole['values']['cloudTop']


def test_the_last_close_and_the_width_never_come_from_a_sealed_day():
    prices, seal = bars([1000+n for n in range(130)], 10), set(DAYS[-3:])
    out = r10.found(DAYS, seal, {d: b for d, b in prices.items() if d not in seal}, {d: prices[d] for d in seal})
    assert out['close'] is None and out['width'] is None and not any(out['values'].values())
    seal = {DAYS[-5]}
    out = r10.found(DAYS, seal, {d: b for d, b in prices.items() if d not in seal}, {d: prices[d] for d in seal})
    assert out['width'] is None and out['values']['ma20']


# Every file that names the tables behind `bars` of DB1, which leaves the sealed days out. The pages, the collectors and the old
# research read the tables from before R10. A new name here can see sealed days: look at it before you add it.
DIRECT = {
    'mi_service/dbv1/compact.sql', 'mi_service/dbv1/intake.py', 'mi_service/dbv1/kis_receipt.py',
    'mi_service/dbv1/market.py', 'mi_service/dbv1/pattern_source.py', 'mi_service/dbv1/read.py',
    'mi_service/dbv1/schema.sql', 'mi_service/locate.py', 'research/swing/archive.mjs', 'research/swing/onboard.py',
    'research/swing/validation.mjs', 'research/swing_news/history.py', 'server/handlers/symbol-chart.mjs',
    'server/handlers/watch-summary.mjs', 'tools/db1.py', 'tools/db1_close.py', 'tools/db1_compact.py',
    'tools/db1_locate.mjs', 'tools/swing_live_r10.py', 'tools/swing_minute_archive.py', 'tools/swing_research_bars.py',
    'tools/verify_watch_dashboard.py', 'tools/watch_calendar.py', 'tools/watch_prices.py', 'tools/watchlist.py',
}


def test_nothing_new_reads_sealed_days():
    root, direct, asks = Path(r10.__file__).resolve().parents[1], set(), set()
    for folder in ('dashboard/swing', 'mi_service', 'research', 'server', 'tools'):
        for file in (root/folder).rglob('*'):
            inside = file.relative_to(root).parts
            if file.suffix in ('.py', '.mjs', '.sql') and not {'node_modules', 'tests'} & {*inside} and '.test.' not in file.name:
                text, name = file.read_text(), '/'.join(inside)
                if re.search('db1_received|db1_bars', text):
                    direct.add(name)
                if re.search(r'\bopened\(|OPENED', text) and 'swing_live_r10' in text+name:
                    asks.add(name)
    assert direct == DIRECT and asks == {'tools/swing_live_r10.py'}
    source = Path(r10.__file__).read_text()
    assert source.count('opened(db') == 2       # its definition and read()


# Reading the store

def test_a_busy_store_is_read_again_a_few_times(monkeypatch):
    asked, slept = [], []
    monkeypatch.setattr(r10.time, 'sleep', slept.append)

    def busy(times):
        asked.clear(), slept.clear()

        def read(*_):
            asked.append(1)
            if len(asked) <= times:
                raise sqlite3.OperationalError('database is locked')
            return lines()
        monkeypatch.setattr(r10, 'read', read)
    busy(r10.TRIES-1)
    assert r10.lines('010060', '2026-12-30', None, None) == lines() and slept == [r10.PAUSE]*(r10.TRIES-1)
    busy(r10.TRIES)
    with pytest.raises(sqlite3.OperationalError):
        r10.lines('010060', '2026-12-30', None, None)
    assert len(asked) == r10.TRIES and len(slept) == r10.TRIES-1


def test_the_approval_names_the_lines_and_never_a_price(monkeypatch):
    have = lines(ma20=95123, fan=93123)
    have.update(why={**dict.fromkeys(('cloudTop', 'cloudBottom'), 'SEALED'), 'ma120': 'MISSING'})
    monkeypatch.setattr(r10, 'lines', lambda *_: have)
    assert r10.told('010060', '2027-01-04', None) == [
        '지금 자료로 쓰는 선: 20일 평균, 부채꼴 아래쪽.',
        '아직 없는 선: 구름 위쪽, 구름 아래쪽 (봉인한 날이 창 안에 있음) / 120일 평균 (모르는 날이 창 안에 있음).',
        '선은 그날 장 시작 전에 다시 계산합니다.']
    # After the close the bar of the day is stored later. That is no answer about the lines of the next morning.
    monkeypatch.setattr(r10, 'lines', lambda *_: r10.found(DAYS, set(), {d: b for d, b in bars([1000]*130, 10).items() if d != DAYS[-1]}))
    said, = r10.told('010060', '2027-01-04', None)
    assert '아직 저장되지 않아' in said and '다시 계산합니다' in said and 'AI' not in said
    monkeypatch.setattr(r10, 'lines', lambda *_: lines(None, ma120=95123))
    assert '그날 아침에도 모르면 첫 매수는 AI' in ' '.join(r10.told('010060', '2027-01-04', None))
    for broken in (lambda *_: None, lambda *_: 1/0):
        monkeypatch.setattr(r10, 'lines', broken)
        said, = r10.told('010060', '2027-01-04', None)
        assert '읽지 못했습니다' in said


def test_the_minutes_are_read_only_for_a_missing_day_and_another_close_ends_the_lines(monkeypatch):
    from contextlib import nullcontext
    from datetime import datetime
    from tools import db1
    from tools.swing_policy import lab
    prices, asked = bars([1000+n for n in range(130)], 10), []
    gap = dict(prices)
    del gap[DAYS[-5]]
    monkeypatch.setattr(db1, 'connect', lambda: nullcontext('db'))
    monkeypatch.setattr(lab, 'sessions', lambda *_: ([dict(date=d) for d in [*DAYS, '2026-12-30', '2026-12-31']], set(), len(DAYS)))
    monkeypatch.setattr(r10, 'opened', lambda *_: {})
    monkeypatch.setattr(lab, 'minutes', lambda *_: asked.append(1) or {'some': 1})
    at = datetime.fromisoformat('2026-12-30T08:50:00+09:00')
    monkeypatch.setattr(lab, 'daily', lambda *_: prices)
    whole = r10.lines('010060', '2026-12-30', at, 1129)
    assert not whole['why'] and not asked
    monkeypatch.setattr(lab, 'daily', lambda db, ticker, seen, tape: prices if tape else gap)
    assert r10.lines('010060', '2026-12-30', at, 1129) == whole and asked == [1]
    assert r10.lines('010060', '2026-12-30', at, 1129*1.029) == whole
    for prior in (1129*1.04, 1129*.96):
        out = r10.lines('010060', '2026-12-30', at, prior)
        assert set(out['values'].values()) == {None} and out['width'] is None and set(out['why'].values()) == {'CLOSE'}
    # A session that the store does not have yet is not skipped.
    assert set(r10.lines('010060', '2026-12-31', at, 1129)['values'].values()) == {None}
