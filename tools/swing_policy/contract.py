"""Strict data-only research submissions. No paths, expressions or executable options."""
from datetime import date, datetime
import os
import re
import stat

from mi_service.store import decode

R4 = dict(firstDip=10, dips=None, gap=.75, weights=[10,10,10,20,20,30], targets=[7,9,11],
          pattern=True, aiFactor=True, stopAfterSix=5, emergencyStop=None, maxInvested=100, maxHoldDays=3)
COSTS = dict(feePct=.1, slipPct=.2, taxPct=.2)
# The first day of each symbol is the first day of its existing paper book, after every sealed period. 010120 has no book.
# A new symbol goes last: the order of the tickers is part of every registered policy.
STARTS = {'010060': '2026-09-14', '005850': '2026-09-14', '005930': '2026-07-09', '010120': '2027-01-04'}
REFERENCE = 'R5'
LIVE = dict(distances='ai', multiples=None, weights=None, stopMultiple=None, stopFrom=None, holdDays=None,
            ma200=False, sixthIsStop=False)
WINNERS = 'swing-policy-v3'
HOLD = 'swing-policy-v4'
KEEP = 'swing-policy-v5'
LADDERS = ('swing-policy-v2', WINNERS, HOLD, KEEP)      # what the lab runs side by side
ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]{0,47}')


class Failure(Exception):
    def __init__(self, code, message):
        self.code = code
        super().__init__(message)


def require(ok, code=2, message='정책 파일 형식을 확인하십시오.'):
    if not ok:
        raise Failure(code, message)


def fields(value, names):
    require(type(value) is dict and set(value) == set(names.split()))


def number(n, lo=0, hi=100, *, integer=False):
    require((type(n) is int or not integer and type(n) is float) and lo <= n <= hi)


def series(values, count, *, ordered=False):
    require(type(values) is list and len(values) in count)
    for v in values:
        number(v, .001, 100)
    if ordered:
        require(all(a < b for a, b in zip(values, values[1:])))


def identity(p):
    require(ID.fullmatch(p['id']) and (p['parent'] is None or ID.fullmatch(p['parent']) and p['parent'] != p['id']))
    require(datetime.fromisoformat(p['createdAt']).tzinfo is not None)
    require(re.fullmatch(r'[가-힣A-Za-z0-9 ,.%·±+−!?-]{0,512}', p['note'])
            and not re.search(r'(?i)\b(?:sh|bash|cmd|powershell|curl|wget|sudo|rm|exec|import|python|node)\b|[a-z0-9]\.[a-z]', p['note']))


def own_tickers(p):
    require(p['id'] != 'R4' and type(p['tickers']) is list and p['tickers']
            and p['tickers'] == [t for t in STARTS if t in p['tickers']])


def validate_ladder(p):
    """swing-policy-v2: the R5 ladder. Distances come from the morning AI plan or from the recent daily range.

    A null means "as the AI plan says" and is only possible with the AI distances.
    swing-policy-v3 is the same with one more rule, `holdWinnersUntil`. The older name keeps its fields, so a registered
    policy never changes, and a release that does not know the rule leaves these policies out instead of selling early.
    """
    fields(p, 'contract id parent tickers createdAt rules note')
    identity(p)
    own_tickers(p)
    r = p['rules']
    winners = p['contract'] == WINNERS
    fields(r, 'distances multiples weights stopMultiple stopFrom holdDays ma200 sixthIsStop'+' holdWinnersUntil'*winners)
    require(r['distances'] in ('ai', 'range') and type(r['ma200']) is bool and type(r['sixthIsStop']) is bool)
    ai = r['distances'] == 'ai'
    require((r['multiples'] is None) == ai)
    if not ai:
        series(r['multiples'], [6], ordered=True)
        require(.1 <= r['multiples'][0] and r['multiples'][-1] <= 20)
    if not (ai and r['weights'] is None):
        # One weight per buy. The engine counts the sixth price that only sells as 1%.
        buys = 5 if r['sixthIsStop'] else 6
        require(type(r['weights']) is list and len(r['weights']) == buys)
        for w in r['weights']:
            number(w, 1, 100, integer=True)
        require(sum(r['weights']) <= 94+buys)
    if not (ai and r['holdDays'] is None):
        number(r['holdDays'], 2, 10, integer=True)
    # From day `holdDays` on a trade that is ahead after costs may stay until this day. Null: everything is sold on day
    # `holdDays`. The lowest value lies above every possible `holdDays`, also above the one of an AI plan.
    if winners and r['holdWinnersUntil'] is not None:
        number(r['holdWinnersUntil'], 11, 60, integer=True)
    # The sixth price replaces the stop below the average price. Two stops at once are not one rule.
    require((r['stopMultiple'] is None) == (r['stopFrom'] is None))
    if r['stopMultiple'] is not None:
        require(not r['sixthIsStop'] and r['stopFrom'] in (1, 6))
        number(r['stopMultiple'], .1, 10)
    else:
        require(ai or r['sixthIsStop'])
    # The live policy already has a paper book. It is registered as the reference and never calculated here.
    require(p['id'] != REFERENCE or r == LIVE and p['tickers'] == ['010060'])
    return p


