"""The close report compares a real R5 day with the paper book of the same plan. All prices are made up."""
import json

import pytest

from tools import swing_alert, swing_daily, swing_offline_guard
from tools.swing_paper_diff import paper_diff

DAY, NEXT = '2027-01-05', '2027-01-06'
SESSION = dict(date=DAY, open='09:00', close='15:30')
PLAN = dict(levels=[5, 10, 15, 20, 25, 40], weights=[10, 10, 10, 10, 10, 10], targets=[], stop=5, stopFrom=1, hold=10,
            exitAt='close')
CASH = 1_000_000
BUY1, BUY2 = 95_000, 90_000     # 5% and 10% below the anchor
BUYS = [dict(stage=i, limit=x, qty=1) for i, x in enumerate((95_000, 90_000, 85_000, 80_000, 75_000), 1)]


@pytest.fixture
def root(tmp_path):
    (tmp_path/'live'/DAY).mkdir(parents=True, mode=0o700)
    (tmp_path/'paper'/'days').mkdir(parents=True)
    write(tmp_path/'paper'/'days'/f'{DAY}.json', dict(decision=dict(priorCompleteClose=100_000, allow=True, plan=PLAN)))
    write(tmp_path/'live'/DAY/'arm.json', dict(at=f'{DAY}T08:46:00+09:00', policy='r5', standing='x'))
    return tmp_path


def write(path, value):
    path.write_text(json.dumps(value))


def book(root, fills=(), low=99_000, date=DAY, status='MARKED', cash=10_000_000, **day):
    """fills: (day, minute, side, price, qty[, reason])"""
    rows = [dict(zip(('date', 'minute', 'side', 'price', 'qty', 'reason'), f)) for f in fills]
    held = sum(f['qty']*(1 if f['side'] == 'buy' else -1) for f in rows)
    mark = dict(dict(date=date, status=status, low=low, cash=cash, shares=held, priorCompleteClose=100_000, continuousLast=919), **day)
    write(root/'paper'/'r5.json', dict(date=date, days=[mark], fills=rows))


def ledger(root, events, name='LIVE/r5', day=DAY):
    rows = [dict(e, seq=i, book=e.get('book', name), at=f"{day}T{e['at']}+09:00") for i, e in enumerate(events, 1)]
    (root/'live'/day/'events.jsonl').write_text(''.join(json.dumps(e)+'\n' for e in rows))
    return rows


def session(at='08:52:00', position=None, **more):
    return dict(type='session', at=at, date=DAY, policy='r5', cash=CASH, realized=0, position=position, fee=0, tax=0,
                priorClose=100_000, beforeOpen=at < '09:00', **more)


def planned(at='09:00:03', buys=BUYS):
    return dict(type='plan', at=at, signal=1, anchor=100_000, weights=PLAN['weights'], r5=PLAN, buys=buys)


def order(stage, at='09:00:05', qty=1, side='buy', limit=None, reason=None):
    limit = limit or [b['limit'] for b in BUYS if b['stage'] == stage][0]
    return [dict(type='intent', at=at, id=f'{side}-{stage}-{at}', side=side, stage=stage, limit=limit, qty=qty, reason=reason, plan=1),
            dict(type='accepted', at=at, id=f'{side}-{stage}-{at}')]


def fill(stage, at, price, qty=1, sent='09:00:05', side='buy'):
    return dict(type='fill', at=at, id=f'{side}-{stage}-{sent}', filled=qty, amount=price*qty)


END = [dict(type='reconcile', at='15:31:00', ok=True, problems=[]), dict(type='session_end', at='15:32:00')]


def day(root, *events):
    rows = ledger(root, [session(), planned(), *(x for n in range(1, 6) for x in order(n)), *events, *END])
    return paper_diff(root/'live'/DAY, rows, root/'paper')


def step(result, name):
    return next(row for row in result['steps'] if row['step'] == name)


