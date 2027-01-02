"""Every ladder policy (swing-policy-v2 to v5) on the same minute bars, once a day after the close.

Reads DB1 and the saved morning plans, writes only the policy store. No network, broker, model or order module.
One row per policy, symbol and day. A row is never changed: a revised price adds a revision and the old one stays.
Days that opened before the registration are a look back. Evidence starts after it, with an empty account of its own.
"""
from datetime import datetime
import json
import math
import os
from pathlib import Path
import shutil
import subprocess

from mi_service.locate import gone
from mi_service.store import KST, decode, digest, encode, instant, now
from tools import db1
from tools.swing_events import no_buy_days
from .contract import REFERENCE, STARTS, Failure, require, rules_of
from .store import lab_policies, transaction

WIDTH, MEAN = 14, 200       # sessions of the average daily range and of the long average
LIMIT = .305                # a larger move than the daily price limit is a split: older prices are on another scale
REPO = Path(__file__).resolve().parents[2]


def sessions(db, ticker, at):
    """The trading calendar, the sealed days of registry.json and how many sessions have closed."""
    calendar = decode(db.execute('SELECT calendar FROM watch.db1_config').fetchone()[0])
    local = at.astimezone(KST)
    today, clock = local.date().isoformat(), local.strftime('%H:%M')
    require(calendar['coverage']['from'] <= today <= calendar['coverage']['to'], 6, '거래일 범위를 확인하십시오.')
    days = calendar['sessions']
    require(all(a['date'] < b['date'] for a, b in zip(days, days[1:])), 6, '거래일 순서를 확인하십시오.')
    sealed = {s['date'] for s in days for first, last in db.execute(
        'SELECT first,last FROM sealed WHERE symbol=?', (ticker,)) if first <= s['date'] <= last}
    return days, sealed, sum(s['date'] < today or s['date'] == today and s['close'] < clock for s in days)


def daily(db, ticker, seen, bars):
    """{day: (high, low, close)}. The close is the regular-session close where it was collected separately.

    DB1 leaves out a daily bar that is not confirmed, as on the ex-dividend day 2025-12-29. The minutes of that day
    then give the same three numbers. Without this the average range would be unknown for the next 14 sessions.
    """
    closes = {}
    if db.execute("SELECT 1 FROM watch.sqlite_schema WHERE name='watch_closes'").fetchone():
        closes = {day: int(json.loads(raw)['stck_prpr']) for day, raw in db.execute(
            'SELECT day,raw FROM watch.watch_closes WHERE symbol=? AND received<=? ORDER BY received', (ticker, seen))}
    result = {}
    for day, tape in bars.items():
        traded = [b for b in tape if b[5] > 0]
        if traded:
            high, low = max(b[2] for b in traded), min(b[3] for b in traded)
            result[day] = high, low, min(high, max(low, float(closes.get(day, traded[-1][4]))))
    for bar in db1.bars(db, ticker, '1d', seen):
        day, value = local(bar['end'])[0], json.loads(bar['ohlcv'])
        high, low, close = float(value['high']), float(value['low']), float(closes.get(day, value['close']))
        if 0 < low <= close <= high:
            result[day] = high, low, close
    return result


def local(at):
    moment = datetime.fromisoformat(at).astimezone(KST)
    return moment.date().isoformat(), moment.hour*60+moment.minute


def minutes(db, ticker, seen):
    """{day: [[minute, open, high, low, close, volume], ...]}"""
    result = {}
    for bar in db1.bars(db, ticker, '1m', seen):
        day, minute = local(bar['start'])
        value = json.loads(bar['ohlcv'])
        o, h, l, c, volume = row = [float(value[k]) for k in ('open', 'high', 'low', 'close', 'volume')]
        require(all(map(math.isfinite, row)) and 0 < l <= min(o, c) <= max(o, c) <= h and volume >= 0,
                6, '분봉 형식을 검증할 수 없습니다.')
        result.setdefault(day, []).append([minute, *row])
    return result


