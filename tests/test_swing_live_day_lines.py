"""The two messages of a normal day: the orders after the open and the result after the close. Made-up ledgers, no channel."""
from datetime import datetime, timedelta
import json
from types import SimpleNamespace

import pytest

from mi_service.store import encode
from tests.test_swing_live_executor import market  # noqa: F401
from tests.test_swing_live_r5 import r5_market  # noqa: F401
from tests.test_swing_live_r6 import account  # noqa: F401
from tools import swing_alert as alert, swing_events, swing_live_symbols as symbols, swing_preflight, swing_session as jobs

OCI, SL = '010060', '005850'
DAY = '2026-12-28'
FEE, TAX = .001, .002
R7 = dict(levels=[4, 6, 8.5, 11, 13, 16], weights=[14, 3, 3, 3, 3, 1], targets=[], stop=15, stopFrom=6, hold=10,
          exitAt='close', policy='r7')
R5 = {k: v for k, v in R7.items() if k != 'policy'}
BASE = '전 거래일 종가에서 잰 값입니다.'
ENDS = BASE+' 닿지 않으면 사지 않습니다.'
NEXT = '다음 거래일은 12/29(화)입니다.'


def at(clock, day=DAY):
    return datetime.fromisoformat(f'{day}T{clock}+09:00')


