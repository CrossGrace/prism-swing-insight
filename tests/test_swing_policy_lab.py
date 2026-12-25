"""The policies side by side on small synthetic DB1 stores. No network, no real prices."""
from copy import deepcopy
from datetime import date, datetime, timedelta
import json
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys

import pytest

from mi_service.store import digest, encode
from tests.test_db1 import CHART, HYNIX, OCI, bar, quiet
from tools import db1, swing_feed_flow, watch_prices as w
from tools.swing_policy import __main__ as cli, lab, store as saved
from tools.swing_policy.contract import LIVE, REFERENCE, STARTS, Failure, read_submission, validate
from tools.swing_policy.store import choose, lookup, register, transaction

SAMSUNG = '005930'
CANDIDATES = {p.stem: p for p in Path(lab.__file__).with_name('candidates').glob('*.json')}
# 20 sessions before the first paper day of 005930, then 10 more. The market was closed on 17 July.
DAYS = [d.isoformat() for n in range(43) if (d := date(2026, 6, 11)+timedelta(n)).weekday() < 5 and d != date(2026, 7, 17)]
FIRST, LAST = DAYS.index('2026-07-09'), DAYS[-1]
EVENING = '2026-07-23T09:00:00.000000+00:00'
AT = datetime.fromisoformat(EVENING)
MIDDLE = '2026-07-16T03:00:00.000000+00:00'


def rules(**change):
    return dict(json.loads(CANDIDATES['R5F'].read_text())['rules'], **change)


def policy(key='R5F', tickers=(SAMSUNG,), **change):
    return dict(json.loads(CANDIDATES['R5F'].read_text()), id=key, parent=None, tickers=list(tickers), rules=rules(**change))


def minutes(state, code, day, prices, seen):
    """[(label, open, high, low, close)]"""
    store = w.Store(state/'prism-watchlist/market')
    store.clock = lambda: seen
    w.append(store, code, '1m', [(day, [label, *values, 10]) for label, *values in prices], seen)


def daily(state, code, day, high, low, close, seen, **flags):
    store = w.Store(state/'prism-watchlist/market')
    store.clock = lambda: seen
    raw = dict(bar(close), stck_bsop_date=day.replace('-', ''), stck_hgpr=str(high), stck_lwpr=str(low), **flags)
    w.append(store, code, '1d', [(day, raw)], seen)


def flat(day):
    return day+'T07:00:00.000000+00:00'


@pytest.fixture
def state(tmp_path):
    """Both symbols trade at 100,000 with a daily range of exactly 4%: first buy -4.508%, sixth -13.684%."""
    state = tmp_path/'state'
    source = dict(source='KRX.test', coverage={'from': DAYS[0], 'to': '2026-08-31'},
                  sessions=[dict(date=d, open='09:00', close='15:30') for d in (*DAYS, '2026-07-24')])
    for name, codes in (('prism-watchlist', [OCI, SAMSUNG]), ('prism-minute-archive', [OCI, SAMSUNG]),
                        ('prism-minute-archive-research', [HYNIX])):
        (state/name).mkdir(parents=True, mode=0o700)
        w.initialize(state/name/'market', w.calendar(source, codes), 'archive')
    for root in (state/'prism-agent-db1/archive', state/'prism-agent-db1/local-feed/reference', state/CHART):
        root.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        w.initialize(root, w.calendar(source, [OCI]), 'archive')
    (state/'prism-feed').mkdir(mode=0o700)
    swing_feed_flow.Store(state/'prism-feed/flows.sqlite3')
    (state/'prism-watchlist/symbols.json').write_text(json.dumps({OCI: 'OCI홀딩스', SAMSUNG: '삼성전자'}))
    for code in (OCI, SAMSUNG):
        for day in DAYS:
            daily(state, code, day, 102000, 98000, 100000, flat(day))
            minutes(state, code, day, [('090000', *[100000]*4), ('151900', *[100000]*4)], flat(day))
    db1.copy(state, state/CHART, True, quiet)
    db1.on(state, state/CHART, True, quiet, versions=list)
    return state


