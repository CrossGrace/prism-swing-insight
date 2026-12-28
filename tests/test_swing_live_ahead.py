"""An approval typed while the market is closed: `approve` in the evening, at the weekend and on a holiday.

It counts from the next trading day. Made-up amounts, a pretend broker and the sessions of tests/test_swing_live_first_days.py:
no network, approval file or real program.
"""
from dataclasses import replace
from datetime import datetime
from types import SimpleNamespace

import pytest

from tests.test_swing_live_executor import market  # noqa: F401
from tests.test_swing_live_first_days import CLOSED, LATE, MONDAY, SESSIONS, days, missed, morning, trade  # noqa: F401
from tests.test_swing_live_r5 import r5_market  # noqa: F401
from tests.test_swing_live_r6 import account, rest, sales  # noqa: F401
from tests.test_swing_live_r7 import remembered  # noqa: F401
from tests.test_swing_live_share import FILES, PRICE
from tools import swing_alert as alert, swing_live_approval as approval, swing_live_executor as live
from tools.swing_live_ledger import control
from tools.swing_preflight import h

THURSDAY = '2026-12-24'
OLD = '오늘은 거래할 수 있는 시간이 아닙니다.'
FROZEN = '입력하시는 사이에 오늘 금액이 정해졌습니다. 승인하지 않았습니다. 장이 끝난 뒤에 다시 해 주십시오.'


@pytest.fixture
def ahead(days, monkeypatch):  # noqa: F811
    """The calendar of the other test, which now also knows the next session. The last one has none."""
    known = days.market.calendar

    def calendar(now):
        return *known(now)[:2], min((d for d in SESSIONS if d > now.date().isoformat()), default=None)
    days.market.calendar = calendar
    monkeypatch.setattr(h, 'calendar_info', calendar)
    screen = SimpleNamespace(isatty=lambda: True)       # stays one while the output is captured
    monkeypatch.setattr(approval, 'sys', SimpleNamespace(stdin=screen, stdout=screen))
    return days


def move(account, at, price=PRICE):
    account.market.now = datetime.fromisoformat(at+'+09:00')
    account.market.quote(price)


def approve(account, at, policy='r5', share=100, answer=None, typed=None, meanwhile=None, action='approve'):
    """Open the screen `at` a time and type the phrase, perhaps later and after something else has happened."""
    move(account, at)
    root = account.market.cfg.root
    before = {p: p.read_bytes() for p in root.rglob('*') if p.is_file()}

    def ask(_):
        if typed:
            move(account, typed)
        if meanwhile:
            meanwhile()
        return answer or f'010060 {policy.upper()} {"" if share == 100 else f"{share}% "}상시 승인'
    account.begins = live.confirm(replace(account.market.cfg, policy=policy), account.broker, policy, clock=account.market.clock,
                                  calendar=account.market.calendar, action=action, share=share, ask=ask)
    return {p.relative_to(root).as_posix() for p in root.rglob('*') if p.is_file() and before.get(p) != p.read_bytes()
            and p != account.broker.path}


def refused(account, text, at, **more):
    root = account.market.cfg.root
    records = {name: (root/name).read_bytes() for name in FILES.values() if (root/name).exists()}
    with pytest.raises(SystemExit) as error:
        approve(account, at, **more)
    assert text in str(error.value)
    assert records == {name: (root/name).read_bytes() for name in FILES.values() if (root/name).exists()}


def thursday(account, *prices, close=PRICE):
    """One day of R5 with the whole account."""
    _, _, ex = morning(account, THURSDAY, PRICE, approve='r5')
    trade(account, ex, PRICE, *prices)
    account.close(ex, close)
    return ex


def phone(account):
    """What the alarm of this minute sends about the check of the morning."""
    now, sent = account.market.now, []
    assert alert.update(alert.decision(now, True), now, lambda text: not sent.append(text))
    return '\n'.join(sent)


