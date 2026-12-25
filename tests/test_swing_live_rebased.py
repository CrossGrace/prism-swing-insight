"""The exchange's base price is far from the stored close: nothing new is bought that day, and nothing else changes.

Made-up prices and the pretend broker of tests/test_swing_live_r6.py: no network, model or approval file.
"""
from dataclasses import replace
from datetime import datetime, timedelta

import pytest

from tests.test_swing_live_executor import Market, market  # noqa: F401
from tests.test_swing_live_r5 import DAY, r5_market, write_plan  # noqa: F401
from tests.test_swing_live_r6 import NEXT, PLAN, Account, sales
from tools import swing_alert, swing_live_executor as live, swing_paper_diff
from tools.status_mcp.monitor import BLOCKS
from tools.swing_health import tick
from tools.swing_live_ledger import BUY, control

PRIOR = 180000
REBASED = [('rights', 153000), ('split', 90000), ('consolidation', 360000), ('-5.1%', 170800), ('+10.1%', 198200),
           ('one tick below -5%', 170900), ('one tick above +10%', 198100)]
ORDINARY = [('0%', 180000), ('+1.5%', 182700), ('-1.5%', 177300), ('-4.9%', 171200), ('+4.9%', 188800), ('closing auction', 189700),
            ('+9.9%', 197800), ('-5% exactly', 171000), ('+10% exactly', 198000)]


@pytest.fixture(params=['r5', 'r7'])
def policy(request):
    return request.param


@pytest.fixture
def world(r5_market, monkeypatch, tmp_path):  # noqa: F811
    """Pretend accounts beside each other. `base` is what the exchange compares every trade with; None sends no change."""
    def make(name='one'):
        m = Market(tmp_path/name)
        m.cfg, m.base = replace(m.cfg, policy='r5'), None
        plain = m.quote

        def quote(price=PRIOR, **changes):
            step = tick(price)
            change = dict(changePct=round(100*(price/m.base-1), 2)) if m.base else {}
            plain(price, **{**dict(bid1=price-step, ask1=price+step), **change, **changes})
        m.quote = quote
        return Account(m, monkeypatch)
    return make


def start(account, base, price=None, day=DAY, prior=PRIOR, approve=None, **plan):
    m = account.market
    m.now, m.prior, m.base = datetime.fromisoformat(day+'T09:00:00+09:00'), prior, base
    m.quote(price or base or prior)
    write_plan(day=day, prior=prior, **{**PLAN, **plan})
    if approve:
        account.confirm(approve, 'approve')
    account.confirm(live.standing_policy(m.cfg.root, m.clock), 'prepare')
    ex = account.start()
    ex.tick()
    return ex


def marks(ex):
    return [e['hit'] for e in ex.ledger.events if e['type'] == 'limit']


def rows(ex):
    """Every record without what differs by itself between two accounts."""
    return [{k: v for k, v in e.items() if k not in ('hash', 'prev', 'binding', 'arm')} for e in ex.ledger.events]


def buying(ex):
    return [o for o in ex.s.orders.values() if o.side == BUY]


@pytest.mark.parametrize('name, base', REBASED, ids=[x[0] for x in REBASED])
def test_nothing_is_bought_on_a_rebased_day(world, policy, name, base):
    account = world()
    ex = start(account, base, approve=policy)
    for price in (base, base-1000, base+1000):
        account.market.tick(ex, price)
    assert not ex.s.orders and marks(ex) == ['REBASED'] and not ex.s.halt
    status = control(ex.folder/'status.json')
    assert status['buyBlocks'] == ['REBASED'] and status['limits']['hit'] is None and status['armed'] is True
    ex = account.start()            # a restart reads the same day from the ledger, even without a base price
    account.market.base = None
    for _ in range(3):
        account.market.tick(ex, base)
    assert not ex.s.orders and marks(ex) == ['REBASED'] and ex.buy_blocks(600) == ['REBASED']