@pytest.fixture
def root(tmp_path, monkeypatch):
    monkeypatch.setattr(saved, 'now', lambda: MIDDLE)       # registered on 16 July at noon
    root = tmp_path/'policy'
    with transaction(root) as db:
        register(db, policy(), None, False)
    return root


def rows(root, key='R5F', ticker=SAMSUNG, day=None):
    with transaction(root) as db:
        found = db.execute('SELECT day,revision,body FROM lab WHERE id=? AND ticker=? ORDER BY day,revision', (key, ticker))
        return [(revision, json.loads(body)) for d, revision, body in found if day in (None, d)]


def seal(state, code, *period):
    registry = json.loads((state/db1.REGISTRY).read_bytes())
    registry['symbols'][code]['sealed'] = [list(period)]
    (state/db1.REGISTRY).write_text(json.dumps(registry))


def test_candidates_in_the_repository_are_valid_and_only_the_live_policy_is_the_reference():
    assert sorted(CANDIDATES) == ['R5', 'R5-LINES', 'R5F', 'R5F-5', 'R5F-MA200', 'R6A', 'R6F'] and len(CANDIDATES) <= saved.MOST
    items = {key: read_submission(path) for key, path in CANDIDATES.items()}
    assert all(key == item['id'] for key, item in items.items())
    assert items[REFERENCE]['rules'] == LIVE and items[REFERENCE]['tickers'] == [OCI]
    # N1224-10b: far, own, 6, none, six, 10.
    fixed = items['R5F']['rules']
    steps = [1.127, .278, .338, .437, .555, .686]
    assert fixed['multiples'] == pytest.approx([sum(steps[:n]) for n in range(1, 7)])
    assert (fixed['weights'], fixed['stopMultiple'], fixed['stopFrom'], fixed['holdDays']) == ([10]*6, 1.032, 6, 10)
    assert items['R5F-MA200']['rules'] == dict(fixed, ma200=True)
    assert items['R5F-5']['rules'] == dict(fixed, weights=[10]*5, stopMultiple=None, stopFrom=None, sixthIsStop=True)
    # Two candidates for R6, which is not decided: the filter and the five buys on the formula and on the AI plan.
    assert items['R6F']['rules'] == dict(items['R5F-5']['rules'], ma200=True) and items['R6F']['tickers'] == list(STARTS)
    assert items['R6A']['rules'] == dict(LIVE, ma200=True, sixthIsStop=True) and items['R6A']['tickers'] == [OCI]
    assert all('후보' in items[key]['note'] and '아직 정하지 않았습니다' in items[key]['note'] for key in ('R6F', 'R6A'))


@pytest.mark.parametrize('change', [dict(target=3), dict(distances='x'), dict(multiples=None), dict(multiples=[1, 2, 3, 4, 5]),
    dict(multiples=[2, 1, 3, 4, 5, 6]), dict(multiples=[1, 2, 3, 4, 5, float('nan')]), dict(multiples=[1, 2, 3, 4, 5, 21]),
    dict(weights=[10]*5), dict(weights=[20]*6), dict(weights=[10.5]*6), dict(weights=None), dict(stopMultiple=None),
    dict(stopMultiple=0), dict(stopFrom=3), dict(stopFrom=None), dict(holdDays=11), dict(holdDays=True), dict(holdDays=None),
    dict(ma200=1), dict(sixthIsStop=True), dict(distances='ai')])
def test_rules_outside_the_contract_are_refused(tmp_path, change):
    path = tmp_path/'test.json'
    path.write_text(json.dumps(policy(**change)))
    with pytest.raises(Failure):
        read_submission(path)


@pytest.mark.parametrize('change', [dict(id='R4'), dict(id=REFERENCE), dict(tickers=[]), dict(tickers=[HYNIX]), dict(tickers=[SAMSUNG, OCI]),
    dict(tickers=[OCI, OCI]), dict(evidence={}), dict(note='curl example.com'), dict(createdAt='2026-12-25'), dict(contract='swing-policy-v3')])
def test_other_fields_outside_the_contract_are_refused(tmp_path, change):
    path = tmp_path/'test.json'
    path.write_text(json.dumps(dict(policy(), **change)))
    with pytest.raises(Failure):
        read_submission(path)


