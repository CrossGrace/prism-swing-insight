"""R5-LINES, paper only: one AI session in the evening reads the chart lines and picks tomorrow's buying prices.

    python -B -m tools.r5_lines_session packet 005930     print the packet of one symbol, without asking an AI
    python -B -m tools.r5_lines_session run               the session of this evening

`run` does nothing until R5-LINES is registered in the Policy Lab. It starts at most one Codex session per trading day for all
symbols together. An answer is stored once, and one that breaks the rules is kept and not asked again. A failure or a used-up
limit ends the evening: R5-LINES then does not buy the next day. No order, approval or account is reachable from here, and the
live program does not know this policy.
"""
import argparse
from contextlib import closing
from datetime import datetime
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import tempfile

from mi_service.store import KST, decode, encode, instant, require
from tools import db1, r5_packet, r5_lines_answers
from tools.local_luna import sha, stamp, write
from tools.oci_preopen import tick
from tools.r5_lines import NEAR, average_range, packet
from tools.swing_policy import lab

POLICY_ID, STATE = 'R5-LINES', Path.home()/'.local/state'
# After the last bar collection (20:47) and the archive run of 21:20, before the one of 22:50. Never in the morning of R5.
WINDOW, TIMEOUT = ('21:40', '22:20'), 400
MODEL = ('gpt-6.3-astra', 'high')       # the deep session of R5
MOST_BYTES = 60_000                     # a larger prompt is refused before it costs anything
LEAST = 61                              # sessions without a gap that a symbol needs

PROMPT = """독립 모의 실험입니다. 주문은 나가지 않습니다. 오늘 장이 끝난 한국 주식 몇 종목의 차트를 읽고, 다음 거래일에 어느 선에서 나누어 살지 종목마다 딱 한 번 정하세요. 종목명과 날짜는 가렸으니 추측하지 마세요.
좋은 종목이 오르는 동안 눌릴 때 나누어 사고, 반등한 뒤 파는 짧은 매매입니다. 목표는 비용을 뺀 계좌 수익을 최대로 하되 계좌 낙폭 10%를 넘기지 않는 것입니다. 너무 멀어서 끝내 사지 못하는 손실과 너무 일찍 사서 물리는 손실을 똑같이 따지세요.

[체결 규칙 - 고정]
- 다음 거래일 09:00부터 정한 가격에 지정가 매수를 겁니다. 저가가 그 가격보다 0.1% 이상 내려가야 체결됩니다.
- 한 번이라도 사면 그날의 계획이 다 팔 때까지 유지됩니다. 남은 단계는 다음 날에도 같은 가격으로 걸립니다.
- sellAll에 닿으면 모두 팝니다. 장이 그 가격 이하에서 시작한 날은 사지 않습니다. 익절 주문은 없습니다. 산 날을 1일째로 세어 holdDays일째 마감 무렵에 모두 팝니다.
- 왕복 비용은 약 0.8%입니다. 하루 계좌 손실 5%면 그날 매수를 멈춥니다.

[자료]
- 가격은 원입니다. CLOSE는 오늘 종가, averageRange14는 최근 14일 하루 변동폭 평균(%)입니다. BARS는 최근 60일 봉입니다.
- LINES는 내일 아침 기준의 모든 선입니다. MA5~MA200 이동평균, TENKAN 전환선, KIJUN 기준선, CLOUD_TOP·CLOUD_BOTTOM 구름 위·아래, TREND_LOW·TREND_HIGH 최근 저점·고점 세 개를 이은 추세선, ZONE 지지·저항 구간입니다.
  away는 종가와의 거리(%), ranges는 같은 거리를 하루 변동폭의 배수로 적은 값입니다. age는 추세선과 구간이면 첫 점부터, 나머지는 가격이 지금 쪽에 머문 거래일 수입니다.
  touched는 위에서 내려와 그 선에 닿은 횟수, known은 그중 사흘째 종가까지 아는 횟수, held는 사흘째 종가가 선 아래로 내려가지 않은 횟수입니다. 추세선과 구간은 지금 모양이 된 뒤만 셉니다. miss는 추세선이 점에서 벗어난 최대 폭(%)입니다.
- MEET는 여러 선이 모인 곳입니다. LINES_MISSING의 선은 과거 자료가 모자라 계산하지 못했습니다. MISSING은 모른다는 뜻이며 0이 아닙니다.
- FORMULA는 AI 없이 변동폭으로만 정한 여섯 가격과, 과거에 그 깊이까지 실제로 내려온 비율입니다. 기준으로 삼되 따르지 않아도 됩니다.
- 과거 시험에서 선에 닿은 뒤의 반등은 같은 거리의 아무 가격보다 뚜렷이 낫지 않았습니다. 선이 있다는 이유만으로 사지 말고, 횟수가 적은 선은 믿지 마세요.
- POSITION은 지금 모의 보유입니다. NONE이면 없습니다.

[정할 값]
- action: 보유가 없으면 BUY 또는 NO_ENTRY, 보유 중이면 KEEP(남은 단계 유지) 또는 NO_ENTRY(내일은 더 사지 않음)입니다.
- BUY의 steps는 1~5개입니다. price는 오늘 종가 이하, 종가의 70% 이상, 호가 단위에 맞는 정수이고 뒤로 갈수록 낮습니다. share는 계좌 대비 비중(정수 %)이며 합은 100 이하입니다.
  line은 그 가격의 근거가 된 LINES 또는 MEET의 id이고, price는 그 선에서 하루 변동폭의 절반 안에 있어야 합니다. reason은 한 문장입니다.
- sellAll은 마지막 매수 가격보다 낮고 종가의 70% 이상인 가격, holdDays는 2~10입니다.
- BUY가 아니면 steps는 빈 목록, sellAll과 holdDays는 null입니다.
- reason에는 결정의 근거와 반례를 한국어 합쇼체로 짧게 적으세요. 검색, 파일, 셸은 사용하지 마세요.
"""


