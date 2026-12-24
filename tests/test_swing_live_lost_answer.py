"""An order whose answer was lost: the broker's own records decide, and nothing is sent again before they have."""
from datetime import timedelta
import sys

import pytest

from tests.test_swing_live_executor import fake_live, market, restart  # noqa: F401
from tests.test_swing_live_sell_path import holding, sales
from tools import swing_live_executor as live
from tools.swing_daily import order_state
from tools.swing_live_ledger import BUY, SELL, control
from tools.swing_live_policy import R4


RESTING = 146000     # below the limit of a sale decided at 148000, so it is not filled


def lose(ex, monkeypatch, accepted, times=1):
    """The next orders get no answer. `sent` counts every order that left the program."""
    submit, sent = ex.broker.submit, []

    def send(*order):
        sent.append(order)
        if len(sent) > times:
            return submit(*order)
        if accepted:
            submit(*order)
        raise TimeoutError
    monkeypatch.setattr(ex.broker, 'submit', send)
    return sent


def extra(ex, monkeypatch, **changes):
    """Add a copy of the newest order to the broker's list, as if someone else had placed it."""
    orders = ex.broker.orders

    def listed(day):
        rows = orders(day)
        return [*rows, dict(rows[-1], ref=['practice', '900'], **changes)] if rows else rows
    monkeypatch.setattr(ex.broker, 'orders', listed)


def lost_stop(market, monkeypatch, accepted=False, times=1):  # noqa: F811
    ex = holding(market, monkeypatch)
    sent = lose(ex, monkeypatch, accepted, times)
    market.tick(ex, 148000)
    assert [o.state for o in sales(ex)] == ['unknown'] and len(sent) == 1
    return ex, sent