def test_ai_rules_take_the_plan_or_replace_a_whole_part():
    ai = dict(policy(), rules=dict(LIVE, ma200=True))
    assert validate(deepcopy(ai)) == ai
    ai['rules'].update(weights=[10]*6, holdDays=5, stopMultiple=1, stopFrom=1)
    assert validate(deepcopy(ai)) == ai


def test_registration_is_for_paper_only_and_has_room_for_seven(tmp_path):
    with transaction(tmp_path/'policy') as db:
        for n in range(saved.MOST):
            assert register(db, policy(f'P{n}'), None, True)['grade'] == '모의 전용'
        assert register(db, policy('P0'), None, True)['duplicate'] is True
        with pytest.raises(Failure, match='7개') as full:
            register(db, policy('P9'), None, True)
        with pytest.raises(Failure) as chosen:
            choose(db, 'P0', None)
        assert full.value.code == chosen.value.code == 4 and lookup(db, 'P9') is None


def test_distances_follow_the_definition_of_the_study():
    plan = lab.ladder(rules(), 5)
    assert plan['levels'] == pytest.approx([5.635, 7.025, 8.715, 10.9, 13.675, 17.105])
    assert plan['stop'] == pytest.approx(5.16) and plan['targets'] == [] and (plan['hold'], plan['exitAt']) == (10, 'close')
    assert lab.ladder(rules(), .1)['levels'] == pytest.approx([1, 1.1, 1.2, 1.3, 1.4, 1.5]) and lab.ladder(rules(), .1)['stop'] == 2
    assert lab.ladder(rules(), 60)['levels'] == pytest.approx([67.62, 84.3, 89.7, 89.8, 89.9, 90]) and lab.ladder(rules(), 60)['stop'] == 15
    five = lab.ladder(rules(weights=[10]*5, stopMultiple=None, stopFrom=None, sixthIsStop=True), 5)
    assert five['weights'] == [10]*5+[1] and five['sixthIsStop'] is True and five['levels'] == plan['levels']
    ai = dict(levels=[1, 2, 3, 4, 5, 6], weights=[7, 7, 8, 11, 12, 10], targets=[], stop=6, stopFrom=6, hold=9, exitAt='close')
    assert lab.ladder(LIVE, None, ai) == ai


def test_range_and_long_average_never_use_a_sealed_day_or_another_price_scale():
    days = [dict(date=f'd{n:04}') for n in range(260)]
    prices = {d['date']: (102, 98, 100) for d in days}
    sealed = {d['date'] for d in days[200:210]}
    assert lab.width(days, set(), prices, 14) == 4 and lab.width(days, set(), prices, 13) is None
    assert [lab.width(days, sealed, prices, i) for i in (200, 201, 223)] == [4, None, None] and lab.width(days, sealed, prices, 224) == 4
    # The long average skips the sealed days: other prices in them change nothing.
    odd = {**prices, **{day: (1, 1, 1) for day in sealed}, 'd0219': (103, 99, 101)}
    assert lab.above_mean(days, sealed, prices, 220) is False       # equal is not above
    assert lab.above_mean(days, sealed, odd, 220) is True
    assert [lab.above_mean(days, sealed, prices, i) for i in (199, 200)] == [None, False]
    assert lab.above_mean(days, set(), {**prices, 'd0100': (51, 49, 50)}, 220) is None and lab.width(days, set(), {**prices, 'd0005': (51, 49, 50)}, 14) is None
    assert lab.width(days, set(), {k: v for k, v in prices.items() if k != 'd0005'}, 14) is None


def engine(plan, bars, allow=(True, True)):
    script = """import {replayR5} from './tools/r5_paper.mjs';
import {readFileSync} from 'node:fs';
const {plan,days,allow}=JSON.parse(readFileSync(0,'utf8'));
const rows=days.map((bars,i)=>({date:'2026-12-2'+(i+1),priorCompleteClose:200000,continuousLast:919,sessionStartMinute:540,allow:allow[i],r5:plan,
  bars:[...bars,[919,...Array(4).fill(bars.at(-1)?.[4]??200000)]].map(([minute,open,high,low,close])=>({minute,open,high,low,close,volume:1}))}));
const {events,account}=replayR5(rows);
console.log(JSON.stringify([events.map(e=>[e.date,e.minute,e.side,e.price,e.reason??null]),account.shares]));"""
    return json.loads(subprocess.run([shutil.which('node'), '--no-warnings', '--input-type=module', '-e', script], check=True, text=True,
                                     input=json.dumps(dict(plan=plan, days=bars, allow=allow)), capture_output=True).stdout)


