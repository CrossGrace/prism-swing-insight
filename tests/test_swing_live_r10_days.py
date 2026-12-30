"""R10 through the real program: the lines of the session, orders, sales, limits and approvals, on the pretend accounts
of the A1 tests. Made-up prices and lines, no network, model or approval file.
"""
from dataclasses import replace
import sys

import pytest

from tests.test_swing_live_a1_days import (  # noqa: F401
    FIRST, LAST, RISE, TOUCH, UNTIL, alerts, bought, buys, close_of_yesterday, end, in_vain, morning, pair, placed, run_to, session, unlimited)
from tests.test_swing_live_executor import market  # noqa: F401
from tests.test_swing_live_first_days import days, missed, morning as whole_morning, trade  # noqa: F401
from tests.test_swing_live_many import NEXT, OCI, SL, THIRD, world  # noqa: F401
from tests.test_swing_live_r5 import DAY, r5_market  # noqa: F401
from tests.test_swing_live_r6 import SIXTH, account, resting, sales  # noqa: F401
from tests.test_swing_live_r7 import remembered  # noqa: F401
from tools import swing_live_approval as approval, swing_live_executor as live, swing_live_many as many
from tools import swing_live_a1 as a1, swing_live_r5 as r5, swing_live_r10 as r10
from tools.swing_live_ledger import BUY, control


@pytest.fixture(autouse=True)
def chart(close_of_yesterday, monkeypatch):
    """The lines of today, set by a test. None: the store cannot be read."""
    class Chart(dict):
        asked = 0

        def __call__(self, ticker, day, at, prior):
            self.asked += 1
            if not self:
                raise OSError()
            return dict(close=prior, width=10, values={**dict.fromkeys(r10.LINES), **self}, why={})
    out = Chart()
    monkeypatch.setattr(r10, 'lines', out)
    return out


PARTS = r10.parts_of(OCI)


def three(price):
    return dict(ma20=price, fan=price-100, base=price-200)


def held(account, price=TOUCH, **more):
    """The first day: the first part of the money at the first price of the plan."""
    ex = morning(account, approve='r10', **more)
    account.market.tick(ex, price)
    assert ex.s.position['stage'] == 1 and not resting(ex)
    account.close(ex, price)
    return ex


def due(ex):
    """The orders of this morning by the rule itself."""
    s = ex.s.session
    return [(b['stage'], b['limit'], b['qty']) for b in r10.places(
        s['position'], s['priorClose'], s['placesCash'], s['fee'], s['slip'], s['lines']) if b['qty']]


# The first buy