def test_same_result_and_shares_of_accounts_of_different_size(root):
    book(root, [(DAY, 571, 'buy', BUY1, 10)], low=94_000, cash=9_050_000)
    result = day(root, fill(1, '09:32:10', 95_000))
    assert (result['state'], result['attention'], result['summary']) == ('DONE', False, '모의와 같습니다')
    first = step(result, '1차 매수')
    assert (first['gapPct'], first['gapMinutes'], first['weight']) == (0, 1, 10)
    assert (first['live']['share'], first['paper']['share']) == (9.5, 9.5)
    assert first['live']['planned'] == first['paper']['planned'] == BUY1
    # No amount, quantity or order name leaves the comparison.
    assert not any(word in json.dumps(result) for word in ('amount', 'qty', 'cash', 'buy-1', '950000', '9050000'))


def test_no_fill_on_either_side_says_so(root):
    book(root)
    result = day(root)
    assert result['summary'] == '아직 비교할 체결이 없습니다' and not result['attention'] and len(result['steps']) == 6
    first = step(result, '1차 매수')
    assert first['live']['note'] == first['paper']['note'] == '가격 미도달' and first['live']['ordered'] == 540
    # The sixth level is below the daily limit, so nobody can order it.
    assert step(result, '6차 매수')['live'] == dict(planned=60_000, ordered=None, price=None, minute=None, share=None,
                                                 partial=False, note='하한가보다 낮은 가격')


@pytest.mark.parametrize('events, note', [
    ([session(), planned(), *order(1, '09:40:00')], '주문이 늦음'),
    ([session(), dict(type='blocked', at='08:53:00', orders=[], buys=['HOURS', 'PREFLIGHT'])], '사전 점검에서 막힘'),
    ([session(), dict(type='blocked', at='08:53:00', orders=['UNRECONCILED'], buys=['DAY_LOSS'])], '손실 한도에 걸림'),
    ([session(), dict(type='blocked', at='08:53:00', orders=['HALTED'], buys=[])], '정지 상태'),
    ([session(), dict(type='blocked', at='08:53:00', orders=['FEED'], buys=[])], '시세나 잔고 확인을 기다림'),
    ([session(), planned(buys=[])], '주문할 현금이 부족함'),
    ([session(), planned(buys=BUYS[1:])], '주문할 현금이 부족함'),
    ([session(), planned(), dict(type='reduced', at='09:00:04', stage=1, planned=1, affordable=0)], '주문할 현금이 부족함'),
    ([session('10:00:00')], '실행기가 아직 시작 전'),
    ([session(), planned(), *order(1), dict(type='closed', at='09:00:06', id='buy-1-09:00:05', state='rejected')], '주문이 거부됨'),
    ([session(), planned(), *order(1), dict(type='closed', at='09:10:00', id='buy-1-09:00:05', state='cancelled',
                                            reason='EXTERNAL')], '프로그램 밖에서 취소됨'),
    ([session(), planned(), *order(1), dict(type='closed', at='09:10:00', id='buy-1-09:00:05', state='cancelled',
                                            reason='REQUESTED')], '먼저 취소됨'),
    ([session(), planned(), *order(1)], '가격은 닿았지만 체결 안 됨'),
    ([session(), planned(), *order(1, limit=90_500)], '가격 미도달'),
    ([session(), planned(), *order(1), dict(type='closed', at='09:00:06', id='buy-1-09:00:05', state='not_submitted')], '이유 미확인'),
])
def test_paper_bought_and_the_real_account_did_not(root, events, note):
    book(root, [(DAY, 571, 'buy', BUY1, 10)], low=94_000)
    result = paper_diff(root/'live'/DAY, ledger(root, [*events, *END]), root/'paper')
    assert result['summary'] == f'모의는 1차 매수, 실제는 미체결({note})'
    assert result['attention'] is True


@pytest.mark.parametrize('decision, note', [('GO', '실행기가 돌지 않음'), ('NO_GO', '사전 점검에서 막힘')])
def test_a_day_without_any_start_is_compared_when_r5_was_prepared(root, decision, note):
    book(root, [(DAY, 571, 'buy', BUY1, 10)], low=94_000)
    write(root/'live'/DAY/'preflight.json', dict(at=f'{DAY}T08:46:00+09:00', decision=decision))
    assert paper_diff(root/'live'/DAY, [], root/'paper')['summary'] == f'모의는 1차 매수, 실제는 미체결({note})'
    (root/'live'/DAY/'arm.json').unlink()
    assert paper_diff(root/'live'/DAY, [], root/'paper')['state'] == 'NO_LIVE'