def test_the_sixth_price_sells_instead_of_buying():
    plan = dict(levels=[5, 7, 9, 12, 16, 20], weights=[10]*6, targets=[], stop=5, stopFrom=6, hold=10, exitAt='close')
    fall = [[n, p, p, p-500, p-500] for n, p in ((541, 189000), (542, 185500), (543, 181500), (544, 175500), (545, 167500), (546, 159900))]
    fills, held = engine(plan, [fall])
    assert [f[2] for f in fills] == ['buy']*6+['sell'] and held == 0
    fills, held = engine(dict(plan, sixthIsStop=True), [fall])
    assert [f[2] for f in fills] == ['buy']*5+['sell'] and fills[-1][1:] == [546, 'sell', 159900, 'STOP'] and held == 0
    # It also protects a position whose later buys were not allowed. The older rule has no stop before the sixth buy.
    days = [fall[:2], [[540, 170000, 170000, 158000, 158000]]]
    assert engine(dict(plan, sixthIsStop=True), days, (True, False))[0][-1] == ['2026-12-22', 540, 'sell', 160000, 'STOP']
    assert engine(plan, days, (True, False))[1] > 0
    # A day that opens at or below the sixth price buys nothing, with or without shares. Everything held is sold at the open.
    gap = [[540, 158000, 170000, 157000, 170000]]
    assert engine(dict(plan, sixthIsStop=True), [gap]) == [[], 0]
    assert engine(dict(plan, sixthIsStop=True), [fall[:2], gap])[0][2:] == [['2026-12-22', 540, 'sell', 158000, 'STOP']]
    assert {f[2] for f in engine(plan, [gap])[0]} == {'buy'}


def crash(state, day, low, seen=None):
    """One minute that touches `low` and comes back."""
    minutes(state, SAMSUNG, day, [('100000', 100000, 100000, low, 100000)], seen or day+'T08:00:00.000000+00:00')


def test_days_before_and_after_the_registration_are_two_separate_books(state, root):
    crash(state, '2026-07-10', 95000)
    crash(state, '2026-07-21', 95000)
    result, = lab.run(root, AT, state)
    assert result == dict(ticker=SAMSUNG, status='OK', through=LAST, waiting=None, reason=None, added=10, revised=0)
    days = [body for _, body in rows(root)]
    # The registration came at noon of the 16th, so that day had already opened.
    assert [d['date'] for d in days if d['phase'] == 'lookback'] == DAYS[FIRST:DAYS.index('2026-07-20')]
    assert days[0]['plan'] == dict(reason=None, allow=True, width=pytest.approx(4), first=pytest.approx(4.508), last=pytest.approx(13.684))
    old, new = (next(d for d in days if d['date'] == day) for day in ('2026-07-16', '2026-07-20'))
    assert old['shares'] > 0 and old['total']['open'] and new['shares'] == 0 and new['total'] == dict(new['total'], days=1, net=0, count=0, open=False)
    fill, = next(d for d in days if d['date'] == '2026-07-21')['fills']
    assert (fill['side'], fill['price'], fill['minute']) == ('buy', 95400, 600)     # -4.508% down to a 100 won step
    assert days[-1]['next'] == dict(days[-1]['plan'], date='2026-07-24')
    with transaction(root) as db:
        assert [(r['phase'], r['days'], r['count']) for r in lab.report(db)] == [('lookback', 6, 0), ('forward', 4, 0)]


def test_a_second_run_adds_nothing_and_a_missed_day_is_caught_up(state, root):
    monday = datetime.fromisoformat('2026-07-20T09:00:00+00:00')
    assert lab.run(root, monday, state)[0]['added'] == 7
    first = rows(root)
    assert [lab.run(root, AT, state)[0]['added'] for _ in range(2)] == [3, 0]
    assert rows(root)[:7] == first and len(rows(root)) == 10


