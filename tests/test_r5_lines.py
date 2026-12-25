"""R5-LINES, paper only: lines, answer rules, evening session and paper days on made-up stores and answers. No AI."""
from copy import deepcopy
from datetime import datetime
import json
from pathlib import Path
import random
import re
import shutil
import sqlite3
import subprocess
import sys

import pytest

from tests.test_swing_policy_lab import CANDIDATES, DAYS, SAMSUNG, crash, policy, rows, seal, state  # noqa: F401
from tools import r5_lines_answers, r5_lines, r5_lines_session as session, swing_live_approval, swing_live_executor as live, swing_live_policy
from tools.swing_policy import contract, lab, store as saved

EVENING, NEXT = DAYS[-2], DAYS[-1]      # 2026-07-22 and 23
AT = datetime.fromisoformat(EVENING+'T21:45:00+09:00')
LATER = datetime.fromisoformat(NEXT+'T18:00:00+09:00')


def walk(n=320, seed=7):
    rng, out, close = random.Random(seed), [], 100000.0
    for i in range(n):
        opened = close*(1+rng.uniform(-.01, .01))
        close = opened*(1+rng.uniform(-.03, .0305))
        out.append([f'd{i:04}', opened, max(opened, close)*(1+rng.uniform(0, .01)), min(opened, close)*(1-rng.uniform(0, .01)), close, 1000.0+i])
    return out


# ------------------------------------------------------------------ lines

def test_every_line_is_the_one_of_the_chart_page():
    data = walk()
    found = {x['id']: x for x in r5_lines.lines(data)[0]}
    script = """import * as c from './dashboard/swing/gui/indicators.mjs';
import {readFileSync} from 'node:fs';
const bars=JSON.parse(readFileSync(0,'utf8')).map(([,open,high,low,close,volume])=>({open,high,low,close,volume})), n=bars.length, x=bars.map(b=>b.close);
const points=c.turns(bars,3,n-100), {a,b}=c.cloud(bars,26,1).at(-1), m=c.macd(x).at(-1);
console.log(JSON.stringify({averages:[5,20,60,120,200].map(k=>c.sma(x,k).at(-1)),cloud:[a,b],low:c.trend(points,'low').at(n),high:c.trend(points,'high').at(n),
  zones:c.zones(points).map(z=>[z.low,z.high,z.touches]),rsi:c.rsi(x).at(-1),macd:[m.line,m.signal]}));"""
    page = json.loads(subprocess.run([shutil.which('node'), '--no-warnings', '--input-type=module', '-e', script], check=True, text=True,
                                     input=json.dumps(data), capture_output=True).stdout)
    assert [found[f'MA{m}']['price'] for m in r5_lines.AVERAGES] == [round(x) for x in page['averages']]
    assert (found['CLOUD_TOP']['price'], found['CLOUD_BOTTOM']['price']) == (round(max(page['cloud'])), round(min(page['cloud'])))
    assert (found['TREND_LOW']['price'], found['TREND_HIGH']['price']) == (round(page['low']), round(page['high']))
    zones = sorted([x['low'], x['high'], x['turns']] for x in found.values() if x['kind'] == 'zone')
    assert zones and zones == [[round(a), round(b), n] for a, b, n in page['zones']]
    closes = [x[4] for x in data]
    line, signal = r5_lines.macd(closes)
    assert r5_lines.rsi(closes) == pytest.approx(page['rsi']) and [line[-1], signal[-1]] == pytest.approx(page['macd'])
    assert found['TENKAN']['price'] == round((max(x[2] for x in data[-9:])+min(x[3] for x in data[-9:]))/2)
    assert found['KIJUN']['price'] == round((max(x[2] for x in data[-26:])+min(x[3] for x in data[-26:]))/2)


def test_touches_count_only_what_was_known_and_an_open_case_is_not_a_failure():
    # The line is 100. Sessions 1 and 3 touch and hold, 4 touches and fails, 6 is still open, 7 starts below and does not count.
    closes, lows = [105, 104, 105, 104, 98, 103, 97, 96], [104, 99, 104, 99, 97, 102, 99, 95]
    data = [['', c, c+1, low, c, 1] for c, low in zip(closes, lows)]
    assert r5_lines.tested(data, lambda i: 100) == [4, 3, 2]
    assert r5_lines.tested(data, lambda i: 100, 4) == [2, 1, 0] and r5_lines.tested(data, lambda i: None) == [0, 0, 0]


