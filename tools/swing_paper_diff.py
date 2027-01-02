"""Compare one real R5 day with the R5 paper book of the same morning plan. Reads saved records only.

Both follow one plan, so a difference is a problem of execution. The accounts have different sizes: the result holds
prices, minutes and shares of each account in percent, and never an amount, a quantity or an order number.
"""
from datetime import datetime

from tools import swing_live_r5, swing_live_r6, swing_live_a1
from tools.swing_live_ledger import BUY, SELL, State, apply, control

BOOK = 'LIVE/r5'
FAR = .5            # percent between the two prices that needs attention
THROUGH = .999      # the paper book needs a trade this far below a buy price (tools/r5_paper.mjs)
SOLD = dict(TARGET='목표가', STOP='손절', EMERGENCY_STOP='비상 손절', TIME='보유 기한', TOTAL_LOSS='누적 손실 한도')
BLOCKED = (('HALTED', '정지 상태'), ('NOT_ARMED PREFLIGHT SYSTEM APPROVAL_ERROR UNTRACKED_FILES', '사전 점검에서 막힘'),
           ('DAY_LOSS TOTAL_LOSS', '손실 한도에 걸림'),
           ('REBASED', '거래소 기준가가 어제 종가와 크게 다름'), ('DECISION DATE MA200 MA200_UNKNOWN HOLD_ONLY', '오늘은 매수 보류'),
           ('FOREIGN_ORDER', '프로그램 밖의 주문이 있어 멈춤'), ('EXITED SELLING', '이미 팔았거나 파는 중'),
           ('BUY_REJECTED EXECUTOR_ERROR PNL_UNKNOWN REVIEWED', '실행기가 매수를 멈춤'),
           ('OTHER_RECORD', '다른 종목의 거래 기록을 읽지 못해 멈춤'),
           ('FEED VI_OR_HALT UNRECONCILED ORDER_UNKNOWN', '시세나 잔고 확인을 기다림'))
SAID = dict(PENDING='그날의 모의 기록을 기다립니다', NO_PAPER='그날의 모의 기록이 없습니다',
            NO_LIVE='그날의 실전 실행 기록이 없습니다', UNKNOWN='기록을 읽지 못해 비교하지 못했습니다',
            R4='그날의 실전은 R4여서 R5 모의와 비교하지 않습니다',
            R6='그날의 실전은 R6여서 R5 모의와 비교하지 않습니다', R7='그날의 실전은 R7이어서 R5 모의와 비교하지 않습니다', A1='그날의 실전은 A1이어서 R5 모의와 비교하지 않습니다',
            R10='그날의 실전은 R10이어서 R5 모의와 비교하지 않습니다',
            H1='그날의 실전은 H1K20이어서 R5 모의와 비교하지 않습니다',
            TEST='그날의 실전은 1주 시험이어서 비교하지 않습니다')


def minute(at):
    at = datetime.fromisoformat(at)
    return at.hour*60+at.minute


def ladder(plan, anchor):
    return {i+1: dict(planned=swing_live_r5.limit(anchor*(1-level/100)), weight=weight)
            for i, (level, weight) in enumerate(zip(plan['levels'], plan['weights'], strict=True))}


def sale_price(plan, reason, **held):
    """The price that sets off a sale. A sale by date has none."""
    terms = swing_live_r6.exits(plan, age=0, **held)
    return terms['stop'] if reason == 'STOP' else terms['target']['price'] if reason == 'TARGET' and terms['target'] else None


def paper_day(folder, day):
    """The finished paper day, or the state that says why there is none."""
    book = control(folder/'r5.json', 16_000_000)
    if book is None:
        return 'PENDING'
    mark = next((d for d in book['days'] if d['date'] == day), None)
    if mark is None or mark['status'] != 'MARKED':
        return 'NO_PAPER' if mark is None and day < book['date'] else 'PENDING'

    def decided(date):
        return (control(folder/'days'/(date+'.json')) or {}).get('decision')
    qty = avg = stage = sold = 0
    entry, legs = day, {}
    fills = [f for f in book['fills'] if f['date'] <= day]
    before = sum(f['date'] < day for f in fills)
    for i, f in enumerate([*fills, None]):
        if i == before:
            held, opening, since = qty, stage if qty else 0, entry if qty else day
        if f is None:
            break
        price, count, today = f['price'], f['qty'], f['date'] == day
        if f['side'] == BUY:
            if not qty:
                entry, stage, sold = f['date'], 0, 0
            stage += 1
            avg, qty = (avg*qty+price*count)/(qty+count), qty+count
            if today:
                legs[BUY, stage] = dict(planned=None, price=price, minute=f['minute'], amount=price*count)
            continue
        reason = f['reason']
        if today:
            terms = decided(entry)
            leg = legs.setdefault((SELL, reason, sold+1 if reason == 'TARGET' else None), dict(
                planned=terms and sale_price(terms['plan'], reason, avg=avg, qty=qty, stage=stage, sold=sold),
                minute=f['minute'], count=0, amount=0))
            leg.update(count=leg['count']+count, amount=leg['amount']+price*count)
            leg['price'] = leg['amount']/leg['count']
        sold += reason == 'TARGET'
        qty -= count
    # Costs of the day are left out of the opening cash. They move a share by less than its rounding.
    cash = mark['cash']+sum(leg['amount']*(1 if side == BUY else -1) for (side, *_), leg in legs.items())
    plan, first = decided(day), decided(since)
    return dict(legs=legs, opening=opening, equity=cash+held*mark['priorCompleteClose'], low=mark['low'],
                last=mark['continuousLast'], plan=plan, stages=ladder(first['plan'], first['priorCompleteClose']) if first else {})