@pytest.mark.parametrize('name, base', ORDINARY, ids=[x[0] for x in ORDINARY])
def test_an_ordinary_day_writes_the_same_records(world, policy, name, base):
    seen = []
    for known in (None, base):
        account = world(str(known))
        ex = start(account, known, price=PRIOR, approve=policy)
        for price in (178000, 176000, 178000, 185000):
            account.market.tick(ex, price)
        status = control(ex.folder/'status.json')
        seen.append((rows(ex), status))
        assert ex.s.qty and not marks(ex) and 'REBASED' not in status['buyBlocks']
    assert seen[0] == seen[1]


@pytest.mark.parametrize('rate', [None, 39.99, -45, 'x'])
def test_an_unknown_base_price_judges_nothing(world, policy, rate):
    account = world()
    ex = start(account, None, approve=policy)
    account.market.tick(ex, PRIOR, changePct=rate)
    assert buying(ex) and ex.s.open(BUY) and not marks(ex)


def test_resting_buys_are_withdrawn_once_a_later_look_knows_the_base(world, policy):
    account = world()
    m = account.market
    ex = start(account, None, price=PRIOR, approve=policy)
    resting = len(ex.s.open(BUY))
    assert resting and not marks(ex)
    m.base = 153000
    for _ in range(3):
        m.tick(ex, PRIOR)
    assert not ex.s.open(BUY) and marks(ex) == ['REBASED'] and len(buying(ex)) == resting
    assert [e['type'] for e in ex.ledger.events].count('cancel_intent') == resting
    m.base = None                   # and it holds for the rest of the day
    m.tick(ex, 178000)
    assert not ex.s.open(BUY) and len(buying(ex)) == resting


def test_the_last_look_before_an_order_counts(world, policy, monkeypatch):
    """The base price first arrives between the decision and the order."""
    account = world()
    m = account.market
    m.now, m.prior = datetime.fromisoformat(DAY+'T09:00:00+09:00'), PRIOR
    m.quote(PRIOR)
    write_plan(day=DAY, prior=PRIOR, **PLAN)
    account.confirm(policy, 'approve')
    account.confirm(policy, 'prepare')
    ex = account.start()
    power = ex.power

    def slow(*args):
        m.base = 153000
        m.quote(PRIOR)
        return power(*args)
    monkeypatch.setattr(ex, 'power', slow)
    ex.tick()
    assert not ex.s.orders and marks(ex) == ['REBASED']


@pytest.mark.parametrize('restart', [False, True])
def test_the_next_day_buys_again(world, policy, restart):
    account = world()
    ex = start(account, 153000, approve=policy)
    if restart:
        ex = account.start()
        account.market.tick(ex, 153000)
    account.market.base = None
    account.close(ex, 153000)
    assert not ex.s.orders and marks(ex) == ['REBASED']
    ex = start(account, 153000, day=NEXT, prior=153000)
    if restart:
        ex = account.start()
        account.market.tick(ex, 153000)
    assert ex.s.open(BUY) and not marks(ex) and not ex.s.hits


@pytest.mark.parametrize('case, base, price, reason', [
    ('stop', 153000, 153000, {'r5': 'STOP', 'r7': 'STOP'}), ('total', 160000, 125000, {'r5': 'TOTAL_LOSS', 'r7': 'TOTAL_LOSS'}),
    ('target', 200000, 200000, {'r5': 'TARGET', 'r7': None}), ('time', 200000, 178500, {'r5': 'TIME', 'r7': None})])