def test_a_line_without_history_is_named_and_unknown_parts_stay_missing():
    seen = r5_lines.packet(walk(70))
    assert seen['LINES_MISSING'][:2] == ['MA120', 'MA200'] and 'CLOUD_TOP' in seen['LINES_MISSING']
    assert {x['id'] for x in seen['LINES']}.isdisjoint(seen['LINES_MISSING'])
    parts = ('TREND', 'DAY_LOW', 'DIP_HISTORY', 'SIMILAR', 'INTRADAY', 'FLOW', 'MARKET', 'US')
    assert [seen[k] for k in parts] == ['MISSING']*8
    full = r5_lines.packet(walk())
    assert full['LINES_MISSING'] == [] and [k for k in parts if full[k] == 'MISSING'] == ['INTRADAY', 'FLOW', 'MARKET', 'US']


def test_the_packet_uses_no_later_day_and_holds_no_name_or_date():
    data = walk()
    before = r5_lines.packet(data[:300])
    assert before == r5_lines.packet(deepcopy(data)[:300]) and 'd0299' not in json.dumps(before)
    assert before['FORMULA']['rows'][0][1] == pytest.approx(-1.127*before['averageRange14'], abs=.01)
    # The share of reached days, counted a second time from its definition.
    got = [min(x[3] for x in data[i:i+10]) <= data[i-1][4]*(1-1.127*r5_lines.average_range(data, i)/100) for i in range(50, 291)]
    assert before['FORMULA']['rows'][0][3] == round(100*sum(got)/len(got), 1) and len(got) == 241


def test_meeting_lines_need_three_of_two_kinds():
    def line(key, kind, price):
        return dict(id=key, kind=kind, price=price)
    near = [line('A', 'average', 9900), line('B', 'average', 9850), line('C', 'zone', 9800), line('D', 'trend', 9000)]
    (place,), none = r5_lines.meetings(near, 10000, 4), r5_lines.meetings([dict(x, kind='average') for x in near], 10000, 4)
    assert (place['id'], place['price'], place['lines']) == ('MEET1', 9900, ['A', 'B', 'C']) and none == []
    assert r5_lines.meetings(near, 10000, 1) == []      # half a range is now 50 won


# ------------------------------------------------------------------ the answer

SEEN = dict(CLOSE=100000, averageRange14=4, POSITION='NONE', MEET=[dict(id='MEET1', price=95000)],
            LINES=[dict(id='MA20', price=98100), dict(id='ZONE1', price=90000), dict(id='MA200', price=69000)])
BUY = dict(id='S1', action='BUY', steps=[dict(price=98000, share=20, line='MA20', reason='선'), dict(price=95000, share=15, line='MEET1', reason='선'),
           dict(price=90100, share=65, line='ZONE1', reason='선')], sellAll=86000, holdDays=10, reason='근거')
NOTHING = dict(BUY, action='NO_ENTRY', steps=[], sellAll=None, holdDays=None)


def step(n=0, **change):
    return dict(BUY, steps=[dict(s, **change) if i == n else s for i, s in enumerate(BUY['steps'])])


def test_good_answers_pass():
    assert session.problem(BUY, SEEN) is None and session.problem(NOTHING, SEEN) is None
    assert session.problem(step(price=100000, line='MA20'), dict(SEEN, LINES=[dict(id='MA20', price=100000), *SEEN['LINES'][1:]])) is None
    held = dict(SEEN, POSITION=dict(averagePrice=1))
    assert session.problem(dict(NOTHING, action='KEEP'), held) is None and session.problem(NOTHING, held) is None
    assert session.problem(BUY, held) == session.problem(dict(NOTHING, action='KEEP'), SEEN) == 'ACTION'