def test_the_first_buy_is_its_part_at_the_place_of_three_kinds_of_lines(account, chart):
    chart.update(three(175000))
    ex = morning(account, approve='r10')
    unit = 1+ex.s.session['fee']+ex.s.session['slip']
    assert buys(ex) == [(1, 175000, int(3_000_000//(175000*unit)))] and ex.ledger.book == 'LIVE/r5'
    assert control(ex.folder/'status.json')['firstBuy'] == dict(day=1, price=175000, by='THREE')
    account.market.tick(ex, 174900)
    p = ex.s.position
    assert p['steps'] == [[1, 17, 2975000]] and p['r5'] == dict(policy='r10', levels=[2.0], parts=[30, 9, 10, 11, 12, 14, 14], amount=10_000_000, by='THREE')
    account.market.tick(ex, 164600)
    assert not ex.s.open() and not sales(ex) and ex.levels(ex.s)['stop'] is None


@pytest.mark.parametrize('lines,price,by', [(dict(ma20=175000, fan=174000), 175000, 'TWO'), (dict(ma20=175000), FIRST, 'AI'), ({}, FIRST, 'NONE'),
                                            (dict(ma20=150000, fan=149500, base=149000), FIRST, 'AI')])      # too deep for a day
def test_fewer_lines(account, chart, lines, price, by):
    chart.update(lines)
    ex = morning(account, approve='r10')
    assert buys(ex)[0][:2] == (1, price) and control(ex.folder/'status.json')['firstBuy']['by'] == by


@pytest.mark.parametrize('plan', ['WAIT', None])
def test_no_first_buy_without_a_yes_of_the_morning(account, chart, plan):
    chart.update(three(181000))
    ex = morning(account, approve='r10', plan=plan)
    account.market.tick(ex, TOUCH)
    assert not ex.s.orders and not ex.s.qty


def test_a_restart_keeps_the_lines_of_the_morning(account, chart):
    chart.update(three(175000))
    ex = morning(account, approve='r10')
    order, asked = buys(ex), chart.asked
    chart.update(three(160000))
    ex = account.start()
    account.market.tick(ex, 182600)
    assert buys(ex) == order and chart.asked == asked and ex.s.session['lines']['values']['ma20'] == 175000


def test_the_third_day_buys_its_part_near_the_close(account):
    in_vain(account, 1, 2, approve='r10')
    ex = morning(account, session(3), 182600)
    assert control(ex.folder/'status.json')['firstBuy'] == dict(day=3, price=FIRST, by='NONE')
    run_to(account, ex, UNTIL, '15:15:00', '15:15:02', '15:15:04', '15:15:20')
    (price, qty), = bought(ex)
    assert ex.s.late and price > RISE and 2_800_000 < price*qty <= 3_000_000 and ex.s.position['r5']['amount'] == 10_000_000
    account.close(ex, RISE)
    assert [n for n, *_ in buys(morning(account, session(4), RISE))][:2] == [2, 3]


# The places

def test_the_places_with_and_without_lines(account, chart):
    held(account)
    chart.update(ma20=170000, base=160000)
    ex = morning(account, session(2), 176000)
    assert buys(ex) == due(ex) and [b[1] for b in buys(ex)[:3]] == [170000, 160000, 148800]
    account.close(ex, 176000)
    chart.clear()
    ex = morning(account, session(3), 176000, plan=None)          # no plan and no lines: the shares are still added to
    assert buys(ex) == due(ex) and [b[1] for b in buys(ex)[:2]] == [166300, 154600]
    account.market.tick(ex, 160000)
    assert ex.s.position['stage'] == 2 and ex.s.position['steps'][1][2]/ex.s.position['steps'][1][1] == r10.last_buy(ex.s.position)
    account.close(ex, 160000)
    last = r10.last_buy(ex.s.position)
    ex = morning(account, session(4), 160000)
    assert buys(ex) == due(ex) and buys(ex)[0][:2] == (3, r5.limit(last*.93))


def test_the_page_shows_the_places_that_are_ordered_today(account):
    held(account)
    ex = morning(account, session(2), 176000)
    placed(account, ex, 160000)
    p, ahead = ex.s.position, ex.s.plan['buys'][1:]
    assert p['stage'] == 2 and r10.last_buy(p) < ex.s.plan['buys'][0]['limit']         # filled below its limit
    shown = {x['stage']: x for x in control(ex.folder/'status.json')['position']['a1']['places']}
    assert [(o.stage, o.limit) for o in ex.s.open('buy')] == [(b['stage'], b['limit']) for b in ahead]
    assert ahead and all(shown[b['stage']]['price'] == b['limit'] and b['limit']*b['qty'] <= shown[b['stage']]['money'] < b['limit']*(b['qty']+1) for b in ahead)
    # A place without an order counts from the one above it. Without a plan of today all of them are worked out.
    state = replace(ex.s, plan=dict(ex.s.plan, buys=ahead[:1]))
    first, below = [x for x in r10.view(state, ex.day)['places'] if x['stage'] > 2][:2]
    assert first['price'] == ahead[0]['limit'] and below['price'] == r5.limit(first['price']*.93)
    fresh = r5.limit(r10.last_buy(p)*.93)
    assert fresh != ahead[0]['limit']
    for old in (r10.view(state, '2099-01-01'), r10.view(replace(state, plan=None), ex.day)):
        assert next(x for x in old['places'] if x['stage'] == 3)['price'] == fresh


def test_a_crash_fills_several_places_and_the_money_never_goes_over_its_part(account, unlimited):
    held(account)
    for n, price in enumerate((150000, 120000, 100000, 80000, 70000), 2):
        ex = morning(account, session(n), price)
        assert placed(account, ex, price)[:1] == due(ex)[:1] or not due(ex)
        p = ex.s.position
        assert sum(paid for *_, paid in p['steps'])*(1+ex.s.session['fee']) <= sum(PARTS[:p['stage']])*100_000
        account.close(ex, price)
        if p['stage'] == 7:
            break
    assert ex.s.position['stage'] == 7 and ex.s.cash < 400_000, ex.s.cash
    account.broker.begin(0)     # what is left would pay a share at the next places
    ex = morning(account, session(7), 70000)
    account.close(ex, 70000)
    account.broker.begin(3_000_000)
    ex = morning(account, session(8), 70000)
    assert [n for n, *_ in due(ex)] == [8, 9, 10] and placed(account, ex, 70000) == due(ex)
    for n, price in ((8, 50000), (9, 45000)):
        ex = ex if n == 8 else morning(account, session(n), price)
        for _ in range(3):
            account.market.tick(ex, price)
        account.close(ex, price)
    account.broker.begin(3_000_000)
    assert ex.s.position['stage'] == 10 and not buys(morning(account, session(10), 45000)) and not sales(ex)


def test_a_withdrawal_makes_the_orders_smaller(account):
    held(account)
    account.broker.begin(1_500_000)
    ex = morning(account, session(2), 176000)
    s = ex.s.session
    assert buys(ex) == due(ex) and sum(q*p for _, p, q in buys(ex))*(1+s['fee']) <= 1_500_000


# The parts

def test_shares_from_before_the_parts_were_written_keep_the_old_ones(account, monkeypatch):
    """The version before OWN wrote a plan without parts and bought a tenth. The next morning runs this version."""
    def before(cfg, at, session):
        row = a1.decision(cfg, at, session)
        return row and dict(row, plan=dict(row['plan'], policy='r10'))
    with monkeypatch.context() as old:
        old.setattr(r10, 'decision', before)
        held(account)
    ex = morning(account, session(2), 176000)
    s, p = ex.s.session, ex.s.position
    assert 'parts' not in p['r5'] and 800_000 < p['steps'][0][2] <= 1_000_000
    place = r10.places(p, 176000, s['placesCash'], s['fee'], s['slip'], None)[0]
    assert place['money'] == pytest.approx(2_100_000-p['steps'][0][2]*(1+s['fee'])) and buys(ex) == due(ex)


def test_the_version_before_reads_a_plan_with_parts_and_neither_stops_nor_sells(account, monkeypatch, unlimited):
    held(account)
    monkeypatch.setattr(r10, 'parts', lambda plan: r10.PARTS)       # it counted every plan by these
    monkeypatch.setattr(r10, 'OWN', {})
    for n, price in ((2, 176000), (3, 150000), (4, 130000), (5, 110000)):
        ex = morning(account, session(n), price)
        placed(account, ex, price)
        s = ex.s
        assert not s.halt and not s.hits and not sales(ex) and not s.exit and ex.levels(s)['stop'] is None
        assert control(ex.folder/'status.json')['position']['a1']['policy'] == 'r10'
        account.close(ex, price)
    assert ex.s.position['stage'] > 1 and ex.s.position['r5']['parts'] == list(PARTS)
    assert sum(paid for *_, paid in ex.s.position['steps']) <= 10_000_000


def test_only_oci_has_its_own_parts(world, pair):  # noqa: F811
    pair.start((50, 'r10'), (50, 'r10'))
    end(world)
    for ticker, first in ((OCI, 30), (SL, 10)):
        s = world.book(ticker).state
        terms = s.position['r5']
        assert terms['parts'] == list(r10.parts_of(ticker)) and terms['parts'][0] == first
        most = terms['amount']*first/100
        assert most-world.prices[ticker]*1.1 < s.position['steps'][0][2] <= most


# The sales

def test_the_sale_in_three_parts_and_more_buys_between(account):
    held(account)
    ex = morning(account, session(2), 180000)
    qty, first = ex.s.qty, ex.levels(ex.s)['target']
    assert first['qty'] == -(-qty//3) and resting(ex)
    for _ in range(4):
        account.market.tick(ex, first['price']+500)
    assert ex.s.qty == qty-first['qty'] and ex.s.position['sold'] == 1 and not ex.s.open('sell')
    account.market.tick(ex, 180000)
    account.market.tick(ex, 180000)
    assert [n for n, _ in resting(ex)][:2] == [2, 3] and 'SELLING' not in ex.buy_blocks(600)       # the places go on
    assert ex.levels(ex.s)['target']['price'] > first['price']
    account.market.tick(ex, 165000)
    assert ex.s.position['stage'] == 2 and ex.s.position['sold'] == 0 and ex.levels(ex.s)['target']['stage'] == 1
    account.close(ex, 165000)
    ex = morning(account, session(3), 180000)
    for _ in range(12):
        account.market.tick(ex, 228000)
    assert [o.stage for o in sales(ex)] == [1, 2, 3] and not ex.s.qty and ex.s.exited and not ex.s.open()
    account.close(ex, 228000)
    ex = morning(account, session(4), 182600)
    assert ex.waited() == 0 and [n for n, *_ in buys(ex)] == [1]


def test_no_buys_while_a_sale_is_out(account):
    held(account)
    ex = morning(account, session(2), 180000)
    price = ex.levels(ex.s)['target']['price']
    for _ in range(3):
        account.market.tick(ex, price, bidQty1=1 if not sales(ex) else 0)
    assert ex.s.open('sell') and 'SELLING' in ex.buy_blocks(600) and not ex.s.open(BUY)


def test_nothing_else_sells(account, unlimited):
    held(account)
    for n in (2, 11, 41, 130):
        ex = morning(account, session(n), 176000, plan=None)
        for clock in ('09:30:00', '15:10:01', '15:19:02'):
            account.at(ex, clock, 171000)
        account.close(ex, 171000)
        assert not sales(ex) and not ex.s.exit and ex.s.qty


# The limits

def test_the_total_limit_keeps_the_shares_and_a_new_approval_goes_on(account):
    held(account)
    for n, price in enumerate((140000, 115000), 2):
        ex = morning(account, session(n), price)
        for _ in range(4):
            account.market.tick(ex, price)
        account.close(ex, price) if n == 2 else None
    for _ in range(3):
        account.market.tick(ex, 90000)
    status = control(ex.folder/'status.json')
    assert 'TOTAL' in ex.s.hits and not ex.s.open() and not sales(ex) and status['position']['a1']['totalLoss'] == 'TODAY'
    assert 'R10O1으로 산 주식은 팔지 않고' in alerts(account)['live.limit']
    account.close(ex, 90000)
    stage, amount = ex.s.position['stage'], ex.s.position['r5']['amount']
    account.market.now = account.market.now.replace(hour=8, minute=20)+(live.datetime.fromisoformat(session(4))-live.datetime.fromisoformat(session(3)))
    account.market.quote(90000)
    account.confirm('r10', 'approve', '010060 R10 상시 재승인')
    ex = morning(account, session(4), 90000)
    # Every place is above the price of today, so an order fills at once: see placed().
    orders = placed(account, ex, 90000)
    assert not ex.s.hits and orders == due(ex) and orders[0][0] == stage+1 and ex.s.position['r5']['amount'] == amount


def test_after_a_split_the_shares_are_neither_added_to_nor_sold(account):
    held(account)
    ex = morning(account, session(2), 178800)
    account.market.tick(ex, 35800, changePct=0)
    account.market.tick(ex, 35800, changePct=0)
    status = control(ex.folder/'status.json')['position']['a1']
    assert ex.s.hits == ['REBASED'] and not ex.s.open() and ex.levels(ex.s)['target'] is None
    assert status['rebased'] == 'TODAY' and len(status['places']) == len(ex.s.position['steps'])      # none ahead
    account.close(ex, 35800)
    ex = morning(account, session(3), 35800)
    for price in (30000, 700000):
        account.market.tick(ex, price)
    assert ex.s.hits == ['REBASED'] and not ex.s.orders and ex.s.qty


@pytest.mark.parametrize('other,kept', [('r7', False), ('a1', True)])
def test_two_stocks_share_the_limit(world, pair, other, kept):  # noqa: F811
    pair.start((20, other), (80, 'r10'))
    end(world)
    assert world.held[OCI] and world.held[SL]
    for day in (NEXT, THIRD, LAST):
        pair.following(day)
        world.at('09:01:00', world.move, SL, r5.limit(world.prices[SL]*.72))
        end(world, '09:03:00', '09:04:00', '09:05:00')
        if 'TOTAL' in world.book(SL).state.hits:
            break
    assert all('TOTAL' in world.book(t).state.hits for t in (OCI, SL)) and world.held[SL] and bool(world.held[OCI]) == kept


# Other ways

def test_shares_of_r7_end_by_r7_after_r10_is_approved(account):
    ex = morning(account, approve='r7')
    account.market.tick(ex, TOUCH)
    account.close(ex, TOUCH)
    ex = morning(account, session(2), TOUCH, approve='r10')
    assert ex.policy == 'r10' and ex.s.position['r5']['policy'] == 'r7' and ex.levels(ex.s)['stop'] == SIXTH and 'lines' not in ex.s.session
    for _ in range(3):
        account.market.tick(ex, SIXTH-1000)
    assert not ex.s.qty and {o.reason for o in sales(ex)} == {'STOP'}


@pytest.mark.parametrize('other', ['r7', 'a1', 'r6'])
def test_shares_of_r10_stay_under_r10(account, chart, other):
    held(account)
    chart.update(ma20=170000)
    ex = morning(account, session(2), 176000, approve=other)
    assert ex.policy == other and buys(ex) == due(ex) and buys(ex)[0][:2] == (2, 170000) and ex.levels(ex.s)['stop'] is None
    shown = control(ex.folder/'status.json')['position']['a1']
    assert shown['policy'] == 'r10' and shown['keeps'] is True and shown['gain'] == 10
    account.market.tick(ex, 169000)
    assert ex.s.position['stage'] == 2 and not sales(ex)


def test_shares_of_a1_stay_under_a1_after_r10_is_approved(account, chart):
    chart.update(three(175000))
    ex = morning(account, approve='a1')
    account.market.tick(ex, TOUCH)
    account.close(ex, TOUCH)
    ex = morning(account, session(2), 170000, approve='r10')
    assert ex.levels(ex.s)['target']['price'] > 500000 and buys(ex)[0][1] == 166300 and 'lines' not in ex.s.session


def test_the_whole_morning(days, chart):  # noqa: F811
    chart.update(three(175000))
    used, checked, ex = whole_morning(days, '2026-12-24', 182600, approve='r10')
    assert (used, checked['decision'], missed(checked)) == ('r10', 'GO', {})
    trade(days, ex, 182600, 174900)
    assert ex.s.position['stage'] == 1
    days.close(ex, 174900)
    used, checked, ex = whole_morning(days, '2026-12-28', 170000)
    assert (used, checked['decision'], missed(checked)) == ('r10', 'GO', {})
    trade(days, ex, 170000)
    assert [n for n, _ in resting(ex)][:2] == [2, 3]


def test_every_text_about_kept_shares_names_the_way_of_its_stock(tmp_path):
    from tools.swing_live_symbols import config
    from tools.swing_preflight import kept_name
    oci = replace(config(OCI, tmp_path/'prism-live-oci'), policy='r10')
    sl = replace(config(SL, oci.root), policy='r10')
    assert [approval.sold_by_limit(c).split('팝니다. ')[1].split('으로')[0] for c in (oci, sl)] == ['R10O1', 'R10']
    sl.root.mkdir(parents=True)
    (sl.root/approval.STANDING['r10']).touch()
    assert 'R10O1과 R10으로 산 주식은' in approval.sold_by_limit(oci)
    assert [kept_name(dict(policy='r10'), t) for t in (OCI, SL)] == ['R10O1', 'R10'] and kept_name({}, OCI) == 'A1 공격형'


def test_the_approval(account, capsys, monkeypatch):
    cfg = replace(account.market.cfg, policy='r10')
    assert approval.rules(cfg)['onTotal'] == 'HOLD'
    assert approval.sources(OCI, 'r10') == (*approval.sources(OCI, 'a1'), 'tools/swing_live_r10.py')
    monkeypatch.setattr(sys.stdout, 'isatty', lambda: True)
    morning(account, approve='r10')
    shown = capsys.readouterr().out
    for said in ('손절이 없습니다.', '반 토막이 날 수 있습니다', '몇 년을 들고', '3일째에는 가격이 올라 있어도', 'R10O1은 R10과 같고 첫 매수만 30%입니다', '방식 R10O1 (R10과 같고 첫 매수만 30%. 손절 없음)', '기준 금액의 30%입니다', '30, 9, 10, 11, 12, 14, 14%이고', '10% 넘게 아래인 자리는 그날 닿기 어려워 쓰지 않습니다', '7차까지 사면 100%입니다',
                 '10% 오르면 가진 것의 1/3을, 20% 오르면 가진 것의 1/2을, 30% 오르면 남은 것을 모두 팝니다', '전쟁 같은 일이 나도', '휴대폰 알림만',
                 'R10O1으로 산 주식은 팔지 않고 새 매수만 멈춘 뒤', '지금은 차트의 선을 읽지 못했습니다', '수익이 입증되지 않은 방식'):
        assert said in shown, said
    assert '보유분 청산을 시도합니다' not in shown and (account.market.cfg.root/'standing-r10.json').exists()
