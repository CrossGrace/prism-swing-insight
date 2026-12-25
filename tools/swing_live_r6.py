"""R6: the morning plan of R5 with three other rules. R5 stays as it is, and its approval too.

1. New buys only while the last close is above the average of the last 200. Unknown buys nothing. Sales do not depend on it.
2. Five buys. The sixth price sells everything, from the first buy on and on days without buys too.
3. The sale of the last day goes into the closing auction. The executor sells from 15:10 on when anything is odd before.

R6 goes on with the ledger book of R5. The plan of a position says whose rules end it: `policy` is only in a plan of R6 or
R7, so shares bought under R5 end by the rules of R5 whichever policy is approved later.
"""
from mi_service.store import instant
from tools import swing_live_r5 as r5
from tools.swing_live_r5 import R5

R6, R7 = 'r6', 'r7'
SIXTH = (R6, R7)        # five buys, the sixth price sells everything, the closing auction ends the shares. See also swing_live_r7.py
MORNING = (R5, *SIXTH)  # trade the saved plan of the morning session, in one book
MEAN = 200
JUMP = .305             # more than the daily price limit: a split that nobody adjusted


def book(mode, policy):
    return f'{mode}/{R5 if policy in MORNING else policy}'


def decision(cfg, at, session):
    row = r5.decision(cfg, at, session)
    return row and dict(row, plan=dict(row['plan'], policy=R6))


def sixth(plan, anchor):
    """The price that sells everything. None under R5."""
    return r5.limit(anchor*(1-plan['levels'][5]/100)) if plan.get('policy') in SIXTH else None


def ladder(row, seed, fee, slip):
    held = seed['position']
    out = r5.ladder(row, seed, fee, slip)
    last = 5 if (held['r5'] if held else row['plan']).get('policy') in SIXTH else 6
    return dict(out, buys=[b for b in out['buys'] if b['stage'] <= last])


def exits(plan, *, anchor=None, **have):
    out = r5.exits(plan, **have)
    return dict(out, stop=sixth(plan, anchor)) if plan.get('policy') in SIXTH else out


def above(days, sealed, closes):
    """The rule of R6A in the Policy Lab (above_mean). `days` are the sessions before today. Sealed ones are left out."""
    window = [n for n, day in enumerate(days) if day not in sealed][-MEAN:]
    if len(window) < MEAN or window[-1] != len(days)-1 or any(days[n] not in closes for n in window):
        return None
    values = [closes[days[n]] for n in window]
    if any(b-a == 1 and abs(y/x-1) > JUMP for a, b, x, y in zip(window, window[1:], values, values[1:])):
        return None
    return values[-1]*MEAN > sum(values)


def above_average(ticker, day, at):
    """True, False, or None when a close is missing or old."""
    from tools import db1
    from tools.swing_policy import lab
    seen = instant(at.isoformat())
    with db1.connect() as db:
        calendar, sealed, _ = lab.sessions(db, ticker, at)
        days, found = [s['date'] for s in calendar if s['date'] < day], None
        for bars in (lambda: {}, lambda: lab.minutes(db, ticker, seen)):     # the minutes only for a day without a daily bar
            if found is None:
                found = above(days, sealed, {d: row[2] for d, row in lab.daily(db, ticker, seen, bars()).items()})
    return found
