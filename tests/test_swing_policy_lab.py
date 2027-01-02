"""The policies side by side on small synthetic DB1 stores. No network, no real prices."""
from copy import deepcopy
from datetime import date, datetime, timedelta
import json
import random
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys

import pytest

from mi_service.store import digest, encode
from tests.test_db1 import CHART, HYNIX, OCI, bar, quiet
from tools import db1, swing_events, swing_feed_flow, watch_prices as w
from tools.swing_live_a1 import LATE_DAY
from tools.swing_live_r10 import SALES, parts_of
from tools.swing_policy import __main__ as cli, lab, store as saved
from tools.swing_policy.contract import HOLD, KEEP, LIVE, WINNERS, REFERENCE, STARTS, Failure, read_submission, rules_of, validate
from tools.swing_policy.store import choose, lookup, register, transaction

SAMSUNG = '005930'
# sha256 of the registered text of the policies that already have results.
REGISTERED = {
    'R5': '987cd7da0077d285e284d65dc64c8374f3a1db347dcef1e7fcb02e1e056ae301',
    'R5F': '7bc7eff291a0cb4210798e9cb0f9a2cd83bc1f952e4500e8a76eb1a0b291ea49',
    'R5F-MA200': 'f7c4a826baf125c79ffd7f2dd3dfbcc178e918bfb31a3e05a9e369e70a539685',
    'R5F-5': '28303b712c4c89e9a51587167cca68733615efa1f6190aac39ac8fd35f9a804b',
    'R6F': '1ba6608bfe2d369447c807995b702ffc33a8fbe61f4d2b256b16222a0a66cad4',
    'R6A': 'd2e0a75ba1da8551f4345464d3a0b5f76fa54bfd96b18564ec257bf1ed35e33a'}
LS = '010120'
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
    assert sorted(CANDIDATES) == sorted([*REGISTERED, 'H1K20', 'R10F', 'R7A', 'R7F', 'R7F-MA200', 'R8F', 'R8F-3X', 'R8F-LS']) and len(CANDIDATES) <= saved.MOST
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
    assert items['R8F-LS']['rules'] == items['R8F']['rules'] and items['R8F-LS']['tickers'] == [LS] and list(STARTS)[-1] == LS
    # R10F and H1K20: the parts of the live R10 for each stock, 7% below every place, and they differ in the kept part alone.
    ten, h1 = items['R10F'], items['H1K20']
    assert dict(ten['rules'], keep=20) == h1['rules'] and (ten['rules']['keep'], ten['parent'], h1['parent']) == (0, None, 'R10F')
    assert ten['tickers'] == h1['tickers'] == [OCI, '005850'] and ten['rules']['wait'] == LATE_DAY
    for ticker in ten['tickers']:
        buys = ten['rules']['buys'][ticker]
        assert tuple(step['weight'] for step in buys) == parts_of(ticker) and [step['at'] for step in buys] == [round(100*(1-.93**n), 1) for n in range(7)]
    assert [(step['gain'], step['part']) for step in ten['rules']['sells']] == list(SALES)
    # Two candidates for R6, which is not decided: the filter and the five buys on the formula and on the AI plan.
    assert items['R6F']['rules'] == dict(items['R5F-5']['rules'], ma200=True) and items['R6F']['tickers'] == [OCI, '005850', SAMSUNG]
    assert items['R6A']['rules'] == dict(LIVE, ma200=True, sixthIsStop=True) and items['R6A']['tickers'] == [OCI]
    assert all('후보' in items[key]['note'] and '아직 정하지 않았습니다' in items[key]['note'] for key in ('R6F', 'R6A'))
    # R7: 14% first, then four times 3% (on average the money of R5), and winners stay until day 40. Not decided either.
    seven = dict(items['R5F-5']['rules'], weights=[14, 3, 3, 3, 3], holdWinnersUntil=40)
    assert items['R7F']['rules'] == seven and items['R7F-MA200']['rules'] == dict(seven, ma200=True)
    assert items['R7A']['rules'] == dict(seven, distances='ai', multiples=None)
    assert [(items[key]['parent'], items[key]['tickers']) for key in ('R7F', 'R7F-MA200', 'R7A')] == [
        ('R5F', [OCI, '005850', SAMSUNG]), ('R7F', [OCI, '005850', SAMSUNG]), ('R5', [OCI])]
    assert all(items[key]['note'].startswith('강화한 분할매수 후보이며 아직 정하지 않았습니다. ') for key in ('R7F', 'R7F-MA200', 'R7A'))


def test_the_six_registered_policies_keep_their_text():
    # The text under which each one has been registered since 2026-12-25. A changed file could not be registered again.
    assert {key: digest(read_submission(CANDIDATES[key])) for key in REGISTERED} == REGISTERED
    assert all('holdWinnersUntil' not in read_submission(CANDIDATES[key])['rules'] for key in REGISTERED)


@pytest.mark.parametrize('change', [dict(target=3), dict(distances='x'), dict(multiples=None), dict(multiples=[1, 2, 3, 4, 5]),
    dict(multiples=[2, 1, 3, 4, 5, 6]), dict(multiples=[1, 2, 3, 4, 5, float('nan')]), dict(multiples=[1, 2, 3, 4, 5, 21]),
    dict(weights=[10]*5), dict(weights=[20]*6), dict(weights=[10.5]*6), dict(weights=None), dict(stopMultiple=None),
    dict(stopMultiple=0), dict(stopFrom=3), dict(stopFrom=None), dict(holdDays=11), dict(holdDays=True), dict(holdDays=None),
    dict(ma200=1), dict(sixthIsStop=True), dict(distances='ai'), dict(holdWinnersUntil=40), dict(holdWinnersUntil=None)])
def test_rules_outside_the_contract_are_refused(tmp_path, change):
    path = tmp_path/'test.json'
    path.write_text(json.dumps(policy(**change)))
    with pytest.raises(Failure):
        read_submission(path)


@pytest.mark.parametrize('change', [dict(id='R4'), dict(id=REFERENCE), dict(tickers=[]), dict(tickers=[HYNIX]), dict(tickers=[SAMSUNG, OCI]),
    dict(tickers=[OCI, OCI]), dict(evidence={}), dict(note='curl example.com'), dict(createdAt='2026-12-25'), dict(contract='swing-policy-v3'), dict(contract='swing-policy-v4')])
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


