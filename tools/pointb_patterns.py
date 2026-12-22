"""Point B paper evidence. Intraday arrays are never inserted into DB1."""
import argparse
from pathlib import Path
from statistics import median

from mi_service.dbv1.pattern import PROFILES, _match, _shape
from mi_service.store import decode, encode, require


def minute(t):
    return int(t[:2])*60 + int(t[2:4])


def spans(day, bars, step):
    runs = []
    group = []
    for row in bars:
        i = minute(row[0])
        if i % step == 0 or not group or group[-1]+1 != i:
            group = []
        group.append(i)
        if len(group) != step or (i+1) % step:
            continue
        start, end = f'{day}/{group[0]:04}', f'{day}/{i+1:04}'
        if not runs or runs[-1][-1]['end'] != start:
            runs.append([])
        runs[-1].append(dict(start=start, end=end, ids=[end], written='unknown', close=row[4]))
    return runs


def search(history, current, interval, end):
    w, h, threshold = PROFILES[interval]
    if not current or len(current[-1]) < w or current[-1][-1]['end'] != end:
        return dict(status='insufficient', n=0, up=None)
    query = current[-1][-w:]
    shape = _shape(query)
    if not shape:
        return dict(status='constant_query', n=0, up=None)
    runs = history + current
    result = _match(runs, query, shape, dict(window=w, horizon=h, threshold=threshold,
        coverage=dict(eligible=0, constant=0, disjoint=0), matches=[], limit=10, status='insufficient'))
    prices = {b['end']:b['close'] for run in runs for b in run}
    returns = []
    for m in result['matches']:
        last = m['horizon']['end']
        require(last <= query[0]['start'])
        returns.append(prices[last] / prices[m['end']] - 1)
    return dict(status=result['status'], n=len(returns),
                up=sum(r > 0 for r in returns) if returns else None,
                through=max((m['horizon']['end'] for m in result['matches']), default=None))


def evidence(previous, day, bars, at, history=None):
    rows = [b for b in bars if minute(b[0]) < at]
    if not rows or minute(rows[-1][0]) != at-1 or not rows[-1][5]:
        return dict(at=at, status='MISSING')
    prior = previous[-1][1][-1][4]
    low = min(b[3] for b in rows)
    last = rows[-1][4]
    volume = sum(b[5] for b in rows)
    typical = [sum(b[5] for b in data if minute(b[0]) < at) for _,data in previous[-20:]]
    vwap = sum(b[4]*b[5] for b in rows)/volume
    patterns = {}
    for step in [1, 5]:
        runs = (history[step] if history is not None else
                [run for d,data in previous[-61:] for run in spans(d,data,step)])
        patterns[str(step)+'m'] = search(runs, spans(day,rows,step), str(step)+'m', f'{day}/{at:04}')
    valid = [p['up']/p['n'] for p in patterns.values() if p['n'] >= 3]
    score = sum(valid)/len(valid) if valid else None
    return dict(at=at, status='OK', close=last, drop=100*(1-low/prior), recovery=100*(last/low-1),
                rising=len(rows)>=6 and minute(rows[-6][0])==at-6 and last>rows[-6][4],
                aboveVwap=last>=vwap, relativeVolume=volume/median(typical) if median(typical)>0 else None,
                score=score, patterns=patterns)


def grade(x, method):
    if x['status'] != 'OK':
        return 3, 'MISSING'
    if x['drop'] < 5:
        return 5, 'BASE'
    rebound = x['recovery'] >= 1 and x['rising']
    if method == 'drop':
        return 7, 'DROP'
    score = x['score']
    if score is None:
        return 3, 'THIN'
    if method == 'pattern':
        return (7, 'EDGE') if score >= .6 else (5, 'BASE')
    if method == 'rebound':
        return (7, 'TURN') if rebound and score >= .6 else (5, 'BASE')
    require(method == 'flow')
    if score <= .4:
        if not rebound:
            return (1, 'BREAK') if x['recovery'] < .5 else (2, 'FALL')
        return 4, 'WEAK'
    if not rebound:
        return 3, 'WAIT'
    if score >= .6 and (x['relativeVolume'] or 0) >= 1:
        return 7, 'VOLUME'
    return (6, 'RECOVER') if x['aboveVwap'] or score >= .6 else (5, 'BASE')


