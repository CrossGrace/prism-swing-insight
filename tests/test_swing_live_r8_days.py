"""R8 through the real program: approval, amount, orders, limits and alerts, on the pretend accounts of the R6, R7 and
several-stocks tests. Made-up prices, no network, model or approval file.
"""
from dataclasses import replace
from datetime import date, datetime, timedelta
import sys
from types import SimpleNamespace

import pytest

from tests import test_swing_live_first_days as first_days
from tests.test_swing_live_executor import market  # noqa: F401
from tests.test_swing_live_first_days import days, missed, morning as whole_morning, trade  # noqa: F401
from tests.test_swing_live_many import OCI, PRIOR, SL, below, world  # noqa: F401
from tests.test_swing_live_many import DAY as FIRST_DAY, NEXT
from tests.test_swing_live_r5 import DAY, r5_market, write_plan  # noqa: F401
from tests.test_swing_live_r6 import PLAN, SIXTH, account, resting, sales  # noqa: F401
from tests.test_swing_live_r7 import remembered  # noqa: F401
from tools import swing_alert, swing_live_approval as approval, swing_live_executor as live
from tools import swing_live_many as many, swing_live_r5 as r5, swing_live_r8 as r8
from tools.swing_health import tick
from tools.swing_live_ledger import BUY, control
from tools.swing_live_symbols import config

FIRST, TOUCH = 178900, 178800       # the first price of PLAN, and the last trade that fills an order there


@pytest.fixture(autouse=True)
def close_of_yesterday(request, monkeypatch):
    """The local store knows the last close, also on a morning without a plan."""
    if 'account' in request.fixturenames:       # also under `days`
        m = request.getfixturevalue('account').market
        plain = m.quote

        def quote(price=182600, **changes):     # with real price steps, and the change since the last close
            step = max(100, tick(price))
            plain(price, **{**dict(bid1=price-step, ask1=price+step, changePct=round(100*(price/m.prior-1), 2)), **changes})
        monkeypatch.setattr(m, 'quote', quote)
        monkeypatch.setattr(live.Executor, 'stored', lambda *_: m.prior)
        monkeypatch.setattr(swing_alert, 'LIVE', m.cfg.root)


def session(n):
    return (date.fromisoformat(DAY)+timedelta(n-1)).isoformat()


def morning(account, day=DAY, price=182600, approve=None, plan='ALLOW', prepare=True):
    """As Account.morning, but the plan can say WAIT or be absent, and the approval can have ended."""
    m = account.market
    m.now, m.prior = datetime.fromisoformat(day+'T09:00:00+09:00'), price
    m.quote(price)
    if plan:
        write_plan(day=day, prior=price, **{**PLAN, 'status': plan})
    if approve:
        account.confirm(approve, 'approve')
    if prepare:
        account.confirm(live.standing_policy(m.cfg.root, m.clock), 'prepare')
    ex = account.start()
    ex.tick()
    return ex


def held(account, price=TOUCH):
    """The first day: half of the money at the first price."""
    ex = morning(account, approve='r8')
    account.market.tick(ex, price)
    assert ex.s.position['stage'] == 1 and not resting(ex)
    account.close(ex, price)
    return ex


def buys(ex):
    return [(o.stage, o.limit, o.qty) for o in ex.s.open(BUY)]


def placed(account, ex, price):
    """Every buy of the day. An order that is filled at once holds the last one back for ten seconds, until its record."""
    for _ in range(3):
        account.market.tick(ex, price, wait=12)
    return [(o.stage, o.limit, o.qty) for o in ex.s.orders.values() if o.side == BUY]