def wait(market, ex, seconds, price=148000):  # noqa: F811
    for _ in range(seconds//2):
        market.tick(ex, price)


def tomorrow(market, ex, hour=8, minute=52):  # noqa: F811
    market.now = (market.now+timedelta(days=1)).replace(hour=hour, minute=minute, second=0)
    return restart(market, ex)


def terminal(monkeypatch):
    monkeypatch.setattr(sys.stdin, 'isatty', lambda: True)
    monkeypatch.setattr(sys.stdout, 'isatty', lambda: True)


def acknowledge(market, ex, qty=41):  # noqa: F811
    live.acknowledge(ex.cfg, ex.broker, market.clock, ask=lambda _: f'010060 {qty}주 정지 확인')


def closings(ledger):
    return [(e['state'], e.get('reason')) for e in ledger.events if e['type'] == 'closed']


# Listed

def test_a_listed_sale_is_taken_over_and_never_sent_twice(market, monkeypatch):  # noqa: F811
    ex, sent = lost_stop(market, monkeypatch, accepted=True)
    wait(market, ex, 40)
    assert len(sent) == 1 and not ex.s.qty and not ex.s.halt and ex.ok
    assert [e.get('recovered') for e in ex.ledger.events if e['type'] == 'accepted' and e['id'] == sales(ex)[0].id] == [True]


def test_a_listed_buy_is_taken_over_and_can_be_cancelled(market, monkeypatch):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    lose(ex, monkeypatch, accepted=True)
    ex.tick()
    wait(market, ex, 10, 182600)
    assert len(ex.s.open(BUY)) == len(ex.broker.orders(ex.day)) == 6 and ex.ok and not ex.s.halt
    ex.cancel(ex.s.orders['buy-1'], market.now)
    market.tick(ex)
    assert ex.s.orders['buy-1'].state == 'cancelled' and not ex.s.halt


@pytest.mark.parametrize('offset,ours', [(-6, False), (-5, True), (30, True), (31, False)])
def test_only_an_order_from_those_seconds_is_ours(market, monkeypatch, offset, ours):  # noqa: F811
    ex, _ = lost_stop(market, monkeypatch, accepted=True)
    orders, at = ex.broker.orders, sales(ex)[0].at+timedelta(seconds=offset)
    monkeypatch.setattr(ex.broker, 'orders', lambda day: [
        dict(r, time=at.strftime('%H%M%S')) if r['side'] == SELL else r for r in orders(day)])
    market.tick(ex, RESTING)
    assert (sales(ex)[0].state == 'accepted') is ours


def test_two_equal_finished_orders_stay_unknown_until_the_limit(market, monkeypatch):  # noqa: F811
    ex, sent = lost_stop(market, monkeypatch, accepted=True)
    extra(ex, monkeypatch, remaining=0)
    wait(market, ex, 60)
    assert not ex.s.halt and sales(ex)[0].state == 'unknown'
    wait(market, ex, 4)
    assert ex.s.halt['reason'] == 'ORDER_UNKNOWN' and not ex.ledger.ref(sales(ex)[0]) and len(sent) == 1


def test_a_second_resting_order_is_foreign(market, monkeypatch):  # noqa: F811
    ex, sent = lost_stop(market, monkeypatch, accepted=True)
    extra(ex, monkeypatch)
    wait(market, ex, 20, RESTING)
    assert ex.s.halt['reason'] == 'MISMATCH' and len(sent) == 1


# Not listed

def test_a_sale_the_broker_never_got_is_sent_again_after_the_proof(market, monkeypatch):  # noqa: F811
    ex, sent = lost_stop(market, monkeypatch)
    wait(market, ex, 20)
    assert len(sent) == 1 and sales(ex)[0].state == 'unknown'
    wait(market, ex, 4)
    assert closings(ex.ledger)[-1] == ('not_submitted', 'NOT_LISTED') and len(sent) == 2
    wait(market, ex, 4)
    assert not ex.s.qty and not ex.s.halt and sales(ex)[1].reason == 'STOP'
    assert order_state([e for e in ex.ledger.events if e['book'] == ex.ledger.book]) == (False, False)


def test_a_lost_sale_is_no_rejection(market, monkeypatch):  # noqa: F811
    ex, sent = lost_stop(market, monkeypatch, times=4)
    wait(market, ex, 110)
    assert [o.state for o in sales(ex)] == ['not_submitted']*4+['filled'] and not ex.s.halt and len(sent) == 5


def test_a_lost_target_sale_is_decided_again(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    sent = lose(ex, monkeypatch, accepted=False)
    market.tick(ex, 182600)
    assert sales(ex)[0].state == 'unknown' and sales(ex)[0].reason == 'TARGET'
    wait(market, ex, 24, 160000)        # the price fell back meanwhile
    assert sales(ex)[0].state == 'not_submitted' and len(sent) == 1 and not ex.s.exit


def test_twenty_seconds_need_three_checks(market, monkeypatch):  # noqa: F811
    ex, sent = lost_stop(market, monkeypatch)
    market.tick(ex, 148000)
    market.tick(ex, 148000, wait=25)
    assert len(sent) == 1
    market.tick(ex, 148000)
    assert len(sent) == 2


@pytest.mark.parametrize('fault', ['holdings', 'orders', 'changed'])
def test_a_failed_check_starts_the_proof_again(market, monkeypatch, fault):  # noqa: F811
    ex, sent = lost_stop(market, monkeypatch)
    wait(market, ex, 18)
    with monkeypatch.context() as patch:
        if fault == 'changed':
            orders, extras = ex.broker.orders, iter(range(900, 990))
            patch.setattr(ex.broker, 'orders', lambda day: [*orders(day), dict(
                ref=['practice', str(next(extras))], side=BUY, limit=1, qty=1, filled=0, amount=0, remaining=0, time='090000')])
        else:
            patch.setattr(ex.broker, fault, lambda *a: 1/0)
        market.tick(ex, 148000)
    wait(market, ex, 20)
    assert len(sent) == 1
    wait(market, ex, 4)
    assert len(sent) == 2


def test_nothing_is_concluded_while_inquiries_fail(market, monkeypatch):  # noqa: F811
    ex, sent = lost_stop(market, monkeypatch)
    with monkeypatch.context() as patch:
        patch.setattr(ex.broker, 'orders', lambda *a: 1/0)
        wait(market, ex, 600)
    assert sales(ex)[0].state == 'unknown' and not ex.s.halt and len(sent) == 1
    wait(market, ex, 26)
    assert len(sent) == 2 and not ex.s.halt


def test_locked_shares_contradict_a_missing_sale(market, monkeypatch):  # noqa: F811
    """The balance already keeps the shares for a sale that the order list does not show yet."""
    ex, sent = lost_stop(market, monkeypatch)
    with monkeypatch.context() as patch:
        patch.setattr(ex.broker, 'holdings', lambda: (41, 0))
        wait(market, ex, 40)
        assert sales(ex)[0].state == 'unknown' and not ex.s.halt
    wait(market, ex, 26)        # it was a delay, so the records may still settle it
    assert len(sent) == 2 and not ex.s.halt


def test_lasting_contradiction_halts_after_a_minute(market, monkeypatch):  # noqa: F811
    ex, sent = lost_stop(market, monkeypatch)
    monkeypatch.setattr(ex.broker, 'holdings', lambda: (0, 0))
    wait(market, ex, 60)
    assert not ex.s.halt
    wait(market, ex, 4)
    assert ex.s.halt['reason'] == 'ORDER_UNKNOWN' and sales(ex)[0].state == 'unknown' and len(sent) == 1


def test_a_buy_the_broker_never_got_ends_the_buys_and_not_the_sale(market, monkeypatch):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    market.tick(ex, 163000)
    assert ex.s.qty and ex.s.open(BUY)
    ex.cancel(ex.s.open(BUY)[-1], market.now)
    sent = lose(ex, monkeypatch, accepted=False)
    wait(market, ex, 4, 163000)
    assert sent[0][0] == BUY and ex.s.unresolved
    wait(market, ex, 50, 163000)
    assert ex.s.unresolved
    wait(market, ex, 16, 163000)
    assert ('not_submitted', 'NOT_LISTED') in closings(ex.ledger)
    ex = restart(market, ex)
    wait(market, ex, 60, 163000)
    assert not ex.s.open(BUY) and not ex.s.halt
    assert control(ex.folder/'status.json')['buyBlocks'].count('BUY_REJECTED') == 1
    ex.ledger.log('exit', reason='STOP')
    wait(market, ex, 6, 163000)
    assert [o[0] for o in sent] == [BUY, SELL] and not ex.s.qty


@pytest.mark.parametrize('filled', [False, True])
def test_an_order_that_shows_up_after_all_halts(market, monkeypatch, filled):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    lose(ex, monkeypatch, accepted=False)
    ex.tick()
    wait(market, ex, 62, 182600)
    o = ex.s.orders['buy-1']
    assert o.state == 'not_submitted' and not ex.s.halt
    book = ex.broker._load()
    book['orders'].append(dict(ref=['practice', '900'], side=BUY, limit=o.limit, qty=o.qty, filled=o.qty*filled,
                               amount=o.qty*o.limit*filled, remaining=o.qty*(not filled), day=ex.day, time='090001'))
    book['qty'] += o.qty*filled
    live.save(ex.broker.path, book)
    wait(market, ex, 50, 182600)        # without shares or orders the account is read every 30 seconds
    assert ex.s.halt['reason'] == 'MISMATCH'


def test_a_crash_before_sending_only_delays_the_sale(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)

    def die(*order):
        raise KeyboardInterrupt
    with monkeypatch.context() as patch:
        patch.setattr(ex.broker, 'submit', die)
        with pytest.raises(KeyboardInterrupt):
            market.tick(ex, 148000)
    ex = restart(market, ex)
    wait(market, ex, 10)
    ex = restart(market, ex)            # the proof starts again
    wait(market, ex, 20)
    assert [o.state for o in sales(ex)] == ['unknown']
    wait(market, ex, 8)
    assert not ex.s.qty and not ex.s.halt


def test_an_unanswered_cancel_is_still_asked_again(market, monkeypatch):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    market.tick(ex, 163000)
    rest = ex.s.open(BUY)[-1]
    with monkeypatch.context() as patch:
        patch.setattr(ex.broker, 'cancel', lambda *a: 1/0)
        ex.cancel(rest, market.now)
        ex.ledger.log('exit', reason='STOP')
        ex.ledger.log('intent', id='sell-9', side=SELL, stage=None, limit=150000, qty=ex.s.qty, reason='STOP', plan=1)
        ex.ledger.log('unknown', id='sell-9', error='TimeoutError')
        market.tick(ex, 163000)
        assert rest.cancel == 'unknown'
    wait(market, ex, 40, 163000)
    assert any(e['type'] == 'cancel_open' and e['id'] == rest.id for e in ex.ledger.events)
    assert rest.state == 'cancelled' and not ex.s.qty and not ex.s.halt


def test_a_lost_auction_sale_gets_another_chance(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    ex.ledger.log('exit', reason='STOP')
    market.now = market.now.replace(hour=15, minute=21, second=0)
    ex.session = dict(ex.session, continuousEnd='15:20')
    sent = lose(ex, monkeypatch, accepted=False)

    def auction():
        return dict(tradeAt='2026-12-23T15:19:59+09:00', receivedAt='2026-12-23T15:19:59+09:00', auction=dict(price=148000, phase='A'),
                    bookAt=(market.now+timedelta(seconds=2)).isoformat())
    for _ in range(14):
        market.tick(ex, 148000, **auction())
    assert len(sent) == 2 and not ex.s.halt


# Next day

@pytest.mark.parametrize('accepted', [True, False])
def test_the_next_day_opens_with_the_result(market, monkeypatch, accepted):  # noqa: F811
    ex = holding(market, monkeypatch)
    market.now = market.now.replace(hour=15, minute=19, second=50)
    sent = lose(ex, monkeypatch, accepted)
    market.tick(ex, 148000, bidQty1=20)
    assert ex.s.unresolved
    ex.broker.orders(ex.day)        # the practice broker fills the 20 shares it saw
    nxt = tomorrow(market, ex)
    wait(market, nxt, 30)
    assert nxt.s.session and not nxt.s.halt and nxt.s.exit == 'STOP' and nxt.s.qty == (21 if accepted else 41)
    market.now = market.now.replace(hour=9, minute=0, second=0)
    wait(market, nxt, 10)
    assert not nxt.s.qty and not nxt.s.halt and len(sent) == 2


def test_an_unclear_order_opens_a_halted_day_that_the_user_can_release(market, monkeypatch):  # noqa: F811
    ex, sent = lost_stop(market, monkeypatch, accepted=True)
    book = ex.broker._load()
    book['orders'][-1]['time'] = '120000'       # like ours, but not from those seconds
    live.save(ex.broker.path, book)
    nxt = tomorrow(market, ex)
    alerts = []
    nxt.alert = lambda at: alerts.append(control(nxt.folder/'status.json')['halt'])
    wait(market, nxt, 60)
    assert not nxt.s.session and not alerts
    wait(market, nxt, 1200)
    assert nxt.s.halt['reason'] == 'ORDER_UNKNOWN' and nxt.s.qty == 41 and len(alerts) == 1 and len(sent) == 1
    assert sum(e['type'] == 'halt' for e in live.Ledger(ex.folder, ex.ledger.book, market.clock).events) == 1
    assert not any(e['type'] == 'error' for e in nxt.ledger.events) and len(nxt.ledger.events) < 12
    terminal(monkeypatch)
    acknowledge(market, nxt)
    nxt = restart(market, nxt)
    wait(market, nxt, 10)
    assert not nxt.s.qty and len(sent) == 2


def test_an_unclear_buy_without_shares_is_reported_once_and_can_be_released(market, monkeypatch):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    lose(ex, monkeypatch, accepted=True)
    ex.tick()
    book = ex.broker._load()
    book['orders'][-1]['time'] = '120000'
    live.save(ex.broker.path, book)
    nxt = tomorrow(market, ex)
    alerts = []
    nxt.alert = alerts.append
    wait(market, nxt, 600, 182600)
    status = control(nxt.folder/'status.json')
    assert not nxt.s.session and len(alerts) == 1 and status['mode'] == 'HALTED' and status['openOrders'][0]['state'] == 'unknown'
    assert not any(e['type'] == 'error' for e in nxt.ledger.events) and len(nxt.ledger.events) < 5
    terminal(monkeypatch)
    acknowledge(market, nxt, 0)
    assert not restart(market, nxt).carry().open()


# acknowledge

def halted(market, monkeypatch, **changes):  # noqa: F811
    ex, sent = lost_stop(market, monkeypatch, accepted=True)
    book = ex.broker._load()
    book['orders'][-1].update(dict(time='120000', remaining=0), **changes)
    live.save(ex.broker.path, book)
    wait(market, ex, 64, RESTING)
    assert ex.s.halt
    terminal(monkeypatch)
    return ex


def test_the_user_can_release_an_order_that_changed_nothing(market, monkeypatch):  # noqa: F811
    ex = halted(market, monkeypatch)
    with pytest.raises(SystemExit):
        live.acknowledge(ex.cfg, ex.broker, market.clock, ask=lambda _: 'no')
    ex.ledger.reload()
    assert ex.s.unresolved and ex.s.halt
    acknowledge(market, ex)
    ex.ledger.reload()
    assert not ex.s.open() and not ex.s.halt and closings(ex.ledger)[-1] == ('not_submitted', 'REVIEWED')


@pytest.mark.parametrize('fault', ['resting', 'holdings', 'locked', 'recent'])
def test_the_release_still_needs_a_clean_account(market, monkeypatch, fault):  # noqa: F811
    ex = halted(market, monkeypatch, **(dict(remaining=41) if fault == 'resting' else {}))
    if fault in ('holdings', 'locked'):
        monkeypatch.setattr(ex.broker, 'holdings', lambda: (0, 0) if fault == 'holdings' else (41, 0))
    if fault == 'recent':
        market.now = sales(ex)[0].at+timedelta(seconds=29)
        monkeypatch.setattr(live, 'invalidate', lambda *a: None)
    with pytest.raises(ValueError):
        acknowledge(market, ex)
    ex.ledger.reload()
    assert ex.s.halt


def test_the_release_uses_the_list_first(market, monkeypatch):  # noqa: F811
    """The sale was filled. Its row was missing until the user looked."""
    ex, sent = lost_stop(market, monkeypatch, accepted=True)
    with monkeypatch.context() as patch:
        orders = ex.broker.orders
        patch.setattr(ex.broker, 'orders', lambda day: [r for r in orders(day) if r['side'] == BUY])
        wait(market, ex, 64)
        assert ex.s.halt['reason'] == 'ORDER_UNKNOWN'
    terminal(monkeypatch)
    acknowledge(market, ex, 0)
    ex.ledger.reload()
    assert not ex.s.qty and not ex.s.halt and sales(ex)[0].state == 'filled' and len(sent) == 1