def day_row(session, before, bars):
    """The same row as in the other paper books: continuous trading only. Without its last minute a day is not over."""
    start, end = (int(session[k][:2])*60+int(session[k][3:]) for k in ('open', 'close'))
    last = end-11
    tape = [b for b in bars.get(session['date'], ()) if start <= b[0] <= last]
    prior = [b for b in bars.get(before['date'], ()) if b[0] == int(before['close'][:2])*60+int(before['close'][3:])-11]
    if not prior or not tape or tape[-1][0] != last:
        return None
    return dict(date=session['date'], priorCompleteClose=prior[0][4], sessionStartMinute=start, continuousLast=last,
                bars=tape, gaps=last-start+1-len(tape))


def comparable(values):
    """Closes on one price scale. A jump beyond the daily limit between neighbouring sessions breaks it."""
    return all(abs(b/a-1) <= LIMIT for a, b in zip(values, values[1:]))


def width(days, sealed, prices, i):
    """Average daily range in percent of the 14 sessions before session i, or None when one of them is unknown."""
    window = [s['date'] for s in days[max(0, i-WIDTH):i]]
    if len(window) < WIDTH or any(day in sealed or day not in prices for day in window):
        return None
    rows = [prices[day] for day in window]
    return sum(100*(high-low)/close for high, low, close in rows)/WIDTH if comparable([r[2] for r in rows]) else None


def above_mean(days, sealed, prices, i):
    """Is the last close above the average of the last 200 closes? Sealed sessions are left out, never read."""
    window = [s['date'] for s in days[:i] if s['date'] not in sealed][-MEAN:]
    if len(window) < MEAN or any(day not in prices for day in window):
        return None
    index = {s['date']: n for n, s in enumerate(days[:i])}
    closes = [prices[day][2] for day in window]
    neighbours = [(a, b) for a, b, one, two in zip(closes, closes[1:], window, window[1:]) if index[two]-index[one] == 1]
    return closes[-1] > sum(closes)/MEAN if all(comparable(pair) for pair in neighbours) else None


def ladder(rules, average, saved=None):
    """The plan of tools/swing_live_r5.py: from the average range, or the saved AI plan with the fixed parts replaced."""
    if saved:
        levels = saved['levels']
        plan = {k: saved[k] for k in ('levels', 'weights', 'targets', 'stop', 'stopFrom', 'hold', 'exitAt')}
    else:
        levels = []
        for j, multiple in enumerate(rules['multiples'], 1):
            floor = levels[-1]+.1 if levels else 1
            levels.append(min(90-.1*(6-j), max(1, average*multiple, floor)))
        plan = dict(levels=levels, targets=[], stop=15, stopFrom=6, exitAt='close')
    if rules['weights']:
        plan['weights'] = [*rules['weights'], 1][:6]
    if rules['holdDays']:
        plan['hold'] = rules['holdDays']
    if rules['stopMultiple']:
        plan.update(stop=min(15, max(2, average*rules['stopMultiple'])), stopFrom=rules['stopFrom'])
    if rules.get('holdWinnersUntil'):       # winners run: whatever an AI plan says about profit taking or the open is left out
        plan.update(targets=[], exitAt='close', holdWinnersUntil=rules['holdWinnersUntil'])
    return dict(plan, sixthIsStop=True) if rules['sixthIsStop'] else plan


def morning(state, ticker, day, prior):
    """The frozen AI decision of the R5 paper book, or None. A damaged file stops the run."""
    path = state/'prism-watchlist'/ticker/'forward/days'/(day+'.json')
    try:
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as f:
            item = decode(f.read(1_000_000))
    except FileNotFoundError:
        return None
    require(item['ticker'] == ticker and item['date'] == day and item['digest'] == digest(item['decision']),
            6, '아침 계획을 검증할 수 없습니다.')
    row = item['decision']
    require(row is None or row['priorCompleteClose'] == prior, 6, '아침 계획의 기준가가 다릅니다.')
    return row


