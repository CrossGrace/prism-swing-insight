"""Offline diagnostic on the four hash-checked PoC exports. No ingestion or network."""
import argparse
import csv
import hashlib
import json
from datetime import datetime, timedelta
from pathlib import Path
from statistics import mean

from mi_service.dbv1.pattern import PROFILES, _match, _points, _shape


def runs(root, interval, info):
    path = root / (interval+'.csv')
    if (path.stat().st_size > 4_000_000 or info['count'] > 25000
            or hashlib.sha256(path.read_bytes()).hexdigest() != info['sha256']):
        raise ValueError('Unexpected export')
    blocks = []
    previous = None
    minutes = {'1m':1,'5m':5}.get(interval)
    with path.open() as f:
        for r in csv.DictReader(f):
            end = datetime.fromisoformat(r['timestamp'])
            if (r['symbol'],r['market'],r['timeframe'],r['is_closed']) != ('010060','KRX',interval,'True'):
                raise ValueError('Wrong series')
            if previous and end <= previous:
                raise ValueError('Unordered export')
            start = end - timedelta(minutes=minutes) if minutes else previous or end
            # The daily and weekly exports were calendar-checked by inventory.py.
            if not previous or minutes and start != previous:
                blocks.append([])
            blocks[-1].append(dict(start=start.isoformat(),end=end.isoformat(),close=float(r['close']),
                                   written='unknown',ids=[end.isoformat()]))
            previous = end
    if sum(map(len,blocks)) != info['count']:
        raise ValueError('Unexpected count')
    return blocks


def references(blocks):
    import numpy as np
    import talib

    counts = dict(SMA5=0, MOM5=0)
    for run in blocks:
        closes = [str(b['close']) for b in run]
        data = np.array(closes,dtype=float)
        expected = dict(SMA5=talib.SMA(data,5), MOM5=talib.MOM(data,5))
        for i in range(len(run)):
            for name,value in _points(closes[max(0,i-5):i+1]).items():
                ref = expected[name][i]
                if not (np.isnan(ref) if value is None else abs(float(value)-ref)<1e-8):
                    raise ValueError('Indicator mismatch')
                counts[name] += int(value is not None)
    return dict(talib=talib.__version__,**counts)


def score(pairs):
    positives = [r for up,r in pairs if up]
    wins = [r for r in positives if r>0]
    losses = [r for r in positives if r<0]
    return dict(n=len(pairs), correct=sum(up==(r>0) for up,r in pairs), positive=len(positives),
                false_positive=len(positives)-len(wins), wins=len(wins), losses=len(losses),
                mean_win_pct=mean(wins) if wins else None, mean_loss_pct=mean(losses) if losses else None,
                payoff=mean(wins)/-mean(losses) if wins and losses else None)


def audit(root, interval, info):
    blocks = runs(root, interval, info)
    w,h,threshold = PROFILES[interval]
    intraday = interval.endswith('m')
    flat = [b for run in blocks for b in run]
    units = sorted({b['end'][:10] for b in flat})
    split = units[len(units)*2//3]
    train = [[b for b in run if b['end'][:10]<split] for run in blocks]
    prices = {b['end']:b['close'] for b in flat}
    events, pairs, controls = [], [], []
    total = 0
    for run in blocks:
        for i in range(w-1,len(run)-h):
            target = run[i]
            d = target['end'][:10]
            if d < split or (target['end'][11:16]!='14:00' if intraday else (i-units.index(split))%h):
                continue
            query = run[i-w+1:i+1]
            shape = _shape(query)
            if shape is None:
                continue
            result = dict(coverage=dict(eligible=0,constant=0,disjoint=0),status='insufficient',
                          window=w,horizon=h,threshold=threshold,matches=[],limit=1)
            _match(train,query,shape,result)
            total += result['coverage']['disjoint']
            event = dict(day=d,status=result['status'],disjoint=result['coverage']['disjoint'])
            events.append(event)
            if not result['matches']:
                continue
            m = result['matches'][0]
            # Most recent disjoint prior example at the same clock or with the same trend sign.
            control = None
            for history in train:
                for j in range(w-1,len(history)-h):
                    first,last = history[j-w+1],history[j+h]
                    if last['end']>query[0]['start']:
                        break
                    if first['start']<m['horizon']['end'] and last['end']>m['start']:
                        continue
                    if intraday:
                        if history[j]['end'][11:16]!=target['end'][11:16]:
                            continue
                    elif (history[j]['close']>first['close'])!=(target['close']>query[0]['close']):
                        continue
                    if _shape(history[j-w+1:j+1]) is not None:
                        control = (history[j],last)
            event.update(match=m['end'],through=m['horizon']['end'])
            if control is None:
                continue
            up = prices[m['horizon']['end']]>prices[m['end']]
            baseline = control[1]['close']>control[0]['close']
            # Reveal the held-out outcome only after both selections.
            change = 100*(run[i+h]['close']/target['close']-1)
            pairs.append((up,change))
            controls.append((baseline,change))
            event.update(control=control[0]['end'],up=up,baseline=baseline,actual_pct=change)
    return dict(rows=len(flat),sha256=info['sha256'],runs=len(blocks),profile=[w,h,threshold],
                test_from=split,train_rows=sum(map(len,train)),scheduled=len(units[units.index(split)::1 if intraday else h]),
                queries=len(events),matched=sum(e['status']=='matched' for e in events),
                disjoint_sum_not_unique=total,nearest=score(pairs),control=score(controls),events=events)


if __name__=='__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('datasets',type=Path)
    parser.add_argument('--talib',action='store_true')
    args = parser.parse_args()
    root = args.datasets
    frames = json.loads((root/'manifest.json').read_text())['frames']
    print(json.dumps({k:references(runs(root,k,frames[k])) if args.talib else audit(root,k,frames[k])
                      for k in PROFILES},indent=2))
