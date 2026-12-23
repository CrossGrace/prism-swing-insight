"""Everything the R5 morning session sees: one stock's own history as numbers, without its name, dates or prices.

The research run of 2026-12-23 used the same calculation, so the live question is the question that was studied.
Only sessions before the decision day are used. Prices, dips and minutes are required. A missing flow, market or
US block is written as MISSING and never guessed.
"""
import ast
from datetime import date, timedelta
import json
import math
from pathlib import Path
import re
import statistics as st
from urllib.request import ProxyHandler, Request, build_opener

from mi_service.dbv1.core import Store
from mi_service.store import instant, require

FIRST = '20240201'      # start of the studied price history
US = Path.home()/'.local/state/prism-display-fred'
MISSING = 'MISSING'
LAGS = dict(SP500=1, NASDAQCOM=1, VIXCLS=1, DGS2=2, DGS10=2, DEXKOUS=8)     # days until a value was public


def r(x, n=2):
    return None if x is None else round(x, n)


def pct(a, b):
    return 100*(a/b-1)


def dashed(d):
    return f'{d[:4]}-{d[4:6]}-{d[6:]}'


def get(url, encoding='utf-8'):
    with build_opener(ProxyHandler({})).open(Request(url, headers={'User-Agent': 'Mozilla/5.0'}), timeout=15) as f:
        return f.read(4_000_000).decode(encoding, 'replace')


# Sources. Each returns only rows before `day`.

def daily(ticker, day):
    text = get('https://api.finance.naver.com/siseJson.naver?symbol='+ticker+'&requestType=1&startTime='+FIRST
               + '&endTime='+day.replace('-', '')+'&timeframe=day')
    rows = [[dashed(x[0]), *x[1:6]] for x in ast.literal_eval(re.sub(r'\s+', ' ', text).strip())[1:]]
    rows = [x for x in rows if x[0] < day]      # today's unfinished row must not fail the checks below
    require(rows == sorted(rows) and len({x[0] for x in rows}) == len(rows))
    require(all(type(v) in (int, float) and math.isfinite(v) for x in rows for v in x[1:]) and all(x[4] > 0 for x in rows))
    return rows


def flow(ticker, day):
    """Up to the night update the list for a coming day shows the last session's volume as '-'. The plain list has it."""
    names = dict(volume='accumulatedTradingVolume', foreign='foreignerPureBuyQuant', institution='organPureBuyQuant',
                 person='individualPureBuyQuant')
    out = {}
    for query in ('&bizdate='+day.replace('-', ''), ''):
        rows = json.loads(get(f'https://m.stock.naver.com/api/stock/{ticker}/trend?pageSize=60{query}'))
        for x in rows:
            require(x['itemCode'] == ticker)
            if dashed(x['bizdate']) >= day:
                continue
            raw = {k: x[name].replace(',', '').replace('+', '') for k, name in names.items()}
            held = x['foreignerHoldRatio'].rstrip('%')
            if '-' not in (held, *raw.values()):
                out.setdefault(dashed(x['bizdate']), dict({k: int(v) for k, v in raw.items()}, foreignPct=float(held)))
        if len(out) == len(rows):
            break
    return dict(sorted(out.items())[-60:])


def index(code, day):
    text = get(f'https://fchart.stock.naver.com/sise.nhn?symbol={code}&timeframe=day&count=420&requestType=0', 'euc-kr')
    rows = [x.split('|') for x in re.findall(r'item data="([^"]+)"', text)]
    return [[dashed(d), *map(float, v)] for d, *v in rows if dashed(d) < day]


def rates(day, at, root=US):
    """Saved US closes. The checked index receipts replace the slower public series on the same dates."""
    from tools.swing_index_cache import read_closes
    saved = json.loads((root/'history.json').read_text())['series']
    fresh = (read_closes(str(root), at.isoformat()) or dict(series={}))['series']
    out = {}
    for code, lag in LAGS.items():
        rows = {x['date']: float(x['value']) for x in saved['FRED.'+code]['rows']}
        rows.update({x['date']: float(x['value']) for x in fresh.get(code, {}).get('rows', [])})
        last = (date.fromisoformat(day)-timedelta(days=lag)).isoformat()
        out[code] = [x for x in sorted(rows.items()) if x[0] <= last]
        require(len(out[code]) >= 21 and out[code][-1][0] >= (date.fromisoformat(last)-timedelta(days=8)).isoformat())
    return out


def recent_minutes(ticker, at, home):
    """Continuous minutes of the last five sessions from the watchlist store."""
    from tools import selected_paper as paper
    from tools.watch_prices import labels
    store, cutoff = Store(home), instant(at.isoformat())
    sessions = [s for s in store.cal.sessions if s.date < at.date().isoformat()][-5:]
    saved, out = paper.history(store, ticker, sessions, cutoff), {}
    for s in sessions:
        keep = set(labels(s, cutoff))
        out[s.date] = [dict(zip(('open', 'high', 'low', 'close', 'volume'), b[1:]), minute=int(b[0][:2])*60+int(b[0][2:4]))
                       for b in saved.get(s.date, []) if b[0] in keep]
    require(sum(any(b['volume'] > 0 for b in x) for x in out.values()) >= 3)
    return out


