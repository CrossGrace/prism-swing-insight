"""A1: half of the money at the first price of the morning plan, the rest on fixed places below it, and no stop.

1. The first buy is first_buy(): FIRST percent of the amount of the day at the first price of the morning plan. When that
   price was not reached on LATE_DAY sessions in a row, late() pays the best ask near the end of the last of them.
2. P1 is the average price of the first stage. That stage ends with its day, and P1 stays until everything is sold.
3. From the next session on the cash of that morning is split evenly over the places of PLACES that are left, counted
   from P1. Once all of them are bought, cash that is still there, for example after a deposit, goes to the places of
   DEPOSIT in the same way. budget() says how much cash that is.
4. Everything is sold at GAIN percent above the average price with its costs. No stop and no last day exist.
5. ON_TOTAL says what the total loss limit does to these shares. It is part of the approval.

A1 goes on with the ledger book of R5. As with R7 the plan of the entry day says whose rules a position follows. That plan
has no weights, so a version that does not know A1 refuses it and neither buys nor sells by the days or stops of R5.
"""
from datetime import datetime
import math
import os

from tools import swing_live_r5 as r5, swing_live_r6 as r6, swing_live_r7 as r7
from tools.swing_live_r5 import limit

R5, A1, R10 = r5.R5, 'a1', 'r10'
KEEP = (A1, R10)                # no stop, and the total loss limit leaves the shares alone. For R10 see swing_live_r10.py
MORNING = (*r6.MORNING, *KEEP)  # trade the saved plan of the morning session, in one book
FIRST = 50                      # percent of the amount of the day
PLACES = (7, 14, 21, 28, 35)    # percent below P1, stages 2 to 6
DEPOSIT = (42, 49, 56)          # stages 7 to 9
GAIN = 205
LATE_DAY, LATE_MINUTES = 3, 5   # the session of the late first buy, and how long before the end of continuous trading
LATE_HIGHEST = 1.295            # of the last close. At the upper limit nobody sells, and the next session tries again.
LOWEST, HIGHEST = .7, 1.2       # of the last close. The exchange refuses less, and more than about 1.3 of it.
HOLD, SELL = 'HOLD', 'SELL'     # keep the shares and only end the buys, or sell everything like R4 to R7
ON_TOTAL = HOLD


def book(mode, policy):
    return r6.book(mode, R5 if policy in KEEP else policy)


def holds(position):
    """Whether these shares were bought under A1 or R10, whichever policy is approved now."""
    return bool(position) and position.get('r5', {}).get('policy') in KEEP


def keeps(position):
    """Whether the total loss limit leaves these shares alone."""
    return holds(position) and ON_TOTAL == HOLD


def rebased(state):
    """A split or an issue of rights after the first buy: P1 and the average price are in old money until all is sold.

    Also while the official close that could disprove it is missing.
    """
    return holds(state.position) and bool(state.split)


def holding(root, clock):
    """Whether the last session of this stock left shares of A1 or R10."""
    from tools.swing_live_symbols import history
    state = history(root, clock)[0]
    return bool(state) and holds(state.position)


def warned(cfg, at):
    """On a day without a plan: whether the web session says not to buy. No answer is no warning, an unreadable one is."""
    try:
        other = r5.selected_paper.opinion(r5.selected_paper.HOME, cfg.ticker, at.date().isoformat(), at)
        return bool(other) and (other['answer']['action'] == 'AVOID' or other['answer']['risk'] == 'HIGH')
    except Exception:
        return True


def spent(state):
    """What the held shares cost, with the fee."""
    return state.qty*state.position['avg']*(1+state.session['fee']) if state and state.position else 0


def budget(state, others, cash, usable, share):
    """The money for the places today. Shares count by cost, so a falling price moves no money between the stocks.

    `cash` is what this stock may use at most, `usable` that of the whole account. A stock in `others` that cannot be
    read is None. Leaving it out makes the amount smaller.
    """
    return max(0, min(cash, int(share*(usable+spent(state)+sum(map(spent, others)))/100-spent(state))))


def money(state):
    """What is left of it now."""
    s = state.session
    return max(0, min(state.cash, s.get('placesCash', s['cash'])-s['cash']+state.cash))


def decision(cfg, at, session):
    row = r5.decision(cfg, at, session)
    return row and dict(row, plan=dict(policy=A1, levels=row['plan']['levels'][:1]))