# From the approval to the next morning

@pytest.mark.parametrize('at', ['2026-12-26T14:00:00', '2026-12-27T09:30:00', '2026-12-25T10:00:00', '2026-12-24T15:45:00', '2026-12-28T00:10:00'])
@pytest.mark.parametrize('policy,share', [('r5', 50), ('r7', 100)])
def test_the_next_session_starts_with_it(ahead, capsys, at, policy, share):
    thursday(ahead)
    capsys.readouterr()
    assert approve(ahead, at, policy, share) == {FILES[policy], 'approval-status.json'}
    shown = capsys.readouterr().out.splitlines()
    assert ('적용 2026-12-28(다음 거래일)부터 · 종목 OCI홀딩스(010060)' in shown) is ('28T' not in at)       # after midnight it is today
    assert ahead.begins == MONDAY
    ahead.broker.begin(9_000_000)           # money moved away after the approval
    used, checked, ex = morning(ahead, MONDAY, PRICE)
    assert (used, checked['decision'], missed(checked)) == (policy, 'GO', {})
    arm = control(ex.folder/'arm.json')
    assert arm['capitalCap'] == ex.s.session['capitalCap'] == 9_000_000*share//100 and arm['date'] == MONDAY
    trade(ahead, ex, PRICE)
    assert ex.s.session['policy'] == policy and ex.s.open() and not ex.s.halt


def test_the_record_is_the_one_of_a_trading_morning(ahead):
    approve(ahead, '2026-12-28T08:15:00', 'r7', 75)
    path = ahead.market.cfg.root/FILES['r7']
    morning_record = control(path)
    path.unlink()
    approve(ahead, '2026-12-27T20:00:00', 'r7', 75)
    assert control(path) == dict(morning_record, at='2026-12-27T20:00:00+09:00')


# The evening of a trading day

def test_the_evening_keeps_the_files_of_the_day(ahead):
    ex = thursday(ahead, 178800)
    held = ex.s.qty
    assert held and (ex.folder/'arm.json').exists()
    with_shares = ahead.broker.holdings
    ahead.broker.holdings = lambda: (held-1, held-1)
    refused(ahead, '증권사 보유 수량과 내부 기록이 다릅니다', '2026-12-24T18:00:00', policy='r7')
    ahead.broker.holdings = with_shares
    assert approve(ahead, '2026-12-24T18:00:00', 'r7') == {FILES['r7'], 'approval-status.json'}
    used, checked, ex = morning(ahead, MONDAY, 180000)
    assert (used, checked['decision'], missed(checked)) == ('r7', 'GO', {})
    assert control(ex.folder/'arm.json')['qty'] == ex.s.qty == held and not sales(ex)


@pytest.mark.parametrize('policy,share', [('r5', 50), ('r5', 100), ('r6', 50)])
def test_the_phone_does_not_call_it_a_failed_check(ahead, policy, share):
    """The amount of the day belongs to the old approval. The day is over, and the command has already told the phone."""
    thursday(ahead)
    assert '실행 가능' in phone(ahead)
    approve(ahead, '2026-12-24T15:50:00', policy, share)
    assert not phone(ahead)
    move(ahead, '2026-12-24T18:00:00')
    approval.revoke(ahead.market.cfg, ahead.market.clock, ask=lambda _: '010060 승인 해제')
    assert not phone(ahead)
    approve(ahead, '2026-12-24T18:30:00', policy, share)
    assert not phone(ahead)


def test_an_order_that_is_still_open_is_refused(ahead):
    _, _, ex = morning(ahead, THURSDAY, PRICE, approve='r5')
    trade(ahead, ex, PRICE)
    assert ex.s.open()
    refused(ahead, '계좌를 조회하지 못했습니다', '2026-12-24T16:00:00')
    refused(ahead, '다른 실전 기록에 보유분이나 미확인 주문이 남아 있습니다', '2026-12-24T16:00:00', policy='r4')