def load(ticker, day, previous, at, home):
    rows = daily(ticker, day)
    require(rows and rows[-1][0] == previous)
    data, missing = dict(daily=rows, minutes=recent_minutes(ticker, at, home)), []
    for name, read in dict(flow=lambda: flow(ticker, day), kospi=lambda: index('KOSPI', day),
                           kosdaq=lambda: index('KOSDAQ', day), fred=lambda: rates(day, at)).items():
        try:
            data[name] = read()
            if name in ('kospi', 'kosdaq'):
                require(len(data[name]) >= 61 and data[name][-1][0] == previous)
            if name == 'flow':
                require(previous in data[name] and sum(x[0] in data[name] for x in rows[-20:]) == 20)
        except Exception as exc:
            data[name] = None
            missing.append(name+':'+type(exc).__name__)
    return data, missing


# Calculation. Kept identical to the research packet, including its rounding.

def rsi(c, n=14):
    g = [b-a for a, b in zip(c, c[1:])][-n:]
    up, down = sum(x for x in g if x > 0), -sum(x for x in g if x < 0)
    return 100*up/(up+down) if up+down else 50.0


def features(rows, i):
    """State after the close of rows[i]."""
    w = rows[max(0, i-60):i+1]
    c, v = [x[4] for x in w], [x[5] for x in w]
    return [pct(c[-1], c[-2]), pct(c[-1], c[-4]), pct(c[-1], c[-11]), pct(c[-1], sum(c[-20:])/20), rsi(c)/5,
            3*math.log(max(v[-1], 1)/max(st.mean(v[-20:]), 1)), st.mean(100*(x[2]-x[3])/x[4] for x in w[-14:])]


def outcome(rows, i, level):
    """First touch of `level`% below the prior close on day i, then the rest of a three-session hold."""
    touch = rows[i-1][4]*(1-level/100)
    if rows[i][3] > touch:
        return None
    after = rows[i+1:i+3]
    return dict(deeper=pct(min(x[3] for x in rows[i:i+3]), touch),
                rebound=pct(max([rows[i][4]]+[x[2] for x in after]), touch), end=pct(after[-1][4], touch))


def dips(rows, idx):
    out = []
    for level in (3, 4, 5, 6, 7, 8, 10, 12):
        got = [o for i in idx if (o := outcome(rows, i, level))]

        def med(k, got=got):
            return r(st.median(x[k] for x in got), 1) if got else None

        def share(n, got=got):
            return r(100*sum(x['rebound'] >= n for x in got)/len(got), 0) if got else None
        out.append([level, len(got), r(100*len(got)/len(idx), 1) if idx else None, med('deeper'), med('rebound'),
                    share(3), share(5), share(7), med('end')])
    return out


def quantile(xs, p):
    return r(sorted(xs)[min(len(xs)-1, int(p*len(xs)))])


def intraday(minutes):
    out = []
    for d in sorted(minutes)[-5:]:
        b = [x for x in minutes[d] if x['volume'] > 0]
        if not b:
            continue
        hi, lo, start = max(x['high'] for x in b), min(x['low'] for x in b), b[0]['minute']
        first = [x for x in b if x['minute'] < start+60]
        late = next(x for x in b if x['minute'] >= b[-1]['minute']-60)
        out.append([next(x['minute'] for x in b if x['low'] == lo)-start,
                    next(x['minute'] for x in b if x['high'] == hi)-start,
                    r(pct(max(x['high'] for x in first), min(x['low'] for x in first))),
                    r(pct(b[-1]['close'], late['open'])), r(100*(b[-1]['close']-lo)/(hi-lo or 1), 0)])
    return out


def flows(rows, saved):
    fl = [saved[x[0]] for x in rows[-20:] if x[0] in saved]

    def net(xs, f):
        return r(100*sum(x[f] for x in xs)/max(1, sum(x['volume'] for x in xs)))
    return dict(meaning='net buying as % of traded volume', foreignLast5=[net([x], 'foreign') for x in fl[-5:]],
                institutionLast5=[net([x], 'institution') for x in fl[-5:]], foreign20=net(fl, 'foreign'),
                institution20=net(fl, 'institution'), person20=net(fl, 'person'),
                foreignOwnershipChange20=r(fl[-1]['foreignPct']-fl[0]['foreignPct']))


def market(xs):
    z = [x[4] for x in xs]
    return dict(daily=[r(pct(b, a)) for a, b in zip(z[-11:], z[-10:])], return20=r(pct(z[-1], z[-21])),
                return60=r(pct(z[-1], z[-61])), vsMa20=r(pct(z[-1], sum(z[-20:])/20)),
                vsMa60=r(pct(z[-1], sum(z[-60:])/60)), rsi14=r(rsi(z), 0))