def first_buy(price, prior, amount, cash, cost, part=FIRST):
    """How A1 gets in. `cost` is what one won of shares costs with the fee."""
    qty = int(min(cash, amount*part/100)//(price*cost))
    return [dict(stage=1, limit=price, qty=qty)] if qty and price >= prior*LOWEST else []


def late(row, day, cash, ask, part=FIRST):
    """The plan for what the first stage still lacks, at the best ask. `day` is the session, `cash` what is left of its cash."""
    prior = day['priorClose']
    qty = int(min(cash, day['capitalCap']*part/100-(day['cash']-cash))//(ask*(1+day['fee']+day['slip'])))
    return dict(signal=1, late=True, anchor=prior, r5=row['plan'],
                buys=[dict(stage=1, limit=ask, qty=qty)] if qty > 0 and ask < prior*LATE_HIGHEST else [])


def waited(root, day, name, clock, policy):
    """On how many sessions before `day` the first buy was ordered in vain, at most LATE_DAY-1. None if a record is unreadable.

    Only sessions count on which the broker took an order for the first stage. Others change nothing. A session before the
    approval of `policy` that is in force or under another policy, shares, a fill and the end of an approval start anew.
    """
    from tools.swing_live_approval import STANDING
    from tools.swing_live_ledger import BUY, Ledger, books, control
    count = 0
    try:
        ended, given = None, datetime.fromisoformat(control(root/STANDING[policy])['at'])
        if os.path.lexists(root/'revoked.json'):
            ended = datetime.fromisoformat(control(root/'revoked.json')['at'])
        for folder in books(root, before=day):
            ledger = Ledger(folder, name, clock)
            s = ledger.state
            if not s.session:
                continue
            at = datetime.fromisoformat(s.session['at'])
            if (at < given or ended and at <= ended or s.session['policy'] != policy or s.session['position'] or s.position
                    or any(o.filled for o in s.orders.values())):
                break
            count += any(o.side == BUY and o.stage == 1 and o.state in ('accepted', 'partially_filled', 'filled', 'cancelled')
                         for o in s.orders.values())
            if count >= LATE_DAY-1:
                break
    except Exception:
        return None
    return count


def p1(position):
    """None when no share of the first stage is known, for example after a buy by hand."""
    qty, paid = position.get('first') or (0, 0)
    return paid/qty if qty else None


def places(position):
    """Every place below P1 as {stage: price}, bought or not."""
    base = p1(position)
    return {n: limit(base*(1-down/100)) for n, down in enumerate(PLACES+DEPOSIT, 2)} if base else {}


def each(position, cash):
    """The stages that are open now, and the money for each. DEPOSIT opens when all places before it are bought."""
    done, last = position['stage'], 1+len(PLACES)
    last += len(DEPOSIT)*(done >= last)
    return range(done+1, last+1), cash/(last-done) if last > done else 0


def later_buys(position, prior, cash, cost):
    """The price may already be below a place. Its order then fills at the lower price."""
    stages, money = each(position, cash)
    at, buys = places(position), []
    for stage in stages if at else ():
        price = min(at[stage], limit(prior*HIGHEST))
        qty = int(money//(price*cost))
        if price < prior*LOWEST or not qty:
            break
        buys.append(dict(stage=stage, limit=price, qty=qty))
    return buys


def ladder(row, held, prior, amount, cash, age, fee, slip, lines=None):
    """The buys of today. `row` is None on a day without a morning plan, which only the first buy needs. `lines` are for R10."""
    plan, cost = held['r5'] if held else row['plan'], 1+fee+slip
    buys = (first_buy(limit(prior*(1-plan['levels'][0]/100)), prior, amount, cash, cost) if not held else
            later_buys(held, prior, cash, cost) if age and not held['sold'] else [])
    return dict(signal=1, anchor=held['anchor'] if held else prior, buys=buys, r5=plan)


def ending(position):
    """Whether a sale that began leaves no more buys. Also for the shares of R5 to R7."""
    return bool(position['sold'])


def sale(sales, cost, avg, qty, sold):
    """The next of `sales`: at how much percent above the average with its costs, and into how many parts the rest is cut."""
    n = min(sold, len(sales)-1)     # what a partly filled last sale left keeps its price
    gain, parts = sales[n]
    return dict(stop=None, lastDay=False, atOpen=False, target=dict(
        stage=n+1, price=limit(avg*cost*(1+gain/100), True), qty=math.ceil(qty/parts)))


def exits(plan, *, cost, anchor=None, **have):
    if plan.get('policy') != A1:
        return r7.exits(plan, anchor=anchor, **have)
    return sale(((GAIN, 1),), cost, have['avg'], have['qty'], have['sold'])


def shown(row, session):
    """The pages know the first price of A1 from the morning plan."""
    return {}


def told(state, day):
    """`rebased` and `totalLoss` are None, TODAY or BEFORE. The user is told on the first day only. Before the session of
    `day` begins, `state` is that of an earlier day."""
    def since(key):
        return 'BEFORE' if state.session.get(key) or state.session['date'] != day else 'TODAY'
    p = state.position
    return dict(keeps=keeps(p), rebased=since('carryRebased') if rebased(state) else None,
                totalLoss=since('carryTotal') if keeps(p) and 'TOTAL' in state.hits else None)


def view(state, day):
    """What the pages and alerts say about these shares. Prices and money, no decision."""
    p, moved = state.position, rebased(state)
    stages, part = each(p, money(state))
    return dict(p1=p1(p), gain=GAIN, **told(state, day), places=[
        dict(stage=n, down=(PLACES+DEPOSIT)[n-2], price=price, **(dict(money=part) if n in stages and not moved else {})) for n, price in places(p).items()])