def test_the_quarter_hour_after_the_close(ahead, monkeypatch):
    thursday(ahead)
    for clock in ('08:47', '12:00', '15:29'):
        refused(ahead, '오늘 실전 기록이 이미 있습니다. 재승인할 수 없습니다.', f'2026-12-24T{clock}:00')
    for clock in ('15:30:00', '15:44:59'):
        refused(ahead, '장 마감 정리 중입니다. 15:45부터 다시 해 주십시오.', '2026-12-24T'+clock)
    approve(ahead, '2026-12-24T15:45:00')
    # a day that closes an hour later
    known = ahead.market.calendar

    def late(now):
        before, session, after = known(now)
        return before, session and dict(session, close='16:30'), after
    monkeypatch.setattr(ahead.market, 'calendar', late)
    refused(ahead, '오늘 실전 기록이 이미 있습니다', '2026-12-24T15:45:00')
    refused(ahead, '장 마감 정리 중입니다. 16:45부터', '2026-12-24T16:44:00')
    approve(ahead, '2026-12-24T16:45:00')


@pytest.mark.parametrize('at', ['2026-12-26T14:00:00', '2026-12-24T15:35:00', '2026-12-24T20:00:00'])
def test_only_an_approval_looks_ahead(ahead, at):
    approve(ahead, '2026-12-24T08:15:00', 'r4')
    for action in ('arm', 'prepare'):
        refused(ahead, OLD, at, policy='r4', action=action)
    assert not list(ahead.market.cfg.root.glob('*/arm*.json'))


@pytest.mark.parametrize('stream', ['stdin', 'stdout'])
def test_only_at_a_terminal(ahead, monkeypatch, stream):
    monkeypatch.setattr(approval.sys, stream, SimpleNamespace(isatty=lambda: False))
    refused(ahead, '대화형 터미널에서 직접', '2026-12-26T14:00:00')
    assert not (ahead.market.cfg.root/FILES['r5']).exists()


def test_the_end_of_the_calendar(ahead):
    refused(ahead, '다음 거래일을 확인하지 못했습니다', '2027-01-06T18:00:00')
    refused(ahead, '다음 거래일을 확인하지 못했습니다', '2027-01-07T10:00:00')
    assert not (ahead.market.cfg.root/FILES['r5']).exists()


# Stops and limits

def test_kill_and_revocation(ahead):
    root = ahead.market.cfg.root
    (root/'KILL').touch()
    refused(ahead, '비상 정지 상태입니다.', '2026-12-26T10:00:00')
    (root/'KILL').unlink()
    with pytest.raises(ValueError):         # the file appears while the phrase is typed
        approve(ahead, '2026-12-26T10:05:00', meanwhile=(root/'KILL').touch)
    assert not (root/FILES['r5']).exists()
    (root/'KILL').unlink()
    approve(ahead, '2026-12-26T10:10:00')
    move(ahead, '2026-12-26T10:20:00')
    approval.revoke(ahead.market.cfg, ahead.market.clock, ask=lambda _: '010060 승인 해제')
    move(ahead, '2026-12-28T08:46:00')
    with pytest.raises(SystemExit):
        ahead.confirm('r5', 'prepare')
    assert not (root/MONDAY/'arm.json').exists()
    (root/'KILL').touch()
    refused(ahead, '비상 정지 상태입니다.', '2026-12-28T16:00:00')
    (root/'KILL').unlink()
    approve(ahead, '2026-12-28T17:00:00')     # a new one after the revocation
    assert approval.standing(replace(ahead.market.cfg, policy='r5'), ahead.market.now)