def decide(rules, ticker, market, state, i, prior):
    """(what the engine may do that day, the same for the page). Everything here was known before the open."""
    days, sealed, prices = market
    day, average, saved, reason = days[i]['date'], width(days, sealed, prices, i), None, None
    rest = day in no_buy_days(ticker)    # the live program and the paper books hold new buys on these days as well
    if 'buys' in rules:
        return hold_plan(rules, average, rest)
    if rules['distances'] == 'ai':
        saved = morning(state, ticker, day, prior)
        reason = 'NO_PLAN' if saved is None else None if saved['allow'] else 'AI_WAIT'
    if average is None and (rules['distances'] == 'range' or rules['stopMultiple']):
        reason = reason or 'NO_RANGE'
    if reason in ('NO_PLAN', 'NO_RANGE'):
        return None, dict(reason=reason, allow=False, first=None, last=None, width=average)
    plan = ladder(rules, average, saved and saved['plan'])
    if rules['ma200'] and not reason:
        reason = {None: 'NO_MEAN', False: 'BELOW_MEAN', True: None}[above_mean(days, sealed, prices, i)]
    if rest:
        reason = reason or 'NO_BUY_DATE'
    return plan, dict(reason=reason, allow=reason is None, first=plan['levels'][0],
                      last=plan['levels'][4 if rules['sixthIsStop'] else 5], width=average)


def hold_plan(rules, average, rest):
    """The same two answers for swing-policy-v4 and v5. Without an average range only the first place is unknown."""
    reason = 'NO_BUY_DATE' if rest else 'NO_RANGE' if average is None else None
    return dict(rules, width=average, rest=rest), dict(
        reason=reason, allow=reason is None, first=None if average is None else rules['first']*average, last=None, width=average)


def held(view, state):
    """What the page says about a day of swing-policy-v4 and v5: with shares the fixed places count, not the next first buy."""
    if state is None:
        return view
    known = dict(reason=None, allow=True) if view['reason'] == 'NO_RANGE' else {}
    return dict(view, first=None, **known, **state)


def replay(rows, books):
    node = shutil.which('node') or str(Path.home()/'.local/lib/node-v22.24.0/bin/node')
    # The engine may read this repository. It cannot write, start a program or see an environment variable.
    result = subprocess.run([node, '--no-warnings', '--permission', '--allow-fs-read='+str(REPO)+'/*',
                             '--max-old-space-size=384', str(Path(__file__).with_name('lab.mjs'))],
                            input=encode(dict(rows=rows, books=books)), text=True, capture_output=True, timeout=120,
                            env={'PATH': os.defpath})
    require(result.returncode == 0, 6, '모의 계산에 실패했습니다.')
    return decode(result.stdout)


def calculate(source, state, ticker, policies, at):
    """({policy: a body per day}, last calculated day, first day that waits for complete bars)"""
    days, sealed, closed = sessions(source, ticker, at)
    first = next(i for i, s in enumerate(days) if s['date'] >= STARTS[ticker])
    require(not any(s['date'] in sealed for s in days[first-1:closed]), 6, '봉인 기간은 계산하지 않습니다.')
    seen = instant(at.isoformat())
    bars = minutes(source, ticker, seen)
    prices = daily(source, ticker, seen, bars)
    rows, waiting = [], None
    for i in range(first, closed):
        row = day_row(days[i], days[i-1], bars)
        if row is None:
            waiting = days[i]['date']       # never skipped and never filled in: the run continues when it is complete
            break
        rows.append(row)
    opened = lambda i: instant(f"{days[i]['date']}T{days[i]['open']}:00+09:00")
    books, shown = {}, {}
    for policy, registered in policies:
        rules, key, plans = rules_of(policy, ticker), policy['id'], []
        shown[key] = []
        for n, row in enumerate(rows):
            plan, view = decide(rules, ticker, (days, sealed, prices), state, first+n, row['priorCompleteClose'])
            plans.append(dict(allow=view['allow'], plan=plan))
            upcoming = None
            if rules.get('distances') != 'ai' and first+n+1 < len(days):
                _, upcoming = decide(rules, ticker, (days, sealed, prices), state, first+n+1, None)
                upcoming['date'] = days[first+n+1]['date']
            shown[key].append(dict(date=row['date'], phase='forward' if opened(first+n) > registered else 'lookback', plan=view,
                                   next=upcoming, gaps=row['gaps'], input=digest([row, plan, view])))
        books[key] = dict(plans=plans, forward=next(
            (n for n, d in enumerate(shown[key]) if d['phase'] == 'forward'), len(rows)))
    results = replay(rows, books) if rows and books else {}
    since = {policy['id']: registered for policy, registered in policies}
    for key, bodies in shown.items():
        require(len(results.get(key, ())) == len(bodies), 6, '모의 계산 결과의 날짜가 맞지 않습니다.')
        for n, (body, result) in enumerate(zip(bodies, results.get(key, ())), first):
            require(result['date'] == body['date'], 6, '모의 계산 결과의 날짜가 맞지 않습니다.')
            state = result.pop('state', None)
            body.update(result)
            if state:
                body['plan'] = held(body['plan'], state['plan'])
                # The first day after the registration starts with an empty account, whatever the look back still holds.
                if body['next'] and (body['phase'] == 'forward' or opened(n+1) <= since[key]):
                    body['next'] = held(body['next'], state['next'])
    return shown, rows[-1]['date'] if rows else None, waiting