def record(**fields):
    return dict(type='object', properties=fields, additionalProperties=False, required=list(fields))


TEXT, WHOLE = dict(type='string'), dict(type='integer')
STEP = record(price=WHOLE, share=WHOLE, line=TEXT, reason=TEXT)
ENTRY = record(id=TEXT, action=dict(type='string', enum=['BUY', 'KEEP', 'NO_ENTRY']), steps=dict(type='array', items=STEP, maxItems=5),
               sellAll=dict(type=['integer', 'null']), holdDays=dict(type=['integer', 'null']), reason=TEXT)
SCHEMA = record(symbols=dict(type='array', items=ENTRY))


def whole(x, low, high):
    return type(x) is int and low <= x <= high


def problem(a, seen):
    """The reason an answer about one symbol cannot be used, or None. Nothing is repaired or filled in."""
    if type(a) is not dict or set(a) != set(ENTRY['properties']) or type(a['steps']) is not list:
        return 'FIELDS'
    if type(a['reason']) is not str or not a['reason'].strip():
        return 'REASON'
    held = seen['POSITION'] != 'NONE'
    if a['action'] not in (('KEEP', 'NO_ENTRY') if held else ('BUY', 'NO_ENTRY')):
        return 'ACTION'
    if a['action'] != 'BUY':
        return None if a['steps'] == [] and a['sellAll'] is None and a['holdDays'] is None else 'FIELDS'
    steps, close = a['steps'], seen['CLOSE']
    if not 1 <= len(steps) <= 5 or any(type(s) is not dict or set(s) != set(STEP['properties']) for s in steps):
        return 'STEPS'
    prices = [s['price'] for s in steps]
    if not all(whole(p, .7*close, close) for p in (*prices, a['sellAll'])):
        return 'PRICE'
    if any(p % tick(p) for p in (*prices, a['sellAll'])):
        return 'TICK'
    if any(low >= high for high, low in zip(prices, prices[1:])):
        return 'ORDER'
    if a['sellAll'] >= prices[-1]:
        return 'SELL'
    if not all(whole(s['share'], 1, 100) for s in steps) or sum(s['share'] for s in steps) > 100:
        return 'SHARES'
    known = {x['id']: x['price'] for x in (*seen['LINES'], *seen['MEET'])}
    near = NEAR*seen['averageRange14']*close/100
    if any(type(s['line']) is not str or s['line'] not in known or abs(s['price']-known[s['line']]) > near for s in steps):
        return 'LINE'
    if any(type(s['reason']) is not str or not s['reason'].strip() for s in steps):
        return 'REASON'
    return None if whole(a['holdDays'], 2, 10) else 'HOLD'


