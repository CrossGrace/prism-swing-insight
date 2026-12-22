"""Intraday pattern research only. A minute denotes the START of a closed KST bar."""
import math
from dataclasses import dataclass
from statistics import fmean, median

from ..store import day, require
from tools.oci_preopen import tick

TARGETS = (3, 7)
KNOWN = {'HALT', 'NO_TRADE'}
UNKNOWN = {'COLLECT_FAIL', 'UNKNOWN'}


def _positive(value):
    return type(value) in (int, float) and math.isfinite(value) and value > 0


class Session:
    """A single certified calendar row, including empty rows. No forward filling."""

    def __init__(self, row, *, market_bars=None):
        self.date = day(row['date'])
        self.start = row['sessionStartMinute']
        self.last = row['continuousLast']
        self.prior = row.get('priorCompleteClose')
        require(type(self.start) is type(self.last) is int and 540 <= self.start <= self.last < 1440)
        require(self.prior is None or _positive(self.prior))
        # DB1 already checks OHLCV, unique revisions and exact session grid.
        # Archive JSON takes the full validation path independently.
        self.bars, self.gaps = ({} if market_bars is None else market_bars), {}
        prev = self.start - 1
        for b in row['bars'] if market_bars is None else ():
            m = b['minute']
            require(type(m) is int and prev < m <= self.last)
            require(all(type(b[k]) is int and b[k] > 0 for k in ('open','high','low','close','volume')))
            require(b['low'] <= min(b['open'], b['close']) <= max(b['open'], b['close']) <= b['high'])
            self.bars[m] = b
            prev = m
        for g in row.get('gaps', ()):
            m = g['minute']
            require(type(m) is int and self.start <= m <= self.last and
                    m not in self.bars and m not in self.gaps and g['reason'] in KNOWN | UNKNOWN)
            self.gaps[m] = g['reason']
        # Keep prefix states, so a later gap cannot censor an earlier observation.
        self.prefix = {}
        low, high, cash, volume = math.inf, 0, 0, 0
        halted = False
        resume = None
        for m in range(self.start, self.last + 1):
            b = self.bars.get(m)
            if b is None:
                if self.gaps.get(m) not in KNOWN:
                    break
                halted |= self.gaps[m] == 'HALT'
            else:
                if halted:
                    resume = m
                    halted = False
                low = min(low, b['low'])
                high = max(high, b['high'])
                volume += b['volume']
                cash += b['close'] * b['volume']
            recovery = halted or (resume is not None and m + 1 - resume < 5)
            self.prefix[m] = (low, high, cash, volume, recovery)
        self.amplitude = None
        if self.prior and self.last in self.prefix and self.last in self.bars:
            low, high = self.prefix[self.last][:2]
            self.amplitude = 100 * (high - low) / self.prior


def observe(ticker, days, i, at, kospi):
    d = days[i]
    query = dict(ticker=ticker, date=d.date, at=at, entryMinute=at+1, close=None, status='MISSING')
    prefix = d.prefix.get(at)
    if prefix is None:
        return query
    low, _, cash, volume, recovery = prefix
    if recovery:
        return dict(query, status='HALT_RECOVERY')
    if at not in d.bars or not d.prior:
        return query
    close = d.bars[at]['close']
    query['close'] = close
    if i < 20:
        return dict(query, status='INSUFFICIENT')
    prior = days[i-20:i]
    elapsed = at + 1 - d.start
    if any(p.amplitude is None or p.start + elapsed - 1 not in p.prefix for p in prior):
        return query
    vol = fmean(p.amplitude for p in prior)
    usual = median(p.prefix[p.start + elapsed - 1][3] for p in prior)
    if not usual or not vol:
        return query
    dip = 100 * (d.prior - low) / d.prior
    # The previous twenty official closes are recorded on the following sessions.
    ma = fmean(p.prior for p in days[i-19:i+1])
    features = dict(drop=dip/vol, recovery=100*(close/low-1)/vol,
                    time=elapsed/360, volume=math.log(volume/usual),
                    vwap=100*(close*volume/cash-1)/vol, trend=100*(d.prior/ma-1)/vol,
                    kospi=None)
    query.update(features=features, bucket=10 if dip >= 10 else 7 if dip >= 7 else 5 if dip >= 5 else 0)
    a, b = (kospi.get(p.date) for p in days[i-2:i])
    if not (_positive(a) and _positive(b)):
        return dict(query, missing=['KOSPI'])
    features['kospi'] = 100 * (d.prior/prior[-1].prior - b/a)/vol
    return dict(query, status='OK' if dip >= 5 else 'INSUFFICIENT')