@pytest.mark.parametrize('answer,reason', [
    (dict(BUY, extra=1), 'FIELDS'), ({k: v for k, v in BUY.items() if k != 'holdDays'}, 'FIELDS'), (dict(BUY, reason=' '), 'REASON'),
    (dict(BUY, action='SELL'), 'ACTION'), (dict(BUY, steps=[]), 'STEPS'), (dict(BUY, steps=BUY['steps']*2), 'STEPS'),
    (step(price=100100), 'PRICE'), (step(2, price=69900), 'PRICE'), (step(price=98000.0), 'PRICE'), (step(price=None), 'PRICE'),
    (dict(BUY, sellAll=69900), 'PRICE'), (dict(BUY, sellAll=None), 'PRICE'), (step(price=98050), 'TICK'), (dict(BUY, sellAll=86001), 'TICK'),
    (step(1, price=98000), 'ORDER'), (dict(BUY, sellAll=90100), 'SELL'), (step(share=21), 'SHARES'), (step(share=0), 'SHARES'),
    (step(share=20.0), 'SHARES'), (step(line='MA60'), 'LINE'), (step(1, price=92900), 'LINE'), (step(reason=''), 'REASON'),
    (dict(BUY, holdDays=1), 'HOLD'), (dict(BUY, holdDays=11), 'HOLD'), (dict(BUY, holdDays=True), 'HOLD'),
    (dict(NOTHING, steps=BUY['steps']), 'FIELDS'), (dict(NOTHING, sellAll=86000), 'FIELDS'), (None, 'FIELDS')])
def test_an_answer_outside_the_limits_is_refused(answer, reason):
    assert session.problem(answer, SEEN) == reason


# ------------------------------------------------------------------ the evening and the paper days, on a made-up DB1

@pytest.fixture
def evening(state, monkeypatch):  # noqa: F811
    """R5-LINES registered at noon of 20 July, with the Policy Lab calculated on the 22nd."""
    root = state/'prism-swing-policy'
    monkeypatch.setattr(saved, 'now', lambda: '2026-07-20T03:00:00.000000+00:00')
    monkeypatch.setattr(session, 'stamp', lambda: EVENING+'T12:46:00+00:00')
    monkeypatch.setattr(session, 'LEAST', 28)        # the made-up store has 30 sessions
    with saved.transaction(root) as db:
        saved.register(db, policy(), None, False)
        saved.register(db, dict(json.loads(CANDIDATES['R5-LINES'].read_text()), tickers=[SAMSUNG]), None, False)
    lab.run(root, datetime.fromisoformat(EVENING+'T18:00:00+09:00'), state)
    return state


ANSWER = dict(id='S1', action='BUY', steps=[dict(price=98000, share=30, line='X', reason='선'), dict(price=97000, share=20, line='X', reason='선')],
              sellAll=95000, holdDays=2, reason='근거')


def answering(*symbols, asked=None, failure=None):
    def asking(folder, prompt):
        if asked is not None:
            asked.append(prompt)
        return dict(answer=dict(symbols=list(symbols)), failure=failure, usage=dict(input_tokens=1))
    return asking


@pytest.fixture
def lined(monkeypatch):
    """The flat made-up prices have no line near 98,000, so one is added."""
    real = session.packet
    monkeypatch.setattr(session, 'packet', lambda *a, **kw: (p := real(*a, **kw)) | dict(LINES=[*p['LINES'], dict(id='X', kind='zone', price=97500)]))