def test_after_the_total_limit(ahead, capsys):
    _, _, ex = morning(ahead, THURSDAY, PRICE, approve='r5')
    trade(ahead, ex, PRICE, 178800)
    assert '실행 가능' in phone(ahead)
    ex.cfg = replace(ex.cfg, total_loss_pct=2)      # one purchase is too small for the limit of 10 %
    low = next(p for p in range(178000, 90000, -100) if ex.s.worth(p) <= -200_000)
    trade(ahead, ex, low, low, low)
    assert 'TOTAL' in ex.s.hits and not ex.s.qty
    said = phone(ahead)         # not that a check has failed, but what it means
    assert '[승인]' in said and '새로 승인' in said and '실행 금지' not in said and not phone(ahead)
    ahead.close(ex, low)
    refused(ahead, '승인하지 않았습니다.', '2026-12-26T10:00:00', policy='r7')       # not the phrase after a limit
    capsys.readouterr()
    approve(ahead, '2026-12-26T10:00:00', 'r7', answer='010060 R7 상시 재승인')
    assert ('누적 손실 한도에 도달해 끝난 기록이 있습니다. 승인하면 첫 거래일의 금액으로 한도를 새로 계산합니다.'
            in capsys.readouterr().out.splitlines())
    ahead.broker.begin(8_000_000)
    ahead.average = None
    used, checked, ex = morning(ahead, MONDAY, low)
    assert (used, checked['decision'], missed(checked)) == ('r7', 'GO', {})
    assert ex.s.session['baseCap'] == 8_000_000 and not ex.s.hits


# The phrase is typed later than the screen was opened

def test_typed_after_midnight(ahead, capsys):
    thursday(ahead)
    capsys.readouterr()
    approve(ahead, '2026-12-27T23:59:00', 'r7', typed='2026-12-28T00:01:00')
    assert '2026-12-28부터 적용됩니다.' in capsys.readouterr().out.splitlines()
    assert control(ahead.market.cfg.root/FILES['r7'])['at'] == '2026-12-28T00:01:00+09:00'
    used, checked, ex = morning(ahead, MONDAY, PRICE)
    assert (used, checked['decision']) == ('r7', 'GO')


@pytest.mark.parametrize('opened', ['2026-12-28T08:39:00', '2026-12-27T23:00:00', '2026-12-24T16:00:00'])
@pytest.mark.parametrize('policy', ['r5', 'r7'])
def test_the_amount_was_fixed_meanwhile(ahead, opened, policy):
    thursday(ahead)
    path = ahead.market.cfg.root/MONDAY/'arm.json'

    def prepare():
        move(ahead, '2026-12-28T08:46:00')
        ahead.confirm('r5', 'prepare')
        move(ahead, '2026-12-28T08:47:00')
    refused(ahead, FROZEN, opened, policy=policy, meanwhile=prepare)
    assert live.approval(path.parent, ahead.market.now, '010060')['policy'] == 'r5'         # the day goes on as it was


def test_the_amount_of_the_morning_is_no_obstacle_in_the_evening(ahead):
    ex = thursday(ahead)
    approve(ahead, '2026-12-24T15:50:00', 'r7', typed='2026-12-24T15:58:00')
    assert (ex.folder/'arm.json').exists() and control(ahead.market.cfg.root/FILES['r7'])['at'].startswith('2026-12-24T15:58')


# The screen

