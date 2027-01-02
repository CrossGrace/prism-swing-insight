"""What the pages, the messages and the approval screen say about H1. Nothing here decides an order.

The rules are in swing_live_h1.py. An approval of H1 is bound to that file, but not to this one, so a word can change here
without ending an approval.
"""
from tools.swing_live_a1 import LATE_HIGHEST
from tools.swing_live_h1 import AFTER_OPEN, CORE, mixed, need, orders, side, traded


# The approval screen of R10 while a core is held: before its rules, and in place of what it says about other ways.
STAYS = '기본 보유는 팔지 않고 그대로 둡니다. 아래는 나누어 산 주식의 규칙입니다.', '기본 보유가 있는 동안에는 R10과 H1K20만 승인하실 수 있습니다.'


def bought(state):
    """The line of the messages about the core that was bought today. Its quantity is only on the pages."""
    mine = orders(state)
    if not any(o.filled for o in mine):
        return []
    some = need(state, 0) or any(o.rest for o in mine)
    return [f"기본 보유를 {'일부 ' if some else ''}샀습니다. 프로그램이 팔지 않습니다."]


def view(state, day):
    """The two sides for the pages, or the money of a core that is still to be bought today. Nothing without a core.

    `way`: this session runs under an approval of H1. `rest`: the amount whose parts R10 buys today.
    """
    today = bool(state.session and state.session['date'] == day)
    way = dict(way='H1K20') if today and state.session.get('way') else {}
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
        'H1K20은 R10에 "기본 보유"를 더한 방식입니다. 달라지는 것은 다음과 같습니다.',
        *([f'- 기본 보유 {held}주가 이미 있습니다. 그대로 들고 가고 새로 더 사지 않습니다.'] if held else [
            f'- 승인 뒤 첫 거래일, 장 시작 {AFTER_OPEN}분 뒤에 이 종목 기준 금액의 {part}%만큼을 그때의 시장 가격(가장 싼 매도 가격)에 바로 삽니다. 싼 자리를 기다리지 않습니다. '
            f'지금 계좌로 셈하면 약 {cash:,}원이고, 실제 금액은 그날 아침에 다시 정합니다.',
            '- 그날 다 사지 못한 나머지는 더 사지 않습니다. 한 주도 사지 못했으면 다음 거래일에 다시 합니다. AI가 쉬라고 한 날과 새 매수를 멈춘 날에는 사지 않습니다.',
            f'- 가격이 상한가에 가까우면(전 거래일 종가보다 {LATE_HIGHEST*100-100:.1f}% 이상 오르면) 그날은 사지 않고 다음 거래일에 삽니다.']),
        f'- {way}는 프로그램이 절대 팔지 않습니다. 이익이 나도, 손실이 나도, 누적 손실 한도에 닿아도 그대로 둡니다. 나중에 채우거나 줄이지도 않습니다.',
        '- 기본 보유를 파시려면 증권사 앱에서 직접 파셔야 합니다. 그러면 프로그램이 멈추고, 직접 판 것을 기록한 뒤 다시 승인하셔야 합니다.',
        f'- 나머지 {100-part}%는 아래의 R10 규칙대로 나누어 사고팝니다. 아래에 적힌 몫의 100%는 기본 보유의 돈을 뺀 금액입니다. 파는 가격은 나누어 산 주식만의 평균 단가로 셉니다.',
        '- 가격이 오를 때에는 더 벌고, 내릴 때에는 더 깊이 잃습니다. 누적 손실 한도에 더 빨리 닿을 수 있고, 닿으면 새 매수가 멈춥니다.',
        '- 나중에 R10으로 다시 승인하셔도 기본 보유는 팔지 않고 들고 갑니다. 기본 보유가 있는 동안에는 R10과 H1K20만 승인할 수 있습니다.',
        '- 액면분할이나 권리락이 있으면 기본 보유가 남아 있는 한 이 종목은 더 사지도 팔지도 않습니다.',
        '- R10보다 낫다고 입증된 방식이 아닙니다.',
        *(['- 다른 방식으로 산 주식이 남아 있는 동안에는 기본 보유를 사지 않습니다. 그 주식을 다 판 다음 거래일에 삽니다.'] if other else []),
        *(['- 지금 한 주 값이 기본 보유의 몫보다 비쌉니다. 이대로는 기본 보유를 사지 못하고, 그 몫은 쓰지 않고 남겨 둡니다.'] if not held and price > cash else [])]