def markets(rows, kospi, kosdaq):
    km, c = {x[0]: x[4] for x in kospi}, [x[4] for x in rows]
    pair = [(pct(b[4], a[4]), pct(km[b[0]], km[a[0]])) for a, b in zip(rows[-61:], rows[-60:]) if a[0] in km and b[0] in km]
    mx, my = st.mean(p[1] for p in pair), st.mean(p[0] for p in pair)
    return dict(KOSPI=market(kospi), KOSDAQ=market(kosdaq),
                beta60=r(sum((a-my)*(b-mx) for a, b in pair)/(sum((b-mx)**2 for _, b in pair) or 1)),
                relative20=r(pct(c[-1], c[-21])-pct(kospi[-1][4], kospi[-21][4])))


def overseas(fred):
    out, last = {}, {k: [x[1] for x in v] for k, v in fred.items()}
    for name in ('SP500', 'NASDAQCOM'):
        z = last[name]
        out[name] = dict(daily=[r(pct(b, a)) for a, b in zip(z[-6:], z[-5:])], return20=r(pct(z[-1], z[-21])))
    out['VIX'] = dict(last5=last['VIXCLS'][-5:], average20=r(st.mean(last['VIXCLS'][-20:])))
    for name in ('DGS2', 'DGS10'):
        z = last[name]
        out[name] = dict(changeLast5=r(z[-1]-z[-6]), changeLast20=r(z[-1]-z[-21]))
    z = last['DEXKOUS']
    out['KRWUSD'] = dict(changeLast5=r(pct(z[-1], z[-6])), changeLast20=r(pct(z[-1], z[-21])))
    return out


def build(data):
    """The packet for the session after the last daily row."""
    rows = data['daily']
    n, c, v = len(rows), [x[4] for x in rows], [x[5] for x in rows]
    require(n > 280)

    def ma(m):
        return r(pct(c[-1], sum(c[-m:])/m))
    ret, streak = [pct(b, a) for a, b in zip(c, c[1:])], 0
    for x in reversed(ret):
        if x*(ret[-1] or 1) <= 0:
            break
        streak += 1 if x > 0 else -1
    low = [pct(x[3], y[4]) for y, x in zip(rows, rows[1:])]     # deepest intraday point against the prior close
    closed = range(61, n-2)                                     # days whose three sessions are complete
    now, past = features(rows, n-1), [(features(rows, i), i) for i in closed if i < n-3]
    sd = [st.pstdev(f[j] for f, _ in past) or 1 for j in range(len(now))]
    near = sorted(past, key=lambda x: sum(((a-b)/s)**2 for a, b, s in zip(now, x[0], sd)))[:25]
    nxt, v20 = [i+1 for _, i in near if i+3 < n], st.mean(v[-20:])
    quarters = (.05, .1, .25, .5)
    return dict(
        PRICE=dict(columns=['open', 'high', 'low', 'close', 'volume/avg20'], order='oldest first, last close = 100',
                   rows=[[r(100*x/c[-1], 1) for x in y[1:5]]+[r(y[5]/v20)] for y in rows[-40:]]),
        TREND=dict(vsMa5=ma(5), vsMa20=ma(20), vsMa60=ma(60), vsMa120=ma(120),
                   vsHigh250=r(pct(c[-1], max(x[2] for x in rows[-250:]))),
                   vsLow250=r(pct(c[-1], min(x[3] for x in rows[-250:]))), rsi14=r(rsi(c), 0),
                   averageRange14=r(st.mean(100*(x[2]-x[3])/x[4] for x in rows[-14:])),
                   volatility20=r(st.pstdev(ret[-20:])), streak=streak),
        DAY_LOW=dict(meaning='deepest intraday point against the prior close, %', last10=[r(x) for x in low[-10:]],
                     quantiles={str(m): [quantile(low[-m:], p) for p in quarters] for m in (20, 60, 250)}),
        DIP_HISTORY=dict(meaning='per dip level below the prior close: [level %, times, % of days, median further drop from that price within three sessions, median best rebound, % of cases rebound>=3, >=5, >=7, median result at the end of the third session]',
                         last120=dips(rows, list(closed)[-120:]), all=dips(rows, list(closed))),
        SIMILAR=dict(meaning='25 past days whose state was closest to today: the following session',
                     dayLowQuantiles=[quantile([low[i-1] for i in nxt], p) for p in quarters],
                     nextReturnMedian=r(st.median(ret[i-1] for i in nxt)), dips=dips(rows, nxt)),
        INTRADAY=dict(meaning='last five sessions: [minutes from open to the low, to the high, first-hour range %, last-hour return %, close position in the range 0-100]',
                      rows=intraday(data['minutes'])),
        FLOW=flows(rows, data['flow']) if data['flow'] else MISSING,
        MARKET=markets(rows, data['kospi'], data['kosdaq']) if data['kospi'] and data['kosdaq'] else MISSING,
        US=overseas(data['fred']) if data['fred'] else MISSING)
