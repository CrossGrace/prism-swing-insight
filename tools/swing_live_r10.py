"""R10: small first buys that grow, on lines of the chart, no stop, and a sale in three parts.

1. lines() reads nine prices once when the session begins: three averages, three lines of the distribution of the closes
   and three of the Ichimoku chart. The session record keeps them. A line whose window holds a sealed or an unknown day
   does not exist. For the lines alone the user opened the sealed days of OPENED: see opened().
2. The first buy is at the highest price below the last close where all three kinds of lines meet, else where two meet,
   else at the first price of the morning plan. A place more than REACH percent down does not count. The third day in vain buys near the close, as in A1.
3. The money goes by PARTS, or by the parts of this stock in OWN, in percent of the amount of the day of the first buy.
   The plan of that day keeps them, so shares end by the parts they were bought with. What a place could not spend,
   because shares are whole, goes to the next one. Every place is a line 4 to 10% below the last buy, else 7% below it.
4. After the seventh place cash that is still there goes evenly to the DEPOSIT places below, found in the same way.
5. SALES says at how much above the average price with its costs which part of the shares is sold. The next buy begins
   with the first part again. No stop and no last day exist.

Everything else is A1: tools/swing_live_a1.py, whose KEEP names both. way() chooses between them, and only there.
"""
from datetime import datetime
import json
import math
import sqlite3
import sys
import time

from mi_service.store import instant
from tools import swing_live_a1 as a1, swing_live_r5 as r5, swing_live_r6 as r6
from tools.swing_live_a1 import HIGHEST, LOWEST, R10
from tools.swing_live_r5 import limit

PARTS = (10, 11, 12, 14, 16, 18, 19)    # percent of the amount, stages 1 to 7
# A stock with other parts: its name for the user and the parts. The policy stays r10. server/handlers/r5-plan.mjs reads both lines.
OWN = {'010060': ('R10O1', (30, 9, 10, 11, 12, 14, 14))}
DEPOSIT = 3                             # stages 8 to 10
SALES = ((10, 3), (20, 2), (30, 1))     # percent above the average with costs: one third, half of the rest, the rest
APART = 3                               # percent between the official last close and the price at 15:19 before it
REACH = 10                              # percent below the last close. A deeper place is no price for today
CLOSER = .5                             # lines this many average daily ranges apart are one place
NEAR, FAR, STEP = 96, 90, 7             # the next place in percent of the last buy, and the fall to it without a line
# The user opened these sealed days on 2026-12-30 for the lines and for nothing else. They stay sealed for every result.
OPENED = dict.fromkeys(('010060', '005850'), ('2026-07-13', '2026-09-10'))
TRIES, PAUSE = 3, 2                     # a busy store is read again after these seconds
# name: (kind, first and last session of its window, counted back from today)
LINES = dict(ma20=('average', 20, 1), ma60=('average', 60, 1), ma120=('average', 120, 1),
             channel120=('spread', 120, 1), channel60=('spread', 60, 1), fan=('spread', 81, 21),
             cloudTop=('ichimoku', 77, 26), cloudBottom=('ichimoku', 77, 26), base=('ichimoku', 26, 1))
KOREAN = dict(ma20='20일 평균', ma60='60일 평균', ma120='120일 평균', channel120='분포 통로 120일', channel60='분포 통로 60일',
              fan='부채꼴 아래쪽', cloudTop='구름 위쪽', cloudBottom='구름 아래쪽', base='기준선',
              THREE='셋: 평균·분포·일목 세 갈래가 겹치는 자리', TWO='겹: 두 갈래가 겹치는 자리', AI='AI의 첫 가격',
              SEALED='봉인한 날이 창 안에 있음', MISSING='모르는 날이 창 안에 있음', JUMP='분할로 보이는 큰 변화가 있음',
              CLOSE='전 거래일 종가가 맞지 않음')


def way(position, policy=None):
    """The module with the rules of these shares, or without shares that of the approved policy. a1 also stands for R5 to R7."""
    mine = position.get('r5', {}).get('policy') if position else policy
    return sys.modules[__name__] if mine == R10 else a1


def name(ticker):
    return OWN[ticker][0] if ticker in OWN else 'R10'


def parts_of(ticker):
    """What a first buy of today begins with."""
    return OWN[ticker][1] if ticker in OWN else PARTS


def parts(plan):
    """The parts of a plan. One from before they were written down has PARTS."""
    return plan.get('parts') or PARTS


# The lines

def middle(bars):
    return (max(b[0] for b in bars)+min(b[1] for b in bars))/2