def test_a_run_stopped_in_the_middle_keeps_whole_symbols_and_continues(state, root, monkeypatch):
    seal(state, OCI, '2026-06-01', '2026-06-02')        # made-up prices in this store
    monkeypatch.setattr(lab, 'STARTS', {SAMSUNG: '2026-07-09', OCI: '2026-07-09'})
    with transaction(root) as db:
        register(db, policy('P2', [OCI, SAMSUNG]), None, False)
    real, calls = lab.save, []

    def stop(db, ticker, shown):
        counts = real(db, ticker, shown)
        calls.append(ticker)
        if ticker == OCI:
            raise KeyboardInterrupt     # after the rows were written, before they were committed
        return counts
    monkeypatch.setattr(lab, 'save', stop)
    with pytest.raises(KeyboardInterrupt):
        lab.run(root, AT, state)
    assert calls == [SAMSUNG, OCI] and len(rows(root)) == 10 and rows(root, 'P2', OCI) == []
    monkeypatch.setattr(lab, 'save', real)
    assert [(r['ticker'], r['added'], r['revised']) for r in lab.run(root, AT, state)] == [(SAMSUNG, 0, 0), (OCI, 10, 0)]


def test_a_revised_price_adds_a_revision_and_keeps_the_first_result(state, root):
    lab.run(root, AT, state)
    first = dict((body['date'], body) for _, body in rows(root))
    crash(state, '2026-07-20', 95000, EVENING)
    result, = lab.run(root, AT+timedelta(minutes=1), state)
    assert (result['added'], result['revised']) == (0, 4)       # that day and the days that hold the position
    kept, changed = rows(root, day='2026-07-20')
    assert kept == (1, first['2026-07-20']) and changed[0] == 2 and len(changed[1]['fills']) == 1 and changed[1]['revised'] == 'INPUT'
    assert len(rows(root, day='2026-07-16')) == 1
    assert lab.run(root, AT+timedelta(minutes=2), state)[0]['revised'] == 0
    for change in ("UPDATE lab SET body='{}'", 'DELETE FROM lab'):
        with pytest.raises(sqlite3.IntegrityError, match='append only'), transaction(root) as db:
            db.execute(change)


def test_a_day_without_its_last_minute_waits_and_nothing_is_filled_in(tmp_path, state, root, monkeypatch):
    with sqlite3.connect(state/'prism-agent-db1/stores/watch/mi.sqlite3') as db:
        db.execute("DROP TRIGGER IF EXISTS x")
        for name, in db.execute("SELECT name FROM sqlite_schema WHERE type='trigger'").fetchall():
            db.execute(f'DROP TRIGGER {name}')
        db.execute("DELETE FROM db1_bars WHERE symbol=? AND interval='1m' AND start=?", (SAMSUNG, '2026-07-21T06:19:00.000000+00:00'))
    result, = lab.run(root, AT, state)
    assert (result['status'], result['through'], result['waiting']) == ('WAITING', '2026-07-20', '2026-07-21')
    monkeypatch.setattr(cli, 'ROOT', root)
    monkeypatch.setattr(db1, 'STATE', state)
    monkeypatch.setattr(cli, 'datetime', type('Clock', (), dict(now=staticmethod(lambda tz: AT.astimezone(tz)))))
    assert cli.main(['policy', 'lab', 'run', '--json']) == 6
    minutes(state, SAMSUNG, '2026-07-21', [('151900', *[100000]*4)], EVENING)
    assert cli.main(['policy', 'lab', 'run', '--json']) == 0 and len(rows(root)) == 10