def live_day(rows):
    """What the ledger of the day says about each step, in the same form."""
    state, legs, closed = State(), {}, {}
    day = dict(legs=legs, blocks=[], opening=0, equity=0, prior=0, stages={}, sized=None, short=set(), started=None)
    for e in rows:
        kind, at = e['type'], minute(e['at'])
        if kind == 'session':
            p, prior = e['position'], e['priorClose'] or 0      # an unread close leaves the shares of a held day unknown
            day.update(started=at, prior=prior, opening=p['stage'] if p else 0, stages=ladder(p['r5'], p['anchor']) if p else {},
                       equity=e['cash']+p['qty']*prior if p and prior else 0 if p else e['cash'])
        elif kind == 'plan':
            day.update(stages=ladder(e['r5'], e['anchor']), sized={b['stage']: b['qty'] for b in e['buys']})
        elif kind == 'blocked':
            day['blocks'].append((at, {*e['orders'], *e['buys']}))
        elif kind == 'reduced':
            day['short'].add(e['stage'])
        elif kind == 'closed':
            closed[e['id']] = at, e.get('reason')
        elif kind == 'intent':
            p, buy = state.position, e['side'] == BUY
            planned = e['limit'] if buy else sale_price(p['r5'], e['reason'], anchor=p['anchor'], **{k: p[k] for k in ('avg', 'qty', 'stage', 'sold')})
            legs.setdefault((BUY, e['stage']) if buy else (SELL, e['reason'], e['stage']),
                            dict(ids=[], minute=None, planned=planned))['ids'].append(e['id'])
        elif kind == 'fill':
            leg = next(leg for leg in legs.values() if e['id'] in leg['ids'])
            leg['minute'] = at if leg['minute'] is None else leg['minute']
        apply(state, e)
    for key, leg in list(legs.items()):
        sent = [state.orders[i] for i in leg['ids'] if state.orders[i].state != 'not_submitted']
        if not sent:
            del legs[key]
            continue
        count, amount = sum(o.filled for o in sent), sum(o.amount for o in sent)
        wanted = (day['sized'] or {}).get(key[1], sent[0].qty) if key[0] == BUY else sent[0].qty
        ended, reason = closed.get(sent[-1].id, (None, None))
        leg.update(ordered=minute(sent[0].at.isoformat()), amount=amount, price=amount/count if count else None,
                   partial=0 < count < wanted, refused=all(o.state == 'rejected' for o in sent), ended=ended,
                   outside=reason == 'EXTERNAL')
    return day


def block(live, at):
    """What held orders back at that minute, or None when nothing did."""
    now = next((codes for start, codes in reversed(live['blocks']) if start <= at), ())
    return next((text for codes, text in BLOCKED if now and not now.isdisjoint(codes.split())), None)


def why_live(live, key, planned, paper, at, idle):
    """Why the real account has no fill. `at` is the minute of the paper fill, None when neither has one."""
    leg, buy, when = live['legs'].get(key), key[0] == BUY, paper['last'] if at is None else at
    far = buy and paper['low'] > (leg['planned'] if leg else planned)
    if leg:
        early = at is not None and leg['ended'] is not None and leg['ended'] <= at
        return ('주문이 거부됨' if leg['refused'] else '프로그램 밖에서 취소됨' if leg['outside'] else
                '주문이 늦음' if at is not None and leg['ordered'] > at else '가격 미도달' if far else
                block(live, when) or '먼저 취소됨' if early else '가격은 닿았지만 체결 안 됨' if buy else '주문했지만 안 팔림')
    if live['started'] is None:
        return idle
    if live['started'] > when:
        return '실행기가 아직 시작 전'
    if not buy:
        bought = any(k[0] == BUY and x['price'] for k, x in live['legs'].items())
        return block(live, when) if live['opening'] or bought else '팔 보유분이 없음'
    if live['sized'] is not None and planned < live['prior']*.7:
        return '하한가보다 낮은 가격'
    if key[1] in live['short'] or live['sized'] is not None and key[1] not in live['sized']:
        return '주문할 현금이 부족함'
    return block(live, when) or ('가격 미도달' if far else None)