@pytest.mark.parametrize('low, change, note', [
    (94_950, {}, '모의는 0.1% 더 내려가야 삼'), (95_100, {}, '가격 미도달'), (94_000, {}, '이유 미확인'),
    (94_000, dict(allow=False), '오늘은 매수 보류'), (94_000, None, '모의 계획 없음')])
def test_the_real_account_bought_and_paper_did_not(root, low, change, note):
    row = dict(priorCompleteClose=100_000, allow=True, plan=PLAN)
    write(root/'paper'/'days'/f'{DAY}.json', dict(decision=None if change is None else dict(row, **change)))
    book(root, low=low)
    result = day(root, fill(1, '09:31:00', 95_000), fill(2, '09:35:00', 90_000))
    assert result['summary'] == f'실제는 1차 매수, 모의는 미체결({note}) 외 1건' and result['attention']


def test_price_gap_and_partial_fill(root):
    book(root, [(DAY, 571, 'buy', BUY1, 10)], low=94_000)
    result = day(root, fill(1, '09:31:00', 94_400))
    assert result['attention'] and result['summary'] == '1차 매수 가격이 모의보다 0.63% 낮습니다'
    events = [session(), planned(buys=[dict(BUYS[0], qty=5)]), *order(1, qty=5), fill(1, '09:31:00', 95_000, 2)]
    result = paper_diff(root/'live'/DAY, ledger(root, [*events, *END]), root/'paper')
    # Too little is told on the page. Only a missing step or a far price is sent.
    assert result['summary'] == '1차 매수가 실제로는 일부만 체결됐습니다' and not result['attention']
    assert step(result, '1차 매수')['live']['partial'] is True


def test_sales_are_compared_by_reason_with_the_stop_price(root):
    book(root, [(DAY, 571, 'buy', BUY1, 10), (DAY, 600, 'sell', 90_200, 10, 'STOP')], low=90_100, cash=9_952_000)
    sale = [dict(type='exit', at='10:01:00', reason='STOP'), *order(None, '10:01:00', side='sell', limit=89_000, reason='STOP')]
    result = day(root, fill(1, '09:31:00', 95_000), *sale, fill(None, '10:01:30', 90_000, sent='10:01:00', side='sell'))
    stop = step(result, '손절 매도')
    assert stop['live']['planned'] == stop['paper']['planned'] == 90_250 and stop['weight'] is None
    assert (stop['gapPct'], stop['gapMinutes'], result['summary']) == (-.22, 1, '모의와 같습니다')
    result = day(root, fill(1, '09:31:00', 95_000), dict(type='blocked', at='09:59:00', orders=['UNRECONCILED'], buys=[]))
    assert result['summary'] == '모의는 손절 매도, 실제는 미체결(시세나 잔고 확인을 기다림)'
    assert day(root)['summary'].endswith('외 1건')
    assert step(day(root), '손절 매도')['live']['note'] == '팔 보유분이 없음'


def test_an_earlier_difference_is_not_reported_again_as_a_new_one(root):
    old = '2027-01-04'
    write(root/'paper'/'days'/f'{old}.json', dict(decision=dict(priorCompleteClose=110_000, allow=True, plan=PLAN)))
    book(root, [(old, 571, 'buy', 104_500, 10)], low=94_000)
    result = day(root, fill(1, '09:31:00', 95_000))
    assert result['opening'] == '장 시작 때부터 달랐습니다. 모의 1차까지 보유, 실제 보유 없음'
    assert not result['attention']
    first = step(result, '1차 매수')
    assert first['paper'] == dict(planned=104_500, ordered=None, price=None, minute=None, share=None, partial=False, note='이전에 매수')
    # Both hold the first step: it was compared on its own day, and the ladder is the one of the entry day.
    held = dict(qty=1, avg=104_500, stage=1, sold=0, lastLimit=104_500, entry=old, anchor=110_000, weights=PLAN['weights'], r5=PLAN)
    result = paper_diff(root/'live'/DAY, ledger(root, [session(position=held), *END]), root/'paper')
    assert [row['step'] for row in result['steps']] == ['2차 매수', '3차 매수', '4차 매수', '5차 매수', '6차 매수']
    assert result['opening'] is None and step(result, '2차 매수')['paper']['planned'] == 99_000