def test_sealed_days_of_the_registry_are_refused_and_never_read(state, root):
    seal(state, SAMSUNG, DAYS[0], DAYS[5])
    with db1.connect(state) as source:
        days, sealed, closed = lab.sessions(source, SAMSUNG, AT)
        bars = lab.minutes(source, SAMSUNG, EVENING)
        assert sealed == set(DAYS[:6]) and not sealed & (set(bars) | set(lab.daily(source, SAMSUNG, EVENING, bars)))
        assert closed == len(DAYS)
    assert lab.run(root, AT, state)[0]['status'] == 'OK'
    assert {body['plan']['reason'] for _, body in rows(root)} == {None}
    # The 14 sessions before the first days touch the sealed period: unknown, not a guess.
    seal(state, SAMSUNG, DAYS[0], DAYS[7])
    assert lab.run(root, AT+timedelta(minutes=1), state)[0]['status'] == 'OK'
    last = {body['date']: body['plan']['reason'] for _, body in rows(root)}
    assert list(last.values()) == ['NO_RANGE']*2+[None]*8
    seal(state, SAMSUNG, '2026-07-14', '2026-07-15')
    result, = lab.run(root, AT, state)
    assert result['status'] == 'FAILED' and '봉인' in result['reason'] and result['added'] == 0


def test_start_days_lie_after_every_sealed_period_of_db1():
    assert all(last < STARTS[code] for code in STARTS for _, last in db1.SEALED.get(code, ()))


def morning(state, day, allow=True, weights=(10,)*6, **change):
    plan = dict(levels=[3, 5, 7, 9, 11, 13], weights=list(weights), targets=[], stop=5, stopFrom=6, hold=10, exitAt='close')
    row = dict(date=day, allow=allow, plan=plan, priorCompleteClose=100000.0, key='x', **change)
    file = state/'prism-watchlist'/SAMSUNG/'forward/days'/(day+'.json')
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(encode(dict(ticker=SAMSUNG, date=day, decision=row, digest=digest(row))))
    return file


def test_ai_distances_exist_only_on_days_with_a_saved_plan(state, root):
    with transaction(root) as db:
        register(db, dict(policy('AI'), rules=LIVE), None, False)
    morning(state, '2026-07-14')
    morning(state, '2026-07-15', allow=False)
    for day in ('2026-07-13', '2026-07-14'):
        crash(state, day, 96500)
    lab.run(root, AT, state)
    days = {body['date']: body for _, body in rows(root, 'AI')}
    assert days['2026-07-13']['plan'] == dict(reason='NO_PLAN', allow=False, first=None, last=None, width=pytest.approx(4)) and not days['2026-07-13']['fills']
    assert [f['price'] for f in days['2026-07-14']['fills']] == [97000] and days['2026-07-15']['plan']['reason'] == 'AI_WAIT'
    assert all(d['next'] is None for d in days.values())        # tomorrow's plan does not exist in the evening
    file = state/'prism-watchlist'/SAMSUNG/'forward/days/2026-07-14.json'
    file.write_text(file.read_text().replace('"hold":10', '"hold":9'))
    assert lab.run(root, AT, state)[0]['status'] == 'FAILED'