@pytest.fixture
def desk(tmp_path, monkeypatch):
    box = SimpleNamespace(sent=[], ok=True, root=tmp_path/'prism-live-oci', next='2026-12-29', opens={},
                          session=dict(date=DAY, open='09:00', close='15:30'), stocks=[None], book='LIVE/r5')
    for name, value in (('HOME', tmp_path/'alerts'), ('LIVE', box.root), ('CONFIG', tmp_path/'none'), ('channel', lambda: None)):
        monkeypatch.setattr(alert, name, value)
    monkeypatch.delenv('PRISM_SWING_DAILY', raising=False)
    monkeypatch.setattr(alert.ops_alert, 'send_ops_alert_sync', lambda text: box.sent.append(text) or box.ok)
    for name in ('noBuyDates', 'laterNoBuyDates', 'stocks'):
        monkeypatch.setitem(swing_events.CALENDAR, name, {})
    monkeypatch.setattr(alert.h, 'calendar_info', lambda now: (
        None, box.session if now.date().isoformat() == DAY else dict(open=box.opens.get(now.date().isoformat(), '09:00')), box.next))

    def two():
        box.stocks = [symbols.config(ticker, box.root) for ticker in (OCI, SL)]

    def folder(ticker=OCI):
        path = symbols.config(ticker, box.root).root/DAY
        path.mkdir(parents=True, exist_ok=True)
        return path

    def write(*events, ticker=OCI, clock='09:00:20'):
        path = folder(ticker)/'events.jsonl'
        rows = [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []
        for e in events:
            rows.append(dict(dict(seq=len(rows)+1, at=at(clock).isoformat(), book=box.book), **e))
        path.write_text(''.join(encode(r)+'\n' for r in rows))

    def status(ticker=OCI, clock='15:32:05', day=1, unrealized=0, date=DAY, **held):
        alert.save(folder(ticker)/'status.json', dict(date=date, at=at(clock).isoformat(), pnl=dict(unrealized=unrealized),
                                                      position=dict(dict(qty=10, avg=96.0, stage=1, day=day), **held)))

    def look(clock):
        """One round of the monitor. Returns the lines of its message without the title."""
        before = len(box.sent)
        box.result = alert.daily(at(clock), box.session, box.stocks)
        return [text.split('\n', 1)[1].split('\n') for text in box.sent[before:]]
    box.two, box.folder, box.write, box.status, box.look = two, folder, write, status, look
    return box


def session(position=None, realized=0, prior=100):
    return dict(type='session', date=DAY, policy='r7', cash=10000, realized=realized, fee=FEE, tax=TAX, position=position,
                priorClose=prior)


def plan(terms=R7, anchor=100):
    return dict(type='plan', signal=1, anchor=anchor, weights=[], buys=[], **(dict(r5=terms) if terms else {}))


def order(stage, limit, qty=10, side='buy', reason=None, id=None):
    id = id or f'{side}-{stage}'
    return [dict(type='intent', id=id, side=side, stage=stage, limit=limit, qty=qty, reason=reason, plan=1),
            dict(type='accepted', id=id)]


def fill(id, qty, amount):
    return dict(type='fill', id=id, filled=qty, amount=amount)


def shares(qty=10, avg=100, stage=1, anchor=100, terms=R7):
    return dict(qty=qty, avg=avg, stage=stage, sold=0, lastLimit=avg, entry='2026-12-24', anchor=anchor, weights=[], r5=terms)


END = dict(type='session_end')


# The orders

def test_the_orders_of_two_stocks_are_told_once(desk):
    desk.two()
    desk.write(session(), plan(), *order(1, 96))
    desk.write(session(), plan(), *order(2, 94), *order(1, 95.8), *order(3, 91.5), ticker=SL)
    assert desk.look('09:01:59') == []
    assert desk.look('09:02:00') == [['[주문] OCI홀딩스: 매수 1차 -4.0% · 손절 -16.0%',
                                      '[주문] 에스엘: 매수 1차 -4.2%, 2차 -6.0%, 3차 -8.5% · 손절 -16.0%', ENDS]]
    assert desk.sent[0].startswith('[PRISM 스윙] 12/28 09:02\n')
    assert all(desk.look(f'{hour:02}:{minute:02}:00') == [] for hour in range(9, 15) for minute in range(60)
               if (hour, minute) > (9, 2))


def test_r5_names_no_stop_and_one_stock_alone_works(desk):
    desk.write(session(), plan(R5), *order(1, 96))
    assert desk.look('09:02:30') == [['[주문] OCI홀딩스: 매수 1차 -4.0%', ENDS]]


def test_a_late_opening_moves_the_time(desk):
    desk.session['open'] = '10:00'
    desk.write(session(), plan(), *order(1, 96))
    assert desk.look('09:30:00') == desk.look('10:01:59') == []
    assert len(desk.look('10:02:00')) == 1


def test_nothing_accepted_is_never_told(desk):
    refused = order(2, 94)
    desk.write(session(), plan(), order(1, 96)[0], *refused, dict(type='closed', id='buy-2', state='rejected', reason='REFUSED'),
               *order(None, 110, side='sell', reason='STOP'))
    assert desk.look('09:02:00') == desk.look('15:00:00') == [] and desk.result
    # The first check with an accepted buy tells it, and without the refused one.
    desk.write(dict(type='accepted', id='buy-1'))
    assert desk.look('15:01:00')[0][0] == '[주문] OCI홀딩스: 매수 1차 -4.0% · 손절 -16.0%'


def test_a_stock_without_a_buy_at_that_moment_is_not_told_later(desk):
    desk.two()
    desk.write(session(), plan(), *order(1, 96))
    assert len(desk.look('09:02:00')[0]) == 2
    desk.write(session(), plan(), *order(1, 96), ticker=SL)
    assert desk.look('09:03:00') == []


def test_a_fill_or_a_second_order_does_not_change_the_line(desk):
    desk.write(session(), plan(), *order(1, 96), *order(2, 94), fill('buy-1', 10, 960), plan(anchor=100),
               dict(type='closed', id='buy-2', state='cancelled', reason='REQUESTED'), *order(2, 93, id='again'))
    assert desk.look('09:02:00')[0][0] == '[주문] OCI홀딩스: 매수 1차 -4.0%, 2차 -7.0% · 손절 -16.0%'


# A stock that may buy and has no order

WAITING = '아직 매수 주문이 없습니다. 대시보드의 현황을 확인하십시오.'
REFUSED = '매수 주문이 접수되지 않았습니다. 증권사 앱의 오늘 주문 내역과 대시보드의 현황을 확인하십시오.'


@pytest.fixture
def go(desk, monkeypatch):
    """Both stocks passed the check and may buy. OCI has its order, the other one has none."""
    desk.two()
    desk.verdict, desk.no, desk.low, desk.faults = 'GO', False, False, {}
    monkeypatch.setattr(swing_preflight, 'decision', lambda at, root: desk.verdict)
    monkeypatch.setattr(alert, 'declined', lambda at, cfg: desk.no)
    monkeypatch.setattr(alert, 'below_average', lambda root, at: desk.low)
    monkeypatch.setattr(alert, 'executor', lambda at, trading, cfg: desk.faults if trading else pytest.fail('not trading'))
    desk.write(session(), plan(), *order(1, 96))
    return desk


FIRST = '[주문] OCI홀딩스: 매수 1차 -4.0% · 손절 -16.0%'


def test_a_late_first_order_is_waited_for_and_told_with_the_others(go):
    go.write(session(), dict(plan(), buys=[dict(stage=1, limit=96, qty=1)]), ticker=SL)
    assert go.look('09:02:00') == go.look('09:04:00') == [] and go.result
    go.write(*order(1, 95.8), ticker=SL)
    assert go.look('09:05:00') == [[FIRST, '[주문] 에스엘: 매수 1차 -4.2% · 손절 -16.0%', ENDS]]
    assert go.look('09:11:00') == []


@pytest.mark.parametrize('events,text', [
    ([], WAITING), ([session()], WAITING), ([dict(session(), policy='r5'), dict(type='signal', signal=0)], WAITING),
    ([session(), dict(plan(), buys=[dict(stage=1, limit=96, qty=1)])], WAITING),
    ([session(), dict(plan(), buys=[dict(stage=1, limit=96, qty=1)]), order(1, 96)[0]], REFUSED),
    ([session(), dict(plan(), buys=[dict(stage=1, limit=96, qty=1)]), *order(1, 96),
      dict(type='closed', id='buy-1', state='rejected', reason='REFUSED')], REFUSED)])
def test_a_stock_without_an_order_is_named_ten_minutes_after_the_open(go, events, text):
    go.write(*events, ticker=SL)
    assert go.look('09:02:00') == go.look('09:09:59') == [] and go.result
    assert go.look('09:10:00') == [[FIRST, '[주문] 에스엘: '+text, ENDS]]
    assert go.look('09:11:00') == go.look('14:00:00') == []


@pytest.mark.parametrize('events,text', [
    ([session(), plan()], '정한 돈이 한 주 값보다 적어 오늘은 사지 않습니다.'),
    ([session(), dict(type='signal', signal=0)], '가격이 이미 모두 파는 가격에 닿아 오늘은 사지 않습니다.')])
def test_a_known_reason_is_told_at_once(go, events, text):
    go.write(*events, ticker=SL)
    assert go.look('09:02:00') == [[FIRST, '[주문] 에스엘: '+text, ENDS]]


def test_a_line_without_a_percentage_explains_none(go):
    go.stocks = go.stocks[1:]
    go.write(session(), order(1, 96)[0], ticker=SL)
    assert go.look('09:10:00') == [['[주문] 에스엘: '+REFUSED]]


@pytest.mark.parametrize('change', [
    dict(verdict='NO_GO'), dict(no=True), dict(no=None), dict(low=True), 'resting', dict(faults={'live.rejected': 'x'}),
    [session(shares(terms=R5)), plan(R5)], [session(), dict(type='halt', reason='MISMATCH')], [session(), dict(type='limit', hit='DAY')],
    [session(shares()), *order(None, 110, side='sell', reason='STOP'), fill('sell-None', 10, 1100)], [session(), END]])
def test_what_has_a_message_of_its_own_is_not_told_twice(go, monkeypatch, change):
    if change == 'resting':
        monkeypatch.setitem(swing_events.CALENDAR, 'stocks', {SL: {
            'from': '2026-12-22', 'through': '2027-02-04', 'noBuyDates': {DAY: '배당락일입니다.'}}})
    elif isinstance(change, list):
        go.write(*change, ticker=SL)
    else:
        vars(go).update(change)
    first = go.look('09:02:00')
    assert (first or go.look('09:10:00')) == [[FIRST, ENDS]] and bool(first) == (change != dict(faults={'live.rejected': 'x'}))


def test_the_orders_are_not_told_after_the_close(desk):
    desk.write(session(), plan(), *order(1, 96))
    assert desk.look('15:30:00') == desk.look('20:00:00') == []


# Bought from an anchor of 60,000. Yesterday's close is 56,200. The stop is 16 % below the anchor, at 50,400.
# 55,300/56,200 = 0.98399, 54,100/56,200 = 0.96263, 50,400/56,200 = 0.89680
OLD = dict(position=shares(avg=57000, stage=3, anchor=60000), prior=56200)


def test_a_held_stock_counts_from_yesterday_and_not_from_its_first_day(desk):
    desk.write(session(**OLD), plan(anchor=60000), *order(4, 55300), *order(5, 54100))
    assert desk.look('09:02:00') == [['[주문] OCI홀딩스: 매수 4차 -1.6%, 5차 -3.7% · 손절 -10.3%', ENDS]]
    desk.write(fill('buy-4', 10, 553000))
    assert alert.fills(at('09:03:00'))
    assert desk.sent[-1].endswith('4차 매수가 모두 체결됐습니다. (전 거래일 종가 대비 -1.6%)')


def test_a_held_stock_is_told_without_a_buy(desk):
    desk.two()
    desk.write(session(**OLD))
    desk.write(session(), plan(), *order(1, 96), ticker=SL)
    assert desk.look('09:02:00') == [['[주문] OCI홀딩스: 보유 중 · 손절 -10.3%', '[주문] 에스엘: 매수 1차 -4.0% · 손절 -16.0%', ENDS]]


def test_a_day_without_any_buy_tells_the_stops_once(desk):
    desk.two()
    desk.write(session(**OLD))
    desk.write(session(), ticker=SL)         # nothing held, nothing ordered
    assert desk.look('09:02:00') == [['[주문] OCI홀딩스: 보유 중 · 손절 -10.3%', BASE]]
    assert desk.look('09:03:00') == []


def test_the_shares_keep_their_stop_whatever_plan_is_the_newest(desk):
    desk.write(session(**OLD), plan(R5, anchor=56200), *order(4, 55300))
    assert desk.look('09:02:00')[0][0] == '[주문] OCI홀딩스: 매수 4차 -1.6% · 손절 -10.3%'


def test_held_shares_of_r5_have_no_stop_to_tell(desk):
    desk.write(session(shares(terms=R5)), plan(R5))
    assert desk.look('09:02:00') == [] and desk.result
    desk.write(*order(2, 94))
    assert desk.look('09:03:00') == [['[주문] OCI홀딩스: 매수 2차 -6.0%', ENDS]]


@pytest.mark.parametrize('event', [dict(type='limit', hit='REBASED'), dict(type='halt', reason='MISMATCH'), END])
def test_a_stock_with_a_message_of_its_own_is_left_out(desk, event):
    desk.write(session(**OLD), plan(anchor=60000), *order(4, 55300), event)
    assert desk.look('09:02:00') == [] and desk.result


def test_the_newest_session_before_the_order_counts(desk):
    desk.write(session(prior=200), session(**OLD), plan(anchor=60000), *order(4, 55300), fill('buy-4', 10, 553000), session(prior=300),
               *order(5, 291))
    assert desk.look('09:02:00')[0][0].startswith('[주문] OCI홀딩스: 매수 4차 -1.6%, 5차 -3.0%')
    assert alert.fills(at('09:03:00')) and '종가 대비 -1.6%)' in desk.sent[-1]


@pytest.mark.parametrize('book', ['DRY_RUN/r7', 'LIVE/one-share-test'])
def test_practice_and_the_test_of_one_share_are_silent(desk, book):
    desk.book = book
    desk.write(session(), plan(), *order(1, 96), fill('buy-1', 10, 960), END)
    assert desk.look('09:02:00') == desk.look('15:45:00') == []


# The result

def test_a_buy_that_is_held(desk):
    desk.write(session(), plan(), *order(1, 96), fill('buy-1', 10, 960), END)
    desk.status(unrealized=7.205)       # 7.205/(960*1.001) = 0.7498 %. Without the cost of buying it would be 0.7505 %
    assert desk.look('15:44:59') == []
    assert desk.look('15:45:00') == [['[마감] OCI홀딩스: 1차 매수가 체결됐습니다. 보유 1일째, 산 값보다 +0.7%.', NEXT]]
    assert desk.look('15:46:00') == desk.look('23:59:00') == []


@pytest.mark.parametrize('stages,text', [
    ([(1, 10), (2, 10), (3, 10)], '1~3차 매수가 체결됐습니다.'),
    ([(1, 10), (3, 10)], '1차, 3차 매수가 체결됐습니다.'),
    ([(1, 10), (2, 10), (3, 4)], '1~3차 매수가 체결됐습니다 (3차는 일부).'),
    ([(1, 4), (2, 0)], '1차 매수가 일부 체결됐습니다.')])
def test_the_stages_that_were_bought(desk, stages, text):
    events = [e for n, qty in stages for e in (*order(n, 100-n), *([fill(f'buy-{n}', qty, qty*(100-n))] if qty else []),
                                               *([dict(type='closed', id=f'buy-{n}', state='cancelled')] if qty < 10 else []))]
    desk.write(session(), plan(), *events, END)
    assert desk.look('15:45:00')[0][0] == f'[마감] OCI홀딩스: {text} 보유 중입니다.'


def test_a_rest_bought_with_a_second_order_completes_the_stage(desk):
    desk.write(session(), plan(), *order(1, 96), fill('buy-1', 4, 384), dict(type='closed', id='buy-1', state='cancelled'),
               *order(1, 96, qty=6, id='rest'))
    desk.write(fill('rest', 6, 576), END)
    assert '1차 매수가 체결됐습니다. ' in desk.look('15:45:00')[0][0]


def test_a_rest_that_was_not_bought_leaves_the_stage_partial(desk):
    desk.write(session(), plan(), *order(1, 96), fill('buy-1', 4, 384), dict(type='closed', id='buy-1', state='cancelled'),
               *order(1, 96, qty=6, id='rest'), dict(type='closed', id='rest', state='cancelled'), END)
    assert '1차 매수가 일부 체결됐습니다. ' in desk.look('15:45:00')[0][0]


def test_two_real_books_on_one_day_are_not_explained(desk):
    desk.write(session(), plan(), *order(1, 96), END)
    desk.write(dict(session(), book='LIVE/r4'), dict(END, book='LIVE/r4'))
    assert desk.look('09:02:00') == desk.look('15:45:00') == []


# 10 shares at 100 cost 1001. Sold at 92 they bring 920*0.997 = 917.24, which is 83.76 or 8.4 % less.
# At 105 they bring 1046.85, which is 45.85 or 4.6 % more.
@pytest.mark.parametrize('price,reason,text', [(92, 'STOP', '손절, -8.4%'), (105, 'TARGET', '목표가 익절, +4.6%'),
                                               (105, 'NEW', '기타, +4.6%')])
def test_a_sale_of_everything_with_its_result_after_costs(desk, price, reason, text):
    desk.write(session(shares(), realized=-500), *order(1, price, side='sell', reason=reason), fill('sell-1', 10, 10*price), END)
    assert desk.look('15:45:00')[0] == [f'[마감] OCI홀딩스: 모두 팔았습니다({text}).', NEXT]


def test_a_sale_of_a_part_and_the_reason_of_the_last_one(desk):
    desk.write(session(shares()), *order(1, 105, qty=4, side='sell', reason='TARGET'), fill('sell-1', 4, 420),
               *order(2, 92, qty=3, side='sell', reason='STOP'), fill('sell-2', 3, 276), END)
    # 696*0.997 = 693.912 for seven shares that cost 700.7
    desk.status(qty=3, avg=100, day=4, unrealized=-3.003)
    assert desk.look('15:45:00')[0][0] == '[마감] OCI홀딩스: 일부 팔았습니다(손절, -1.0%). 보유 4일째, 산 값보다 -1.0%.'


def test_shares_traded_by_hand_leave_the_percent_out(desk):
    desk.write(session(shares()), *order(1, 105, qty=4, side='sell', reason='TARGET'), fill('sell-1', 4, 420),
               dict(type='manual', qty=8, fills=[dict(side='buy', filled=2, amount=200)]), END)
    assert desk.look('15:45:00')[0][0] == '[마감] OCI홀딩스: 일부 팔았습니다(목표가 익절). 보유 중입니다.'


def test_a_sale_by_hand_is_not_called_a_quiet_day(desk):
    desk.write(session(shares()), dict(type='manual', qty=0, fills=[dict(side='sell', filled=10, amount=1000)]), END)
    assert desk.look('15:45:00')[0][0] == '[마감] OCI홀딩스: 모두 팔았습니다(직접 매도).'


def test_a_quiet_day_with_and_without_shares(desk):
    desk.two()
    desk.write(session(), plan(), *order(1, 96), END)
    desk.write(session(shares()), END, ticker=SL)
    desk.status(SL, avg=100, day=3, unrealized=-.1)        # rounds to nothing, without a minus
    assert desk.look('15:45:00') == [['[마감] OCI홀딩스: 사고판 것이 없습니다.', '[마감] 에스엘: 보유 3일째, 산 값보다 +0.0%.', NEXT]]


@pytest.mark.parametrize('wrong', [dict(clock='15:29:59'), dict(qty=9), dict(avg=101), dict(unrealized=None), dict(day=None), dict(date='2026-12-24'), None])
def test_an_old_or_other_status_gives_no_numbers(desk, wrong):
    desk.write(session(shares()), END)
    if wrong:
        desk.status(**{**dict(avg=100, unrealized=5), **wrong})
    assert desk.look('15:45:00')[0][0] == '[마감] OCI홀딩스: 보유 중입니다.'


def test_after_a_split_there_are_no_numbers(desk):
    desk.write(session(shares()), dict(type='limit', hit='REBASED'), END)
    desk.status(avg=100, unrealized=5)
    assert '보유 중입니다.' in desk.look('15:45:00')[0][0]


@pytest.mark.parametrize('events', [[dict(type='halt', reason='MISMATCH'), END], []])
def test_a_stock_that_halted_or_was_cut_short_is_left_out(desk, events, capsys):
    desk.two()
    desk.write(session(shares()), *events, ticker=SL)
    assert desk.look('15:45:00') == [] and desk.result
    assert desk.look('16:01:00') == [] and desk.result and not capsys.readouterr().out       # known, not an error
    desk.write(session(), END)
    assert desk.look('21:00:00') == [['[마감] OCI홀딩스: 사고판 것이 없습니다.', NEXT]]        # the PC came back in the evening


def test_a_stock_that_is_still_ending_its_day_is_waited_for(desk):
    desk.two()
    desk.write(session(), END)
    desk.write(session(), ticker=SL)
    assert desk.look('15:45:00') == desk.look('15:49:00') == [] and desk.result
    assert not alert.load()['deliveries'] and 'day.close' not in alert.load()
    desk.write(END, ticker=SL, clock='15:49:30')
    assert desk.look('15:50:00') == [['[마감] OCI홀딩스: 사고판 것이 없습니다.', '[마감] 에스엘: 사고판 것이 없습니다.', NEXT]]
    assert desk.look('16:01:00') == []


def test_the_wait_ends_when_the_executor_gives_up(desk):
    desk.two()
    desk.write(session(), END)
    desk.write(session(), ticker=SL)
    assert desk.look('16:00:59') == []
    assert desk.look('16:01:00') == [['[마감] OCI홀딩스: 사고판 것이 없습니다.', NEXT]]
    desk.write(END, ticker=SL, clock='16:01:30')
    assert desk.look('16:02:00') == []


@pytest.mark.parametrize('case', ['halted', 'no book', 'damaged'])
def test_a_stock_that_cannot_end_any_more_is_not_waited_for(desk, case):
    desk.two()
    desk.write(session(), END)
    if case == 'halted':
        desk.write(session(), dict(type='halt', reason='MISMATCH'), ticker=SL)
    elif case == 'damaged':
        (desk.folder(SL)/'events.jsonl').write_text('{\n')
    assert desk.look('15:45:00') == [['[마감] OCI홀딩스: 사고판 것이 없습니다.', NEXT]]


def test_an_end_written_in_the_evening_is_no_proper_end(desk):
    desk.write(session(shares()))
    desk.write(END, clock='20:50:00')
    assert desk.look('20:51:00') == []


# The next day

@pytest.mark.parametrize('common,own,text', [
    ({}, {}, NEXT), ({'2026-12-29': 'x'}, {}, NEXT+' 새로 사지 않는 날입니다.'),
    ({}, {'2026-12-29': 'x'}, NEXT+' 에스엘은 새로 사지 않습니다.')])
@pytest.mark.parametrize('name', ['noBuyDates', 'laterNoBuyDates'])
def test_a_next_day_without_buying(desk, monkeypatch, name, common, own, text):
    monkeypatch.setitem(swing_events.CALENDAR, name, common)
    monkeypatch.setitem(swing_events.CALENDAR, 'stocks', {
        SL: {'from': DAY, 'through': '2026-12-30', 'noBuyDates': {}, 'laterNoBuyDates': {}, name: own}})
    desk.two()
    for ticker in (OCI, SL):
        desk.write(session(), END, ticker=ticker)
    assert desk.look('15:45:00')[0][2:] == [text]


def test_the_next_day_opens_late(desk):
    desk.next, desk.opens = '2027-01-04', {'2027-01-04': '10:00'}
    desk.write(session(), END)
    assert desk.look('15:45:00')[0][1] == '다음 거래일은 1/4(월)입니다. 10시에 엽니다.'


def test_an_unknown_next_day_is_left_out(desk, monkeypatch):
    desk.write(session(), END)
    desk.next = None
    assert desk.look('15:45:00') == [['[마감] OCI홀딩스: 사고판 것이 없습니다.']]
    assert alert.next_day(at('15:45:00'), [None]) == []
    monkeypatch.setattr(alert.h, 'calendar_info', lambda _: {}['calendar'])
    assert alert.next_day(at('15:45:00'), [None]) == []


# Sending

def test_a_failed_message_is_repeated_until_the_limit_and_spares_the_faults(desk):
    desk.write(session(), plan(), *order(1, 96))
    desk.ok = False
    for minute in range(alert.HOURLY_LIMIT):
        assert len(desk.look(f'09:{10+minute}:00')) == 1 and not desk.result
    assert desk.look('09:20:00') == [] and desk.result
    state = alert.load()
    assert state['suppressed'][-1]['keys'] == ['day.orders'] and 'day.orders' not in state
    assert alert.routine_count(state, at('09:20:00')) == 0
    desk.ok = True
    assert len(desk.look('10:20:00')) == 1 and desk.look('10:21:00') == []
    assert alert.load()['day.orders'] == DAY
    assert alert.tested(alert.load(), at('10:22:00')) is None       # it is no test of the channel
    # The page refuses the whole record when it meets a kind that it does not know.
    assert {d['kind'] for d in alert.load()['deliveries']} == {'notice'}


def test_the_switch_turns_off_only_these_two(desk, monkeypatch):
    alert.CONFIG.write_text('PRISM_SWING_DAILY="off"\n')
    alert.CONFIG.chmod(0o600)
    monkeypatch.setenv('PRISM_SWING_DAILY', '')     # restored after the test
    monkeypatch.delenv('PRISM_SWING_DAILY')
    alert.settings()
    desk.write(session(), plan(), *order(1, 96), fill('buy-1', 10, 960))
    assert desk.look('09:02:00') == desk.look('15:45:00') == [] and desk.result
    assert alert.fills(at('09:03:00')) and '[체결]' in desk.sent[0]
    monkeypatch.setenv('PRISM_SWING_DAILY', 'no')
    assert len(desk.look('09:04:00')) == 1


def test_a_damaged_ledger_of_one_stock_leaves_the_other(desk, capsys):
    desk.two()
    (desk.folder()/'events.jsonl').write_text('{"private\n')
    desk.write(session(), plan(), *order(1, 96), ticker=SL)
    assert desk.look('09:02:00')[0][0].startswith('[주문] 에스엘')
    desk.write(END, ticker=SL)
    assert desk.look('15:45:00')[0][0] == '[마감] 에스엘: 사고판 것이 없습니다.'
    assert 'private' not in capsys.readouterr().out


def test_nothing_is_cut_by_the_last_guard(desk):
    desk.two()
    desk.next, desk.opens = '2027-01-04', {'2027-01-04': '10:00'}
    for ticker, avg in ((OCI, 181100), (SL, 61000)):
        desk.write(session(prior=avg), plan(anchor=avg), *[e for n in range(1, 6) for e in (*order(n, avg*(100-3*n)//100), fill(
            f'buy-{n}', 10, avg*(100-3*n)//10))], ticker=ticker)
    desk.look('09:02:00')
    for ticker, avg in ((OCI, 181100), (SL, 61000)):
        desk.write(*order(None, avg, 50, 'sell', 'TIME'), fill('sell-None', 50, 50*avg), END, ticker=ticker)
    desk.look('15:45:00')
    text = '\n'.join(desk.sent)
    assert len(desk.sent) == 2 and '생략' not in text and not any(x in text for x in ('181', '61000', '10주', 'buy-'))


def test_the_monitor_tells_the_day_after_the_faults_and_survives_it(desk, monkeypatch, capsys):
    from tools import swing_health, watch_prices
    calls = []
    monkeypatch.setattr(jobs, 'wait_until', lambda _: at('15:45:00'))
    monkeypatch.setattr(jobs, 'datetime', type('Clock', (datetime,), dict(now=classmethod(lambda cls, zone=None: at('15:45:00')))))
    monkeypatch.setattr(swing_health, 'calendar_info', lambda _: (None, desk.session, None))
    monkeypatch.setattr(jobs, 'recorded', lambda: [])
    monkeypatch.setattr(jobs, 'late_reports', lambda *_: None)
    monkeypatch.setattr(watch_prices, 'Store', lambda _: SimpleNamespace(cal=SimpleNamespace(sessions=[])))
    monkeypatch.setattr(swing_events, 'review_due', lambda *_: None)
    monkeypatch.setattr(alert, 'faults', lambda _: {'health': '고장'})
    monkeypatch.setattr(alert, 'stocks', lambda _: [None])
    monkeypatch.setattr(alert, 'update', lambda *_: calls.append('update') or True)
    monkeypatch.setattr(alert, 'fills', lambda _: calls.append('fills') or True)
    monkeypatch.setattr(alert, 'tested', lambda *_: calls.append('tested'))
    monkeypatch.setattr(alert, 'daily', lambda now, session, stocks: calls.append((now, session, stocks)) or True)
    assert jobs.main('monitor') == 0
    assert calls == ['update', 'fills', (at('15:45:00'), desk.session, [None]), 'tested']
    monkeypatch.setattr(alert, 'daily', lambda *_: {}['private'])
    calls.clear()
    assert jobs.main('monitor') == 1 and calls == ['update', 'fills', 'tested']
    assert capsys.readouterr().err == 'Day message failed KeyError\n'


def test_a_day_of_the_real_executor(account, desk, monkeypatch):  # noqa: F811
    """The ledger and the status that the executor writes itself, with the policy R7."""
    ex = account.morning(approve='r7')
    monkeypatch.setattr(alert, 'LIVE', account.market.cfg.root)
    session = dict(open='09:00', close='15:30')
    now = account.market.now
    assert alert.daily(now.replace(minute=2), session, [None])
    account.market.tick(ex, 178800)
    account.close(ex, 180000)
    assert alert.daily(now.replace(hour=15, minute=45), session, [None])
    orders, result = desk.sent
    s, p = ex.s.session, ex.s.position
    gain = (180000*(1-s['fee']-s['tax'])/(p['avg']*(1+s['fee']))-1)*100
    assert orders.count('차 -') == 5 and ' · 손절 -' in orders and type(s['priorClose']) is int
    assert f'[마감] OCI홀딩스: 1차 매수가 체결됐습니다. 보유 1일째, 산 값보다 {gain:+.1f}%.' in result


def test_the_second_day_of_the_real_executor(account, desk, monkeypatch):  # noqa: F811
    """The shares of the first day at another close, on a day whose plan buys nothing."""
    ex = account.morning(approve='r7')
    account.market.tick(ex, 178800)
    account.close(ex, 180000)
    ex = account.morning('2026-12-24', 175000, status='WAIT')
    monkeypatch.setattr(alert, 'LIVE', account.market.cfg.root)
    assert ex.s.qty and not ex.s.orders
    assert alert.daily(account.market.now.replace(minute=2), dict(open='09:00', close='15:30'), [None])
    stop = ex.levels(ex.s)['stop']
    assert desk.sent[0].split('\n')[1:] == [f'[주문] OCI홀딩스: 보유 중 · 손절 {(stop/175000-1)*100:+.1f}%', BASE]