METHODS = ['drop','pattern','rebound','flow']


def assess(previous, day, bars, at, history=None):
    x = evidence(previous, day, bars, at, history)
    x['methods'] = {k:grade(x,k) for k in METHODS}
    return x


def scan(data):
    require(data['ticker']=='010060' and data['version']==1 and not data.get('synthetic'))
    sessions = data['sessions']
    require([d for d,_ in sessions] == sorted(set(d for d,_ in sessions)))
    output = {}
    for i,(day,bars) in enumerate(sessions):
        if not i:
            continue
        previous = sessions[:i]
        history = {s:[r for d,rows in previous[-61:] for r in spans(d,rows,s)] for s in (1,5)}
        opening = minute(bars[0][0])//60*60
        output[day] = [assess(previous,day,bars,t,history)
                       for t in range(opening+60,minute(bars[-1][0])+1,60)]
    return output


def scan_v2(raw):
    """Read only the stage-limited export of archive.mjs. Never open an archive here."""
    from datetime import date as calendar_date
    from hashlib import sha256
    from mi_service.store import day
    from mi_service.dbv1.pattern_v2 import Session, TARGETS, cases, observe, score
    from research.swing.universe import PRIMARY, TARGETS as RESEARCH

    body = decode(raw)
    require(body['version'] == 'swing-pattern-input-v2' and body['decisionEligible'] is False)
    stage, through = body['stage'], day(body['through'])
    require(stage in ('development', 'validation', 'forward'))
    kospi, tapes, dates = body['kospi'], {}, set()
    for k, rows in body['tapes'].items():
        if k in PRIMARY:
            first = '2025-12-22'
            last = '2026-07-08' if k == '005930' else '2026-07-10'
            if stage == 'forward':
                first, last = '2026-12-23', through
        else:
            require(k in RESEARCH and stage == 'validation')
            first, last = '2026-05-13', '2026-12-22'
        names = [day(r['date']) for r in rows]
        require(names and names == sorted(set(names)) and first <= names[0] and names[-1] <= min(last, through))
        if k in RESEARCH:
            require(len(names) > 61 and names[0] == first and names[60:62] == ['2026-08-10', '2026-08-11'])
            require(all(calendar_date.fromisoformat(d).weekday() < 5 for d in names))
        dates.update(names)
        tapes[k] = [Session(r) for r in rows]
    require(dates and through == max(dates) and isinstance(kospi, dict) and kospi.keys() <= dates)
    require(stage != 'validation' or set(tapes).intersection(RESEARCH))

    requests = []
    for k, days in tapes.items():
        for i,d in enumerate(days):
            if stage == 'development' and i < 61:
                continue
            if stage == 'validation' and (k in PRIMARY or d.date < '2026-08-11'):
                continue
            for at in range(d.start+59, d.last, 60):
                requests.append((d.date, k, i, at))
    results = []
    month = None
    for date, k, i, at in sorted(requests):
        if month != date[:7]:
            month = date[:7]
            train = {pct:cases(tapes, kospi, pct, month+'-01') for pct in TARGETS}
        query = observe(k, tapes[k], i, at, kospi)
        for pct in TARGETS:
            results.append(dict(ticker=k, date=date, at=at, entryMinute=at+1, close=query['close'],
                                score=score(query, train[pct], pct)))
    return dict(version='swing-pattern-output-v2', inputHash=sha256(raw).hexdigest(), stage=stage,
                through=through, decisionEligible=False, rows=results)


if __name__ == '__main__':
    import sys
    parser = argparse.ArgumentParser()
    parser.add_argument('minutes', nargs='?', type=Path)
    parser.add_argument('--v2', action='store_true', help='Read a bounded archive export on stdin')
    args = parser.parse_args()
    if args.v2 == (args.minutes is not None):
        parser.error('supply legacy minutes OR --v2 with stdin')
    print(encode(scan_v2(sys.stdin.buffer.read()) if args.v2 else scan(decode(args.minutes.read_bytes()))))
