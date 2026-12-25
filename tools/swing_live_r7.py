"""R7: most of the money at the first price, and shares that are ahead may stay. The rest is the morning plan of R5 and two rules of R6.

1. Five buys with the fixed money below instead of the weights of the morning session.
2. As in R6 the sixth price sells everything, on every day of the holding time.
3. From FIRST_LOOK on, every close asks whether the shares are ahead after costs. If so they stay, otherwise the closing
   auction sells them. On LAST_DAY everything goes, by the last-day rule of R6. After FIRST_LOOK nothing more is bought.

The days count from the day of the first buy, which is day 1. The 200-day average of R6 is not used.
"""
from tools import swing_live_r5 as r5, swing_live_r6 as r6
from tools.swing_live_r6 import R7

MONEY = (14, 3, 3, 3, 3)        # percent of the marked equity at the start of the day. Another size is a change of this line.
FIRST_LOOK = 10
LAST_DAY = 40
LESS = .00222                   # what the close pays less than the last price before it, as in the study


def decision(cfg, at, session):
    row = r5.decision(cfg, at, session)
    # The checks of R5 want six weights. The sixth is never bought, so its number means nothing.
    return row and dict(row, plan=dict(row['plan'], policy=R7, weights=[*MONEY, 1], targets=[], hold=FIRST_LOOK, exitAt='close'))


def exits(plan, *, age, **have):
    """`look` is a day whose close decides. `full` ends the buys."""
    out, day = r6.exits(plan, age=age, **have), age+1
    return dict(out, lastDay=day >= LAST_DAY, atOpen=day > LAST_DAY, look=FIRST_LOOK <= day < LAST_DAY,
                full=day > FIRST_LOOK) if plan.get('policy') == R7 else out


def ahead(position, price, fee, tax):
    """Whether selling at the close would bring back more than the shares cost, with every fee and tax."""
    qty = position['qty']
    return qty*price*(1-LESS)*(1-fee-tax) > qty*position['avg']*(1+fee)