def channel(closes):
    """The straight line through the logarithms, one session further, less the tenth percentile of the distances to it."""
    y, n = [math.log(c) for c in closes], len(closes)
    x0, y0 = (n-1)/2, sum(y)/n
    slope = sum((x-x0)*(v-y0) for x, v in enumerate(y))/sum((x-x0)**2 for x in range(n))
    rest = sorted(v-y0-slope*(x-x0) for x, v in enumerate(y))
    at = .1*(n-1)
    low = int(at)
    return math.exp(y0+slope*(n-x0)+rest[low]+(at-low)*(rest[low+1]-rest[low]))


def fan(closes):
    moves = [math.log(b/a) for a, b in zip(closes, closes[1:])]
    mean = sum(moves)/len(moves)
    return closes[-1]*math.exp(-1.2816*math.sqrt(sum((m-mean)**2 for m in moves)/len(moves))*math.sqrt(20))


def value(name, bars):
    """`bars` are the (high, low, close) of the window of this line."""
    kind, closes = LINES[name][0], [b[2] for b in bars]
    if kind == 'average':
        return sum(closes)/len(closes)
    if kind == 'spread':
        return fan(closes) if name == 'fan' else channel(closes)
    if name == 'base':
        return middle(bars)
    return (max if name == 'cloudTop' else min)((middle(bars[-9:])+middle(bars[-26:]))/2, middle(bars))


def without(lines, reason):
    return dict(lines, width=None, values=dict.fromkeys(LINES), why={**dict.fromkeys(LINES, reason), **{
        name: why for name, why in lines['why'].items() if why == 'SEALED'}})


def opened(db, ticker, seen, sealed):
    """{day: (high, low, close)} of the sealed days in OPENED, newest version. Only lines() may ask, and only values of lines leave it.

    `bars` of DB1 never returns these days. A day that is missing, excluded or impossible is left out and stays sealed.
    """
    first, last = OPENED.get(ticker, ('', ''))
    days = {d for d in sealed if first <= d <= last}
    if not days:
        return {}
    from tools.swing_policy import lab
    table, seq = ('db1_received', 'seq') if db.execute(
        "SELECT 1 FROM watch.sqlite_schema WHERE name='db1_received'").fetchone() else ('db1_bars', 'rowid')
    result = {}
    for end, raw in db.execute(f"""SELECT end,ohlcv FROM (SELECT end,ohlcv,confirmed,row_number() OVER (
            PARTITION BY end ORDER BY available DESC,written DESC,{seq} DESC) AS n FROM watch.{table}
            WHERE symbol=? AND interval='1d' AND origin='receipt' AND available<=? AND written<=?
            AND date(start,'+9 hours') BETWEEN ? AND ?) WHERE n=1 AND confirmed=1""", (ticker, seen, seen, first, last)):
        try:
            bar = json.loads(raw)
            high, low, close = (float(bar[k]) for k in ('high', 'low', 'close'))
        except (ValueError, KeyError, TypeError):
            continue        # the message of such an error could hold the price
        if (day := lab.local(end)[0]) in days and 0 < low <= close <= high < math.inf:
            result[day] = high, low, close
    return result


def found(days, sealed, prices, opened=None):
    """The lines for the session after `days`, all of them closed. `why` says what each missing line lacks.

    `opened` are sealed days that a line may use. The last close and the width never come from them.
    """
    from tools.swing_policy import lab
    opened = opened or {}
    known = [opened.get(d) if d in sealed else prices.get(d) for d in days]
    values, why = {}, {}
    for name, (_, first, last) in LINES.items():
        window, names = known[-first:len(known)+1-last], days[-first:len(days)+1-last]
        # A split after the window leaves its line in old money, so the closes up to the last one are compared.
        closes = [b[2] for b in known[-first:] if b]
        values[name] = None
        if any(d in sealed and d not in opened for d in names):
            why[name] = 'SEALED'
        elif len(known) < first or None in window:
            why[name] = 'MISSING'
        elif any(abs(b/a-1) > r6.JUMP for a, b in zip(closes, closes[1:])):
            why[name] = 'JUMP'
        else:
            values[name] = value(name, window)
    out = dict(close=known[-1][2] if known and known[-1] and days[-1] not in sealed else None, values=values, why=why,
               width=lab.width([dict(date=d) for d in days], sealed, prices, len(days)))
    return out if out['close'] else without(out, 'MISSING')


def read(ticker, day, at):
    from tools import db1
    from tools.swing_policy import lab
    seen = instant(at.isoformat())
    with db1.connect() as db:
        calendar, sealed, _ = lab.sessions(db, ticker, at)
        days, extra = [s['date'] for s in calendar if s['date'] < day], opened(db, ticker, seen, sealed)
        out = found(days, sealed, lab.daily(db, ticker, seen, {}), extra)
        if 'MISSING' in out['why'].values():
            out = found(days, sealed, lab.daily(db, ticker, seen, lab.minutes(db, ticker, seen)), extra)
    return out