def split(ex, places):
    """The orders that a morning has to place: the cash evenly over the places that are left."""
    s = ex.s.session
    stage = s['position']['stage']
    unit, last = 1+s['fee']+s['slip'], 9 if stage >= 6 else 6
    money = s['cash']/(last-stage)
    at = r8.places(ex.s.position)
    return [(n, at[n], int(money//(at[n]*unit))) for n in places]


@pytest.fixture
def unlimited(monkeypatch):
    """Without the loss limits, for the tests of the places alone. A deep fall reaches them."""
    monkeypatch.setattr(live.Executor, 'watch', lambda *_: None)


# The first buy and P1

def test_half_of_the_amount_at_the_first_price_and_nothing_below_it_that_day(account):
    ex = morning(account, approve='r8')
    unit = 1+ex.s.session['fee']+ex.s.session['slip']
    assert buys(ex) == [(1, FIRST, int(5_000_000//(FIRST*unit)))] and ex.ledger.book == 'LIVE/r5'
    account.market.tick(ex, TOUCH)
    assert r8.p1(ex.s.position) == FIRST == ex.s.position['avg']
    for price in (SIXTH, 164600):
        account.market.tick(ex, price)
    assert not ex.s.open() and not sales(ex) and ex.levels(ex.s)['stop'] is None


def test_p1_is_the_average_of_the_first_stage_and_never_moves(account):
    ex = morning(account, approve='r8')
    account.market.tick(ex, TOUCH, askQty1=10)
    account.market.tick(ex, 177900, askQty1=8)
    assert ex.s.qty == 18 and r8.p1(ex.s.position) == pytest.approx((10*178900+8*178000)/18)
    first = r8.p1(ex.s.position)
    account.close(ex, 177900)
    ex = morning(account, session(2), 177900)
    assert r8.p1(ex.s.position) == first
    account.market.tick(ex, 164000)
    assert ex.s.position['stage'] == 2 and ex.s.position['avg'] < first == r8.p1(ex.s.position)


def test_a_lower_opening_fills_below_the_first_price(account):
    ex = morning(account, approve='r8')
    account.market.tick(ex, 174900)
    assert r8.p1(ex.s.position) == 175000


@pytest.mark.parametrize('plan', ['WAIT', None])
def test_no_first_buy_without_a_yes_of_the_morning(account, plan):
    ex = morning(account, approve='r8', plan=plan)
    account.market.tick(ex, TOUCH)
    assert not ex.s.orders and not ex.s.qty


# The places

def test_the_places_from_the_next_day_on(account):
    held(account)
    ex = morning(account, session(2), 170000)
    assert buys(ex) == split(ex, (2, 3, 4, 5)) and buys(ex)[0][1] == 166300        # 116,200 is less than 0.7 of 170,000
    account.close(ex, 170000)
    ex = morning(account, session(3), 160000)
    # It opened below the place: the order stands at the place and is filled lower.
    assert placed(account, ex, 160000) == split(ex, (2, 3, 4, 5, 6))
    assert ex.s.position['stage'] == 2 and [o for o in ex.s.orders.values() if o.stage == 2][0].filled
    assert ex.s.position['avg'] < FIRST and [n for n, _ in resting(ex)] == [3, 4, 5, 6]
    account.close(ex, 160000)
    ex = morning(account, session(4), 160000)
    assert buys(ex) == split(ex, (3, 4, 5, 6))


def test_money_that_comes_later(account, unlimited):
    held(account)
    ex = morning(account, session(2), 170000)
    before = buys(ex)
    account.close(ex, 170000)
    account.broker.begin(account.broker._load()['cash']+5_000_000)
    ex = morning(account, session(3), 170000)
    assert buys(ex) == split(ex, (2, 3, 4, 5)) and all(a[2] > b[2] for a, b in zip(buys(ex), before))
    account.close(ex, 170000)
    for n, price in enumerate((150000, 120000, 110000), 4):       # through the six places
        ex = morning(account, session(n), price)
        for _ in range(3):
            account.market.tick(ex, price)
        account.close(ex, price)
    assert ex.s.position['stage'] == 6
    ex = morning(account, session(7), 110000)
    assert not buys(ex)             # what rounding left pays no share
    account.close(ex, 110000)
    account.broker.begin(3_000_000)
    ex = morning(account, session(8), 110000)
    assert [n for n, *_ in buys(ex)] == [7, 8, 9] and buys(ex) == split(ex, (7, 8, 9))
    for price in (80000, 78000, 60000, 50000):
        account.market.tick(ex, price)
    assert ex.s.position['stage'] == 9 and not ex.s.open() and not sales(ex)
    account.close(ex, 50000)
    account.broker.begin(3_000_000)
    assert not buys(morning(account, session(9), 50000))        # below -56% the shares are only held


@pytest.mark.parametrize('plan,bought', [(None, True), ('ALLOW', True), ('WAIT', False)])
def test_adds_need_no_plan_but_a_no_holds_them_back(account, plan, bought):
    held(account)
    ex = morning(account, session(2), 170000, plan=plan)
    assert bool(buys(ex)) == bought and ('DECISION' in ex.buy_blocks(545)) != bought
    account.market.tick(ex, 165000)
    assert ex.s.position['stage'] == 1+bought
    assert ('DECISION' in control(ex.folder/'status.json')['buyBlocks']) != bought


def test_a_damaged_plan_or_an_unknown_close_holds_the_adds_back(account, monkeypatch):
    held(account)
    path = r5.path('010060', session(2))
    path.parent.mkdir(parents=True)
    path.write_text('{')
    path.chmod(0o600)
    ex = morning(account, session(2), 170000, plan=None)
    assert not buys(ex) and 'DECISION' in ex.buy_blocks(545)
    account.close(ex, 170000)
    monkeypatch.setattr(live.Executor, 'stored', lambda *_: (_ for _ in ()).throw(OSError()))
    ex = morning(account, session(3), 170000, plan=None)
    assert ex.s.session['guessedClose'] and not buys(ex) and ex.s.qty


# No sale but one

def test_nothing_ends_the_shares_for_more_than_a_hundred_days(account, unlimited):
    held(account)
    for n in (2, 10, 11, 40, 41, 130):
        ex = morning(account, session(n), 176000)
        assert ex.s.session['age'] == n-1
        for clock, price in (('09:30:00', SIXTH+100), ('10:00:00', SIXTH), ('15:09:50', SIXTH), ('15:10:01', SIXTH), ('15:19:02', SIXTH), ('15:19:56', SIXTH)):
            account.at(ex, clock, price)
        for clock in ('15:20:30', '15:21:10', '15:25:00', '15:32:01'):
            account.auction(ex, clock, SIXTH)
        assert not sales(ex) and not ex.s.exit and ex.s.ended and ex.s.qty and not control(ex.folder/'status.json')['unsold']
    assert ex.s.position['stage'] == 1


@pytest.mark.parametrize('day', [1, 2])
def test_everything_is_sold_at_205_percent(account, day):
    if day == 1:
        ex = morning(account, approve='r8')
        account.market.tick(ex, TOUCH)
        ex.s.session['priorClose'] = 500000     # no real first day gets there, but nothing else may stand in the way
    else:
        held(account)
        ex = morning(account, session(2), 500000)
    qty, target = ex.s.qty, ex.levels(ex.s)['target']['price']
    assert target >= FIRST*(1+ex.s.session['fee']+ex.s.session['slip'])*3.05 > target-1000
    account.market.tick(ex, target-1000)
    assert not ex.s.orders or not any(o.filled for o in sales(ex))
    for _ in range(3):
        account.market.tick(ex, target+1000)
    assert [(o.reason, o.qty, o.filled) for o in sales(ex)] == [('TARGET', qty, qty)] and not ex.s.qty and ex.s.exited


# The limits

def alerts(account):
    return swing_alert.executor(account.market.now, True)


def test_the_total_limit_keeps_the_shares_and_a_new_approval_goes_on_with_them(account):
    held(account)
    ex = morning(account, session(2), 170000)
    for price in (150000, 130000, 130000):
        account.market.tick(ex, price)
    status = control(ex.folder/'status.json')
    assert 'TOTAL' in ex.s.hits and not ex.s.open() and not sales(ex) and not ex.s.exit and not ex.s.halt
    assert status['position']['r8']['totalLoss'] == 'TODAY' and status['limits']['hit'] == 'TOTAL'
    assert 'R8로 산 주식은 팔지 않고' in alerts(account)['live.limit']
    assert control(account.market.cfg.root/'revoked.json')['reason'] == 'TOTAL_LOSS'
    qty, stage = ex.s.qty, ex.s.position['stage']
    account.close(ex, 130000)

    # Without an approval: held, no order, no second alert. The old approval does not come back.
    with pytest.raises(SystemExit):
        morning(account, session(3), 130000)
    ex = morning(account, session(3), 130000, plan=None, prepare=False)
    account.market.tick(ex, 100000)
    assert ex.s.qty == qty and not ex.s.orders and control(ex.folder/'status.json')['position']['r8']['totalLoss'] == 'BEFORE'
    assert 'live.limit' not in alerts(account)
    account.close(ex, 130000)

    # The user approves again while holding: the amount of that day is the new base and the places go on.
    account.market.now = datetime.fromisoformat(session(4)+'T08:20:00+09:00')
    account.market.quote(130000)
    with pytest.raises(SystemExit):
        account.confirm('r8', 'approve')                # says 재승인 now
    account.confirm('r8', 'approve', '010060 R8 상시 재승인')
    ex = morning(account, session(4), 130000)
    s = ex.s.session
    assert not ex.s.hits and s['baseCap'] == s['capitalCap'] < 10_000_000 and s['totalFrom'] == s['openingTotal'] < 0
    assert placed(account, ex, 130000) == split(ex, range(stage+1, 7)) and ex.s.qty > qty and not sales(ex)
    assert 'live.limit' not in alerts(account)
    account.close(ex, 130000)
    ex = morning(account, session(5), 130000)           # the approval holds on the next day, too
    assert not ex.s.hits and buys(ex) and ex.s.session['baseCap'] == s['baseCap']


def test_two_stocks_share_the_limit_and_only_r8_keeps_its_shares(world, monkeypatch):  # noqa: F811
    monkeypatch.setattr(swing_alert, 'LIVE', world.root)
    assert world.morning(FIRST_DAY) == 0
    world.approve(OCI, 20, 'r7')
    world.approve(SL, 80, 'r8')
    assert many.prepare(world.stocks(), world.clock) == 0
    world.at('09:01:00', world.move, SL, below(SL, 2))
    world.at('09:01:10', world.move, OCI, below(OCI, 2))
    world.at('09:02:00', world.move, SL, below(SL, 29.5))
    world.at('09:04:00')
    world.run()
    keep = world.held[SL]
    assert keep and not world.held[OCI] and [o for o in world.orders if o['side'] == '01' and o['ticker'] == SL] == []
    assert all('TOTAL' in world.book(t).state.hits for t in (OCI, SL))
    assert {o.reason for o in sales(SimpleNamespace(s=world.book(OCI).state))} == {'TOTAL_LOSS'}
    assert all(control(world.cfg(t).root/'revoked.json')['reason'] == 'TOTAL_LOSS' for t in (OCI, SL))
    said = [swing_alert.executor(world.now, True, cfg).get('live.limit', '') for cfg in (world.cfg(OCI), world.cfg(SL))]
    assert '팔지 않고' in said[1] and '팔지 않고' not in said[0]

    # The next morning nothing is approved. A new approval starts a new base with the shares of R8 in it.
    world.morning(NEXT)
    assert not world.arm(OCI) and not world.arm(SL)
    whole = world.cash+keep*world.prices[SL]
    world.approve(SL, 80, 'r8', again=True)
    many.prepare(world.stocks(), world.clock)
    assert world.arm(SL)['accountBase'] == whole and world.arm(SL)['reapproved'] and not world.arm(OCI)
    world.at('09:01:00')
    world.run()
    s = world.book(SL).state
    assert not s.hits and s.qty > keep and [o.stage for o in world.buys(SL)] == [2, 3, 4, 5, 6] and not sales(SimpleNamespace(s=s))
    assert not world.held[OCI] and not world.buys(OCI)


def test_the_day_limit_the_kill_switch_and_a_halt_work_as_before(account):
    held(account)
    ex = morning(account, session(2), 178800)
    account.market.tick(ex, 157000)
    account.market.tick(ex, 157000)
    assert 'DAY' in ex.s.hits and 'TOTAL' not in ex.s.hits and not ex.s.open(BUY) and not sales(ex)
    account.close(ex, 157000)
    ex = morning(account, session(3), 157000)
    assert buys(ex)
    for change in (dict(halted=True), dict(vi=True)):
        sent = len(ex.s.orders)
        account.market.tick(ex, 140000, **change)
        assert len(ex.s.orders) == sent
    (account.market.cfg.root/'KILL').touch()
    account.market.tick(ex, 157000)
    account.market.tick(ex, 157000)
    assert ex.s.halt and not ex.s.open(BUY) and not sales(ex) and ex.s.qty


def test_after_a_split_the_shares_are_neither_added_to_nor_sold(account):
    held(account)
    ex = morning(account, session(2), 178800)
    account.market.tick(ex, 35800, changePct=0)
    account.market.tick(ex, 35800, changePct=0)
    status = control(ex.folder/'status.json')
    assert ex.s.hits == ['REBASED'] and not ex.s.open() and ex.levels(ex.s)['target'] is None
    assert status['position']['r8']['rebased'] == 'TODAY' and status['pnl']['total'] is None
    assert '스스로 팔지도 않습니다' in alerts(account)['live.rebased']
    account.close(ex, 35800)
    ex = morning(account, session(3), 35800)
    for price in (30000, 700000):
        account.market.tick(ex, price)
    assert ex.s.hits == ['REBASED'] and not ex.s.orders and ex.s.qty
    assert control(ex.folder/'status.json')['position']['r8']['rebased'] == 'BEFORE' and 'live.rebased' not in alerts(account)


def test_an_ex_dividend_day_changes_nothing(account):
    held(account)
    ex = morning(account, session(2), 178800)
    account.market.tick(ex, 175000, changePct=0)        # a base price 2% below the close
    assert not ex.s.hits and buys(ex) and ex.levels(ex.s)['target']


# Other ways and versions

def test_shares_of_r7_end_by_r7_after_r8_is_approved(account):
    ex = morning(account, approve='r7')
    account.market.tick(ex, TOUCH)
    account.close(ex, TOUCH)
    ex = morning(account, session(2), TOUCH, approve='r8')
    assert ex.policy == 'r8' and ex.s.position['r5']['policy'] == 'r7' and ex.levels(ex.s)['stop'] == SIXTH
    assert 'r8' not in control(ex.folder/'status.json')['position']
    for _ in range(3):
        account.market.tick(ex, SIXTH-1000)
    assert not ex.s.qty and {o.reason for o in sales(ex)} == {'STOP'}
    account.close(ex, SIXTH)
    ex = morning(account, session(3), 182600)
    assert [n for n, *_ in buys(ex)] == [1] and buys(ex)[0][2] > 20        # half of the money: R8


def test_shares_of_r8_stay_under_r8_after_r7_is_approved(account):
    held(account)
    ex = morning(account, session(2), 170000, approve='r7')
    assert ex.policy == 'r7' and buys(ex) == split(ex, (2, 3, 4, 5)) and ex.levels(ex.s)['stop'] is None
    assert control(ex.folder/'status.json')['position']['r8']['keeps'] is True
    account.market.tick(ex, 165000)
    assert ex.s.position['stage'] == 2 and not sales(ex)


def test_the_shares_go_on_after_a_new_version_ended_the_approval(account, monkeypatch):
    held(account)
    files = approval.sources
    monkeypatch.setattr(approval, 'sources', lambda *a: files(*a)+('README.md',))
    with pytest.raises(SystemExit):
        morning(account, session(2), 170000)
    ex = morning(account, session(2), 170000, prepare=False)
    account.market.tick(ex, 165000)
    assert ex.policy == 'r8' and ex.s.qty and not ex.s.orders and not ex.s.halt
    account.close(ex, 170000)
    ex = morning(account, session(3), 170000, approve='r8')
    assert buys(ex) == split(ex, (2, 3, 4, 5))


def test_the_morning_check_lets_the_places_work_without_a_plan(days):  # noqa: F811
    used, checked, ex = whole_morning(days, '2026-12-24', 182600, approve='r8')
    assert (used, checked['decision'], missed(checked)) == ('r8', 'GO', {})
    trade(days, ex, 182600, TOUCH)
    days.close(ex, TOUCH)
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(first_days, 'write_plan', lambda **_: None)
        used, checked, ex = whole_morning(days, '2026-12-28', 170000)
    assert (used, checked['decision'], missed(checked)) == ('r8', 'GO', {})
    trade(days, ex, 170000)
    assert [n for n, _ in resting(ex)] == [2, 3, 4, 5]


# The approvals of the other ways

# Changes only with a deliberate change of the files bound to these approvals. Then every live approval ends.
REVISIONS = {
    ('010060', 'r4'): '50446f834ce706df07fcba4853c083af68ed8124a893ec1c6e987721acc35680',
    ('010060', 'r5'): '0c0f25e3ff7e9436e4e8477bf465ab3395920fb235b61ab7591fa8b60ccef5ec',
    ('010060', 'r6'): '7e47a88afa3cf4cbe03ba5f36fc466355daa8f1c2e96be98671ca9ddf03dd7f2',
    ('010060', 'r7'): '906b9d8180e322336722ea4256a5f3589e0d9aafa33108efe62c7454fef8fb4d',
    ('005850', 'r4'): 'cd3e4151d4c5f6ad9c8cf31609c0fea3e80462b0b9176035ef8800fd7c425bc7',
    ('005850', 'r5'): '88be1e985ef82ce421241a34168c4a5ff6ddff836b59bf543cf1928137383523',
    ('005850', 'r6'): '457e5bd397c2e3df82322d7800d0f7c2aa820665c70a2cec75cf0983cfe672ba',
    ('005850', 'r7'): 'ddfd0cff80bb61bbd37b294091ff4d14febe7b2906c1d6b524c808af273bb3d7'}


@pytest.mark.parametrize('ticker,policy', REVISIONS)
def test_the_approvals_of_the_other_ways_are_untouched(tmp_path, ticker, policy):
    cfg = config(ticker, tmp_path/'prism-live-oci', no_buy_dates=('2027-02-01',))
    cfg = replace(cfg, policy=policy)
    mark = 'OCI_mark' if ticker == '010060' else 'live_marks'
    assert approval.rules(cfg) == dict(
        ticker=ticker, policy=policy, funding=f'min(cash,available,noMargin,nextCash,settlement)+{mark};daily_freeze;shrink_only_v1',
        dayLoss=5, totalLoss=10, noBuyDates=['2027-02-01'], emergency=None, revision=REVISIONS[ticker, policy])
    assert policy == 'r4' or approval.rules(cfg, 50) == dict(approval.rules(cfg), share=50)


def test_the_choice_at_the_total_limit_is_part_of_the_approval(account, monkeypatch, capsys):
    cfg = replace(account.market.cfg, policy='r8')
    assert approval.rules(cfg)['onTotal'] == 'HOLD'
    monkeypatch.setattr(sys.stdout, 'isatty', lambda: True)
    morning(account, approve='r8')
    shown = capsys.readouterr().out
    assert '손절이 없습니다. 계좌가 -30%, 반 토막이 될 수 있습니다.' in shown and '보유분 청산을 시도합니다' not in shown
    consent = control(account.market.cfg.root/'standing-r8.json')
    monkeypatch.setattr(approval, 'ON_TOTAL', 'SELL')
    assert approval.rules(cfg) != consent['rules']


def test_selling_everything_at_the_total_limit_is_one_word_away(account, monkeypatch):
    monkeypatch.setattr(r8, 'ON_TOTAL', r8.SELL)
    held(account)
    ex = morning(account, session(2), 170000)
    for price in (150000, 130000, 130000, 130000):
        account.market.tick(ex, price)
    assert ex.s.exit == 'TOTAL_LOSS' and not ex.s.qty