def plan(a, close):
    """The checked answer as the paper engine reads it (tools/r5_lines_paper.mjs)."""
    if a['action'] != 'BUY':
        return dict(action=a['action'])
    return dict(action='BUY', close=close, prices=[s['price'] for s in a['steps']], weights=[s['share'] for s in a['steps']],
                sell=a['sellAll'], hold=a['holdDays'], targets=[], sixthIsStop=True)


# The input. Only DB1 and the Policy Lab, no web page.

def history(db, ticker, seen, days, sealed):
    """[day, open, high, low, close, volume] up to the last closed session, back to the first unknown or sealed one."""
    tape = lab.minutes(db, ticker, seen)
    prices, more = lab.daily(db, ticker, seen, tape), {}
    for day, bars in tape.items():
        if traded := [b for b in bars if b[5] > 0]:
            more[day] = traded[0][1], sum(b[5] for b in traded)
    for bar in db1.bars(db, ticker, '1d', seen):
        value = json.loads(bar['ohlcv'])
        more[lab.local(bar['end'])[0]] = float(value['open']), float(value['volume'])
    rows = []
    for day in reversed([s['date'] for s in days]):
        if day in sealed or day not in prices or rows and not lab.comparable((prices[day][2], rows[-1][4])):
            break
        high, low, close = prices[day]
        rows.append([day, min(high, max(low, more[day][0])), high, low, close, more[day][1]])
    return rows[::-1], tape


def extras(db, ticker, rows, tape, day, at, state):
    """The parts that may be unknown. Each is None then, and the packet says MISSING."""
    days = [x[0] for x in rows]
    minutes = {d: [dict(zip(('minute', 'open', 'high', 'low', 'close', 'volume'), b)) for b in tape[d]] for d in days[-5:] if tape.get(d)}
    flow = {}
    for d, raw in db.execute("""SELECT business_date,figures FROM feed.observations WHERE symbol=? AND series='investor_daily'
                                AND business_date>=? AND observed_at<=? ORDER BY observed_at,id""",
                             (ticker, days[-20], instant(at.isoformat()))):
        x = json.loads(raw)
        flow[d] = dict(foreign=x.get('foreignQty'), institution=x.get('institutionQty'), person=x.get('individualQty'))
    volume = {x[0]: x[5] for x in rows}
    flow = {d: dict(x, volume=volume[d]) for d, x in flow.items() if d in volume and None not in x.values()}
    index = dict(db.execute("SELECT day,value FROM gathered.series WHERE series='KOSPI' ORDER BY day,revision")) if any(
        row[1] == 'gathered' for row in db.execute('PRAGMA database_list')) else {}
    # The KOSPI close of a day can arrive one session later. An older one is no longer the market of today.
    kospi = next((dict(rows=[[d, 0, 0, 0, index[d]] for d in window], behind=behind) for behind in (0, 1)
                  if len(window := days[-61-behind:len(days)-behind]) == 61 and all(d in index for d in window)), None)
    try:
        us = r5_packet.rates(day, at, state/'prism-display-fred')
    except (OSError, ValueError, KeyError, TypeError):
        us = None
    return dict(minutes=minutes if len(minutes) >= 3 else None, flow=flow if len(flow) == 20 else None, kospi=kospi, us=us)