@pytest.mark.parametrize('name, state', [('LIVE/r4', 'OTHER_POLICY'), ('LIVE/one-share-test', 'OTHER_POLICY'), ('DRY_RUN/r4', 'NO_LIVE')])
def test_a_day_of_another_policy_is_not_compared(root, name, state):
    book(root)
    (root/'live'/DAY/'arm.json').unlink()
    result = paper_diff(root/'live'/DAY, ledger(root, [session(), *END], name), root/'paper')
    assert result['state'] == state and not result['steps'] and not result['attention']


def saved(root):
    """The report of the day with the comparison that came later, as the screen reads them."""
    later = root/'live'/'compare'/f'{DAY}.json'
    return json.loads((root/'live'/DAY/'daily.json').read_text()) | (json.loads(later.read_text()) if later.exists() else {})


def at(time='15:42:00', day=DAY):
    from datetime import datetime
    return datetime.fromisoformat(f'{day}T{time}+09:00')


def test_the_comparison_waits_for_the_paper_book_and_is_written_once(root, monkeypatch):
    live, paper = root/'live', root/'paper'
    ledger(root, [session(), planned(), *order(1), *END])
    swing_daily.report(live, SESSION, at(), paper)
    write(live/'standing.json', {})
    (live/'standing.json').chmod(0o600)
    before = swing_offline_guard.snapshot(live)
    first = saved(root)
    assert first['paperDiff']['state'] == 'PENDING' and first['share']['orders'] == 1 and first['state'] == 'REVIEW'
    book(root, [(DAY, 571, 'buy', BUY1, 10)], low=94_000, status='INTRADAY')
    swing_daily.complete(live, at('15:44:00'), paper)
    assert saved(root) == first
    book(root, [(DAY, 571, 'buy', BUY1, 10)], low=94_000)
    swing_daily.complete(live, at('15:47:00'), paper)
    done = saved(root)
    assert done['comparedAt'] == at('15:47:00').isoformat() and done['paperDiff']['attention']
    assert {k: v for k, v in done.items() if k not in ('paperDiff', 'comparedAt')} == {k: v for k, v in first.items() if k != 'paperDiff'}
    # A later paper book, and even a second report, leave the finished comparison alone.
    book(root)
    swing_daily.complete(live, at('20:21:00'), paper)
    assert saved(root) == done
    assert swing_offline_guard.snapshot(live) == before     # a switch of the version may run at the same time
    swing_daily.report(live, SESSION, at('20:30:00'), paper)
    assert saved(root)['paperDiff'] == done['paperDiff'] and saved(root)['comparedAt'] == done['comparedAt']
    monkeypatch.setattr(swing_alert, 'LIVE', live)
    text = swing_alert.daily_review(at('20:31:00'))['daily.review'].splitlines()
    assert len(text) == 2 and text[0].startswith('[확인] OCI 마감') and text[1] == '[확인] OCI 모의와 실제가 다릅니다. 모의는 1차 매수, 실제는 미체결(가격은 닿았지만 체결 안 됨).'
    assert swing_alert.daily_review(at(day=NEXT)) == {}


def test_a_report_of_the_old_version_gets_both_parts_and_keeps_its_own(root):
    ledger(root, [session(), planned(), *order(1), *END])
    book(root)
    old = dict(date=DAY, state='COMPLETE', at='x', books={})
    write(root/'live'/DAY/'daily.json', old)
    swing_daily.complete(root/'live', at(day=NEXT), root/'paper')
    new = saved(root)
    assert {k: new[k] for k in old} == old and new['share']['orders'] == 1 and new['paperDiff']['state'] == 'DONE'
    # A day that the paper book skipped will not come any more.
    (root/'live'/'compare'/f'{DAY}.json').unlink()
    book(root, date=NEXT)
    swing_daily.complete(root/'live', at(day=NEXT), root/'paper')
    assert saved(root)['paperDiff']['state'] == 'NO_PAPER'


