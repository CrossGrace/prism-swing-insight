"""R7 candidate, paper only: the chart lines of one symbol after the close, as numbers for the evening AI session.

The formulas are those of dashboard/swing/gui/indicators.mjs, and tests/test_r7_lines.py compares the two. value(i) of a
line uses the sessions before session i only, so index len(rows) is tomorrow. A line without enough history is named in
`missing` and never estimated. No network, file, broker or model is reachable from here.
"""
import json
from pathlib import Path
import statistics as st

from tools import r5_packet
from tools.r5_packet import MISSING, pct, r

K, WINDOW, PAST = 3, 100, 250       # sessions that confirm a turning point, window of the turning points, of the touches
AVERAGES = (5, 20, 60, 120, 200)
NEAR = .5                           # lines within this many average daily ranges meet
MULTIPLES = json.loads(Path(__file__).with_name('swing_policy').joinpath('candidates/R5F.json').read_text())['rules']['multiples']


def average_range(rows, i):
    """Average daily range in percent of the 14 sessions before session i."""
    return st.mean(100*(x[2]-x[3])/x[4] for x in rows[i-14:i])


def rsi(c, n=14):
    up = down = 0
    for i, (a, b) in enumerate(zip(c, c[1:]), 1):
        gain, loss = max(0, b-a), max(0, a-b)
        up, down = (up+gain/n, down+loss/n) if i <= n else ((up*(n-1)+gain)/n, (down*(n-1)+loss)/n)
    return 100*up/(up+down) if up+down else 50


def macd(c):
    def ema(xs, n):
        out = [xs[0]]
        for x in xs[1:]:
            out.append(out[-1]+2/(n+1)*(x-out[-1]))
        return out
    line = [a-b for a, b in zip(ema(c, 12), ema(c, 26))]
    return line, ema(line, 9)


def turns(rows):
    """[(session, 'high' or 'low', price)] of the last WINDOW sessions, confirmed K sessions later."""
    found, n = [], len(rows)
    for i in range(max(K, n-WINDOW), n-K):
        for kind, key, sign in (('high', 2, 1), ('low', 3, -1)):
            x = [sign*y[key] for y in rows[i-K:i+K+1]]
            if all(x[K] > x[K-j] and x[K] >= x[K+j] for j in range(1, K+1)):
                found.append((i, kind, rows[i][key]))
    return found


def trend(points):
    """Least-squares line through the last three turning points of one kind."""
    used = points[-3:]
    if len(used) < 3:
        return None
    x, y = st.mean(p[0] for p in used), st.mean(p[2] for p in used)
    slope = sum((p[0]-x)*(p[2]-y) for p in used)/sum((p[0]-x)**2 for p in used)
    return used, slope, lambda i: y+slope*(i-x)


def zones(points, width=.025):
    """Turning points within `width` of each other form one price zone. Two at least."""
    groups = [[p] for p in sorted(points, key=lambda p: p[2])]
    while len(groups) > 1:
        gaps = [b[-1][2]/a[0][2]-1 for a, b in zip(groups, groups[1:])]
        if min(gaps) > width:
            break
        j = gaps.index(min(gaps))
        groups[j:j+2] = [groups[j]+groups[j+1]]
    return [g for g in groups if len(g) > 1]


def tested(rows, value, since=0):
    """[times the price came down to the line, of these with three known sessions, of these held].

    Held means that the close of the third session was not below the line. Only sessions after the line had its present form.
    """
    n, touched, known, held = len(rows), 0, 0, 0
    for i in range(max(1, since, n-PAST), n):
        v = value(i)
        if v is None or rows[i-1][4] <= v or rows[i][3] > v:
            continue
        touched += 1
        if i+2 < n:
            known += 1
            held += rows[i+2][4] >= v
    return [touched, known, held]


def lines(rows):
    """(every line known after the last session, the lines that could not be calculated)"""
    n, close, found, missing = len(rows), [x[4] for x in rows], [], []
    a, last = average_range(rows, n), close[-1]

    def mid(i, m):
        w = rows[i-m+1:i+1]
        return (max(x[2] for x in w)+min(x[3] for x in w))/2 if i >= m-1 else None

    def cloud(i):
        i -= 26
        return ((mid(i, 9)+mid(i, 26))/2, mid(i, 52)) if i >= 51 else None

    def add(key, kind, price, age, history, **more):
        away = pct(price, last)
        found.append(dict(id=key, kind=kind, price=round(price), away=r(away), ranges=r(away/a), age=age,
                          touched=history[0], known=history[1], held=history[2], **more))

    def moving(key, kind, value):
        """A line with a new value every session. Its age is how long the price has stayed on the present side."""
        now, age = value(n), 0
        if now is None:
            missing.append(key)
            return
        while (v := value(n-age)) is not None and (close[n-age-1] > v) == (last > now) and age < n-1:
            age += 1
        add(key, kind, now, age, tested(rows, value))

    for m in AVERAGES:
        moving(f'MA{m}', 'average', lambda i, m=m: sum(close[i-m:i])/m if i >= m else None)
    moving('TENKAN', 'ichimoku', lambda i: mid(i-1, 9))
    moving('KIJUN', 'ichimoku', lambda i: mid(i-1, 26))
    moving('CLOUD_TOP', 'ichimoku', lambda i: c and max(c) if (c := cloud(i)) else None)
    moving('CLOUD_BOTTOM', 'ichimoku', lambda i: c and min(c) if (c := cloud(i)) else None)
    points = turns(rows)
    for kind in ('low', 'high'):
        line, key = trend([p for p in points if p[1] == kind]), 'TREND_'+kind.upper()
        if not line or line[2](n) <= 0:
            missing.append(key)
            continue
        used, slope, at = line
        add(key, 'trend', at(n), n-used[0][0], tested(rows, at, used[-1][0]+K+1), slopePerDay=r(100*slope/last, 3),
            miss=r(max(abs(100*(p[2]/at(p[0])-1)) for p in used)))
    for j, zone in enumerate(reversed(zones(points)), 1):
        low, high = zone[0][2], zone[-1][2]
        edge = high if high <= last else low        # the side the price would meet first
        since = max(p[0] for p in zone)+K+1
        add(f'ZONE{j}', 'zone', edge, n-min(p[0] for p in zone), tested(rows, lambda i, edge=edge: edge, since),
            low=round(low), high=round(high), turns=len(zone))
    found.sort(key=lambda x: -x['price'])
    return found, missing