def outcome(days, i, at, target, before):
    """Use only observed next-bar entries and paths strictly before the cutoff day."""
    require(target in TARGETS)
    if days[i].date >= before or at + 1 not in days[i].bars:
        return None
    entry = days[i].bars[at+1]['open']
    goal = entry * (100 + target)
    step = tick(goal/100)
    limit = math.ceil(goal/(100*step))*step
    stop = entry * 95
    stop_limit = stop // (100*tick(stop/100)) * tick(stop/100)
    for offset in range(3):
        if i+offset >= len(days) or days[i+offset].date >= before:
            return None
        d = days[i+offset]
        for m in range(d.start if offset else at+1, d.last+1):
            b = d.bars.get(m)
            if b is None:
                if d.gaps.get(m) in KNOWN:
                    continue
                return None
            if b['low']*100 <= stop:
                kind, price = 'STOP', min(b['open'], stop_limit)
            elif b['high'] >= limit:
                kind, price = 'TARGET', limit
            elif offset == 2 and m == d.last:
                kind, price = 'TIME', b['close']
            else:
                continue
            return dict(through=d.date, kind=kind, net=100*(price*.995/(entry*1.003)-1))
    return None


@dataclass(frozen=True)
class Case:
    ticker: str
    date: str
    at: int
    bucket: int
    features: tuple
    label: dict


def cases(tapes, kospi, target, before):
    result = []
    for ticker, days in sorted(tapes.items()):
        for i, d in enumerate(days):
            if d.date >= before:
                break
            for at in range(d.start+59, d.last, 60):
                row = observe(ticker, days, i, at, kospi)
                if row['status'] != 'OK':
                    continue
                label = outcome(days, i, at, target, before)
                if label:
                    result.append(Case(ticker, d.date, at, row['bucket'], tuple(row['features'].values()), label))
    return result


def score(query, history, target):
    require(target in TARGETS)
    result = dict(version='v2', targetPct=target, status=query['status'], days=0, baseDays=0,
                  hitRate=None, baseRate=None, lift=None, lower=None, expectedNet=None, edge=None,
                  pool=[], decisionEligible=False)
    if query.get('missing'):
        result.update(missing=query['missing'], features=query['features'])
    if query['status'] != 'OK':
        return result
    # Train only on outcomes already complete at the start of the query month.
    cutoff = query['date'][:7]+'-01'
    features = tuple(query['features'].values())
    near, base = {}, {}
    for row in history:
        if row.label['through'] >= cutoff:
            continue
        if row.ticker == query['ticker'] and row.bucket == query['bucket']:
            base.setdefault(row.date, row)
        key = math.dist(features, row.features), row.date, row.ticker, row.at
        if row.date not in near or key < near[row.date][0]:
            near[row.date] = key, row
    sample = [r for _, r in sorted(near.values())[:10]]
    n = len(sample)
    result.update(days=n, baseDays=len(base), pool=sorted({r.ticker for r in sample}))
    if n < 10 or len(base) < 3:
        return dict(result, status='INSUFFICIENT')

    def hit(r):
        return r.label['kind'] == 'TARGET'

    def shrink(fn):
        return (sum(map(fn, sample))+10*fmean(map(fn, base.values())))/(n+10)

    prior = fmean(map(hit, base.values()))
    probability = shrink(hit)
    net = shrink(lambda r: r.label['net'])
    # Wilson 95% lower endpoint on matched dates only. Pseudo-days are not observations.
    z = 1.959963984540054
    p = fmean(map(hit, sample))
    lower = (p+z*z/(2*n)-z*math.sqrt((p*(1-p)+z*z/(4*n))/n))/(1+z*z/n)
    return dict(result, hitRate=probability, baseRate=prior, lift=probability-prior,
                lower=max(0., lower), expectedNet=net, edge=net > 0 and probability >= prior)