def rules_of(p, ticker):
    """The rules of one symbol. Only swing-policy-v5 has buys for each of them, and nothing behind this sees more than one list."""
    return dict(p['rules'], buys=p['rules']['buys'][ticker]) if p['contract'] == KEEP else p['rules']


def validate_buys(r):
    require(type(r['buys']) is list and 2 <= len(r['buys']) <= 9)
    for i, step in enumerate(r['buys']):
        fields(step, 'at weight')
        number(step['weight'], 1, 100, integer=True)
        if i == 0:
            number(step['at'], 0, 0)
        elif r['ladder'] == 'days':
            number(step['at'], 1, 250, integer=True)
        else:
            number(step['at'], .1, 90 if r['ladder'] == 'below' else 20)
    places = [step['at'] for step in r['buys']]
    require(all(a < b for a, b in zip(places, places[1:])) and sum(step['weight'] for step in r['buys']) <= 100)
    # Both are multiples of the daily range below the same close, so the second place lies below the first buy.
    require(r['ladder'] != 'range' or places[1] > r['first'])


def validate_hold(p):
    """swing-policy-v4: fixed buying places, sales only above the average price. It has no price stop and no last day.

    swing-policy-v5 is the same with a part that is bought once and never sold, a first buy that no longer waits after some
    days, and places of its own for each symbol.
    """
    fields(p, 'contract id parent tickers createdAt rules note')
    identity(p)
    own_tickers(p)
    require(p['id'] != REFERENCE)
    r = p['rules']
    keep = p['contract'] == KEEP
    fields(r, 'first buys ladder sells trail'+' keep wait'*keep)
    number(r['first'], .1, 20)
    require(r['ladder'] in ('below', 'range', 'days'))
    if keep:
        number(r['keep'], 0, 50, integer=True)
        if r['wait'] is not None:
            number(r['wait'], 2, 10, integer=True)
        fields(r['buys'], ' '.join(p['tickers']))
    for ticker in p['tickers']:
        validate_buys(rules_of(p, ticker))
    require(type(r['sells']) is list and len(r['sells']) <= 4 and (r['sells'] or r['trail'] is not None))
    for i, step in enumerate(r['sells'], 1):
        fields(step, 'gain part')
        number(step['gain'], 1, 1000)       # above every cost of a sale, so a sale is never a loss
        number(step['part'], *((1, 1) if i == len(r['sells']) else (2, 10)), integer=True)
    gains = [step['gain'] for step in r['sells']]
    require(all(a < b for a, b in zip(gains, gains[1:])))
    if r['trail'] is not None:
        fields(r['trail'], 'arm drop')
        number(r['trail']['arm'], 1, 1000)
        number(r['trail']['drop'], 1, 90)
    return p