def why_paper(paper, key, planned):
    if key[0] == SELL:
        return None if paper['opening'] or any(side == BUY for side, *_ in paper['legs']) else '팔 보유분이 없음'
    if not paper['plan']:
        return '모의 계획 없음'
    return ('오늘은 매수 보류' if not paper['plan']['allow'] else '가격 미도달' if paper['low'] > planned else
            '모의는 0.1% 더 내려가야 삼' if paper['low'] > planned*THROUGH else None)


def shown(leg, equity, planned, note):
    """One side of a step without its amount."""
    filled = bool(leg and leg['price'])
    return dict(planned=leg and leg['planned'] or planned, ordered=leg and leg.get('ordered'),
                price=round(leg['price'], 2) if filled else None, minute=leg['minute'] if filled else None,
                share=round(100*leg['amount']/equity, 1) if filled and equity > 0 else None,
                partial=bool(filled and leg.get('partial')), note=None if filled else note)


def compare(rows, paper, idle):
    live = live_day(rows)
    plans = live['stages'] or paper['stages'], paper['stages'] or live['stages']
    steps, only, far, partial = [], [], [], []
    for key in [(BUY, n) for n in plans[0]]+sorted((k for k in {*live['legs'], *paper['legs']} if k[0] == SELL), key=str):
        buy, (mine, theirs) = key[0] == BUY, (p.get(key[1], {}) for p in plans)
        early = [buy and key[1] <= x['opening'] for x in (live, paper)]
        if all(early):
            continue        # both bought it on an earlier day
        a, b = live['legs'].get(key), paper['legs'].get(key)
        row = dict(step=f'{key[1]}차 매수' if buy else SOLD.get(key[1], '기타')+' 매도', weight=mine.get('weight'),
                   live=shown(a, live['equity'], mine.get('planned'), '이전에 매수' if early[0] else why_live(
                       live, key, mine.get('planned'), paper, b and b['minute'], idle)),
                   paper=shown(b, paper['equity'], theirs.get('planned'), '이전에 매수' if early[1] else
                               why_paper(paper, key, theirs.get('planned'))))
        x, y = row['live']['price'], row['paper']['price']
        if x and y:
            row.update(gapPct=round((x/y-1)*100, 2), gapMinutes=row['live']['minute']-row['paper']['minute'])
            if abs(row['gapPct']) > FAR:
                far.append(row)
        elif (x or y) and not any(early):
            only.append(row)
        if row['live']['partial']:
            partial.append(row)
        steps.append(row)
    if only:
        row = only[0]
        done, other, note = ('실제', '모의', row['paper']['note']) if row['live']['price'] else ('모의', '실제', row['live']['note'])
        text = f"{done}는 {row['step']}, {other}는 미체결({note or '이유 미확인'})"+(f' 외 {len(only)-1}건' if len(only) > 1 else '')
    elif far:
        gap = far[0]['gapPct']
        text = f"{far[0]['step']} 가격이 모의보다 {abs(gap)}% {'높습니다' if gap > 0 else '낮습니다'}"
    elif partial:
        text = f"{partial[0]['step']}가 실제로는 일부만 체결됐습니다"
    else:
        text = '모의와 같습니다' if any(row['live']['price'] for row in steps) else '아직 비교할 체결이 없습니다'
    held = [f"{n}차까지 보유" if n else '보유 없음' for n in (paper['opening'], live['opening'])]
    return dict(state='DONE', attention=bool(only or far), summary=text, steps=steps,
                opening=None if held[0] == held[1] else f'장 시작 때부터 달랐습니다. 모의 {held[0]}, 실제 {held[1]}')


def without(state, said=None):
    return dict(state=state, attention=False, summary=SAID[said or state], steps=[], opening=None)


def paper_diff(folder, rows, paper):
    """The comparison for one day folder, or the reason why there is none (yet)."""
    real = {e['book'] for e in rows if e['book'].startswith('LIVE/')}
    if real and BOOK not in real:
        return without('OTHER_POLICY', 'R4' if 'LIVE/r4' in real else 'TEST')
    named = {(control(folder/'arm.json') or {}).get('policy'), *(e.get('policy') for e in rows if e['type'] == 'session' and e['book'] == BOOK)}
    if any(e.get('coreCash') or (e.get('position') or {}).get('core') for e in rows if e['type'] == 'session'):
        return without('OTHER_POLICY', 'H1')
    kept = [e['position']['r5']['policy'].upper() for e in rows if e['type'] == 'session' and swing_live_a1.holds(e.get('position'))]
    if kept:
        return without('OTHER_POLICY', kept[0])     # its shares keep their rules under any approval
    for policy in swing_live_a1.MORNING[1:]:       # the same book, other rules
        if policy in named:
            return without('OTHER_POLICY', policy.upper())
    if not real and 'r5' not in named:
        return without('NO_LIVE')
    saved = paper_day(paper, folder.name)
    if isinstance(saved, str):
        return without(saved)
    # Without any start the preflight says whether the program was held back.
    ready = (control(folder/'preflight.json') or {}).get('decision') == 'GO'
    return compare([e for e in rows if e['book'] == BOOK], saved, '실행기가 돌지 않음' if ready else '사전 점검에서 막힘')