def save(db, ticker, shown):
    """Add what is new. (added, revised)"""
    added = revised = 0
    at = now()
    for key, bodies in shown.items():
        stored = {day: (revision, body) for day, revision, body in db.execute(
            'SELECT day,revision,body FROM lab WHERE id=? AND ticker=? ORDER BY revision', (key, ticker))}
        cause = None
        for body in bodies:
            revision, old = stored.pop(body['date'], (0, None))
            if old is not None:
                before = decode(old)
                before.pop('revised', None)
                if encode(before) == encode(body):
                    continue
                # A changed price also changes the results of later days. Anything else is a changed calculation.
                if before['input'] != body['input']:
                    cause = 'INPUT'
                body['revised'] = cause or 'CALCULATION'
                revised += 1
            added += old is None
            db.execute('INSERT INTO lab VALUES(?,?,?,?,?,?)', (key, ticker, body['date'], revision+1, encode(body), at))
    return added, revised


def run(root, at, state=None):
    """Calculate every symbol from its first day, so a missed day is caught up. Each symbol is saved in one step."""
    state = state or db1.STATE
    with transaction(root) as db:
        policies = [(p, registered) for p, registered in lab_policies(db) if p['id'] != REFERENCE]
    require(policies, 6, '등록된 정책이 없습니다.')
    results, away = [], gone(state/'prism-watchlist/symbols.json')
    for ticker in STARTS:
        own = [(p, registered) for p, registered in policies if ticker in p['tickers']]
        if not own or ticker in away:       # No new bars come for a stock that left. Its days stay as they are.
            continue
        result = dict(ticker=ticker, status='FAILED', through=None, waiting=None, reason=None, added=0, revised=0)
        try:
            with db1.connect(state) as source:
                shown, result['through'], result['waiting'] = calculate(source, state, ticker, own, at)
            with transaction(root) as db:
                result['added'], result['revised'] = save(db, ticker, shown)
            result['status'] = 'WAITING' if result['waiting'] else 'OK'
        except Failure as exc:
            if exc.code == 5:
                raise
            result['reason'] = str(exc)
        except (db1.Refused, KeyError, TypeError, ValueError, OSError, subprocess.SubprocessError) as exc:
            result['reason'] = type(exc).__name__       # the other symbols still get their day
        with transaction(root) as db:
            db.execute('INSERT INTO lab_runs VALUES(?,?,?,?,?,?,?)', (now(), *(result[k] for k in (
                'ticker', 'through', 'waiting', 'reason', 'added', 'revised'))))
        results.append(result)
    return results


def report(db):
    """The last row of each policy, symbol and phase."""
    rows = {}
    for key, ticker, body in db.execute("""SELECT id,ticker,body FROM lab l WHERE revision=
            (SELECT max(revision) FROM lab WHERE id=l.id AND ticker=l.ticker AND day=l.day) ORDER BY id,ticker,day"""):
        body = decode(body)
        rows[key, ticker, body['phase']] = dict(id=key, ticker=ticker, phase=body['phase'], through=body['date'], **body['total'])
    return list(rows.values())