def validate(p):
    if type(p) is dict and p.get('contract') in (HOLD, KEEP):
        return validate_hold(p)
    if type(p) is dict and p.get('contract') in LADDERS:
        return validate_ladder(p)
    fields(p, 'contract id parent ticker createdAt tool rules evidence note')
    require(p['contract'] == 'swing-policy-v1' and p['ticker'] == '010060')
    identity(p)
    fields(p['tool'], 'name version')
    require(ID.fullmatch(p['tool']['name']) and re.fullmatch(r'[A-Za-z0-9_-]+(?:[.][A-Za-z0-9_-]+)*',
                                                           p['tool']['version']) and len(p['tool']['version']) <= 64)
    r = p['rules']
    require(type(r) is dict and r.keys() == R4.keys())
    number(r['firstDip'], .01, 30)
    require((r['gap'] is None) != (r['dips'] is None))
    if r['dips'] is None:
        number(r['gap'], .01, 30)
    else:
        series(r['dips'], [6], ordered=True)
        require(r['dips'][0] == r['firstDip'] and r['dips'][-1] < 100)
    series(r['weights'], [6])
    require(sum(r['weights']) <= 100)
    series(r['targets'], range(1, 4), ordered=True)
    require(type(r['pattern']) is bool and type(r['aiFactor']) is bool)
    number(r['stopAfterSix'], .01, 100)
    if r['emergencyStop'] is not None:
        number(r['emergencyStop'], .01, 29.999)
    number(r['maxInvested'], .01)
    number(r['maxHoldDays'], 1, 30, integer=True)
    require(p['id'] != 'R4' or p['parent'] is None and r == R4)
    e = p['evidence']
    fields(e, 'period sessions ai costs dataHash result doubleCost variantsTried sealedDataOpened')
    fields(e['period'], 'from to role')
    window = e['period']
    require(date.fromisoformat(window['from']) <= date.fromisoformat(window['to']))
    require(window['role'] in ('selection', 'confirm', 'forward'))
    require(e['sealedDataOpened'] is False and type(e['ai']) is bool)
    require(re.fullmatch('[0-9a-f]{64}', e['dataHash']))
    number(e['sessions'], 1, 10000, integer=True)
    number(e['variantsTried'], 1, 10000000, integer=True)
    fields(e['costs'], 'feePct slipPct taxPct')
    for value in e['costs'].values():
        number(value, 0, 10)
    for result in (e['result'], e['doubleCost']):
        fields(result, 'trades wins avgWin avgLoss payoff net maxDrawdown')
        number(result['trades'], 0, 1000000, integer=True)
        number(result['wins'], 0, result['trades'], integer=True)
        for k in ('avgWin','avgLoss','payoff','net','maxDrawdown'):
            if result[k] is not None:
                number(result[k], -100 if k in ('avgLoss','net') else 0,
                       0 if k == 'avgLoss' else 100 if k == 'maxDrawdown' else 1e8)
    return p


def read_submission(path):
    try:
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
            info = os.fstat(f.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_size <= 65536)
            raw = f.read(65537)
            require(len(raw) <= 65536)
        return validate(decode(raw.decode('utf8')))
    except (OSError, TypeError, ValueError, OverflowError, RecursionError):
        raise Failure(2, '정책 파일을 읽거나 검증할 수 없습니다.') from None


def verify(p, actual):
    e = p['evidence']
    def match(ok):
        require(ok, 3, '제출 자료와 재계산 결과가 일치하지 않습니다.')
    match(e['costs'] == COSTS and e['dataHash'] == actual['dataHash'] and e['sessions'] == actual['sessions'])
    match(all(e['period'][key] == actual[key] for key in ('from', 'to')))
    for name in ('result', 'doubleCost'):
        for k, v in actual[name].items():
            declared = e[name][k]
            if k in ('trades', 'wins') or declared is None or v is None:
                match(declared == v)
            else:
                match(round(declared, 2) == round(v, 2))
    r = p['rules']
    if p['parent'] == 'R4' and r['emergencyStop'] is not None and dict(r, emergencyStop=None) == R4:
        return '보호 변경'
    result = actual['result']
    if result['net'] < 0 or result['maxDrawdown'] > 10:
        return '탈락'
    # A single-symbol selection replay cannot certify v2's three-symbol confirmation gates.
    return '판정 불가'