def test_the_winners_rule_is_a_whole_number_of_days_after_the_last_possible_hold_day(tmp_path):
    path, item = tmp_path/'test.json', json.loads(CANDIDATES['R7F'].read_text())
    for until in (11, 40, 60, None):
        path.write_text(json.dumps(dict(item, rules=dict(item['rules'], holdWinnersUntil=until))))
        assert read_submission(path)['contract'] == WINNERS
    # Never at or before the hold days (at most 10), and never together with profit targets, which no policy file can name.
    for change in (*(dict(holdWinnersUntil=until) for until in (0, 9, 10, 61, 40.0, True, '40')), dict(targets=[3, 5, 7]), dict(id='R5')):
        head = dict(id=change.pop('id')) if 'id' in change else {}
        path.write_text(json.dumps(dict(item, **head, rules=dict(item['rules'], **change))))
        with pytest.raises(Failure):
            read_submission(path)
    # The engine refuses the same nonsense in a plan.
    for change in (dict(holdWinnersUntil=10), dict(holdWinnersUntil=61), dict(targets=[3, 5, 7]), dict(exitAt='open')):
        with pytest.raises(subprocess.CalledProcessError):
            engine(dict(WINNER, **change), [[[540, *[200000]*4]]])


def test_registration_is_for_paper_only_and_has_a_limit(tmp_path):
    with transaction(tmp_path/'policy') as db:
        for n in range(saved.MOST):
            assert register(db, policy(f'P{n}'), None, True)['grade'] == '모의 전용'
        assert register(db, policy('P0'), None, True)['duplicate'] is True
        with pytest.raises(Failure, match='16개') as full:
            register(db, policy('ONE-MORE'), None, True)
        with pytest.raises(Failure) as chosen:
            choose(db, 'P0', None)
        assert full.value.code == chosen.value.code == 4 and lookup(db, 'ONE-MORE') is None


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
    # R7 on the AI plan keeps its distances only. Without a value the rule changes nothing.
    seven = read_submission(CANDIDATES['R7A'])['rules']
    assert lab.ladder(seven, None, dict(ai, targets=[3, 5, 7], exitAt='open')) == dict(
        ai, weights=[14, 3, 3, 3, 3, 1], hold=10, sixthIsStop=True, holdWinnersUntil=40)
    assert lab.ladder(dict(LIVE, holdWinnersUntil=None), None, ai) == ai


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
const rows=days.map((bars,i)=>({date:new Date(Date.UTC(2026,11,21+i)).toISOString().slice(0,10),priorCompleteClose:200000,continuousLast:919,sessionStartMinute:540,allow:allow[i],r5:plan,
  bars:(bars.at(-1)?.[0]===919?bars:[...bars,[919,...Array(4).fill(bars.at(-1)?.[4]??200000)]]).map(([minute,open,high,low,close,volume=1])=>({minute,open,high,low,close,volume}))}));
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


# Bought on day 1 at 197,010. With 0.3% to buy and 0.5% to sell, 198,594 returns exactly what was paid.
WINNER = dict(levels=[1, 7, 9, 12, 16, 20], weights=[14, 3, 3, 3, 3, 1], targets=[], stop=15, stopFrom=6, hold=10, exitAt='close',
              sixthIsStop=True, holdWinnersUntil=40)
EVEN, AHEAD = 198594, 198595


def winner(days, change=None, plan=None):
    """Fills after the first buy as (day, minute, side, price, reason) and the shares left. Every day trades at AHEAD unless said."""
    tape = [[[540, *[200000]*4], [600, 197010, 197010, 197000, 197010]]]+[[[540, *[AHEAD]*4]] for _ in range(days-1)]
    for day, bars in (change or {}).items():
        tape[day-1] = bars
    fills, held = engine(plan or WINNER, tape, [True]*days)
    assert fills[0] == ['2026-12-21', 600, 'buy', 197010, None]
    return [((date.fromisoformat(f[0])-date(2026, 12, 21)).days+1, *f[1:]) for f in fills[1:]], held


def at_close(price):
    return [[540, *[AHEAD]*4], [918, *[AHEAD]*4], [919, *[price]*4]]


def test_a_winner_is_kept_from_day_ten_and_sold_when_it_is_no_longer_ahead():
    assert winner(39) == ([], winner(1)[1]) and winner(1)[1] > 0
    # One won above what was paid stays. Exactly what was paid is not more, so it is sold.
    assert winner(10, {10: at_close(AHEAD)})[0] == [] and winner(12, {10: at_close(EVEN)}) == ([(10, 919, 'sell', EVEN, 'TIME')], 0)
    assert winner(12, {9: at_close(EVEN)})[0] == []             # nobody looks before day 10
    assert winner(25, {20: at_close(190000)}) == ([(20, 919, 'sell', 190000, 'TIME')], 0)
    assert winner(42) == ([(40, 919, 'sell', AHEAD, 'TIME')], 0)        # ahead or not
    # Without the rule the same days end on day 10.
    plan = {k: v for k, v in WINNER.items() if k != 'holdWinnersUntil'}
    assert winner(12, plan=plan) == ([(10, 919, 'sell', AHEAD, 'TIME')], 0)


def test_the_last_trade_of_the_closing_minutes_decides():
    early = [[540, *[AHEAD]*4], [912, *[EVEN]*4], [919, *[AHEAD]*4]]
    assert winner(10, {10: early})[0] == []
    # No trade in the last minute: the one before it counts. No trade in all of them: the next day decides, on day 41 the open.
    quiet_end, silent = [919, *[AHEAD]*4, 0], [[540, *[EVEN]*4], [919, *[EVEN]*4, 0]]
    assert winner(10, {10: [[540, *[AHEAD]*4], [915, *[EVEN]*4], quiet_end]})[0] == [(10, 915, 'sell', EVEN, 'TIME')]
    assert winner(11, {10: silent})[0] == [] and winner(11, {10: silent, 11: at_close(EVEN)})[0] == [(11, 919, 'sell', EVEN, 'TIME')]
    assert winner(41, {40: silent})[0] == [(41, 540, 'sell', AHEAD, 'TIME')]


def test_after_day_ten_there_is_no_buy_and_the_sixth_price_still_sells_at_once():
    dip = [[540, *[AHEAD]*4], [600, AHEAD, AHEAD, 185000, 185000], [919, *[AHEAD]*4]]
    fills, held = winner(12, {10: dip})
    assert [f[:4] for f in fills] == [(10, 600, 'buy', 186000)] and held > winner(1)[1]
    assert winner(12, {11: dip}) == ([], winner(1)[1])
    fall = [[540, *[AHEAD]*4], [600, AHEAD, AHEAD, 159000, 159000], [919, *[AHEAD]*4]]
    assert winner(30, {25: fall}) == ([(25, 600, 'sell', 160000, 'STOP')], 0)


def random_market(seed, sessions=260):
    """Made-up days with gaps, silent minutes and moves large enough for every buy, stop, target and limit."""
    rnd, price, rows = random.Random(seed), 200000, []
    for n in range(sessions):
        prior, bars = price, []
        for minute in sorted({540, 919, *rnd.sample(range(541, 910), 24), *rnd.sample(range(910, 919), 4)}):
            opened = max(1000, round(price*(1+rnd.gauss(0, .006)), -2))
            price = max(1000, round(opened*(1+rnd.gauss(.0004, .012)), -2))
            bars.append([minute, opened, max(opened, price)+100*rnd.randint(0, 9), min(opened, price)-100*rnd.randint(0, 9), price, rnd.choice((0, 5, 5, 5))])
        rows.append(dict(date=(date(2024, 1, 1)+timedelta(n)).isoformat(), priorCompleteClose=prior, sessionStartMinute=540,
                         continuousLast=919, bars=bars, gaps=0))
    return rows