def test_a_torn_or_senseless_ledger_stays_unknown_and_stops_nothing(root):
    book(root)
    ledger(root, [session(), planned(), *order(1), *END])
    path = root/'live'/DAY/'events.jsonl'
    path.write_bytes(path.read_bytes()+b'{"seq":')
    assert swing_daily.report(root/'live', SESSION, at(), root/'paper') == 1
    assert saved(root)['share'] is None and saved(root)['paperDiff']['state'] == 'UNKNOWN'
    (root/'live'/DAY/'daily.json').unlink()
    ledger(root, [session(), fill(1, '09:31:00', 95_000), *END])
    swing_daily.report(root/'live', SESSION, at(), root/'paper')
    assert saved(root)['paperDiff'] == dict(state='UNKNOWN', attention=False, steps=[], opening=None,
                                            summary='기록을 읽지 못해 비교하지 못했습니다')
    (root/'live'/DAY/'daily.json').write_text('broken')
    swing_daily.complete(root/'live', at(), root/'paper')
    assert (root/'live'/DAY/'daily.json').read_text() == 'broken'


def share(root, *events):
    return swing_daily.share(root/'live'/DAY, ledger(root, list(events)), 540)


def test_share_counts_the_program_and_what_people_did(root):
    cancel = [dict(type='cancel_intent', at='15:20:00', id='buy-1-09:00:05'), dict(type='cancel_accepted', at='15:20:00', id='buy-1-09:00:05')]
    unsent = [*order(2), dict(type='closed', at='09:00:06', id='buy-2-09:00:05', state='not_submitted', reason='PRE_SEND_GUARD')]
    events = [session(), planned(), *order(1), *unsent, *cancel, *END, dict(order(3)[0], book='DRY_RUN/r5')]
    result = share(root, *events)
    assert (result['orders'], result['cancels'], result['otherOrders'], result['hand'], result['percent']) == (1, 1, 0, [], 100)
    assert result['summary'] == '주문 1건을 모두 프로그램이 냈습니다' and result['unseen']
    # Typed approvals, a review and a kill switch of this day count. The scheduled preparation and other days do not.
    (root/'live'/'2027-01-04').mkdir()
    write(root/'live'/'standing-r5.json', dict(at=f'{DAY}T08:10:00+09:00'))
    write(root/'live'/'standing.json', dict(at='2027-01-04T08:10:00+09:00'))
    write(root/'live'/DAY/'arm-r4.json', dict(at=f'{DAY}T10:48:00+09:00', policy='r4'))
    write(root/'live'/DAY/'preflight.json', dict(at=f'{DAY}T10:49:00+09:00', decision='GO'))
    write(root/'live'/'approval-status.json', dict(revokedAt=f'{DAY}T14:00:01+09:00', reason='KILL_SWITCH'))
    late = [dict(events[0], beforeOpen=False), *events[1:], dict(type='restart', at='15:33:00'), dict(type='halt', at='14:00:00', reason='KILL_SWITCH')]
    result = share(root, *late)
    assert [(h['time'], h['step']) for h in result['hand']] == [
        ('08:10', '상시 승인 입력'), ('10:48', '당일 승인 입력'), ('10:49', '장중 최종 점검'), ('14:00', '비상 정지')]
    assert (result['percent'], result['restarts'], result['lateStarts']) == (33, 1, 1)


