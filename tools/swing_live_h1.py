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


def view(state, day):
    """The two sides for the pages, or the money of a core that is still to be bought today. Nothing without a core.

    `way`: this session runs under an approval of H1. `rest`: the amount whose parts R10 buys today.
    """
    today = bool(state.session and state.session['date'] == day)
    way = dict(way='H1') if today and state.session.get('way') else {}
    if not mixed(state):
        return way
    core, turn = (state.position or {}).get('core'), traded(state.position)
    rest = dict(rest=side(state).session['capitalCap']) if today else {}
    if not core:
        return dict(way, core=dict(qty=0, money=state.session['coreCash'], off=state.core_off, **rest)) if today else way
    return dict(way, core=dict(qty=core['qty'], price=core['paid']/core['qty'], entry=core['entry'], **rest),
                **(dict(turn=dict(qty=turn['qty'], avg=turn['avg'], entry=turn['entry'])) if turn else {}))


def told(cash, price, held=None, other=False, part=CORE):
    """The approval screen: what H1 does differently from R10. `held` is the number of core shares that exist already.

    `other`: shares of another policy are left, and the core waits until they are gone.
    """
    way = f'기본 보유({part}%)'
    return [
        'H1은 R10에 "기본 보유"를 더한 방식입니다. 달라지는 것은 다음과 같습니다.',
        *([f'- 기본 보유 {held}주가 이미 있습니다. 그대로 들고 가고 새로 더 사지 않습니다.'] if held else [
            f'- 승인 뒤 첫 거래일, 장 시작 {AFTER_OPEN}분 뒤에 이 종목 기준 금액의 {part}%만큼을 그때의 시장 가격(가장 싼 매도 가격)에 바로 삽니다. 싼 자리를 기다리지 않습니다.',
            '- 그날 다 사지 못한 나머지는 더 사지 않습니다. 한 주도 사지 못했으면 다음 거래일에 다시 합니다. AI가 쉬라고 한 날과 새 매수를 멈춘 날에는 사지 않습니다.']),
        f'- {way}는 프로그램이 절대 팔지 않습니다. 이익이 나도, 손실이 나도, 누적 손실 한도에 닿아도 그대로 둡니다. 나중에 채우거나 줄이지도 않습니다.',
        '- 기본 보유를 파시려면 증권사 앱에서 직접 파셔야 합니다. 그러면 프로그램이 멈추고, 직접 판 것을 기록한 뒤 다시 승인하셔야 합니다.',
        f'- 나머지 {100-part}%는 아래의 R10 규칙대로 나누어 사고팝니다. 아래에 적힌 몫의 100%는 기본 보유의 돈을 뺀 금액입니다. 파는 가격은 나누어 산 주식만의 평균 단가로 셉니다.',
        '- 가격이 오를 때에는 더 벌고, 내릴 때에는 더 깊이 잃습니다. 누적 손실 한도에 더 빨리 닿을 수 있고, 닿으면 새 매수가 멈춥니다.',
        '- 나중에 R10으로 다시 승인하셔도 기본 보유는 팔지 않고 들고 갑니다. 기본 보유가 있는 동안에는 R10과 H1만 승인할 수 있습니다.',
        '- 액면분할이나 권리락이 있으면 기본 보유가 남아 있는 한 이 종목은 더 사지도 팔지도 않습니다.',
        '- R10보다 낫다고 입증된 방식이 아닙니다.',
        *(['- 다른 방식으로 산 주식이 남아 있는 동안에는 기본 보유를 사지 않습니다. 그 주식을 다 판 다음 거래일에 삽니다.'] if other else []),
        *(['- 지금 한 주 값이 기본 보유의 몫보다 비쌉니다. 이대로는 기본 보유를 사지 못하고, 그 몫은 쓰지 않고 남겨 둡니다.'] if not held and price > cash else [])]