def book(state, ticker, evening):
    """The paper position after this evening's calculation of the Policy Lab: a dict, or None without a position."""
    with closing(sqlite3.connect((state/'prism-swing-policy/policy.sqlite3').as_uri()+'?mode=ro', uri=True, timeout=10)) as db:
        rows = [decode(body) for body, in db.execute("""SELECT body FROM lab l WHERE id=? AND ticker=? AND revision=
            (SELECT max(revision) FROM lab WHERE id=l.id AND ticker=l.ticker AND day=l.day) ORDER BY day""", (POLICY_ID, ticker))]
    require(rows and rows[-1]['date'] == evening)       # otherwise it is not known what is held
    last = rows[-1]
    if last['phase'] == 'lookback' or not last['total']['stopped'] and not last['shares']:
        return None                                     # the days after the registration start with an empty account
    if last['total']['stopped']:
        return dict(stopped=True)
    qty = cost = 0
    for n, row in enumerate(rows):
        for fill in row['fills']:
            if fill['side'] == 'sell':
                qty = 0
                continue
            if not qty:
                entry, cost, steps = n, 0, 0
            qty, cost, steps = qty+fill['qty'], cost+fill['qty']*fill['price'], steps+1
    require(qty == last['shares'])
    own = r5_lines_answers.read(state)[rows[entry]['date']]['symbols'][ticker]['plan']
    value, average = qty*last['mark'], cost/qty
    return dict(averagePrice=round(average), profitPct=round(100*(last['mark']/average-1), 2),
                investedPct=round(100*value/(last['cash']+value), 1), stepsFilled=steps, stepsLeft=own['prices'][steps:],
                sellAll=own['sell'], dayOfHolding=len(rows)-entry, holdDays=own['hold'])


def registered(state):
    """The symbols of R5-LINES in the Policy Lab, or nothing. This registration is the switch."""
    file = state/'prism-swing-policy/policy.sqlite3'
    if not file.is_file():
        return []
    with closing(sqlite3.connect(file.as_uri()+'?mode=ro', uri=True, timeout=10)) as db:
        row = db.execute('SELECT body FROM policies WHERE id=?', (POLICY_ID,)).fetchone()
    return decode(row[0])['tickers'] if row else []


def tonight(db, ticker, at):
    """(the session that closed today, the next session), or None on an evening without one."""
    days, sealed, closed = lab.sessions(db, ticker, at)
    require(0 < closed < len(days))
    evening, following = days[closed-1]['date'], days[closed]
    return (days[:closed], sealed, evening, following['date']) if evening == at.date().isoformat() else None


def look(db, ticker, at, state, position=None, today=None):
    """The packet of one symbol, or the reason why there is none."""
    days, sealed, evening, day = today or tonight(db, ticker, at)
    rows, tape = history(db, ticker, instant(at.isoformat()), days, sealed)
    if len(rows) < LEAST:
        return 'NO_BARS'
    if average_range(rows, len(rows)) <= 0:
        return 'NO_RANGE'
    return packet(rows, position=position, **extras(db, ticker, rows, tape, day, at, state))


def ask(folder, prompt):
    """One isolated Codex session without files, shell or web. It is never started a second time."""
    model, effort = MODEL
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = dict(start=stamp(), model=model, effort=effort, input_sha256=sha(prompt), bytes=len(prompt.encode()))
    write(folder/'request.json', dict(info, prompt=prompt))
    env = {k: os.environ[k] for k in ('HOME', 'USER', 'LANG', 'PATH', 'TZ') if k in os.environ}
    with tempfile.TemporaryDirectory(prefix='session-') as tmp:
        write(Path(tmp)/'schema.json', SCHEMA)
        cmd = [str(Path.home()/'.local/bin/codex'), 'exec', '--ignore-user-config', '--skip-git-repo-check', '--sandbox',
               'read-only', '--ephemeral', '--json', '-m', model, '-c', f'model_reasoning_effort="{effort}"',
               '-c', 'web_search="disabled"', '--output-schema', str(Path(tmp)/'schema.json')]
        for feature in ('shell_tool', 'unified_exec', 'apps', 'plugins', 'multi_agent', 'memories'):
            cmd += ['--disable', feature]
        try:
            out = subprocess.run(cmd+['-'], env=env, cwd=tmp, input=prompt.encode(), capture_output=True, timeout=TIMEOUT)
            code, text, errors = out.returncode, out.stdout, out.stderr
        except subprocess.TimeoutExpired as exc:
            code, text, errors = 'TIMEOUT', exc.stdout or b'', b''
    (folder/'events.jsonl').write_bytes(text)       # also what could not be read
    result = dict(answer=None, failure=None, usage=None)
    try:
        require(not code)
        events = [json.loads(line) for line in text.splitlines()]
        items = [e['item'] for e in events if e['type'] == 'item.completed']
        require(events[-1]['type'] == 'turn.completed' and all(i['type'] in ('agent_message', 'reasoning') for i in items))
        result['usage'] = events[-1].get('usage')
        result['answer'] = json.loads([i['text'] for i in items if i['type'] == 'agent_message'][-1])
    except (ValueError, KeyError, IndexError, TypeError):
        limit = code and b'"agent_message"' not in text and re.search(rb'usage.?limit', text+errors, re.I)
        result['failure'] = 'USAGE_LIMIT' if limit else 'TIMEOUT' if code == 'TIMEOUT' else 'UNREADABLE' if not code else 'FAILED'
    return dict(info, end=stamp(), **result)