def test_the_screen_of_an_approval_ahead(ahead, capsys, monkeypatch):
    rest(ahead, monkeypatch, *CLOSED)
    thursday(ahead, 177000)          # two purchases, more than a tenth of the account
    capsys.readouterr()
    approve(ahead, '2026-12-26T10:00:00', 'r5')
    whole = capsys.readouterr().out.splitlines()
    approve(ahead, '2026-12-26T10:00:00', 'r5', 50)
    half = capsys.readouterr().out.splitlines()
    note = '실제 금액은 그날 아침 08:46에 계좌를 다시 읽어 정합니다. 그 전에 계좌의 돈이 바뀌면 금액도 바뀝니다.'
    for shown in (whole, half):
        assert shown[0] == '적용 2026-12-28(다음 거래일)부터 · 종목 OCI홀딩스(010060)'
        assert shown[2].startswith('지금 계좌로 계산한 기준 금액 ') and shown[3] == note
        assert shown[-2:] == ['2026-12-28부터 적용됩니다.', '상시 승인을 기록했습니다. 당일 금액 확정과 모든 장전 점검 통과가 필요합니다.']
        assert not [line for line in shown if '오늘' in line]
    assert '= 미수 없는 현금' in whole[2] and whole[2].count('원') == 3 and half[2].endswith('원의 50%') and half[4].startswith('나눔: ')
    approve(ahead, '2026-12-26T10:00:00', 'r5', 10)
    assert '지금 계좌로 계산한 기준 금액' in (few := capsys.readouterr().out) and '보다 많아 새로 사지 않습니다' in few and '오늘 기준' not in few
    # a day on which nothing may be bought, and one that opens at 10:00
    approve(ahead, '2026-12-28T18:00:00')
    assert f'{CLOSED[0]}에는 신규 매수를 막았습니다. 보유분만 관리합니다.' in capsys.readouterr().out.splitlines()
    approve(ahead, '2027-01-02T18:00:00')
    late = capsys.readouterr().out
    assert f'적용 {LATE}(다음 거래일)부터' in late and '그날 아침 09:46에' in late and '신규 매수를 막' not in late


def test_the_screen_of_an_open_day_is_the_old_one(ahead, capsys, monkeypatch):
    rest(ahead, monkeypatch, *CLOSED)
    ex = thursday(ahead)
    ex.ledger.log('limit', hit='TOTAL')
    capsys.readouterr()
    approve(ahead, MONDAY+'T08:15:00', 'r4')
    assert capsys.readouterr().out.splitlines() == [
        '날짜 2026-12-28 · 종목 OCI홀딩스(010060)',
        '방식 R4 분할 매수',
        '오늘 기준 금액 10,000,000원 = 미수 없는 현금 10,000,000원 + 보유 0주 평가 0원',
        '하루 손실 한도 500,000원 (−5%): 신규 매수를 멈춥니다.',
        '누적 손실 한도 1,000,000원 (−10%): 신규 매수를 중단하고 보유분 청산을 시도합니다.',
        '비상 손절 사용 안 함 (6회 매수 전에는 손절이 없습니다)',
        '상시 승인은 해제할 때까지 매 거래일 적용됩니다. 계좌·정책·운용금 규칙 변경 시 다시 승인해야 합니다.',
        '매일 미수 없는 주문 가능 현금 전액과 OCI 보유분 평가액으로 기준 금액을 새로 정합니다.',
        '입금하면 다음 거래일 운용금도 늘어날 수 있습니다. 현금 기준 배분의 수익성 검증 근거는 부족합니다.',
        '누적 한도와 비상 정지로 상시 승인이 무효가 됩니다. 해제 후에도 보유분 매도는 계속합니다.',
        '상시 승인을 기록했습니다. 당일 금액 확정과 모든 장전 점검 통과가 필요합니다.']
    approve(ahead, CLOSED[0]+'T08:15:00', 'r5', 50, '010060 R5 50% 상시 재승인')
    shown = capsys.readouterr().out.splitlines()
    assert shown[:4:2] == ['날짜 2026-12-29 · 종목 OCI홀딩스(010060)', '오늘 기준 금액 5,000,000원 = 계좌 평가금 10,000,000원의 50%']
    assert shown[3].startswith('나눔: ') and '오늘은 신규 매수를 막은 날입니다. 보유분만 관리합니다.' in shown
    assert '누적 손실 한도에 도달해 끝난 기록이 있습니다. 승인하면 오늘 금액으로 한도를 새로 계산합니다.' in shown
    assert not [line for line in shown if '적용 2' in line or '적용됩니다.' == line[-6:] and line[:2] == '20']
