"""R5: the morning AI session sets the whole ladder. This file turns its saved plan into orders and exits.

The plan is written once before the open and is not asked again. A position keeps the plan of its entry day, stored
with the fills in the ledger, until it is closed. A later plan can only stop further buys. No plan means no new buys;
exits never depend on a new plan.
"""
from datetime import datetime
import math
from pathlib import Path

from mi_service.store import digest, instant, local_day, require
from tools import selected_paper
from tools.oci_preopen import tick

R5 = 'r5'
HOME = Path.home()/'.local/state/prism-r5'
READY = 'T08:50:00+09:00'
RECIPE = 'mhl/2/2/own/none/c10/six/both'    # source/first dip/gap/weights/targets/hold/stop/veto, chosen in docs/R5_POLICY_ko.md
FIELDS = {'version', 'policy', 'ticker', 'date', 'completed', 'priorClose', 'status', 'levels', 'weights', 'targets',
          'stop', 'stopFrom', 'hold', 'exitAt', 'veto', 'recipe', 'sources', 'packet'}
KEEP = ('levels', 'weights', 'targets', 'stop', 'stopFrom', 'hold', 'exitAt')


def number(value, low, high):
    return type(value) in (int, float) and math.isfinite(value) and low <= value <= high


def validate(plan, ticker, day):
    """Reject the whole plan on any doubt. Nothing here is repaired or filled in."""
    require(set(plan) == FIELDS and plan['version'] == 1 and plan['policy'] == R5)
    require(plan['ticker'] == ticker and plan['date'] == day == local_day(plan['completed']))
    require(plan['recipe'] == RECIPE)       # a plan of an older version is not what the user approved
    require(instant(plan['completed']) < instant(day+READY))
    require(type(plan['priorClose']) in (int, float) and plan['priorClose'] == int(plan['priorClose']) > 0)
    require(plan['status'] in ('ALLOW', 'WAIT') and type(plan['veto']) is bool)
    check_terms(plan)
    return plan


def check_terms(p):
    levels, weights, targets = p['levels'], p['weights'], p['targets']
    require(len(levels) == len(weights) == 6 and all(number(x, 1, 90) for x in levels) and levels == sorted(set(levels)))
    require(all(type(w) is int and 1 <= w <= 100 for w in weights) and sum(weights) <= 100)
    require(len(targets) in (0, 3) and all(number(x, .5, 29) for x in targets) and targets == sorted(set(targets)))
    require(number(p['stop'], 2, 15) and p['stopFrom'] in (1, 6))
    require(type(p['hold']) is int and 2 <= p['hold'] <= 10 and p['exitAt'] in ('open', 'close'))


def limit(price, up=False):
    """researchLimit() of the paper engine. A floating-point artefact must not move an exact limit one tick."""
    step = tick(price)
    units = price/step
    near = math.floor(units+.5)
    return (near if abs(units-near) < 1e-10 else math.ceil(units) if up else math.floor(units))*step


def path(ticker, day):
    return HOME/ticker/day/'plan.json'


def saved(ticker, day):
    """Today's plan, or None when there is none. A damaged one raises."""
    file = path(ticker, day)
    if not file.exists():
        return None
    return validate(selected_paper.read(file), ticker, day)


def decision(cfg, at, session):
    day = at.date().isoformat()
    plan = saved(cfg.ticker, day)
    if plan is None or instant(plan['completed']) > instant(at.isoformat()):
        return None
    allow = plan['status'] == 'ALLOW'
    if allow and plan['veto']:
        # The other morning session searches the web. Its warning blocks new buys; its absence does not.
        other = selected_paper.opinion(selected_paper.HOME, cfg.ticker, day, at)
        allow = not (other and (other['answer']['action'] == 'AVOID' or other['answer']['risk'] == 'HIGH'))
    return dict(date=day, priorCompleteClose=plan['priorClose'], allow=allow, plan={k: plan[k] for k in KEEP},
                key=digest(plan))


def ladder(row, seed, fee, slip):
    """Resting buys for the stages that are not filled yet, sized like R4: percent of marked equity, cash permitting."""
    held = seed['position']
    plan = held['r5'] if held else row['plan']
    check_terms(plan)
    prior = row['priorCompleteClose']
    anchor = held['anchor'] if held else prior
    cash, equity, buys = seed['cash'], seed['cash']+seed['shares']*prior, []
    require(math.isfinite(equity) and equity >= 0)
    for i in range(held['stage'] if held else 0, 6) if row['allow'] and not (held and held['sold']) else ():
        price = limit(anchor*(1-plan['levels'][i]/100))
        if not prior*.7 <= price <= prior:      # the exchange refuses a price below the daily limit
            break
        unit = price*(1+fee+slip)
        qty = int(min(cash, equity*plan['weights'][i]/100)//unit)
        if not qty:
            break
        buys.append(dict(stage=i+1, limit=price, qty=qty))
        cash -= unit*qty
    return dict(signal=int(row['allow']), anchor=anchor, weights=plan['weights'], buys=buys, r5=plan)


def exits(plan, *, avg, qty, stage, sold, age):
    check_terms(plan)
    n = len(plan['targets'])
    i = min(sold, n-1)      # shares left over from a partly filled last target keep that target
    # A sale missed on the last day is made at the first chance of the next one, before any further buy.
    # Six decimals: 7% below 140,000 must be 130,200 and not 130,199.99999999999.
    return dict(stop=round(avg*(1-plan['stop']/100), 6) if stage >= plan['stopFrom'] else None,
                lastDay=age+1 >= plan['hold'], atOpen=plan['exitAt'] == 'open' or age+1 > plan['hold'],
                target=dict(stage=i+1, price=limit(avg*(1+plan['targets'][i]/100), True),
                            qty=math.ceil(qty/(n-i))) if n else None)