def run(state, at, asking=ask):
    """0 when the evening is done or nothing is to do, 6 when no usable answer came."""
    tickers = registered(state)
    if not tickers:
        print('R5-LINES is not registered: nothing is asked')
        return 0
    if not WINDOW[0] <= at.strftime('%H:%M') <= WINDOW[1]:
        print('only from', *WINDOW)
        return 6
    packets, entries = {}, {}
    with db1.connect(state) as db:
        watched = {code for code, in db.execute("SELECT symbol FROM temp.symbols WHERE role='watch'")}
        today = None
        for ticker in tickers:
            today = tonight(db, ticker, at)
            if not today:
                print('no session today')
                return 0
            try:
                position = book(state, ticker, today[2])
                seen = 'NOT_WATCHED' if ticker not in watched else 'STOPPED' if position and position.get('stopped') \
                    else look(db, ticker, at, state, position, today)
            except (sqlite3.Error, ValueError, KeyError, TypeError, IndexError) as exc:
                seen = 'UNKNOWN:'+type(exc).__name__     # the other symbols are still asked
            if type(seen) is str:
                entries[ticker] = dict(plan=None, status='NOT_ASKED', reason=seen, answer=None)
            else:
                packets[ticker] = seen
    evening, day = today[2:]
    names = {ticker: f'S{n}' for n, ticker in enumerate(packets, 1)}
    prompt = PROMPT+encode({names[t]: p for t, p in packets.items()})
    if not packets or len(prompt.encode()) > MOST_BYTES:
        print(day, 'nothing asked', len(prompt.encode()), *(f"{t} {e['reason']}" for t, e in entries.items()))
        return 6
    if not r5_lines_answers.claim(state, day, prompt):
        print(day, 'already asked')
        return 0
    result = asking(state/'prism-r5-lines'/day, prompt)
    answer = result.pop('answer')
    if not result['failure']:
        found = answer.get('symbols') if type(answer) is dict else None
        if type(found) is not list or sorted(str(type(a) is dict and a.get('id')) for a in found) != sorted(names.values()):
            result['failure'] = 'SYMBOLS'
    for ticker, name in names.items():
        a = None if result['failure'] else next(a for a in found if a['id'] == name)
        wrong = result['failure'] or problem(a, packets[ticker])
        entries[ticker] = dict(plan=None if wrong else plan(a, packets[ticker]['CLOSE']), status='REFUSED' if wrong else a['action'],
                               reason=wrong, answer=a)
    r5_lines_answers.put(state, day, dict(policy=POLICY_ID, paperOnly=True, day=day, evening=evening, completed=instant(stamp()),
                                    session=result, raw=answer if result['failure'] else None, symbols=entries))
    print(day, result['failure'] or 'answered', *(f"{t} {e['status']} {e['reason'] or ''}".strip() for t, e in entries.items()))
    return 6 if result['failure'] else 0


def main(argv=None):
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('run')
    commands.add_parser('packet').add_argument('ticker')
    args, at = parser.parse_args(argv), datetime.now(KST)
    if args.command == 'run':
        return run(STATE, at)
    with db1.connect(STATE) as db:
        days, sealed, closed = lab.sessions(db, args.ticker, at)
        seen = look(db, args.ticker, at, STATE, today=(days[:closed], sealed, days[closed-1]['date'], days[closed]['date']))
    print(json.dumps(seen, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())
