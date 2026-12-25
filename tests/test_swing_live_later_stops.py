"""Conditions that used to end the exits for good although the shares were still held (LATER_STOPS of 2026-12-23)."""
from datetime import timedelta
import shutil
from types import SimpleNamespace

import pytest

from tests.test_swing_live_auction_sell import late
from tests.test_swing_live_executor import fake_live, market, restart  # noqa: F401
from tests.test_swing_live_failing_start import break_line, crash
from tests.test_swing_live_lost_answer import RESTING, acknowledge, closings, extra, lose, terminal, tomorrow, wait
from tests.test_swing_live_sell_path import holding, sales
from tools import swing_alert, swing_live_executor as live
from tools.pointb_local import save
from tools.swing_live_ledger import BUY, SELL, control
from tools.swing_live_policy import R4
from tools.swing_preflight import last_live, loss_limit, reconcile


def by_hand(ex, monkeypatch, **changes):
    """An order nobody here sent is in today's list, in a form that this program never uses."""
    orders = ex.broker.orders
    row = dict(dict(ref=['1', '900'], side=BUY, qty=5, limit=0, filled=0, amount=0, remaining=5, rejected=0,
                    time='093000', odd=True), **changes)
    if not row['odd']:      # an ordinary limit order
        del row['odd']
    monkeypatch.setattr(ex.broker, 'orders', lambda day: [*orders(day), dict(row)])


# 5. An order placed by hand

@pytest.mark.parametrize('changes', [dict(), dict(remaining=None), dict(ref=None, side=None, time=None), dict(limit=120000, odd=False)])
def test_an_order_by_hand_ends_the_buys_and_not_the_exits(market, monkeypatch, changes):  # noqa: F811
    ex = holding(market, monkeypatch)
    by_hand(ex, monkeypatch, **changes)
    wait(market, ex, 40, 158000)
    status = control(ex.folder/'status.json')
    assert ex.ok and not ex.s.halt and 'FOREIGN_ORDER' in status['buyBlocks'] and not ex.authorized(BUY)
    monkeypatch.setattr(swing_alert, 'LIVE', market.cfg.root)
    text = swing_alert.executor(market.now, True)['live.foreign']
    assert '매도는 계속합니다' in text and '취소하십시오' in text
    ex = restart(market, ex)
    wait(market, ex, 4)
    assert not ex.s.qty and not ex.s.halt and [o.qty for o in sales(ex)] == [41]