def test_held_shares_are_sold_as_before(world, policy, monkeypatch, case, base, price, reason):
    """The same day twice: once with the guard and once with limits that nothing reaches."""
    seen = []
    plan = dict(targets=[3, 5, 7] if case == 'target' else [], hold=2 if case == 'time' else 10,
                exitAt='open' if case == 'time' else 'close', stopFrom=1)
    if case == 'total':
        plan.update(levels=[2, 3, 4, 5, 6, 60], stopFrom=6)
    for guard in (True, False):
        if not guard:
            monkeypatch.setattr(live, 'REBASED_BELOW', 1000, raising=False)
            monkeypatch.setattr(live, 'REBASED_ABOVE', 1000, raising=False)
        account = world(str(guard))
        ex = start(account, None, price=PRIOR, approve=policy, **plan)
        for _ in range(2):
            account.market.tick(ex, {'target': 176000, 'total': 169000}.get(case, 170000))
        assert ex.s.qty
        account.close(ex, 176400)
        ex = start(account, base, price=max(base, price) if case == 'total' else price, day=NEXT, prior=176400, **plan)
        if case == 'total':     # a tenth of the account is out of reach of so few shares
            ex.cfg = replace(ex.cfg, total_loss_pct=2)
        for _ in range(4):
            account.market.tick(ex, price)
        seen.append(([(o.reason, o.stage, o.limit, o.qty, o.filled, o.state, o.at) for o in sales(ex)], ex.s.qty, ex.s.realized, ex.s.exit))
        assert ('REBASED' in marks(ex)) is guard
        assert not guard or not buying(ex)
    assert seen[0] == seen[1]
    assert {x[0] for x in seen[0][0]} == ({reason[policy]} if reason[policy] else set())


def test_the_user_is_told_once(world, policy, monkeypatch, tmp_path):
    account = world()
    ex = start(account, 153000, approve=policy)
    m, sent = account.market, []
    monkeypatch.setattr(swing_alert, 'HOME', tmp_path/'alerts')
    monkeypatch.setattr(swing_alert, 'LIVE', m.cfg.root)
    monkeypatch.setattr(swing_alert, 'channel', lambda: None)
    text = swing_alert.executor(m.now, False)
    assert text == {'live.rebased': '오늘 거래소 기준가가 어제 종가와 크게 다릅니다(증자·분할 가능). 실전 실행기가 새로 사지 않습니다.'}

    def tell(minutes):
        at = m.now+timedelta(minutes=minutes)
        assert swing_alert.update({k: v for k, v in swing_alert.executor(at, False).items()}, at, lambda msg: not sent.append(msg))
    for minutes in (0, 1, 400):
        tell(minutes)
    m.base = None
    m.tick(ex, 153000)
    tell(401)
    assert swing_alert.update({}, m.now+timedelta(minutes=410), lambda msg: not sent.append(msg))
    assert swing_alert.update({}, m.now+timedelta(days=1), lambda msg: not sent.append(msg))
    assert len(sent) == 1 and '기준가' in sent[0]


def test_a_holder_is_asked_to_look_at_the_account(world, policy, monkeypatch):
    """The new shares are not in the balance yet, so the profit of that day can be wrong."""
    account = world()
    ex = start(account, None, price=PRIOR, approve=policy, targets=[])
    for _ in range(2):
        account.market.tick(ex, 176000)
    assert ex.s.qty
    account.close(ex, 176400)
    ex = start(account, 162000, price=172000, day=NEXT, prior=176400, targets=[])
    account.market.tick(ex, 172000)
    monkeypatch.setattr(swing_alert, 'LIVE', account.market.cfg.root)
    text = swing_alert.executor(account.market.now, False)['live.rebased']
    assert ex.s.qty and text.startswith('오늘 거래소 기준가가') and text.endswith('증권사 앱에서 확인하십시오.')


def test_every_reader_of_the_reasons_knows_the_word(world, policy):
    ex = start(world(), 153000, approve=policy)
    assert set(ex.buy_blocks(600)) <= set(BLOCKS)
    live_day = dict(blocks=[(540, {'REBASED'})])
    assert swing_paper_diff.block(live_day, 541) == '거래소 기준가가 어제 종가와 크게 다름'