def lines(ticker, day, at, prior):
    """From the bars before `day` that were stored by now. Reads only. The minutes only for a day without a daily bar.

    `prior` is the price at 15:19. The closing auction moves it a little. More than APART percent is not the same day.
    A busy store is asked TRIES times. After that the error goes on, and the caller does without lines.
    """
    for left in reversed(range(TRIES)):
        try:
            out = read(ticker, day, at)
            break
        except sqlite3.OperationalError:
            if not left:
                raise
            time.sleep(PAUSE)
    return without(out, 'CLOSE') if out['close'] and prior and abs(out['close']/prior-1)*100 > APART else out


def told(ticker, day, at):
    """For the approval: which lines the first buy of `day` would have now, and which are missing for what reason."""
    try:
        have = lines(ticker, day, at, None)
    except Exception:
        have = None
    if not have:
        return ['지금은 차트의 선을 읽지 못했습니다. 그날 아침에도 읽지 못하면 첫 매수는 AI가 정한 첫 가격에 하고, 그 뒤의 자리는 '+f'{STEP}% 아래입니다.']
    if not have['close']:
        return ['마지막 거래일의 가격이 아직 저장되지 않아 지금은 선을 계산하지 못했습니다. 첫 매수를 하는 날 아침에 다시 계산합니다.']
    used, reasons = [KOREAN[n] for n, v in have['values'].items() if v], {}
    for n, why in have['why'].items():
        reasons.setdefault(why, []).append(KOREAN[n])
    return (['지금 자료로 쓰는 선: '+(', '.join(used) or '없음')+'.']
            +['아직 없는 선: '+' / '.join(f"{', '.join(names)} ({KOREAN[why]})" for why, names in reasons.items())+'.']*bool(reasons)
            +['지금은 최근 하루 폭을 모릅니다. 그날 아침에도 모르면 첫 매수는 AI가 정한 첫 가격에 합니다.']*(not have['width'])
            +['선은 그날 장 시작 전에 다시 계산합니다.'])


# The buys

def meetings(prior, lines):
    """The highest price below the last close where three kinds of lines meet, then where two do, at any depth."""
    if not lines or not lines['width']:
        return []
    near = CLOSER*lines['width']*prior/100
    have = [(v, LINES[name][0]) for name, v in lines['values'].items() if v]
    out = [(max((x for x, _ in have if x < prior and len({kind for v, kind in have if x-near <= v <= x}) >= kinds), default=0), by)
           for kinds, by in ((3, 'THREE'), (2, 'TWO'))]
    return [(limit(x), by) for x, by in out if x]


def reached(price, prior):
    return 100*price >= (100-REACH)*prior


def first(level, prior, lines):
    """The price of the first buy and why. `level` is the first dip of the morning plan in percent."""
    return next((m for m in meetings(prior, lines) if reached(m[0], prior)), (limit(prior*(1-level/100)), 'AI'))


def decision(cfg, at, session):
    row = a1.decision(cfg, at, session)
    return row and dict(row, plan=dict(row['plan'], policy=R10, parts=list(parts_of(cfg.ticker))))


def shown(row, session):
    """The first price of today for the pages. Before the session has begun it is not known."""
    if not row or not session:
        return {}
    lines = session.get('lines')
    price, by = first(row['plan']['levels'][0], session['priorClose'], lines)
    return dict(price=price, by=by if by != 'AI' or lines and any(lines['values'].values()) else 'NONE')


def last_buy(position):
    """The average price of the last place that was bought."""
    stage, qty, paid = max(position.get('steps') or [(0, 0, 0)])
    return paid/qty if stage else None