def test_one_answer_per_day_then_the_same_fills_as_the_other_policies(evening, lined, capsys):
    asked = []
    assert session.run(evening, AT, answering(ANSWER, asked=asked)) == 0
    assert session.run(evening, AT, answering(dict(ANSWER, holdDays=9), asked=asked)) == 0 and 'already asked' in capsys.readouterr().out
    assert len(asked) == 1 and SAMSUNG not in asked[0] and '삼성' not in asked[0] and '2026-' not in asked[0]
    body = r5_lines_answers.read(evening)[NEXT]
    assert body['paperOnly'] is True and body['symbols'][SAMSUNG]['answer'] == ANSWER and body['symbols'][SAMSUNG]['status'] == 'BUY'
    crash(evening, NEXT, 96950)     # through 98,000, and not the 0.1% below 97,000
    root = evening/'prism-swing-policy'
    assert lab.run(root, LATER, evening)[0]['status'] == 'OK'
    (_, day), = rows(root, 'R5-LINES', day=NEXT)
    assert day['phase'] == 'forward' and [(f['side'], f['price'], f['qty']) for f in day['fills']] == [('buy', 98000, int(3e6//(98000*1.003)))]
    assert (day['plan']['reason'], day['plan']['first'], day['plan']['last']) == (None, pytest.approx(2), pytest.approx(3))
    with saved.transaction(root) as db:
        assert {r['id'] for r in lab.report(db)} == {'R5F', 'R5-LINES'}
    held = session.book(evening, SAMSUNG, NEXT)
    assert (held['averagePrice'], held['stepsFilled'], held['stepsLeft'], held['sellAll'], held['dayOfHolding'], held['holdDays']) == (98000, 1, [97000], 95000, 1, 2)
    with pytest.raises(ValueError):
        session.book(evening, SAMSUNG, '2026-07-24')     # without the calculation of that evening the position is unknown


@pytest.mark.parametrize('symbols,failure,status,reason', [
    ([dict(ANSWER, holdDays=99)], None, 'REFUSED', 'HOLD'), ([], None, 'REFUSED', 'SYMBOLS'), ([ANSWER, ANSWER], None, 'REFUSED', 'SYMBOLS'),
    ([dict(ANSWER, id='S2')], None, 'REFUSED', 'SYMBOLS'), ([ANSWER], 'USAGE_LIMIT', 'REFUSED', 'USAGE_LIMIT'),
    ([dict(ANSWER, action='NO_ENTRY', steps=[], sellAll=None, holdDays=None)], None, 'NO_ENTRY', None)])
def test_without_a_usable_answer_the_next_day_never_buys(evening, lined, symbols, failure, status, reason):
    asked = []
    assert session.run(evening, AT, answering(*symbols, asked=asked, failure=failure)) == (6 if reason and reason != 'HOLD' else 0)
    assert session.run(evening, AT, answering(ANSWER, asked=asked)) == 0 and len(asked) == 1
    entry = r5_lines_answers.read(evening)[NEXT]['symbols'][SAMSUNG]
    assert (entry['status'], entry['reason']) == (status, reason)
    crash(evening, NEXT, 96000)
    lab.run(evening/'prism-swing-policy', LATER, evening)
    (_, day), = rows(evening/'prism-swing-policy', 'R5-LINES', day=NEXT)
    assert day['fills'] == [] and day['plan']['reason'] == ('NO_PLAN' if reason else 'AI_WAIT') and day['plan']['first'] is None


def test_a_crash_after_the_start_is_not_a_second_chance(evening, lined):
    def crashed(*_):
        raise KeyboardInterrupt
    with pytest.raises(KeyboardInterrupt):
        session.run(evening, AT, crashed)
    asked = []
    assert session.run(evening, AT, answering(ANSWER, asked=asked)) == 0 and asked == [] and r5_lines_answers.read(evening) == {}


def test_nothing_is_asked_outside_the_window_without_the_switch_or_without_the_book(evening, state, tmp_path, monkeypatch):  # noqa: F811
    asked = []
    for clock in ('08:20', '21:20', '22:50'):
        assert session.run(evening, datetime.fromisoformat(f'{EVENING}T{clock}:00+09:00'), answering(ANSWER, asked=asked)) == 6
    assert session.run(evening, datetime.fromisoformat('2026-07-19T21:45:00+09:00'), answering(ANSWER, asked=asked)) == 0      # a Sunday
    assert session.run(tmp_path/'empty', AT, answering(ANSWER, asked=asked)) == 0
    assert session.run(evening, datetime.fromisoformat(NEXT+'T21:45:00+09:00'), answering(ANSWER, asked=asked)) == 6             # not calculated
    monkeypatch.setattr(session, 'MOST_BYTES', 100)
    assert session.run(evening, AT, answering(ANSWER, asked=asked)) == 6
    assert asked == [] and not (evening/r5_lines_answers.FILE).exists()


def test_a_saved_answer_cannot_be_changed_and_a_late_one_does_not_count(evening, lined):
    session.run(evening, AT, answering(ANSWER))
    for change in ("UPDATE answers SET body='{}'", 'DELETE FROM answers', "UPDATE asked SET at='x'", 'DELETE FROM asked'):
        with pytest.raises(sqlite3.IntegrityError, match='written once'):
            r5_lines_answers.write(evening, change, ())
    with pytest.raises(ValueError):
        r5_lines_answers.put(evening, NEXT, dict(r5_lines_answers.read(evening)[NEXT]))
    opened = NEXT+'T00:00:00.000000+00:00'
    assert r5_lines_answers.plan(r5_lines_answers.read(evening), SAMSUNG, NEXT, opened)['prices'] == [98000, 97000]
    assert r5_lines_answers.plan(r5_lines_answers.read(evening), SAMSUNG, NEXT, EVENING+'T12:00:00.000000+00:00') is None
    # A file edited around the protection is not used at all.
    with sqlite3.connect(evening/r5_lines_answers.FILE) as db:
        db.execute('DROP TRIGGER answers_update')
        db.execute("UPDATE answers SET body=replace(body,'98000','99000')")
    with pytest.raises(ValueError):
        r5_lines_answers.plan(r5_lines_answers.read(evening), SAMSUNG, NEXT, opened)
    assert lab.run(evening/'prism-swing-policy', LATER, evening)[0]['status'] == 'FAILED'


def test_sealed_days_end_the_history(evening):
    seal(evening, SAMSUNG, DAYS[3], DAYS[5])
    with session.db1.connect(evening) as db:
        days, sealed, last, _ = session.tonight(db, SAMSUNG, AT)
        data, _ = session.history(db, SAMSUNG, '2026-07-22T12:45:00.000000+00:00', days, sealed)
    assert [x[0] for x in data] == DAYS[6:-1] and last == EVENING


def replay(plans, bars):
    """[(day, side, price, reason)] of the paper engine. `plans`: one per day, None for a missing answer."""
    script = """import {replayR5} from './tools/r5_paper.mjs';
import {LINES} from './tools/r5_lines_paper.mjs';
import {readFileSync} from 'node:fs';
const {plans,days}=JSON.parse(readFileSync(0,'utf8'));
const run=replayR5(days.map((bars,i)=>({date:'2026-12-2'+(i+1),priorCompleteClose:i?days[i-1].at(-1)[1]:100000,continuousLast:919,sessionStartMinute:540,
  ...(plans[i]?{allow:plans[i].action!=='NO_ENTRY',r5:plans[i]}:{missingDecision:true}),
  bars:[...bars,[919,bars.at(-1)[1]]].map(([minute,p])=>({minute,open:p,high:p,low:p,close:p,volume:1}))})),LINES);
console.log(JSON.stringify(run.events.map(e=>[+e.date.slice(-1),e.side,e.price,e.reason??null])));"""
    out = subprocess.run([shutil.which('node'), '--no-warnings', '--input-type=module', '-e', script], text=True, capture_output=True,
                         input=json.dumps(dict(plans=plans, days=bars)))
    assert out.returncode == 0, out.stderr[-300:]
    return json.loads(out.stdout)


def test_a_position_keeps_its_plan_and_later_evenings_only_stop_the_rest():
    buy, keep, wait = session.plan(BUY, 100000), dict(action='KEEP'), dict(action='NO_ENTRY')
    first, second = [[541, 97800]], [[541, 94800]]
    assert replay([buy, keep], [first, second]) == [[1, 'buy', 97800, None], [2, 'buy', 94800, None]]
    assert replay([buy, wait], [first, second]) == replay([buy, None], [first, second]) == [[1, 'buy', 97800, None]]
    other = dict(buy, prices=[96000], weights=[50], sell=95900)
    assert replay([buy, other], [first, second])[1:] == [[2, 'buy', 94800, None]]
    assert replay([buy, None], [first, [[541, 85900]]])[1:] == [[2, 'sell', 85900, 'STOP']]     # selling needs no new answer
    assert replay([keep], [first]) == [] and replay([buy], [[[540, 85000]]]) == []              # opens below the last price
    assert replay([dict(buy, hold=2), keep], [first, [[541, 98500], [915, 98000]]])[-1] == [2, 'sell', 98000, 'TIME']


@pytest.mark.parametrize('change', [dict(prices=[98050]), dict(prices=[98000]*3), dict(sell=95000), dict(sell=60000), dict(hold=11),
    dict(weights=[50, 50, 50]), dict(targets=[1]), dict(action='SELL'), dict(prices=[])])
def test_the_paper_engine_refuses_a_plan_outside_the_limits(change):
    with pytest.raises(AssertionError, match='INVALID_R5_LINES_PAPER'):
        replay([dict(session.plan(BUY, 100000), **change)], [[[541, 97800]]])


# ------------------------------------------------------------------ paper only

def test_r5_lines_cannot_be_approved_selected_or_traded(evening, capsys):
    assert 'r5-lines' not in live.LADDERS
    for args in (['approve', '--policy', 'r5-lines'], ['approve', '--policy', 'R5-LINES']):
        with pytest.raises(SystemExit) as stop:
            live.main(args)
        assert stop.value.code == 2 and 'invalid choice' in capsys.readouterr().err
    with pytest.raises(ValueError):
        swing_live_approval.standing(swing_live_policy.Config(policy='r5-lines'), AT)
    assert 'r5-lines' not in swing_live_approval.STANDING
    with saved.transaction(evening/'prism-swing-policy') as db:
        assert saved.lookup(db, 'R5-LINES')['grade'] == '모의 전용'
        with pytest.raises(contract.Failure) as refused:
            saved.choose(db, 'R5-LINES', None)
    assert refused.value.code == 4


def test_the_live_program_and_r5_lines_do_not_know_each_other():
    loaded = subprocess.run([sys.executable, '-B', '-c', 'import sys, tools.r5_lines_session; print(" ".join(sys.modules))'],
                            capture_output=True, text=True, check=True).stdout.split()
    assert not [m for m in loaded if m.startswith(('trading', 'swing_insight', 'tools.swing_live', 'tools.r5_session'))]
    for file in (*Path('tools').glob('swing_live*.py'), *Path('server/handlers').glob('live-*.mjs'), Path('tools/swing_preflight.py')):
        assert not re.search('r5.lines', file.read_text(), re.I), file
    assert not list(Path('tools').glob('*r5*lines*.timer')) + list(Path('tools').glob('*r5*lines*.service'))


def test_only_r5_lines_may_use_the_lines_and_only_as_it_is(tmp_path):
    item = json.loads(CANDIDATES['R5-LINES'].read_text())
    assert contract.validate(deepcopy(item)) == item and '모의 전용' in item['note'] and '실전에 연결할 수 없습니다' in item['note']
    for change in (dict(id='R8'), dict(rules=dict(item['rules'], ma200=True)), dict(rules=dict(item['rules'], distances='ai')),
                   dict(rules=dict(item['rules'], holdDays=5))):
        with pytest.raises(contract.Failure):
            contract.validate(dict(deepcopy(item), **change))


@pytest.mark.parametrize('out,code,failure', [
    (b'{"type":"error","message":"You have hit your usage limit."}\n{"type":"turn.failed"}', 1, 'USAGE_LIMIT'), (b'', 1, 'FAILED'), (b'x', 0, 'UNREADABLE'),
    (b'{"type":"item.completed","item":{"type":"agent_message","text":"{\\"symbols\\":[]}"}}\n{"type":"turn.completed","usage":{"input_tokens":5}}', 0, None),
    (b'{"type":"item.completed","item":{"type":"command_execution"}}\n{"type":"turn.completed"}', 0, 'UNREADABLE'), (None, 0, 'TIMEOUT')])
def test_one_start_whatever_happens(tmp_path, monkeypatch, out, code, failure):
    calls = []

    def fake(cmd, **kw):
        calls.append(cmd)
        if out is None:
            raise subprocess.TimeoutExpired(cmd, 1)
        return subprocess.CompletedProcess(cmd, code, out, b'')
    monkeypatch.setattr(session.subprocess, 'run', fake)
    result = session.ask(tmp_path/'day', 'x')
    assert (tmp_path/'day/events.jsonl').read_bytes() == (out or b'')
    assert result['failure'] == failure and len(calls) == 1 and (result['answer'] is None) == bool(failure)
    assert 'read-only' in calls[0] and 'web_search="disabled"' in calls[0] and '--ephemeral' in calls[0]
    assert (result['usage'] == dict(input_tokens=5)) == (failure is None)