def meetings(found, close, a):
    """Places where three or more lines of at least two kinds lie within half an average daily range."""
    out, taken = [], set()
    for x in found:
        near = [y for y in found if y['id'] not in taken and 0 <= x['price']-y['price'] <= NEAR*a*close/100]
        if x['id'] not in taken and len(near) >= 3 and len({y['kind'] for y in near}) >= 2:
            taken |= {y['id'] for y in near}
            away = pct(x['price'], close)
            out.append(dict(id=f'MEET{len(out)+1}', price=x['price'], away=r(away), ranges=r(away/a), lines=[y['id'] for y in near]))
    return out


def formula(rows):
    """The ladder without AI: [price, % from the close, % of days reached the next day, % reached within ten days, days]."""
    n, a, out = len(rows), average_range(rows, len(rows)), []
    past = [(i, average_range(rows, i)) for i in range(max(14, n-PAST), n)]
    for m in MULTIPLES:
        def share(days, m=m):
            got = [min(x[3] for x in rows[i:i+days]) <= rows[i-1][4]*(1-m*w/100) for i, w in past if i+days <= n]
            return r(100*st.mean(got), 1) if got else MISSING
        out.append([round(rows[-1][4]*(1-m*a/100)), r(-m*a), share(1), share(10), len(past)])
    return out


def packet(rows, *, minutes=None, us=None, flow=None, kospi=None, position=None):
    """Everything the evening session sees about one symbol. Without its name or a date.

    `rows` is [day, open, high, low, close, volume] without a gap, oldest first. The caller stops when it has fewer than 61.
    """
    n, close, a = len(rows), rows[-1][4], average_range(rows, len(rows))
    c, volume = [x[4] for x in rows], st.mean(x[5] for x in rows[-20:])
    found, missing = lines(rows)
    line, signal = macd(c)
    if n > 280:
        base = r5_packet.build(dict(daily=rows, minutes=minutes or {}, flow=None, kospi=None, kosdaq=None, fred=us))
        base.pop('PRICE')       # the same sessions follow in won, the averages and the RSI of the chart below
        base['TREND'] = {k: base['TREND'][k] for k in ('vsHigh250', 'vsLow250', 'volatility20', 'streak')}
    else:
        base = dict.fromkeys(('TREND', 'DAY_LOW', 'DIP_HISTORY', 'SIMILAR', 'US'), MISSING)
        base.update(US=r5_packet.overseas(us) if us else MISSING)
    if not minutes:
        base['INTRADAY'] = MISSING
    base['FLOW'] = MISSING if not flow else dict(
        r5_packet.flows(rows, {day: dict(x, foreignPct=0) for day, x in flow.items()}), foreignOwnershipChange20=MISSING)
    base['MARKET'] = MISSING if not kospi else dict(KOSPI=r5_packet.market(kospi['rows']), sessionsBehind=kospi['behind'], KOSDAQ=MISSING)
    return dict(
        CLOSE=round(close), averageRange14=r(a), sessions=n,
        BARS=dict(columns=['open', 'high', 'low', 'close', 'volume/avg20'], order='oldest first, won',
                  rows=[[*(round(x) for x in y[1:5]), r(y[5]/volume) if volume else None] for y in rows[-60:]]),
        LINES=found, LINES_MISSING=missing, MEET=meetings(found, close, a),
        OSCILLATORS=dict(rsi14=r(rsi(c), 1), rsi14FiveDaysAgo=r(rsi(c[:-5]), 1), macdPct=r(100*line[-1]/close, 3),
                         signalPct=r(100*signal[-1]/close, 3), gapLast5=[r(100*(x-y)/close, 3) for x, y in zip(line[-5:], signal[-5:])]),
        FORMULA=dict(columns=['price', '% from close', '% of days reached next day', '% reached within ten days', 'days'], rows=formula(rows)),
        POSITION=position or 'NONE', **base)