def places(held, prior, cash, fee, slip, lines, ordered=()):
    """The places that are open today: what each may cost and how many shares that pays, possibly none.

    `ordered` are the buys of today's plan, for the pages. Their prices stay, and the places below count from them.
    """
    start, done, cost, out, taken = last_buy(held), held['stage'], 1+fee+slip, [], 0
    if not start:
        return out
    have, shares = [v for v in ((lines or {}).get('values') or {}).values() if v], parts(held['r5'])
    amount, spent = held['r5']['amount'], sum(paid for *_, paid in held['steps'])*(1+fee)
    deep, base = done >= len(shares), start
    last, today = len(shares)+DEPOSIT*deep, {b['stage']: b for b in ordered}
    for stage in range(done+1, last+1):
        line = max((v for v in have if FAR*base <= 100*v <= NEAR*base), default=base*(100-STEP)/100)
        mine = today.get(stage)
        price = mine['limit'] if mine else min(limit(line), limit(prior*HIGHEST))
        if price < prior*LOWEST and not mine:
            break
        money = cash/(last-done) if deep else sum(shares[:stage])*amount/100-spent-taken
        money = mine['qty']*price*cost if mine else max(0, min(money, cash-taken))
        qty = mine['qty'] if mine else int(money//(price*cost))
        taken += qty*price*cost
        out.append(dict(stage=stage, limit=price, qty=qty, money=money, down=round(100*(1-price/start), 1)))
        base = price
    return out


def ladder(row, held, prior, amount, cash, age, fee, slip, lines=None):
    """As in A1. The plan of the day of the first buy says how much money R10 divides, and how its price was found."""
    if held:
        buys = places(held, prior, cash, fee, slip, lines) if age and not ending(held) else []
        return dict(signal=1, anchor=held['anchor'], r5=held['r5'],
                    buys=[{k: b[k] for k in ('stage', 'limit', 'qty')} for b in buys if b['qty']])
    price, by = first(row['plan']['levels'][0], prior, lines)
    return dict(signal=1, anchor=prior, r5=dict(row['plan'], amount=amount, by=by),
                buys=a1.first_buy(price, prior, amount, cash, 1+fee+slip, parts(row['plan'])[0]))


def late(row, day, cash, ask):
    return dict(a1.late(row, day, cash, ask, parts(row['plan'])[0]), r5=dict(row['plan'], amount=day['capitalCap'], by='LATE'))


# The sales

def ending(position):
    """Whether a sale that began leaves no more buys. Only a single sale of everything does."""
    return bool(position['sold']) and len(SALES) == 1


def exits(plan, *, cost, avg, qty, sold, **_):
    return a1.sale(SALES, cost, avg, qty, sold)


def view(state, day):
    p, s = state.position, state.session
    ordered = state.plan['buys'] if state.plan and s['date'] == day else ()
    ahead = [] if a1.rebased(state) or ending(p) else places(p, s['priorClose'], a1.money(state), s['fee'], s['slip'], s.get('lines'), ordered)
    return dict(policy=R10, p1=last_buy(p), gain=SALES[min(p['sold'], len(SALES)-1)][0], sales=[list(x) for x in SALES],
                **a1.told(state, day), places=[dict(stage=n, price=paid/qty) for n, qty, paid in p.get('steps', ()) if n]
                +[dict(stage=b['stage'], price=b['limit'], money=b['money'], down=b['down']) for b in ahead])


def main(argv=None):
    """The lines and the first price of the next session. Reads only: no order, no approval, no file."""
    import argparse
    from tools import db1
    from tools.swing_health import KST
    from tools.swing_live_executor import NAMES, symbol
    from tools.swing_preflight import anchor
    from tools.swing_policy import lab
    parser = argparse.ArgumentParser(prog='swing_live_r10', description='다음 거래일의 R10 선 아홉 개와 첫 가격을 봅니다. 읽기만 합니다.')
    parser.add_argument('stock', type=symbol, metavar='종목')
    ticker, at = parser.parse_args(argv).stock, datetime.now(KST)
    with db1.connect() as db:
        calendar, _, closed = lab.sessions(db, ticker, at)
        day = calendar[closed]['date']
    try:
        plan, trouble = r5.saved(ticker, day), '아침 AI 계획이 아직 없습니다.'
    except Exception:
        plan, trouble = None, '아침 AI 계획을 읽을 수 없습니다.'
    try:
        prior = plan['priorClose'] if plan else anchor(calendar[closed-1]['date'], at, ticker)
    except Exception:
        prior = None
    have = lines(ticker, day, at, prior)
    seen, prior = prior, prior or have['close']
    if not prior:
        raise SystemExit('전 거래일의 가격을 모릅니다.')
    print(f'{NAMES[ticker]}({ticker}) · {name(ticker)} · {day} · 전 거래일 15:19 '+(f'{seen:,.0f}원' if seen else '모름(공식 종가로 계산)')+' · 공식 종가 '+(f"{have['close']:,.0f}원" if have['close'] else '모름'))
    for line in LINES:
        v = have['values'][line]
        print(f'  {KOREAN[line]}: '+(f'{v:,.1f}원' if v else '없음 ('+KOREAN[have['why'][line]]+')'))
    print('  하루 폭 A: '+(f"{have['width']*prior/100:,.1f}원 ({have['width']:.2f}%)" if have['width'] else '모름'))
    for price, by in meetings(prior, have):
        if not reached(price, prior):
            print(f'너무 먼 자리: {price:,}원 ({KOREAN[by]}). 전 거래일보다 {100*(1-price/prior):.1f}% 아래라 쓰지 않습니다. {REACH}%까지만 씁니다.')
    price, by = first(plan['levels'][0] if plan else 0, prior, have)
    print('첫 가격: '+('AI의 첫 가격을 씁니다. '+trouble if by == 'AI' and not plan else f'{price:,}원 ({KOREAN[by]})'))
    if plan and plan['status'] != 'ALLOW':
        print('AI가 오늘은 사지 말라고 해 첫 매수를 하지 않습니다.')


if __name__ == '__main__':
    main()