def random_books(seed, sessions=260, keys=tuple(REGISTERED)):
    """The plans of the registered policies on those days, and random AI plans with targets and a sale at the open."""
    rnd, books = random.Random(1000+seed), {}
    saved_plans = [dict(levels=[round(x*.5, 1) for x in sorted(rnd.sample(range(2, 40), 6))], weights=[rnd.randint(1, 16) for _ in range(6)],
                        targets=rnd.choice(([], [3, 5.5, 7])), stop=rnd.choice((2, 5, 7.5)), stopFrom=rnd.choice((1, 6)),
                        hold=rnd.randint(2, 10), exitAt=rnd.choice(('open', 'close'))) for _ in range(sessions)]
    for key in keys:
        rules = json.loads(CANDIDATES[key].read_text())['rules']
        plans = [dict(allow=rnd.random() < .9, plan=lab.ladder(rules, rnd.uniform(1, 6), saved_plans[n] if rules['distances'] == 'ai' else None))
                 for n in range(sessions)]
        for n in rnd.sample(range(sessions), 12):
            plans[n] = dict(allow=False, plan=None)
        books[key] = dict(plans=plans, forward=sessions//2)
    return books


def test_plans_without_the_new_rule_give_the_results_from_before_it():
    results, seen = [], set()
    for seed in range(1, 7):
        rows, books = random_market(seed), random_books(seed)
        found = lab.replay(rows, books)
        results.append([books, found])
        seen |= {(f['side'], f.get('reason')) for days in found.values() for day in days for f in day['fills']}
    assert seen == {('buy', None), *(('sell', reason) for reason in ('STOP', 'TARGET', 'TIME', 'TOTAL_LOSS'))}
    # Calculated with the release before the rule (9334cad7). Another value means that stored results would be revised.
    assert digest(results) == '52a6abb03bc3c282d311e239b362f4d5f459220bf1e04cbbe569fe1bd6ca3b9b'


def test_the_r7_candidates_give_the_results_from_before_the_policy_without_a_stop():
    results = [lab.replay(random_market(seed), random_books(seed, keys=('R7F', 'R7F-MA200', 'R7A'))) for seed in range(1, 7)]
    # Calculated with the release before swing-policy-v4 (f6391bcb).
    assert digest(results) == '584f10cdd8c8b667c6fbbc4634659820c47a381195ebca7c69bdc0ed4593722e'


# ---- swing-policy-v4: fixed places, no stop ----
EIGHT = json.loads(CANDIDATES['R8F'].read_text())
FLAT = [[540, *[100000]*4], [919, *[100000]*4]]


def eight(**change):
    return dict(EIGHT['rules'], **change)


def places(ladder, *ats, weight=20):
    return dict(ladder=ladder, buys=[dict(at=at, weight=weight) for at in (0, *ats)])


def hold(days, rules=None, widths=None, rest=()):
    """The bodies of made-up days. Day 1 follows a close of 100,000 and the average range is 4%, so the first price is 95,400."""
    rows, prior = [], 100000
    for n, bars in enumerate(days):
        bars = [[*b, 10][:6] for b in (bars if bars[-1][0] == 919 else [*bars, [919, *[bars[-1][4]]*4]])]
        rows.append(dict(date=(date(2027, 1, 4)+timedelta(n)).isoformat(), priorCompleteClose=prior, sessionStartMinute=540,
                         continuousLast=919, bars=bars, gaps=0))
        prior = bars[-1][4]
    plans = [dict(allow=True, plan=dict(rules or eight(), width=(widths or {}).get(n, 4), rest=n in rest)) for n in range(1, len(days)+1)]
    return lab.replay(rows, {'X': dict(plans=plans, forward=0)})['X']


def deals(days):
    return [(n, f['minute'], f['side'], f['price'], f['qty']) for n, d in enumerate(days, 1) for f in d['fills']]


def touch(minute, price):
    """One minute that trades through a resting buy at `price`."""
    return [minute, price, price, price-500, price]


def test_every_place_below_the_first_fill_is_bought_once_with_the_money_of_the_first_morning():
    lows = [95400, 88700, 82000, 75300, 68600, 62000]       # 0, 7, 14, 21, 28 and 35% below 95,400, rounded down to 100 won
    days = [[[540, *[100000]*4], touch(600, 95400)], *([[540, *[low+300]*4], touch(600, low)] for low in lows[1:]), [touch(600, 50000)]]
    found = hold(days)
    assert deals(found) == [(n, 600, 'buy', low, int(w*1e5//(low*1.003))) for n, (low, w) in enumerate(zip(lows, (17, 17, 17, 17, 16, 16)), 1)]
    assert [s['price'] for s in found[0]['state']['next']['steps']] == lows and found[0]['state']['plan'] is None
    assert [s['done'] for s in found[2]['state']['plan']['steps']] == [True]*2+[False]*4
    last = found[-1]
    # Down almost by half and nothing is sold: no stop, no last day and no loss limit.
    assert last['total']['count'] == 0 and last['total']['open'] and not last['total']['stopped'] and last['total']['net'] < -30
    assert last['cash'] == pytest.approx(1e7-sum(q*p*1.003 for _, _, _, p, q in deals(found))) and last['cash'] >= 0
    assert last['shares'] == sum(q for *_, q in deals(found))


def test_places_of_the_daily_range_and_of_days():
    ranged = eight(**places('range', 1.405, 1.743))
    found = hold([[[540, *[100000]*4], touch(600, 95000)], [touch(600, 93000)]], ranged)
    # 5.62% and 6.972% below 100,000: both hang on the close before the first buy, not on the price of the fill.
    assert [d[:4] for d in deals(found)] == [(1, 600, 'buy', 95000), (2, 600, 'buy', 93000)]
    assert [s['price'] for s in found[0]['state']['next']['steps']] == [95000, 94300, 93000]
    dated = eight(**places('days', 2, 4))
    calm = [[540, *[97000]*4, 0], [541, *[97000]*4]]
    found = hold([[touch(600, 95400)], *[calm]*5], dated, rest=(3,))
    # Due on days 3 and 5 at the first trade. Day 3 allows no buys, so that one follows on day 4 at whatever the price is.
    assert [d[:4] for d in deals(found)] == [(1, 600, 'buy', 95400), (4, 541, 'buy', 97000), (5, 541, 'buy', 97000)]
    assert [s['price'] for s in found[0]['state']['next']['steps']] == [95400, None, None]


def test_parts_are_sold_above_the_average_price_with_its_costs_and_the_ladder_starts_again_only_the_next_day():
    # 95,400 x 1.003 = 95,686.2. Plus 10, 20 and 30%, up to the next 100 won. A minute must trade 0.2% higher.
    up = [105300, 114900, 124400]
    def reach(price):
        return -(-price*1000//998)
    first = [[540, *[100000]*4], touch(600, 95400), touch(601, 95300)]
    found = hold([first, [[600, 100000, reach(up[0])-1, 100000, 100000]], [[600, 100000, reach(up[0]), 100000, 100000], touch(700, 98000)],
                  [[600, 110000, reach(up[2]), 110000, 110000], touch(700, 80000)], [touch(600, 76300)]])
    qty = 17
    assert deals(found)[:4] == [(1, 600, 'buy', 95400, qty), (3, 600, 'sell', up[0], 6), (4, 600, 'sell', up[1], 6), (4, 600, 'sell', up[2], 5)]
    assert len(deals(found)) == 5 and deals(found)[4][0] == 5       # nothing on day 4 after the last share, a new ladder on day 5
    assert (found[2]['state']['next']['sell'], found[3]['state']['next']) == (dict(gain=20, part=2, price=up[1]), None)
    total = found[3]['total']
    assert (total['count'], total['wins'], total['losses'], total['open']) == (1, 1, 0, False)
    paid, got = qty*95400*1.003, (6*up[0]+6*up[1]+5*up[2])*.995
    assert total['avgWin'] == pytest.approx(100*(got/paid-1)) and found[3]['cash'] == pytest.approx(1e7-paid+got)


def test_a_day_with_a_sale_and_a_buy_sells_only_the_shares_of_the_morning_and_starts_the_steps_again():
    up = 105300
    both = [[600, 100000, 106000, 100000, 100000], touch(700, 88700)]
    found = hold([[touch(600, 95400)], both, [[600, 90000, 90000, 90000, 90000]]])
    assert [d[1:] for d in deals(found)] == [(600, 'buy', 95400, 17), (600, 'sell', up, 6), (700, 'buy', 88700, 19)]
    sell = found[1]['state']['next']['sell']
    average = (11*95400+19*88700)/30*1.003
    assert (sell['gain'], sell['part']) == (10, 3) and sell['price'] == -(-average*1.1//100)*100
    # The buy comes first: the price fixed in the morning still holds for the 17 shares, and the 19 new ones stay.
    found = hold([[touch(600, 95400)], [touch(600, 88700), [700, 100000, 130000, 100000, 100000]]])
    assert [d[1:] for d in deals(found)] == [(600, 'buy', 95400, 17), (600, 'buy', 88700, 19), (700, 'sell', up, 6), (700, 'sell', 114900, 6), (700, 'sell', 124400, 5)]
    assert found[1]['shares'] == 19 and found[1]['state']['next']['sell']['gain'] == 10
    # One minute never does both.
    assert [d[2] for d in deals(hold([[touch(600, 95400)], [[600, 88700, 130000, 88000, 100000], [919, *[100000]*4]]]))] == ['buy', 'buy']


def test_an_open_below_the_places_buys_at_the_price_of_each_minute():
    found = hold([[touch(600, 95400)], [[540, *[80000]*4], [541, *[79000]*4], [542, *[81000]*4]], [[540, *[75000]*4]]])
    assert [d[:4] for d in deals(found)] == [(1, 600, 'buy', 95400), (2, 540, 'buy', 80000), (2, 541, 'buy', 79000), (3, 540, 'buy', 75000)]
    # A first buy far below its price moves all the places: they hang on what was paid.
    assert [s['price'] for s in hold([[[540, *[90000]*4]]])[0]['state']['next']['steps']][:2] == [90000, 83700]
    # A price that was only met, not passed, buys nothing.
    assert deals(hold([[[600, 95400, 95400, 95400, 95400]]])) == []


def test_the_long_candidate_buys_half_first_and_waits_for_three_times_the_average_price():
    rules = json.loads(CANDIDATES['R8F-3X'].read_text())['rules']
    # 95,400 x 1.003 x 3.05 = 291,842.9, so 292,000 on steps of 500 won.
    found = hold([[touch(600, 95400)], [touch(600, 88700)], [[600, *[200000]*4]], [[600, *[270000]*4]], [[600, *[280000]*4]]], rules)
    assert deals(found) == [(1, 600, 'buy', 95400, 52), (2, 600, 'buy', 88700, 11)]
    assert found[0]['state']['next']['sell'] == dict(gain=205, part=1, price=292000) and found[-1]['total']['winRate'] is None
    price = found[-1]['state']['next']['sell']['price']
    done = hold([[touch(600, 95400)], [touch(600, 88700)], [[600, *[280000]*4]], [[600, 280000, price*1.01, 280000, 280000]]], rules)
    assert deals(done)[2:] == [(4, 600, 'sell', price, 63)] and done[-1]['total']['avgWin'] > 200


def test_the_trail_sells_everything_at_the_next_open_and_only_in_profit():
    rules = eight(sells=[], trail=dict(arm=50, drop=25))
    rise = [[touch(600, 95400)], [[600, *[130000]*4]], [[600, *[150000]*4]]]
    fall = [[540, *[111000]*4, 0], [541, *[111000]*4], [542, *[90000]*4]]
    found = hold([*rise, [[600, *[112500]*4]], [[600, *[112400]*4]], fall, [touch(600, 80000)]], rules)
    # 112,500 is exactly 25% below the highest close. Lower comes the sale, at the first trade of the next day, and no buy.
    assert found[3]['state']['next']['exit'] is False and found[4]['state']['next']['exit'] is True
    assert deals(found)[1] == (6, 541, 'sell', 111000, 17) and found[5]['fills'][0]['reason'] == 'TRAIL' and found[5]['shares'] == 0
    assert deals(found)[2][0] == 7
    # A high inside the day does not count, only closes do.
    assert len(deals(hold([rise[0], [[600, 100000, 160000, 100000, 100000]], [[600, *[99000]*4]], FLAT], rules))) == 1
    # Deep below the average price it stays, however high it stood before.
    assert len(deals(hold([*rise, [[600, *[95900]*4]], FLAT], rules))) == 1


def test_a_day_without_buys_rests_only_the_buys_and_an_unknown_range_only_the_first_one():
    fall = [touch(600, 85000)]
    assert deals(hold([[touch(600, 95400)], fall], rest=(1, 2))) == []
    found = hold([[touch(600, 95400)], fall, [[600, *[86000]*4]], [[600, *[120000]*4]]], rest=(2, 4))
    # The place at 88,700 was passed on the resting day and stays open: it is bought on day 3 at the lower price of that day.
    # Average (17 x 95,400 + 19 x 86,000) / 36 x 1.003 = 90,710 won.
    assert [d[:4] for d in deals(found)] == [(1, 600, 'buy', 95400), (3, 600, 'buy', 86000), *((4, 600, 'sell', p) for p in (99800, 108900, 118000))]
    assert deals(hold([[touch(600, 95400)]], widths={1: None})) == []
    assert [d[:4] for d in deals(hold([[touch(600, 95400)], [touch(600, 88700)]], widths={2: None}))][1] == (2, 600, 'buy', 88700)


@pytest.mark.parametrize('change', [dict(first=0), dict(first=True), dict(first=None), dict(ladder='x'), dict(buys=[dict(at=0, weight=16)]),
    dict(buys=[dict(at=0, weight=10)]+[dict(at=n, weight=10) for n in range(1, 10)]), dict(places('below', 7, 7)), dict(places('below', 14, 7)),
    dict(places('below', 7, 91)), dict(places('below', 7, 14, weight=34)), dict(places('below', 7, weight=16.5)), dict(places('below', 7, weight=0)),
    dict(buys=[dict(at=1, weight=16), dict(at=7, weight=16)]), dict(buys=[dict(at=0, weight=16), dict(at=7)]), dict(places('days', 2.5)), dict(places('days', 251)),
    dict(places('range', 1.127)), dict(places('range', 21)), dict(sells=[]), dict(sells=None), dict(sells=[dict(gain=10, part=2)]),
    dict(sells=[dict(gain=10, part=1), dict(gain=20, part=1)]), dict(sells=[dict(gain=20, part=2), dict(gain=10, part=1)]), dict(sells=[dict(gain=.5, part=1)]),
    dict(sells=[dict(gain=n, part=6-n) for n in range(1, 6)]), dict(sells=[dict(gain=10, part=1, stop=5)]), dict(trail=dict(arm=50)), dict(trail=dict(arm=50, drop=0)),
    dict(trail=dict(arm=0, drop=25)), dict(stop=10), dict(holdDays=40), dict(first=float('nan'))])
def test_rules_outside_the_form_without_a_stop_are_refused(tmp_path, change):
    path = tmp_path/'test.json'
    path.write_text(json.dumps(dict(EIGHT, rules=eight(**change))))
    with pytest.raises(Failure):
        read_submission(path)


def test_the_form_without_a_stop_takes_every_ladder_and_way_of_selling(tmp_path):
    path = tmp_path/'test.json'
    for change in ({}, places('range', 1.405, 3.421), places('days', 5, 10), dict(sells=[], trail=dict(arm=50, drop=25)), dict(sells=[dict(gain=205, part=1)]),
                   dict(trail=dict(arm=50, drop=25))):
        path.write_text(json.dumps(dict(EIGHT, rules=eight(**change))))
        assert read_submission(path)['contract'] == HOLD
    for head in (dict(id='R4'), dict(id=REFERENCE), dict(tickers=[]), dict(tickers=[HYNIX]), dict(contract=WINNERS), dict(contract='swing-policy-v6'), dict(evidence={})):
        path.write_text(json.dumps(dict(EIGHT, **head)))
        with pytest.raises(Failure):
            read_submission(path)


def test_the_policy_without_a_stop_runs_next_to_the_others_and_shows_its_places(state, root, monkeypatch):
    monkeypatch.setattr(lab, 'STARTS', {SAMSUNG: STARTS[SAMSUNG]})
    crash(state, '2026-07-10', 95000)
    crash(state, '2026-07-21', 95000)
    lab.run(root, AT, state)
    kept = rows(root)
    with transaction(root) as db:
        assert register(db, EIGHT, None, False)['grade'] == '모의 전용'
        with pytest.raises(Failure):
            choose(db, 'R8F', None)
    result = lab.run(root, AT, state)[-1]
    assert (result['status'], result['added'], result['revised']) == ('OK', 10, 0) and rows(root) == kept
    assert lab.run(root, AT, state)[-1]['added'] == 0
    old, new = ({body['date']: body for _, body in rows(root, key)} for key in ('R5F', 'R8F'))
    assert set(new[LAST]) == set(old[LAST]) and set(new[LAST]['total']) == set(old[LAST]['total'])
    assert new['2026-07-10']['plan'] == dict(reason=None, allow=True, width=pytest.approx(4), first=pytest.approx(4.508), last=None)
    bought = new['2026-07-13']['plan']
    assert [s['price'] for s in bought['steps']] == [95400, 88700, 82000, 75300, 68600, 62000] and bought['sell'] == dict(gain=10, part=3, price=105300)
    assert (bought['first'], bought['exit'], bought['reason']) == (None, False, None) and new['2026-07-10']['next'] == dict(bought, date='2026-07-13')
    # The look back still holds shares on its last evening, but the next day opens a new and empty account.
    last = new['2026-07-16']
    assert (last['phase'], last['shares']) == ('lookback', 17) and 'steps' in last['plan'] and 'steps' not in last['next'] and last['next']['first'] == pytest.approx(4.508)
    assert new['2026-07-20']['shares'] == 0 and [f['price'] for f in new['2026-07-21']['fills']] == [95400]
    # An unknown range blocks an empty account only.
    seal(state, SAMSUNG, DAYS[0], DAYS[7])
    lab.run(root, AT+timedelta(minutes=1), state)
    first = {body['date']: body for _, body in rows(root, 'R8F')}['2026-07-09']
    assert (first['plan']['reason'], first['plan']['first'], first['plan']['allow']) == ('NO_RANGE', None, False)
    view = dict(reason='NO_RANGE', allow=False, first=None, last=None, width=None)
    assert lab.held(view, dict(steps=[], sell=None, exit=False))['reason'] is None and lab.held(view, None) is view


# ---- swing-policy-v5: a part that is kept for good, and a first buy that stops waiting ----
H1 = json.loads(CANDIDATES['H1K20'].read_text())


def five(**change):
    """The rules of one symbol: the places of R8F unless said."""
    return dict(EIGHT['rules'], **{'keep': 0, 'wait': None, **change})


def hold_plans(seed, rules, sessions=260):
    rnd = random.Random(2000+seed)
    return [dict(allow=True, plan=dict(rules, width=None if rnd.random() < .05 else rnd.uniform(1, 6), rest=rnd.random() < .05)) for _ in range(sessions)]


def test_the_form_without_its_two_rules_gives_every_value_of_the_older_one():
    old = [json.loads(CANDIDATES[key].read_text())['rules'] for key in ('R8F', 'R8F-3X')]
    results, same = [], 0
    for seed in range(1, 7):
        rnd = random.Random(2000+seed)          # one row of days for both, as when the digest was made
        books = {key: dict(forward=130, plans=[dict(allow=True, plan=dict(rules, width=None if rnd.random() < .05 else rnd.uniform(1, 6),
                 rest=rnd.random() < .05)) for _ in range(260)]) for key, rules in zip(('R8F', 'R8F-3X'), old)}
        for key in ('R8F', 'R8F-3X'):
            policy = dict(EIGHT, contract=KEEP, tickers=[OCI, '005850'], rules=dict(books[key]['plans'][0]['plan'], keep=0, wait=None))
            policy['rules'] = {k: v for k, v in policy['rules'].items() if k not in ('width', 'rest')}
            policy['rules']['buys'] = {ticker: policy['rules']['buys'] for ticker in policy['tickers']}
            validate(policy)
            for ticker in policy['tickers']:
                books[key+ticker] = dict(forward=130, plans=[dict(d, plan=dict(rules_of(policy, ticker), width=d['plan']['width'], rest=d['plan']['rest']))
                                                             for d in books[key]['plans']])
        found = lab.replay(random_market(seed), books)
        for key in ('R8F', 'R8F-3X'):
            assert found[key+OCI] == found[key+'005850'] == found[key]
            same += sum(len(day['fills']) for day in found[key])
        results.append({key: found[key] for key in ('R8F', 'R8F-3X')})
    assert same > 400
    # Calculated with the release before swing-policy-v5 (5a9e085b).
    assert digest(results) == '64022f1fbb19406ae575e3e545710ce1e1d3c388784602b7107395d1887432d0'


def test_kept_shares_and_the_ladder_by_hand():
    rules = five(keep=20, **places('below', 7, weight=50))
    found = hold([[[540, *[100000]*4], touch(600, 95400)], [touch(600, 88700)], [[600, 100000, 110000, 100000, 100000]], [[600, *[90000]*4]]], rules)
    # 2,000,000 / 100,300 = 19 shares for 1,905,700. Of the 8,094,300 left each place takes half: 42 x 95,686.2 and 45 x 88,966.1.
    left = 10_000_000-19*100_300
    assert deals(found)[:3] == [(1, 540, 'buy', 100000, 19), (1, 600, 'buy', 95400, 42), (2, 600, 'buy', 88700, 45)]
    assert [f.get('reason') for d in found[:2] for f in d['fills']] == ['KEEP', None, None]
    assert found[0]['cash'] == pytest.approx(left-42*95_686.2) and found[1]['cash'] == pytest.approx(left-42*95_686.2-45*88_966.1)
    assert [d['shares'] for d in found] == [61, 106, 77, 77]
    # The average of the 87 shares of the ladder, with its costs and 10% more: 101,431.3, up to the next 100 won.
    average = (42*95400+45*88700)/87
    assert found[1]['state']['next']['sell'] == dict(gain=10, part=3, price=-(-average*1.003*1.1//100)*100)
    assert deals(found)[3][:4] == (3, 600, 'sell', 101500) and deals(found)[3][4] == 29 and len(deals(found)) == 4
    cash = left-42*95_686.2-45*88_966.1+29*101500*.995
    assert found[2]['cash'] == pytest.approx(cash) and found[3]['total']['net'] == pytest.approx(100*((cash+77*90000*.995)/1e7-1))
    nets = [d['total']['net'] for d in found]
    assert found[3]['total']['drawdown'] == pytest.approx(max(100*(1-(100+n)/max(100, *(100+m for m in nets[:i+1]))) for i, n in enumerate(nets)))


def test_kept_shares_are_never_sold_and_are_no_trade():
    up, rules = [[600, *[200000]*4]], five(keep=20)
    found = hold([[[540, *[100000]*4], touch(600, 95400)], up, up, [[540, *[130000]*4], touch(600, 120000)], up], rules)
    sold = [d for d in deals(found) if d[2] == 'sell']
    kept = found[0]['fills'][0]['qty']
    assert found[1]['shares'] == kept == 19 and found[1]['total']['open'] is False and sum(d[4] for d in sold if d[0] == 2) == found[0]['shares']-kept
    # Only the trade of the ladder is counted, and the next ladder leaves the kept shares alone as well.
    total, (buy, *sales) = found[1]['total'], [f for d in found[:2] for f in d['fills'] if f.get('reason') != 'KEEP']
    won = sum(f['price']*f['qty']-f['cost'] for f in sales)/(buy['price']*buy['qty']+buy['cost'])
    assert (total['count'], total['wins'], total['losses'], total['winRate']) == (1, 1, 0, 100) and total['avgWin'] == pytest.approx(100*(won-1))
    assert [d[:3] for d in deals(found) if d[0] > 2] == [(4, 540, 'buy'), (5, 600, 'sell'), (5, 600, 'sell'), (5, 600, 'sell')]
    assert found[3]['total']['open'] is True and found[4]['shares'] == kept and (found[4]['total']['count'], found[4]['total']['open']) == (2, False)
    assert sum(f.get('reason') == 'KEEP' for d in found for f in d['fills']) == 1
    # A sale of everything by the trail is one of the ladder too.
    trail = five(keep=20, sells=[], trail=dict(arm=50, drop=25))
    found = hold([[[540, *[100000]*4], touch(600, 95400)], up, [[600, *[149000]*4]], [[600, *[149000]*4]]], trail)
    assert found[3]['fills'][0]['reason'] == 'TRAIL' and found[3]['shares'] == kept


def test_neither_side_spends_the_money_of_the_other():
    for seed in range(1, 7):
        rows, widths = random_market(seed), random.Random(seed)
        plans = {key: [dict(allow=True, plan=dict(rules_of(dict(H1, rules=dict(H1['rules'], keep=keep)), ticker), width=widths.uniform(1, 6), rest=False))
                       for _ in rows] for key, keep, ticker in (('a', 20, OCI), ('b', 50, '005850'), ('c', 0, OCI))}
        found = lab.replay(rows, {key: dict(plans=p, forward=0) for key, p in plans.items()})
        for key, keep in (('a', .2), ('b', .5), ('c', 0)):
            cash, shares, own, start, spent, kept = 1e7, 0, 0, None, 0, 0
            for day in found[key]:
                for f in day['fills']:
                    amount = f['price']*f['qty']
                    if f['side'] == 'sell':
                        cash, own = cash+amount-f['cost'], own-f['qty']
                        assert own >= 0
                        start = start if own else None
                        continue
                    if f.get('reason') == 'KEEP':
                        kept += amount+f['cost']
                    else:
                        start, spent = (start, spent) if start else (cash, 0)
                        spent, own = spent+amount+f['cost'], own+f['qty']
                        assert spent <= start+1e-6
                    cash -= amount+f['cost']
                assert cash >= -1e-6 and day['cash'] == pytest.approx(cash) and day['total']['open'] is (own > 0)
            assert kept <= 1e7*keep and (kept > 0) is (keep > 0)


QUIET = [[540, *[100000]*4], [914, *[100100]*4], [916, *[100200]*4], [919, *[100000]*4]]


def test_the_third_day_in_vain_buys_at_the_first_trade_of_the_last_five_minutes():
    rules = five(wait=3)
    found = hold([QUIET]*4, rules)
    # 17% of ten million at 100,200 with costs. 14 minutes past three is still too early.
    assert deals(found) == [(3, 916, 'buy', 100200, int(1.7e6//(100200*1.003)))]
    assert [s['price'] for s in found[2]['state']['next']['steps']] == [100200, 93100, 86100, 79100, 72100, 65100]
    assert deals(hold([QUIET]*4, five())) == [] and [d[0] for d in deals(hold([QUIET]*4, five(wait=2)))] == [2]
    # The price of the plan comes first as long as it is reached before.
    assert deals(hold([QUIET, QUIET, [[540, *[100000]*4], touch(600, 95400), *QUIET[1:]]], rules))[0][:4] == (3, 600, 'buy', 95400)
    assert [d[:4] for d in deals(hold([QUIET, [touch(600, 95400)], QUIET, QUIET], rules))] == [(2, 600, 'buy', 95400)]
    # 15:15 itself counts. Without a trade in those minutes the next day tries again.
    assert deals(hold([QUIET, QUIET, [[914, *[100000]*4], [915, *[100300]*4]]], rules))[0][:4] == (3, 915, 'buy', 100300)
    silent = [[540, *[100000]*4], [919, *[100000]*4, 0]]
    assert [d[:4] for d in deals(hold([QUIET, QUIET, silent, QUIET], rules))] == [(4, 916, 'buy', 100200)]
    # Nobody sells at the upper limit.
    limit = [[540, *[100000]*4], [915, *[129500]*4], [919, *[100000]*4]]
    assert [d[:2] for d in deals(hold([QUIET, QUIET, limit, QUIET], rules))] == [(4, 916)]
    assert deals(hold([QUIET, QUIET, [limit[0], [915, *[129400]*4], limit[2]]], rules))[0][:4] == (3, 915, 'buy', 129400)


def test_which_days_count_for_the_late_buy():
    rules = five(wait=3)
    # A day without buys neither counts nor starts anew, and the late buy does not fall on one.
    assert [d[0] for d in deals(hold([QUIET]*5, rules, rest=(2,)))] == [4]
    assert [d[0] for d in deals(hold([QUIET]*5, rules, rest=(3, 4)))] == [5]
    # An unknown range gives no first price and so no order: not counted. The late buy itself needs no range.
    assert [d[0] for d in deals(hold([QUIET]*5, rules, widths={1: None}))] == [4]
    assert [d[:4] for d in deals(hold([QUIET]*4, rules, widths={3: None}))] == [(3, 916, 'buy', 100200)]
    # After everything was sold the count begins with the next day: bought on day 1, sold on day 2, 3 and 4 in vain.
    up = [[600, *[200000]*4], [919, *[100000]*4]]
    assert [d[:3] for d in deals(hold([[touch(600, 95400)], up, *[QUIET]*4], rules)) if d[2] == 'buy'] == [(1, 600, 'buy'), (5, 916, 'buy')]


def test_the_late_minutes_follow_the_hours_of_the_day():
    def book(start, last, minutes):
        rows = [dict(date=f'2027-01-{day:02}', priorCompleteClose=100000, sessionStartMinute=start, continuousLast=last, gaps=0,
                     bars=[[m, *[100000]*4, 10] for m in minutes]) for day in (4, 5, 6)]
        plans = [dict(allow=True, plan=dict(five(keep=20, wait=3), width=4, rest=False))]*3
        return [(n, f['minute']) for n, d in enumerate(lab.replay(rows, {'X': dict(plans=plans, forward=0)})['X'], 1) for f in d['fills']]
    # Open from ten: until 16:30 or, on another day, until the usual end.
    assert book(600, 979, [600, 915, 974, 975, 979]) == [(1, 600), (3, 975)]
    assert book(600, 919, [600, 914, 915, 919]) == [(1, 600), (3, 915)]


def test_the_first_day_of_the_kept_part():
    rules, cheap = five(keep=20), [[540, *[100000]*4, 0], [543, *[101000]*4], [919, *[100000]*4]]
    # The first minute with a trade, also on a day without a range.
    assert deals(hold([cheap, FLAT], rules, widths={1: None})) == [(1, 543, 'buy', 101000, 19)]
    # A day without buys moves it on.
    assert deals(hold([FLAT, cheap, FLAT], rules, rest=(1,))) == [(2, 543, 'buy', 101000, 19)]
    # One share costs more than the part: nothing, not on a cheaper day either, and the record says so.
    dear = [[540, *[2_000_000]*4], [919, *[2_000_000]*4]]
    found = hold([dear, FLAT, FLAT], rules, widths={n: None for n in (1, 2, 3)})
    assert deals(found) == [] and [d.get('unkept') for d in found] == [True, None, None] and found[-1]['total']['net'] == 0
    assert not any('unkept' in d for d in hold([FLAT, FLAT], rules))


def test_later_prices_change_nothing_before_them():
    for ticker in (OCI, '005850'):
        rows, plans = random_market(3), hold_plans(3, rules_of(H1, ticker))
        other = rows[:150]+random_market(4)[150:]
        one, two = (lab.replay(r, {'X': dict(plans=plans, forward=0)})['X'] for r in (rows, other))
        assert one[:150] == two[:150] and one[150:] != two[150:] and any(d['fills'] for d in one[:150])


@pytest.mark.parametrize('change', [dict(keep=-1), dict(keep=51), dict(keep=20.0), dict(keep=True), dict(keep=None), dict(wait=1), dict(wait=11), dict(wait=3.0),
    dict(wait=True), dict(buys=H1['rules']['buys'][OCI]), dict(buys={OCI: H1['rules']['buys'][OCI]}), dict(buys={**H1['rules']['buys'], SAMSUNG: H1['rules']['buys'][OCI]}),
    dict(buys={**H1['rules']['buys'], '005850': []}), dict(buys={**H1['rules']['buys'], '005850': [dict(at=0, weight=60), dict(at=7, weight=60)]}), dict(stop=1)])
def test_rules_outside_the_form_with_a_kept_part_are_refused(tmp_path, change):
    path = tmp_path/'test.json'
    path.write_text(json.dumps(dict(H1, rules=dict(H1['rules'], **change))))
    with pytest.raises(Failure):
        read_submission(path)


def test_the_two_forms_do_not_take_the_rules_of_each_other(tmp_path):
    path = tmp_path/'test.json'
    for item in (dict(EIGHT, rules=five()), dict(EIGHT, rules=eight(keep=20)), dict(EIGHT, rules=eight(wait=3)), dict(EIGHT, contract=KEEP), dict(H1, contract=HOLD)):
        path.write_text(json.dumps(item))
        with pytest.raises(Failure):
            read_submission(path)
    for change in (dict(keep=0), dict(keep=50), dict(wait=None), dict(wait=2), dict(wait=10)):
        path.write_text(json.dumps(dict(H1, rules=dict(H1['rules'], **change))))
        assert read_submission(path)['contract'] == KEEP


def test_both_periods_buy_the_kept_part_on_their_own_first_day(state, root, monkeypatch):
    monkeypatch.setattr(lab, 'STARTS', {SAMSUNG: STARTS[SAMSUNG]})
    lab.run(root, AT, state)
    kept = rows(root)
    buys = H1['rules']['buys']['005850']
    with transaction(root) as db:
        for key, keep, parent in (('R10F', 0, None), ('H1K20', 20, 'R10F')):
            item = dict(H1, id=key, parent=parent, tickers=[SAMSUNG], rules=dict(H1['rules'], keep=keep, buys={SAMSUNG: buys}))
            assert register(db, validate(item), None, False)['grade'] == '모의 전용'
    result, = lab.run(root, AT, state)
    assert (result['status'], result['added'], result['revised']) == ('OK', 20, 0) and rows(root) == kept
    bodies = [body for _, body in rows(root, 'H1K20')]
    forward = next(i for i, body in enumerate(bodies) if body['phase'] == 'forward')
    fills = [(i, f['minute'], f['price'], f['qty'], f.get('reason')) for i, body in enumerate(bodies) for f in body['fills']]
    # Every price is 100,000: the kept part at each open, and on the third day in vain a tenth of what is left.
    tenth = int((1e7-19*100300)*.1//100300)
    assert fills == [(0, 540, 100000, 19, 'KEEP'), (2, 919, 100000, tenth, None), (forward, 540, 100000, 19, 'KEEP'), (forward+2, 919, 100000, tenth, None)]
    assert [f['minute'] for _, body in rows(root, 'R10F') for f in body['fills']] == [919, 919]
    assert bodies[forward]['total']['days'] == 1 and bodies[forward]['shares'] == 19 and bodies[forward]['total']['open'] is False
    again, = lab.run(root, AT, state)
    assert (again['added'], again['revised']) == (0, 0)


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


def test_new_policies_next_to_the_registered_ones_revise_nothing(state, root, monkeypatch):
    monkeypatch.setattr(lab, 'STARTS', {SAMSUNG: STARTS[SAMSUNG]})
    crash(state, '2026-07-10', 95000)
    crash(state, '2026-07-21', 95000)
    six = [json.loads(CANDIDATES[key].read_text()) for key in REGISTERED]
    with transaction(root) as db:
        db.execute('DELETE FROM policies')
        for item in six:
            register(db, item, None, False)
        text = db.execute('SELECT * FROM policies').fetchall()
    before = lab.run(root, AT, state)[-1]
    kept = {key: rows(root, key) for key in REGISTERED}
    with transaction(root) as db:
        for key in ('R7F', 'R7F-MA200', 'R7A'):
            assert register(db, json.loads(CANDIDATES[key].read_text()), None, False)['grade'] == '모의 전용'
        assert db.execute('SELECT * FROM policies LIMIT 6').fetchall() == text
    after = lab.run(root, AT, state)[-1]
    assert (before['status'], before['added'], after['status'], after['added'], after['revised']) == ('OK', 40, 'OK', 20, 0)
    assert {key: rows(root, key) for key in REGISTERED} == kept
    fill = next(body for _, body in rows(root, 'R7F') if body['date'] == '2026-07-10')['fills'][0]
    assert (fill['side'], fill['price'], fill['qty']) == ('buy', 95400, int(1e7*.14//(95400*1.003)))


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


@pytest.mark.parametrize('name', ['noBuyDates', 'laterNoBuyDates'])
def test_no_buys_on_the_dates_the_live_program_skips(state, root, monkeypatch, name):
    monkeypatch.setitem(swing_events.CALENDAR, name, {'2026-07-10': 'x'})       # these days hold for every stock
    crash(state, '2026-07-10', 95000)
    lab.run(root, AT, state)
    day, = rows(root, day='2026-07-10')
    assert day[1]['plan']['reason'] == 'NO_BUY_DATE' and day[1]['fills'] == []


def test_a_stock_with_its_own_days_without_buys_rests_the_policy_without_a_stop_as_well(state, root, monkeypatch):
    monkeypatch.setattr(lab, 'STARTS', {SAMSUNG: STARTS[SAMSUNG]})
    own = {'from': '2026-06-01', 'through': '2026-12-31', 'noBuyDates': {'2026-07-10': 'x'}}
    monkeypatch.setitem(swing_events.CALENDAR, 'stocks', {SAMSUNG: own})        # not a common day: only this stock has it
    assert '2026-07-10' in swing_events.no_buy_days(SAMSUNG) and '2026-07-10' not in swing_events.no_buy_days('010060')
    crash(state, '2026-07-10', 95000)
    lab.run(root, AT, state)
    with transaction(root) as db:
        register(db, EIGHT, None, False)
    lab.run(root, AT, state)
    for key in ('R5F', 'R8F'):
        day = {body['date']: body for _, body in rows(root, key)}['2026-07-10']
        assert (day['plan']['reason'], day['plan']['allow'], day['fills']) == ('NO_BUY_DATE', False, [])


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
    assert ours == {'tools', 'tools.db1', 'tools.swing_events', 'tools.swing_policy', 'tools.swing_policy.__main__', 'tools.swing_policy.contract',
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


def test_a_stock_that_left_keeps_its_days_and_is_no_longer_waited_for(state, root):
    lab.run(root, AT, state)
    before = rows(root)
    registry = json.loads((state/db1.REGISTRY).read_bytes())
    registry['symbols'][SAMSUNG].update(role='left', left='2026-07-24')
    (state/db1.REGISTRY).write_text(json.dumps(registry))
    assert SAMSUNG not in [result['ticker'] for result in lab.run(root, AT+timedelta(days=30), state)]
    assert before and rows(root) == before
    (state/db1.REGISTRY).write_text('{')        # An unreadable registry takes no stock away.
    assert SAMSUNG in [result['ticker'] for result in lab.run(root, AT+timedelta(days=30), state)]


def test_a_later_stock_waits_for_its_first_day_and_changes_nothing_for_the_others(state, root, monkeypatch):
    before = lab.run(root, AT, state)
    assert [result['ticker'] for result in before] == [SAMSUNG]        # LS ELECTRIC is unknown until its policy is registered
    kept = rows(root)
    with transaction(root) as db:
        register(db, json.loads(CANDIDATES['R8F-LS'].read_text()), None, False)
    monkeypatch.setattr(lab, 'STARTS', {**STARTS, LS: '2026-07-24'})     # the next session
    other, own = lab.run(root, AT, state)
    assert (other['ticker'], other['status'], other['added'], other['revised']) == (SAMSUNG, 'OK', 0, 0) and rows(root) == kept
    assert own == dict(ticker=LS, status='OK', through=None, waiting=None, reason=None, added=0, revised=0)