def test_an_unreadable_sale_by_hand_does_not_keep_the_day_open(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    by_hand(ex, monkeypatch, side=SELL, remaining=None)
    late(market, '15:32:05')
    ex.tick()
    assert ex.s.ended and not ex.s.halt


def test_a_finished_order_by_hand_changes_nothing(market, monkeypatch):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    by_hand(ex, monkeypatch, remaining=0)
    wait(market, ex, 40, 182600)
    assert ex.ok and len(ex.s.open(BUY)) == 6 and 'FOREIGN_ORDER' not in control(ex.folder/'status.json')['buyBlocks']


def test_a_filled_order_by_hand_is_a_mismatch(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    by_hand(ex, monkeypatch, filled=5, amount=5*158000, remaining=0)
    monkeypatch.setattr(ex.broker, 'holdings', lambda: (46, 46))
    wait(market, ex, 50, 158000)
    assert ex.s.halt['reason'] == 'MISMATCH' and not sales(ex)


@pytest.mark.parametrize('changes,answer', [
    (dict(side='sell', qty=41, limit=None, remaining=0), 'unknown'),        # it could be our lost sale
    (dict(side='sell', qty=41, limit=0, remaining=0), 'not_submitted')])    # a market order cannot
def test_an_unreadable_order_is_never_taken_for_the_lost_one(market, monkeypatch, changes, answer):  # noqa: F811
    ex = holding(market, monkeypatch)
    sent = lose(ex, monkeypatch, accepted=False)
    by_hand(ex, monkeypatch, **changes)
    wait(market, ex, 26)
    assert sales(ex)[0].state == answer and not ex.ledger.ref(sales(ex)[0]) and len(sent) == (1 if answer == 'unknown' else 2)
    wait(market, ex, 40)
    assert (ex.s.halt and ex.s.halt['reason']) == ('ORDER_UNKNOWN' if answer == 'unknown' else None)


# 12, 6, 7, 13. The broker does not show an order of ours, or has not released the shares yet

def hide(ex, monkeypatch, change=lambda row: None, side=None):
    """Leave our own orders out of the broker's list, or show them in another form. Returns a switch that ends it."""
    orders, on = ex.broker.orders, [True]

    def listed(day):
        rows = orders(day)
        return [r for row in rows if (r := change(dict(row)) if on[0] and side in (None, row['side']) else row)]
    monkeypatch.setattr(ex.broker, 'orders', listed)
    return lambda: on.__setitem__(0, False)


def alert(market, ex, monkeypatch):  # noqa: F811
    monkeypatch.setattr(swing_alert, 'LIVE', market.cfg.root)
    found = swing_alert.executor(market.now, True)
    return ' '.join(text for key, text in found.items() if key.startswith('live.') and key != 'live.feed')


@pytest.mark.parametrize('change', [lambda row: None, lambda row: dict(row, odd=True, qty=None)])
def test_an_order_missing_from_the_list_is_waited_for(market, monkeypatch, change):  # noqa: F811
    """The buys rest while the shares of the first five stages are held. The list loses them for two minutes."""
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    market.tick(ex, 160000)
    held = ex.s.qty
    assert held and ex.s.open(BUY)
    back = hide(ex, monkeypatch, change)
    wait(market, ex, 120, 160000)
    assert ex.ok is False and not ex.s.halt and '증권사 주문 목록에 보이지 않' in alert(market, ex, monkeypatch)
    assert not ex.authorized(SELL) and not ex.authorized(BUY)
    ex = restart(market, ex)
    wait(market, ex, 4, 160000)
    assert ex.ok is False and not ex.s.halt
    back()
    wait(market, ex, 4, 160000)
    assert ex.ok and not ex.s.halt and ex.s.qty == held and not alert(market, ex, monkeypatch)
    assert len(ex.broker.orders(ex.day)) == len(ex.s.orders) == 6


def test_a_missing_sale_that_seems_filled_is_unclear(market, monkeypatch):  # noqa: F811
    """The balance moved, but the list does not say what was paid. A fill comes from the list only."""
    ex = holding(market, monkeypatch)
    hide(ex, monkeypatch, side='sell')
    wait(market, ex, 4)
    assert ex.broker.holdings() == (0, 0) and ex.s.qty == 41
    wait(market, ex, 50)
    assert not ex.s.halt
    wait(market, ex, 16)
    assert ex.s.halt['reason'] == 'MISMATCH' and len(sales(ex)) == 1 and ex.s.qty == 41


@pytest.mark.parametrize('night', [False, True])
def test_an_order_that_never_comes_back_ends_with_its_day(market, monkeypatch, night):  # noqa: F811
    """Its holdings show that it was not filled. The next session opens and sells."""
    ex = holding(market, monkeypatch)
    market.tick(ex, 148000)
    market.quote(RESTING)
    assert [o.state for o in sales(ex)] == ['accepted'] and ex.s.qty == 41
    hide(ex, monkeypatch, side='sell')
    if night:       # nobody looked after the close
        market.now = market.now.replace(hour=15, minute=33)
    else:
        # The broker may free the shares before the last check of the day.
        monkeypatch.setattr(ex.broker, '_sellable', lambda book: book['qty'])
        for second in range(5, 180, 5):
            late(market, f'15:3{second//60}:{second%60:02}')
            ex.tick()
        assert ex.s.ended and not ex.s.halt and closings(ex.ledger)[-1] == ('cancelled', 'EXPIRED')
    nxt = tomorrow(market, ex, 9, 0)
    monkeypatch.setattr(ex.broker, 'orders', lambda day, all=ex.broker.orders: all(day) if day == ex.day else
                        [o for o in nxt.broker._sync()['orders'] if o['day'] == day])
    wait(market, nxt, 40)
    assert not nxt.s.qty and not nxt.s.halt and [o.qty for o in sales(nxt)] == [41]


def test_yesterdays_order_that_contradicts_the_list_opens_a_halted_day(market, monkeypatch):  # noqa: F811
    """It used to raise on every tick: no session, and no way to release it."""
    ex = holding(market, monkeypatch)
    market.tick(ex, 148000)
    market.quote(RESTING)
    back = hide(ex, monkeypatch, lambda row: dict(row, qty=40, remaining=0), side='sell')
    nxt = tomorrow(market, ex, 9, 0)
    calls = []
    nxt.alert = lambda now: calls.append(control(nxt.folder/'status.json')['halt']['reason'])
    wait(market, nxt, 40)
    assert not nxt.s.session and not calls
    wait(market, nxt, 30)
    assert nxt.s.halt['reason'] == 'MISMATCH' and nxt.s.qty == 41 and not sales(nxt)
    assert len(calls) == 1 and '증권사 화면을 확인' in calls[0]
    terminal(monkeypatch)
    acknowledge(market, nxt)
    back()
    nxt = restart(market, nxt)
    wait(market, nxt, 10)
    assert not nxt.s.qty and not nxt.s.halt


@pytest.mark.parametrize('lines', ['', '{"broken\n'])
def test_an_order_number_that_was_lost_is_found_again(market, monkeypatch, lines):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    ex.ledger.ref_path.write_text(lines)
    ex = restart(market, ex)
    assert not ex.ledger.ref(ex.s.orders['buy-1'])
    wait(market, ex, 4, 182600)
    assert ex.ok and not ex.s.halt and all(ex.ledger.ref(o) for o in ex.s.orders.values())
    market.tick(ex, 158000)
    wait(market, ex, 4)
    assert not ex.s.qty and not ex.s.open() and len(sales(ex)) == 1


def test_a_lost_number_with_two_candidates_waits_and_ends_with_the_day(market, monkeypatch):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    ex.ledger.ref_path.unlink()
    extra(ex, monkeypatch, remaining=0)
    ex = restart(market, ex)
    wait(market, ex, 40, 182600)
    lost = [o for o in ex.s.open() if not ex.ledger.ref(o)]
    assert len(lost) == 1 and ex.ok is False and not ex.s.halt


@pytest.mark.parametrize('free', [0, 21])
def test_shares_that_the_broker_still_holds_back_are_waited_for(market, monkeypatch, free):  # noqa: F811
    ex = holding(market, monkeypatch)
    monkeypatch.setattr(ex.broker, '_sellable', lambda book: free)
    wait(market, ex, 60)
    assert ex.ok is False and not ex.s.halt and not sales(ex) and '묶여' in alert(market, ex, monkeypatch)
    monkeypatch.setattr(ex.broker, '_sellable', lambda book: book['qty'])
    wait(market, ex, 6)
    assert not ex.s.qty and not ex.s.halt and [o.qty for o in sales(ex)] == [41]


# 8 to 10. A damaged record, another account, another book

def damaged(ex, day, book=None, **status):
    """An older day with the same events, one of them unreadable."""
    folder = ex.cfg.root/day
    shutil.copytree(ex.folder, folder)
    events = folder/'events.jsonl'
    if book:
        events.write_text(events.read_text().replace(ex.ledger.book, book))
    break_line(folder)
    save(folder/'status.json', dict(control(ex.folder/'status.json'), date=day, **status))
    return folder


CLOSED = dict(position=None, openOrders=[], halt=None)


@pytest.mark.parametrize('book,status', [
    (None, {}),                                                             # a newer day took everything over
    ('LIVE/one-share-test', dict(CLOSED, policy='one-share-test')),         # its last status shows that nothing was left
    ('DRY_RUN/r4', dict(CLOSED, mode='DRY_RUN'))])
def test_a_damaged_old_day_that_was_closed_does_not_stop_today(market, monkeypatch, book, status):  # noqa: F811
    ex = holding(market, monkeypatch)
    damaged(ex, '2026-12-22', book, **status)
    nxt = tomorrow(market, ex, 9, 0)
    wait(market, nxt, 20)
    assert not nxt.s.qty and [o.qty for o in sales(nxt)] == [41]
    assert last_live(ex.cfg.root, nxt.day)['date'] == nxt.day


@pytest.mark.parametrize('changes', [
    dict(position=dict(qty=1)), dict(openOrders=[{}]), dict(halt=dict(reason='MISMATCH')), dict(failing=True, openOrders=None),
    dict(at='2026-12-20T09:00:00+09:00'), dict(policy='r5')])
def test_a_damaged_old_day_that_may_hold_shares_is_told(market, monkeypatch, changes):  # noqa: F811
    ex = holding(market, monkeypatch)
    folder = damaged(ex, '2026-12-22', 'LIVE/one-share-test', **dict(dict(CLOSED, policy='one-share-test'), **changes))
    if 'policy' in changes:         # the last status belongs to a third book
        events = folder/'events.jsonl'
        events.write_text(events.read_text().replace('LIVE/one-share-test', 'LIVE/other'))
    market.now = (market.now+timedelta(days=1)).replace(hour=8, minute=52)
    cannot_start(market, monkeypatch, ex)
    assert '손상' in alert(market, ex, monkeypatch)
    with pytest.raises(ValueError):
        last_live(ex.cfg.root, ex.day)


def fails(market, ex):  # noqa: F811
    for _ in range(5):
        market.now += timedelta(seconds=2)
        ex.step()


def cannot_start(market, monkeypatch, ex):  # noqa: F811
    with pytest.raises(ValueError) as error:
        restart(market, ex)
    with monkeypatch.context() as patch, pytest.raises(ValueError):
        crash(market, patch, error.value)


@pytest.mark.parametrize('cause,word', [('LEDGER', '백업'), ('ACCOUNT', '계좌 설정'), ('KEY', '계좌 표식'), ('OTHER_BOOK', '다른 운용 방식')])
def test_the_cause_of_a_failing_start_is_told(market, monkeypatch, cause, word):  # noqa: F811
    ex = holding(market, monkeypatch)
    other = ex.cfg.root/'2026-12-22'
    if cause == 'LEDGER':
        break_line(ex.folder)
    elif cause == 'KEY':
        (ex.cfg.root/'account.key').unlink()
    elif cause == 'OTHER_BOOK':
        shutil.copytree(ex.folder, other)
        (other/'events.jsonl').write_text((other/'events.jsonl').read_text().replace(ex.ledger.book, 'LIVE/one-share-test'))
    else:
        monkeypatch.setattr(live, 'binding', lambda *a: 'other')
    if cause in ('LEDGER', 'OTHER_BOOK'):       # the constructor already stops
        market.now = (market.now+timedelta(days=1)).replace(hour=8, minute=52)
        cannot_start(market, monkeypatch, ex)
    else:
        nxt = tomorrow(market, ex)
        fails(market, nxt)
        assert not nxt.s.session
    text = alert(market, SimpleNamespace(cfg=ex.cfg), monkeypatch)
    assert '자동 매도가 돌고 있지 않습니다' in text and word in text and '증권사 앱' in text
    assert not any(c.isdigit() for c in text)


def test_a_restart_that_cannot_read_today_keeps_the_figures(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    before = control(ex.folder/'status.json')
    text = (ex.folder/'events.jsonl').read_text()
    break_line(ex.folder)
    cannot_start(market, monkeypatch, ex)
    assert control(ex.folder/'status.json') == dict(before, cause='LEDGER')
    assert '손상' in alert(market, ex, monkeypatch)
    (ex.folder/'events.jsonl').write_text(text)         # from the backup
    ex = restart(market, ex)
    wait(market, ex, 6)
    assert not ex.s.qty and 'cause' not in control(ex.folder/'status.json')


# 14. The order was closed by a review after the last status had been written

@pytest.mark.parametrize('reviewed', [True, False])
def test_a_review_after_the_close_lets_the_next_day_trade(market, monkeypatch, reviewed):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    lose(ex, monkeypatch, accepted=True)
    ex.tick()
    book = ex.broker._load()
    book['orders'][-1]['time'] = '120000'       # it cannot be told whether this is ours
    save(ex.broker.path, book)
    nxt = tomorrow(market, ex)
    wait(market, nxt, 80)
    assert control(nxt.folder/'status.json')['mode'] == 'HALTED' and not nxt.s.session
    assert [o['state'] for o in control(ex.folder/'status.json')['openOrders']] == ['unknown']
    market.now = market.now.replace(hour=16, minute=0)
    if reviewed:
        terminal(monkeypatch)
        acknowledge(market, nxt, 0)
    later = (market.now+timedelta(days=1)).date().isoformat()
    if reviewed:
        record = last_live(ex.cfg.root, later)
        assert record['date'] == ex.day and reconcile((0, 0), 0, record, later)[0] is True
        assert loss_limit(record, later, None)[0] is True
    else:
        with pytest.raises(ValueError):
            last_live(ex.cfg.root, later)
    with pytest.raises(ValueError):             # the status of the running day still shows the halt
        last_live(ex.cfg.root, nxt.day)


@pytest.mark.parametrize('known,passes', [(True, True), (False, False), ('no number', False), ('open', False)])
def test_the_ledger_answers_only_for_an_order_that_it_has(market, monkeypatch, known, passes):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    status = control(ex.folder/'status.json')
    ids = [o['id'] for o in status['openOrders']]
    assert ids and ids == [o.id for o in ex.s.open()]
    if known == 'open':
        ids = ids[1:]
    market.now += timedelta(seconds=1)
    for i in ids:
        ex.ledger.log('closed', id=i, state='cancelled', reason='EXPIRED')
    if known is False:                  # the ledger was lost with this order in it
        status['openOrders'][0]['id'] = 'buy-99'
    elif known == 'no number':          # written by an older version
        del status['openOrders'][0]['id']
    save(ex.folder/'status.json', status)
    later = (market.now+timedelta(days=1)).date().isoformat()
    past = last_live(ex.cfg.root, later)
    assert reconcile((0, 0), 0, past, later)[0] is passes
    assert bool(past['openOrders']) is not passes


@pytest.mark.parametrize('held', [False, True])
def test_orders_that_ended_while_the_pc_was_off_do_not_stop_the_buys_for_good(market, monkeypatch, held):  # noqa: F811
    """The next morning finishes them in the ledger. Without a session that day, no new status replaced the old one."""
    if held:        # the sale fills completely
        ex = holding(market, monkeypatch)
        market.tick(ex, 148000)
        market.quote(RESTING)
        ex.publish(None, market.now)
        market.quote(148000)
        assert ex.s.qty == 41 and not ex.broker._sync()['qty']
    else:           # the buys expire
        ex, _ = fake_live(market, monkeypatch, R4)
        ex.tick()
        assert len(ex.s.open(BUY)) == 6
    day = ex.day
    with pytest.raises(AssertionError):         # as long as nothing has finished them, they are a difference
        flat(ex, day)
    monkeypatch.setattr(live, 'preflight', lambda *args: False)
    nxt = tomorrow(market, ex)
    for _ in range(60):
        market.tick(nxt)
    assert not nxt.s.session and not live.exposed(ex.cfg.root, nxt.day, market.clock)
    for days in (1, 2, 7):
        flat(ex, (market.now+timedelta(days=days)).date().isoformat())


def flat(ex, day):
    assert reconcile((0, 0), 0, last_live(ex.cfg.root, day), day)[0] is True


# 4. The user traded in the broker's app: `manual` records those fills, `acknowledge` releases the halt

def app(ex, monkeypatch):
    """Orders from the broker's app. `trade` adds a finished one, on `day` or on the ledger's day."""
    orders, holdings, rows = ex.broker.orders, ex.broker.holdings, []

    def trade(side, qty, price=149000, day=ex.day, **changes):
        rows.append((day, dict(dict(ref=['1', str(900+len(rows))], side=side, qty=qty, limit=0, filled=qty, amount=qty*price,
                                    remaining=0, rejected=0, time='093000', odd=True), **changes)))
        moved = sum(f['filled']*(1 if f['side'] == BUY else -1) for _, f in rows if f['filled'] and f['side'])
        monkeypatch.setattr(ex.broker, 'holdings', lambda: tuple(n+moved for n in holdings()))
    monkeypatch.setattr(ex.broker, 'orders', lambda day: [*orders(day), *(dict(r) for d, r in rows if d == day)])
    return trade


def record(market, ex, count):  # noqa: F811
    live.manual(ex.cfg, ex.broker, market.clock, ask=lambda _: f'010060 직접 매매 {count}건 반영')


def stopped(market, monkeypatch, *trades):  # noqa: F811
    ex = holding(market, monkeypatch)
    trade = app(ex, monkeypatch)
    for t in trades:
        trade(*t)
    wait(market, ex, 60, 158000)
    assert ex.s.halt['reason'] == 'MISMATCH'
    terminal(monkeypatch)
    return ex, trade


def test_shares_sold_by_hand_are_recorded_and_the_rest_is_managed(market, monkeypatch, capsys):  # noqa: F811
    ex, _ = stopped(market, monkeypatch, (SELL, 10, 160000), (BUY, 2, 150000))
    with pytest.raises(ValueError):
        acknowledge(market, ex, 33)         # the only way out before this command
    cash, realized, average = ex.s.cash, ex.s.realized, ex.s.position['avg']
    record(market, ex, 2)
    text = capsys.readouterr().out
    assert '41주' in text and '33주' in text and '160,000.00원' in text and '900' not in text.replace('09:30:00', '')
    nxt = restart(market, ex)
    fee, tax = nxt.s.session['fee'], nxt.s.session['tax']
    assert nxt.s.halt and nxt.s.qty == 33 and not sales(nxt)
    assert nxt.s.cash == pytest.approx(cash+1600000*(1-fee-tax)-300000*(1+fee))
    assert nxt.s.realized == pytest.approx(realized+1600000*(1-fee-tax)-10*average*(1+fee))
    assert nxt.s.position['avg'] == pytest.approx((31*average+300000)/33)
    acknowledge(market, nxt, 33)
    nxt = restart(market, nxt)
    wait(market, nxt, 10)
    assert not nxt.s.qty and [o.qty for o in sales(nxt)] == [33] and not nxt.s.halt
    with pytest.raises(SystemExit):
        record(market, nxt, 2)              # nothing is recorded twice


def test_everything_sold_by_hand_lets_the_next_day_trade(market, monkeypatch):  # noqa: F811
    ex, _ = stopped(market, monkeypatch, (SELL, 41, 160000))
    market.now = market.now.replace(hour=16)
    record(market, ex, 1)
    acknowledge(market, ex, 0)
    later = (market.now+timedelta(days=1)).date().isoformat()
    past = last_live(ex.cfg.root, later)
    assert control(ex.folder/'status.json')['position']['qty'] == 41        # written before the review
    assert past['position'] is None and reconcile((0, 0), 0, past, later)[0] is True
    assert not live.exposed(ex.cfg.root, later, market.clock)


def test_a_sale_after_the_close_is_found_the_next_day(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    trade = app(ex, monkeypatch)
    trade(SELL, 10, day=ex.day)
    nxt = tomorrow(market, ex, 9, 0)
    wait(market, nxt, 40)
    assert nxt.s.halt and nxt.s.qty == 41
    terminal(monkeypatch)
    record(market, nxt, 1)
    acknowledge(market, nxt, 31)
    trade(SELL, 1, day=nxt.day)             # and again: only the new one is recorded
    nxt = restart(market, nxt)
    wait(market, nxt, 60, 158000)
    assert nxt.s.halt
    record(market, nxt, 1)
    acknowledge(market, nxt, 30)
    assert [len(e['fills']) for e in nxt.ledger.events if e['type'] == 'manual'] == [1]
    nxt = restart(market, nxt)
    assert nxt.s.qty == 30 and [len(e['fills']) for e in nxt.ledger.events if e['type'] == 'manual'] == [1, 1]


@pytest.mark.parametrize('fault', ['no side', 'other quantity', 'unreadable', 'resting', 'locked', 'own order', 'flat buy', 'phrase',
                                   'changed', 'KILL', 'account', 'lost number'])
def test_a_difference_that_is_not_explained_exactly_is_never_recorded(market, monkeypatch, fault):  # noqa: F811
    ex, trade = stopped(market, monkeypatch, (SELL, 10))
    if fault == 'no side':
        trade(None, 1)
    holdings, asked = ex.broker.holdings(), []
    if fault == 'other quantity':
        monkeypatch.setattr(ex.broker, 'holdings', lambda: (30, 30))
    elif fault == 'unreadable':
        trade(SELL, 1, filled=None)
    elif fault == 'resting':
        trade(SELL, 5, filled=0, amount=0, remaining=5)
    elif fault == 'locked':
        monkeypatch.setattr(ex.broker, 'holdings', lambda: (holdings[0], 0))
    elif fault == 'own order':
        ex.ledger.log('intent', id='sell-9', side=SELL, stage=1, limit=148000, qty=1, reason='STOP', plan=0)
    elif fault == 'flat buy':
        trade(SELL, 31)
        trade(BUY, 3, time='100000')
    elif fault == 'KILL':
        (ex.cfg.root/'KILL').touch()
    elif fault == 'account':
        monkeypatch.setattr(live, 'binding', lambda *a: 'other')
    elif fault == 'lost number':
        ex.ledger.ref_path.unlink()
    before = ex.ledger.path.read_text()

    def answer(text):
        asked.append(text)
        if fault == 'changed':
            trade(SELL, 1)
        return '예' if fault == 'phrase' else text.split('“')[1].split('”')[0]
    with pytest.raises(SystemExit):
        live.manual(ex.cfg, ex.broker, market.clock, ask=answer)
    lines = live.Ledger(ex.folder, ex.ledger.book, market.clock)
    assert not any(e['type'] == 'manual' for e in lines.events) and lines.state.halt and lines.state.qty == 41
    assert bool(asked) is (fault in ('phrase', 'changed'))
    assert fault == 'own order' or ex.ledger.path.read_text() == before


def test_manual_needs_a_terminal(monkeypatch):
    monkeypatch.setattr('sys.stdin.isatty', lambda: False, raising=False)
    with pytest.raises(SystemExit):
        live.main(['manual'])


# Several at once

def test_a_sale_by_hand_that_rests_only_makes_the_exits_wait(market, monkeypatch):  # noqa: F811
    ex = holding(market, monkeypatch)
    back = ex.broker.orders
    by_hand(ex, monkeypatch, side=SELL, qty=10, limit=170000, remaining=10, odd=False)
    monkeypatch.setattr(ex.broker, '_sellable', lambda book: book['qty']-10)
    wait(market, ex, 60)
    assert not ex.s.halt and not sales(ex) and '묶여' in alert(market, ex, monkeypatch)
    monkeypatch.setattr(ex.broker, 'orders', back)      # the user cancels it
    monkeypatch.setattr(ex.broker, '_sellable', lambda book: book['qty'])
    wait(market, ex, 6)
    assert not ex.s.qty and [o.qty for o in sales(ex)] == [41]


@pytest.mark.parametrize('changes,ours', [
    (dict(), False), (dict(limit=120000, odd=False), False),
    (dict(side=None, limit=None, qty=None), True), (dict(side=SELL, qty=41, limit=None), True)])
def test_a_lost_sale_beside_a_stranger(market, monkeypatch, changes, ours):  # noqa: F811
    """The proof that the broker never got it goes on, unless the stranger could be that sale."""
    ex = holding(market, monkeypatch)
    by_hand(ex, monkeypatch, **changes)
    sent = lose(ex, monkeypatch, accepted=False)
    market.tick(ex, 148000)
    wait(market, ex, 12)
    assert len(sent) == 1 and not ex.s.halt
    wait(market, ex, 60)
    if ours:
        assert ex.s.halt['reason'] == 'MISMATCH' and len(sent) == 1
    else:
        assert closings(ex.ledger) == [('not_submitted', 'NOT_LISTED')] and len(sent) == 2
        assert not ex.s.qty and not ex.s.halt


@pytest.mark.parametrize('same', [False, True])
def test_a_sale_that_arrived_without_an_answer_beside_a_stranger(market, monkeypatch, same):  # noqa: F811
    """It is never sent again, not even if somebody placed the very same order."""
    ex = holding(market, monkeypatch)
    if not same:
        by_hand(ex, monkeypatch, limit=120000, odd=False)
    sent = lose(ex, monkeypatch, accepted=True)
    if same:
        extra(ex, monkeypatch)
    for _ in range(45):
        market.tick(ex, 148000)
    assert len(sent) == 1
    if same:
        assert ex.s.halt
    else:
        assert not ex.s.qty and not ex.s.halt


# The PC was off at the close. The daily amount is fixed before the executor finishes yesterday's orders

def prepare(market, ex, monkeypatch):  # noqa: F811
    monkeypatch.setattr(live, 'standing', lambda *_: dict(binding=live.binding(ex.cfg.root, ex.broker), reapproved=False,
                                                          at=market.now.isoformat()))
    monkeypatch.setattr(live, 'control', lambda path, real=live.control: None if path.name == 'arm.json' else real(path))
    monkeypatch.setattr(ex.broker, 'submit', lambda *_: pytest.fail('an order'))
    live.confirm(ex.cfg, ex.broker, R4, clock=market.clock, calendar=market.calendar, action='prepare')


def next_morning(market, monkeypatch):  # noqa: F811
    ex, _ = fake_live(market, monkeypatch, R4)
    ex.tick()
    assert len(ex.s.open(BUY)) == 6
    market.now = (market.now+timedelta(days=1)).replace(hour=8, minute=46)
    market.quote()
    return ex, ex.cfg.root/market.now.date().isoformat()/'arm.json'


def test_the_daily_amount_is_fixed_although_yesterdays_buys_look_open(market, monkeypatch):  # noqa: F811
    ex, amount = next_morning(market, monkeypatch)
    before = ex.ledger.path.read_bytes()
    prepare(market, ex, monkeypatch)
    assert amount.exists() and ex.ledger.path.read_bytes() == before


@pytest.mark.parametrize('changes', [dict(remaining=1), dict(remaining=None), dict(filled=1, amount=150000)])
def test_no_daily_amount_while_an_order_of_yesterday_may_still_count(market, monkeypatch, changes):  # noqa: F811
    ex, amount = next_morning(market, monkeypatch)
    orders = ex.broker.orders
    monkeypatch.setattr(ex.broker, 'orders', lambda day: [*orders(day)[:-1], dict(orders(day)[-1], **changes)])
    with pytest.raises(SystemExit):
        prepare(market, ex, monkeypatch)
    assert not amount.exists()


def test_no_daily_amount_with_an_unanswered_order_or_other_holdings(market, monkeypatch):  # noqa: F811
    ex, amount = next_morning(market, monkeypatch)
    with monkeypatch.context() as other:
        other.setattr(ex.broker, 'holdings', lambda: (1, 1))
        with pytest.raises(SystemExit):
            prepare(market, ex, other)
    ex.ledger.log('cancel_intent', id=ex.s.open(BUY)[0].id)
    with pytest.raises(SystemExit):
        prepare(market, ex, monkeypatch)
    assert not amount.exists()


def test_the_list_may_be_incomplete_for_two_minutes_after_the_close(market, monkeypatch):  # noqa: F811
    """No alarm then, and no false all-clear for an alarm from before. Afterwards it is an alarm again."""
    ex = holding(market, monkeypatch)
    monkeypatch.setattr(swing_alert, 'LIVE', market.cfg.root)
    monkeypatch.setattr(swing_alert.h, 'calendar_info', market.calendar)

    def alarm(clock, problem):
        late(market, clock)
        save(ex.folder/'status.json', dict(control(ex.folder/'status.json'), lastReconcile=dict(ok=False, problems=[problem])))
        quiet = swing_alert.recovery('live.reconcile', '', {}, market.now) is None
        return 'live.reconcile' in swing_alert.executor(market.now, clock < '15:30'), quiet
    assert alarm('15:29:59', 'ORDER_UNSEEN') == (True, False)
    assert alarm('15:30:05', 'MISMATCH') == (True, True)
    assert alarm('15:30:05', 'ORDER_UNSEEN') == alarm('15:32:30', 'ORDER_UNSEEN') == (False, True)
    assert alarm('15:33:00', 'ORDER_UNSEEN') == (True, False)