def test_the_ai_candidate_uses_the_first_five_weights_of_the_plan_and_sells_at_its_sixth_price(state, root):
    with transaction(root) as db:
        register(db, dict(policy('R6A'), rules=dict(LIVE, sixthIsStop=True)), None, False)
        register(db, dict(policy('R6A-MA'), rules=dict(LIVE, sixthIsStop=True, ma200=True)), None, False)
    file = morning(state, '2026-07-14', weights=[5, 6, 7, 8, 9, 60])
    minutes(state, SAMSUNG, '2026-07-14', [(f'10{n:02}00', *[price]*4) for n, price in enumerate((96500, 94500, 92500, 90500, 88500, 87500, 86500))], EVENING)
    result, = lab.run(root, AT, state)
    assert result['status'] == 'OK' and file.exists()
    (_, day), = rows(root, 'R6A', day='2026-07-14')
    assert [(f['side'], f['price']) for f in day['fills']] == [('buy', 96500), ('buy', 94500), ('buy', 92500), ('buy', 90500), ('buy', 88500), ('sell', 86500)]
    assert [f['qty'] for f in day['fills'][:5]] == [int(1e7*w//(100*p*1.003)) for w, p in zip((5, 6, 7, 8, 9), (97000, 95000, 93000, 91000, 89000))]
    assert day['fills'][-1]['reason'] == 'STOP' and (day['plan']['first'], day['plan']['last']) == (3, 11)
    # 24 closes are not 200: the filter cannot say yes, so it does not buy.
    (_, day), = rows(root, 'R6A-MA', day='2026-07-14')
    assert day['plan']['reason'] == 'NO_MEAN' and day['fills'] == []


def test_a_day_without_a_confirmed_daily_bar_uses_its_minutes(state, root):
    seen = DAYS[10]+'T08:00:00.000000+00:00'
    daily(state, SAMSUNG, DAYS[10], 102000, 98000, 100000, seen, flng_cls_code='01')
    lab.run(root, AT, state)
    # That day's two saved minutes are flat: a range of 0 instead of 4%.
    assert rows(root)[0][1]['plan']['width'] == pytest.approx(4*13/14)


def test_no_buys_on_the_dates_the_live_program_skips(state, root, monkeypatch):
    monkeypatch.setitem(lab.CALENDAR, 'ticker', SAMSUNG)
    monkeypatch.setitem(lab.CALENDAR, 'noBuyDates', {'2026-07-10': 'x'})
    crash(state, '2026-07-10', 95000)
    lab.run(root, AT, state)
    day, = rows(root, day='2026-07-10')
    assert day[1]['plan']['reason'] == 'NO_BUY_DATE' and day[1]['fills'] == []


def test_the_reference_is_not_calculated_and_market_hours_are_left_alone(tmp_path, state, monkeypatch, capsys):
    root = tmp_path/'policy'
    with transaction(root) as db:
        register(db, json.loads(CANDIDATES[REFERENCE].read_text()), None, False)
    with pytest.raises(Failure, match='등록된 정책이 없습니다'):
        lab.run(root, AT, state)
    monkeypatch.setattr(cli, 'ROOT', root)
    monkeypatch.setattr(cli, 'datetime', type('Clock', (), dict(now=staticmethod(lambda tz: datetime(2026, 7, 23, 10, tzinfo=tz)))))
    assert cli.main(['policy', 'lab', 'run', '--json']) == 6 and '장중' in capsys.readouterr().out


def test_no_order_ai_or_network_module_is_loaded_and_the_unit_has_no_network():
    script = 'import sys, tools.swing_policy.__main__; print(" ".join(sys.modules))'
    loaded = subprocess.run([sys.executable, '-B', '-c', script], capture_output=True, text=True, check=True).stdout.split()
    ours = {name for name in loaded if name.split('.')[0] in ('tools', 'trading', 'cores', 'swing_insight', 'research', 'server', 'mi_service')}
    assert ours == {'tools', 'tools.db1', 'tools.r5_lines_answers', 'tools.swing_events', 'tools.swing_policy', 'tools.swing_policy.__main__', 'tools.swing_policy.contract',
                    'tools.swing_policy.lab', 'tools.swing_policy.store', 'mi_service', 'mi_service.locate', 'mi_service.store'}
    assert not {'socket', 'http.client', 'urllib.request', 'requests', 'httpx', 'openai'} & set(loaded)
    unit = Path('tools/prism-policy-lab.service').read_text().splitlines()
    assert {'NoNewPrivileges=yes', 'RestrictAddressFamilies=AF_UNIX', 'MemoryMax=900M', 'Nice=15', 'TimeoutStartSec=300s'} <= set(unit)
    assert unit[-1].endswith('-m tools.swing_policy policy lab run --json')
    assert 'OnCalendar=Mon..Fri *-*-* 17:48:00 Asia/Seoul' in Path('tools/prism-policy-lab.timer').read_text()


def test_the_calculation_cannot_start_a_program_or_write_a_file(tmp_path, monkeypatch):
    seen = []
    monkeypatch.setattr(lab.subprocess, 'run', lambda args, **kw: seen.append((args, kw)) or subprocess.CompletedProcess(args, 0, '{}'))
    lab.replay([], {})
    (args, kw), = seen
    assert '--permission' in args and not any(a.startswith(('--allow-fs-write', '--allow-child', '--allow-worker')) for a in args)
    assert set(kw['env']) == {'PATH'} and kw['timeout'] == 120
