"""H1: R10 with CORE percent of the money of a stock in shares that are bought once and that this program never sells.

The policy stays r10. An approval with core=20 is H1, and only then is it bound to this file as well.

1. On the first session under the approval, from AFTER_OPEN minutes after the open on, the core is bought at the best ask.
   What the day leaves over is not bought later, but a day without a single share is repeated.
2. position['qty'] and position['avg'] stay those of the whole stock, as the broker counts them. position['core'] and
   position['turn'] tell the two sides apart. traded() gives the side that R10 buys and sells, side() its whole day.
3. Whoever applies a rule of R10 asks side() or traded(). Whoever counts shares or compares with the broker does not.

Without core shares and without a core to buy both return what they were given, so R10 stays as it is.
"""
from dataclasses import replace
from datetime import datetime
import os

CORE = 20           # percent of the amount of the day on which the core is bought
AFTER_OPEN = 10     # minutes
REASON = 'CORE'     # of the order that buys it
STAGE = 0           # of that order. The places of R10 begin with 1.


def traded(position):
    """The position without the core: the very same object if there is none, None if nothing else is held."""
    core = position and position.get('core')
    if not core:
        return position
    qty = position['qty']-core['qty']
    if qty <= 0:
        return None
    return dict({k: v for k, v in position.items() if k not in ('core', 'turn')}, qty=qty, **position['turn'])


def mixed(state):
    """Whether a core is held, or is to be bought in this session."""
    return bool(state.position and state.position.get('core') or state.session and state.session.get('coreCash'))


def orders(state):
    """The buys of the core of this session."""
    return [o for o in state.orders.values() if o.reason == REASON]


def side(state):
    """What the rules of R10 look at: the state as if the core and its money were not there."""
    if not mixed(state):
        return state
    s, p = state.session, traded(state.position)
    base = s['cash']-s.get('coreCash', 0)
    # What the core leaves of its money is not used today. `placesCash` can allow less than there is.
    cash = state.cash-s.get('coreCash', 0)+sum(o.amount for o in orders(state))*(1+s['fee'])
    money = max(0, cash-max(0, s['cash']-s.get('placesCash', s['cash'])))
    return replace(state, position=p, cash=money, session=dict({k: v for k, v in s.items() if k != 'placesCash'},
                                                               cash=money+base-cash, capitalCap=base),
                   orders={key: o for key, o in state.orders.items() if o.reason != REASON})


def wanted(arm, position):
    """Whether the core is bought under this amount of the day: none is there, and the other shares are those of R10."""
    from tools.swing_live_a1 import R10
    return bool(arm and arm.get('core') and arm['policy'] == R10 and (
        not position or not position.get('core') and position.get('r5', {}).get('policy') == R10))


def core_cash(arm, cash, places=None):
    """The money of the core: its part of the amount of the day, as far as the cash of this stock goes."""
    return max(0, int(min(cash, arm['capitalCap']*arm['core']/100, cash if places is None else places)))


def need(state, ask):
    """How many shares of the core are missing at this ask.

    The highest limit of the day decides how many there are. So a falling price buys no more than was ordered at first.
    """
    s, mine = state.session, orders(state)
    unit = max([ask, *(o.limit for o in mine)])*(1+s['fee']+s['slip'])
    return max(0, int(s['coreCash']//unit)-sum(o.filled+o.rest for o in mine))


def waited(root, day, name, clock, policy):
    """swing_live_a1.waited() without the core. Without any core both give the same answer."""
    from tools.swing_live_a1 import LATE_DAY
    from tools.swing_live_approval import STANDING
    from tools.swing_live_ledger import BUY, Ledger, books, control
    count = 0
    try:
        ended, given = None, datetime.fromisoformat(control(root/STANDING[policy])['at'])
        if os.path.lexists(root/'revoked.json'):
            ended = datetime.fromisoformat(control(root/'revoked.json')['at'])
        for folder in books(root, before=day):
            s = Ledger(folder, name, clock).state
            if not s.session:
                continue
            at, mine = datetime.fromisoformat(s.session['at']), [o for o in s.orders.values() if o.reason != REASON]
            if (at < given or ended and at <= ended or s.session['policy'] != policy or traded(s.session['position'])
                    or traded(s.position) or any(o.filled for o in mine)):
                break
            count += any(o.side == BUY and o.stage == 1 and o.state in ('accepted', 'partially_filled', 'filled', 'cancelled')
                         for o in mine)
            if count >= LATE_DAY-1:
                break
    except Exception:
        return None
    return count


def holding(root, clock):
    """Whether the last session of this stock left shares that R10 or A1 adds to without a plan of the morning."""
    from tools.swing_live_a1 import holds
    from tools.swing_live_symbols import history
    state = history(root, clock)[0]
    return bool(state) and holds(traded(state.position))
