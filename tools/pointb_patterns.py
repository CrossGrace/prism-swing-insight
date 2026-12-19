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


def scan(data, expected_ticker='010060'):
    require(data['ticker']==expected_ticker and data['version']==1 and not data.get('synthetic'))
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


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('minutes', type=Path)
    print(encode(scan(decode(parser.parse_args().minutes.read_bytes()))))