@pytest.mark.parametrize('report', ['2027-01-04T15:42:07+09:00', None, 'broken'])
def test_an_approval_given_ahead_is_a_step_of_the_next_trading_day(root, report):
    live = root/'live'
    for day in ('2026-12-30', '2027-01-04'):
        (live/day).mkdir()
    if report:
        write(live/'2027-01-04'/'daily.json', 'broken' if report == 'broken' else dict(at=report))
    day = [session(), planned(), *order(1), *END]

    def steps(at, name='standing-r5.json', key='at', **more):
        write(live/name, {key: at+'+09:00', **more})
        found = [(h['time'], h['step']) for h in share(root, *day)['hand']]
        (live/name).unlink()
        return found
    assert steps('2027-01-04T15:46:10') == [('15:46', '상시 승인 입력(1월 4일)')]
    assert steps('2027-01-04T21:05:00') == [('21:05', '상시 승인 입력(1월 4일)')]
    assert steps(f'{DAY}T08:10:00') == [('08:10', '상시 승인 입력')]
    # Counted before, or for a later day.
    assert steps('2027-01-04T08:10:00') == steps('2027-01-01T12:00:00') == steps(f'{NEXT}T08:10:00') == []
    assert steps('2027-01-04T20:00:00', 'approval-status.json', 'revokedAt', reason='REVOKED') == [('20:00', '승인 해제(1월 4일)')]
    assert steps('2027-01-04T14:00:00', 'approval-status.json', 'revokedAt', reason='KILL_SWITCH') == []
    # In the order in which they happened.
    write(live/'standing-r7.json', dict(at='2027-01-04T19:30:00+09:00'))
    assert steps(f'{DAY}T08:10:00') == [('19:30', '상시 승인 입력(1월 4일)'), ('08:10', '상시 승인 입력')]


def test_the_first_day_of_a_stock_counts_the_approval_typed_before_it(root):
    write(root/'live'/'standing-r7.json', dict(at='2026-12-26T21:05:00+09:00'))
    assert share(root, session(), planned(), *order(1), *END)['hand'] == [dict(time='21:05', step='상시 승인 입력(12월 26일)')]


def test_orders_of_somebody_else_make_the_share_unknown_not_a_guess(root):
    foreign = dict(type='reconcile', at='10:00:00', ok=False, problems=['FOREIGN_ORDER'])
    result = share(root, session(), planned(), *order(1), foreign, *END)
    assert result['otherOrders'] is None and result['percent'] is None and '다른 주문도 있었으나' in result['summary']
    result = share(root, session(), planned(), *order(1), dict(type='reconcile', at='15:31:00', ok=False, problems=['POSITION']))
    assert result['otherOrders'] is None and result['percent'] is None and '확인하지 못했습니다' in result['summary']
    # Holdings that did not add up stay in doubt after the review, until the user has confirmed whose fills they were.
    halt = [dict(type='halt', at='10:01:00', reason='MISMATCH'), dict(type='reviewed', at='10:30:00', halt=dict(reason='MISMATCH'), qty=0)]
    assert share(root, session(), planned(), *order(1), *halt, *END)['otherOrders'] is None
    fills = [dict(date=day, time='095900', side='buy', filled=1, amount=950) for day in (DAY, DAY, '2027-01-04')]
    typed = dict(type='manual', at='10:29:00', fills=fills, qty=0)
    result = share(root, session(), planned(), *order(1), foreign, *halt, typed, *END)
    assert (result['otherOrders'], result['percent'], [h['step'] for h in result['hand']]) == (2, 20, ['직접 매매 기록 입력', '정지 확인 입력'])
    assert result['summary'] == '프로그램이 낸 주문은 1건, 사람이 직접 내서 체결된 주문은 2건입니다'
    outside = dict(type='closed', at='11:00:00', id='buy-1-09:00:05', state='cancelled', reason='EXTERNAL')
    assert share(root, session(), planned(), *order(1), outside, *END)['hand'] == [dict(time='11:00', step='프로그램 밖에서 취소')]


def test_a_day_without_orders_is_neither_all_nor_nothing(root):
    result = share(root, session(), *END)
    assert result['summary'] == '주문 없음' and result['percent'] is None and result['otherOrders'] == 0
    assert share(root)['otherOrders'] is None


@pytest.mark.parametrize('policy', ['a1', 'r10'])
def test_a_day_of_a1_or_r10_is_not_compared(root, policy):
    book(root)
    result = paper_diff(root/'live'/DAY, ledger(root, [dict(session(), policy=policy), *END]), root/'paper')
    assert result['state'] == 'OTHER_POLICY' and policy.upper() in result['summary']
    held = dict(session(), position=dict(r5=dict(policy=policy)))        # its shares under another approval
    assert policy.upper() in paper_diff(root/'live'/DAY, ledger(root, [held, *END]), root/'paper')['summary']
