"""An approval for a part of the account: `approve --policy r5 --share 50`.

Made-up amounts and a pretend broker as in tests/test_swing_live_r6.py: no network, approval file or real program.
"""
from dataclasses import replace
from datetime import date, datetime, timedelta
from types import SimpleNamespace
import sys

import pytest

from mi_service.store import digest
from tests.test_swing_live_executor import Market, market  # noqa: F401
from tests.test_swing_live_first_days import days, missed, morning as checked_morning, trade  # noqa: F401
from tests.test_swing_live_r5 import DAY, r5_market, write_plan  # noqa: F401
from tests.test_swing_live_r6 import PLAN, Account, account, rest, resting, sales  # noqa: F401
from tests.test_swing_live_r7 import remembered  # noqa: F401
from tools import swing_alert as alert, swing_live_approval as approval, swing_live_executor as live, swing_offline_guard as guard
from tools.pointb_local import save
from tools.swing_live_ledger import BUY, SELL, control
from tools.swing_live_policy import REPO
from tools.swing_paper_diff import live_day

PRICE = 182600
NEXT = '2026-12-24'
BASE = ('tools/swing_live_policy.py', 'tools/oci_r4.mjs', 'tools/point_b_agentic.mjs', 'server/handlers/live-policy.mjs')
R5_FILES = (*BASE, 'tools/swing_live_r5.py', 'tools/r5_session.py', 'tools/r5_packet.py')
PINNED = dict(r4=BASE, r5=R5_FILES, r6=(*R5_FILES, 'tools/swing_live_r6.py'),
              r7=(*R5_FILES, 'tools/swing_live_r6.py', 'tools/swing_live_r7.py'))
FILES = dict(r4='standing.json', r5='standing-r5.json', r6='standing-r6.json', r7='standing-r7.json', a1='standing-a1.json', r10='standing-r10.json')


def approve(account, policy, share=100, answer=None):
    """What a person types. The amounts of the screen are in the captured output."""
    part = '' if share == 100 else f'{share}% '
    cfg = replace(account.market.cfg, policy=policy)
    live.confirm(cfg, account.broker, policy, clock=account.market.clock, calendar=account.market.calendar, action='approve',
                 share=share, ask=lambda _: answer or f'010060 {policy.upper()} {part}상시 승인')


def prepared(account, day=DAY):
    return live.approval(account.market.cfg.root/day, account.market.now, '010060')


def terminal(monkeypatch):
    for stream in (sys.stdin, sys.stdout):
        monkeypatch.setattr(stream, 'isatty', lambda: True)


# The record

@pytest.mark.parametrize('policy', ['r4', 'r5', 'r6', 'r7'])
def test_without_a_share_the_rules_are_the_old_ones(account, policy):
    cfg = replace(account.market.cfg, policy=policy)
    old = dict(ticker='010060', policy=policy,
               funding='min(cash,available,noMargin,nextCash,settlement)+OCI_mark;daily_freeze;shrink_only_v1',
               dayLoss=5, totalLoss=10, noBuyDates=list(cfg.no_buy_dates), emergency=None,
               revision=digest([digest((REPO/name).read_text()) for name in PINNED[policy]]))
    assert approval.rules(cfg) == approval.rules(cfg, 100) == old and list(approval.rules(cfg)) == list(old)
    # a file as it was written before this option existed
    path, at = cfg.root/FILES[policy], account.market.now.isoformat()
    save(path, dict(version=1, at=at, rules=old, binding='0'*64, reapproved=False))
    record = approval.standing(cfg, account.market.now)
    assert record['rules'] == old and approval.share_of(record) == 100
    path.unlink()
    approve(account, policy)
    written = control(path)
    assert written['rules'] == old and set(written) == {'version', 'at', 'rules', 'binding', 'reapproved'}
    assert 'share' not in control(cfg.root/'approval-status.json')
    account.confirm(policy, 'prepare')
    assert set(control(cfg.root/DAY/'arm.json')) == {
        'version', 'date', 'at', 'ticker', 'policy', 'capitalCap', 'cash', 'qty', 'price', 'binding', 'reapproved',
        'noBuyDates', 'emergencyStopPct', 'standing'}
    assert 'share' not in control(cfg.root/'approval-status.json')


def test_the_share_of_a_record():
    assert approval.share_of(dict(rules={})) == 100
    for share in range(10, 100, 5):
        assert approval.share_of(dict(rules=dict(share=share))) == share
    for wrong in (50.0, True, '50', None, 0, 5, -50, 52, 100, 105):
        with pytest.raises(ValueError):
            approval.share_of(dict(rules=dict(share=wrong)))


@pytest.mark.parametrize('policy', ['r4', 'r5'])
@pytest.mark.parametrize('share', [50, 50.0, True, '50', 0, 5, 52, 100, 105])
def test_a_damaged_share_is_no_approval(account, policy, share):
    cfg = replace(account.market.cfg, policy=policy)
    approve(account, policy)
    path = cfg.root/FILES[policy]
    record = control(path)
    save(path, dict(record, rules=dict(record['rules'], share=share)))
    if (policy, share) == ('r5', 50) and type(share) is int:
        assert approval.standing(cfg, account.market.now)
        return
    with pytest.raises(ValueError):
        approval.standing(cfg, account.market.now)


def test_a_record_without_rules_is_no_approval(account):
    approve(account, 'r5')
    cfg, path = account.market.cfg, account.market.cfg.root/FILES['r5']
    record = control(path)
    for damaged in ({k: v for k, v in record.items() if k != 'rules'}, dict(record, rules={}), dict(record, rules=None)):
        save(path, damaged)
        with pytest.raises((KeyError, TypeError, ValueError)):
            approval.standing(cfg, account.market.now)


# The approval

@pytest.mark.parametrize('share,part,own,dear', [(50, '3.7', True, False), (10, '18.3', True, False), (50, '3.7', False, False), (10, '18.3', False, True)])
def test_r10_says_what_happens_when_a_share_is_dear(account, capsys, monkeypatch, share, part, own, dear):
    """18.3% is more than the first buy of R10 (10%) and less than that of R10O1 (30%)."""
    terminal(monkeypatch)
    if not own:
        monkeypatch.setattr(live.swing_live_r10, 'OWN', {})
    approve(account, 'r10', share)
    shown = capsys.readouterr().out
    assert f'건너뛰고 그 돈을 다음 자리에 더합니다. 지금 한 주는 기준 금액의 {part}%입니다.' in shown and '그 아래 단계는' not in shown
    assert ('첫 매수를 하지 못하고, 셋째 날에도 사지 않습니다' in shown) is dear
    assert '다시 승인하시면 첫날부터 새로 셉니다' in shown


@pytest.mark.parametrize('policy', ['r5', 'r6', 'r7'])
def test_the_approval_shows_and_asks_the_share(account, capsys, monkeypatch, policy):
    terminal(monkeypatch)
    root, name = account.market.cfg.root, policy.upper()
    for wrong in (f'010060 {name} 상시 승인', f'010060 {name} 55% 상시 승인', f'010060 {name} 50% 상시 재승인'):
        with pytest.raises(SystemExit, match='승인하지 않았습니다'):
            approve(account, policy, 50, wrong)
    assert not (root/FILES[policy]).exists()
    capsys.readouterr()
    approve(account, policy, 50)
    shown = capsys.readouterr().out
    assert all(line in shown.splitlines() for line in (
        '오늘 기준 금액 5,000,000원 = 계좌 평가금 10,000,000원의 50%',
        '나눔: 쓸 현금 5,000,000원 + 보유 0주 평가 0원',
        '한 단계의 돈이 한 주 값보다 적으면 그 단계와 그 아래 단계는 그날 사지 않습니다. 지금 한 주는 기준 금액의 3.7%입니다.',
        '하루 손실 한도 250,000원 (−5%): 신규 매수를 멈춥니다.',
        '매일 미수 없는 주문 가능 현금 전액과 OCI 보유분 평가액을 더한 돈의 50%로 기준 금액을 새로 정합니다. 나머지는 쓰지 않고 계좌에 둡니다.'))
    assert '처음 시작한 날의 금액이고' not in shown and '계좌 평가금의' not in shown       # no record yet
    record, status = control(root/FILES[policy]), control(root/'approval-status.json')
    assert record['rules']['share'] == 50 and (status['event'], status['share']) == ('STANDING', 50)
    account.confirm(policy, 'prepare')
    status = control(root/'approval-status.json')
    assert (status['event'], status['share'], prepared(account)['share']) == ('PREPARED', 50, 50)
    assert '000' not in str({k: v for k, v in status.items() if k not in ('ticker', 'at') and not k.endswith('At')})
    live.invalidate(root, account.market.now, 'REVOKED')
    assert 'share' not in control(root/'approval-status.json')


@pytest.mark.parametrize('policy', ['r4', 'r5', 'r6', 'r7'])
def test_the_whole_account_shows_nothing_new(account, capsys, monkeypatch, policy):
    terminal(monkeypatch)
    with pytest.raises(SystemExit, match='승인하지 않았습니다'):
        approve(account, policy, 100, f'010060 {policy.upper()} 100% 상시 승인')
    capsys.readouterr()
    approve(account, policy)
    shown = capsys.readouterr().out.splitlines()
    assert '오늘 기준 금액 10,000,000원 = 미수 없는 현금 10,000,000원 + 보유 0주 평가 0원' in shown
    assert '매일 미수 없는 주문 가능 현금 전액과 OCI 보유분 평가액으로 기준 금액을 새로 정합니다.' in shown
    assert not [line for line in shown if any(new in line for new in ('나눔', '한 단계의 돈', '계좌에 둡니다', '100%', '비중을 줄여도'))]


def test_only_these_shares_and_only_in_the_approval(account, monkeypatch):
    seen = []
    terminal(monkeypatch)
    monkeypatch.setattr(live, 'Config', lambda: account.market.cfg)
    live.Config.no_buy_dates = account.market.cfg.no_buy_dates
    monkeypatch.setitem(sys.modules, 'tools.swing_live_kis', SimpleNamespace(KisBroker=lambda ticker: account.broker))
    monkeypatch.setattr(live, 'confirm', lambda cfg, broker, policy, **more: seen.append((cfg.policy, policy, more['action'], more['share'])))
    for wrong in ('0', '5', '52', '105', '-50', '50.0', 'half'):
        with pytest.raises(SystemExit) as error:
            live.main(['approve', '--policy', 'r5', '--share', wrong])
        assert error.value.code == 2
    for command in (['approve', '--share', '50'], ['approve', '--policy', 'r4', '--share', '50'], ['arm', '--share', '50'],
                    ['prepare', '--share', '50'], ['run', '--live', '--share', '50']):
        with pytest.raises(SystemExit) as error:
            live.main(command)
        assert error.value.code == 2
    assert not seen
    live.main(['approve', '--policy', 'r7', '--share', '75'])
    live.main(['approve', '--policy', 'r5'])
    live.main(['approve', '--share', '100'])
    assert seen == [('r7', 'r7', 'approve', 75), ('r5', 'r5', 'approve', 100), ('r4', 'r4', 'approve', 100)]
    monkeypatch.undo()
    for policy, action, share in (('r4', 'approve', 50), ('r5', 'approve', 52), ('r5', 'prepare', 50), ('r4', 'arm', 50)):
        with pytest.raises(ValueError):
            approval.rules(replace(account.market.cfg, policy=policy), share) if action == 'approve' else live.confirm(
                account.market.cfg, account.broker, policy, clock=account.market.clock, action=action, share=share)


@pytest.mark.parametrize('sent', [True, False, None], ids=['sent', 'failed', 'no channel'])
def test_the_phone_hears_of_a_typed_approval_and_of_its_end(account, capsys, monkeypatch, tmp_path, sent):
    """The approval is recorded by then, so whatever happens to the message changes nothing."""
    told = []
    monkeypatch.setattr(live, 'Config', lambda: account.market.cfg)
    live.Config.no_buy_dates = account.market.cfg.no_buy_dates
    monkeypatch.setitem(sys.modules, 'tools.swing_live_kis', SimpleNamespace(KisBroker=lambda ticker: account.broker))
    monkeypatch.setattr(live, 'system_ready', lambda *_: True)
    monkeypatch.setattr(live, 'interactive', lambda: None)
    monkeypatch.setattr(live, 'confirm', lambda *_, action, **__: NEXT if action == 'approve' else None)
    monkeypatch.setattr(live, 'revoke', lambda *_: None)
    monkeypatch.setattr(alert, 'HOME', tmp_path/'alert')
    monkeypatch.setattr(alert, 'channel', lambda: None if sent is not None else '알림 발송이 꺼져 있습니다.')
    monkeypatch.setattr(alert.ops_alert, 'send_ops_alert_sync', lambda text: told.append(text) or sent)
    for command in (['approve', '--policy', 'r5', '--share', '50'], ['approve', '--policy', 'r7'], ['revoke'], ['arm']):
        assert live.main(command) is None
    shown, mine = capsys.readouterr().out, ' 직접 하신 것이 아니면 PC에서 바로 확인해 주십시오.'
    assert [text.partition('\n')[2] for text in told] == ([] if sent is None else [
        f'OCI홀딩스 · R5 · 계좌의 50% 상시 승인을 기록했습니다. {NEXT}부터 적용됩니다.'+mine,
        f'OCI홀딩스 · R7 · 계좌 전체 상시 승인을 기록했습니다. {NEXT}부터 적용됩니다.'+mine,
        'OCI홀딩스 · 신규 매수 승인을 해제했습니다. 보유한 주식의 매도는 계속합니다.'+mine])
    assert (shown.count('휴대폰으로도 알렸습니다.'), shown.count('휴대폰 알림은 보내지 못했습니다.')) == {
        True: (3, 0), False: (0, 3), None: (0, 0)}[sent]
    assert not alert.HOME.exists()          # a failed message here must not count as a failed alert test of the day

    def stop(*_, **__):
        raise SystemExit('승인하지 않았습니다.')
    monkeypatch.setattr(live, 'confirm', stop)
    told.clear()
    with pytest.raises(SystemExit):
        live.main(['approve', '--policy', 'r5'])
    assert not told


# The amount of the day

def test_the_amount_is_rounded_down(account):
    account.broker.begin(9_999_999)
    ex = account_day(account, 'r5', 35)
    arm = prepared(account)
    assert (arm['cash'], arm['capitalCap'], arm['qty']) == (3_499_999, 3_499_999, 0)
    assert ex.s.session['capitalCap'] == ex.s.session['baseCap'] == 3_499_999


def account_day(account, policy=None, share=100, day=DAY, price=PRICE, **plan):
    """One morning at the open. The approval, if any, comes first."""
    m = account.market
    m.now, m.prior = datetime.fromisoformat(day+'T09:00:00+09:00'), price
    m.quote(price)
    write_plan(day=day, prior=price, **{**PLAN, **plan})
    if policy:
        approve(account, policy, share)
    account.confirm(live.standing_policy(m.cfg.root, m.clock), 'prepare')
    ex = account.start()
    ex.tick()
    return ex


@pytest.mark.parametrize('share', [50, 35, 20, 10])
def test_shares_count_first_and_are_never_sold_for_the_share(account, capsys, monkeypatch, share):
    """Three steps were bought with the whole account. The next morning a part of it is approved."""
    terminal(monkeypatch)
    ex = account_day(account, 'r5', weights=[8]*6, stopFrom=6, stop=15)
    account.market.tick(ex, 175000)
    held, base = ex.s.qty, ex.s.session['baseCap']
    assert ex.s.position['stage'] == 3 and base == 10_000_000
    account.close(ex, 175000)
    free = int(account.broker._load()['cash'])
    whole, value = free+held*175000, held*175000
    capsys.readouterr()
    ex = account_day(account, 'r5', share, NEXT, 175000, weights=[8]*6, stopFrom=6, stop=15)
    shown, arm = capsys.readouterr().out, prepared(account, NEXT)
    left = max(0, whole*share//100-value)
    assert (arm['cash'], arm['qty'], arm['capitalCap']) == (left, held, left+value) and arm['share'] == share
    assert (left == 0) is (share <= 20)
    assert ('보다 많아 새로 사지 않습니다' in shown) is (left == 0)
    assert (f'오늘 기준 금액 {arm["capitalCap"]:,}원 = 계좌 평가금 {whole:,}원의 {share}%' in shown) is (left > 0)
    assert '누적 손실 한도의 기준은 처음 시작한 날의 금액이고, 비중을 줄여도 바뀌지 않습니다.' in shown
    assert '누적 손실 한도 1,000,000원' in shown
    # nothing is sold, the steps below are smaller, and the limit of 10 % still counts from the first day
    assert ex.s.qty == held and not sales(ex) and ex.s.session['baseCap'] == base
    unit = 1+ex.s.session['fee']+ex.s.session['slip']
    wanted, cash = [], left
    for n, limit in ((4, 173400), (5, 171600), (6, 169800)):
        qty = int(min(cash, (left+value)*8/100)//(limit*unit))
        if not qty:
            break
        wanted.append((n, limit, qty))
        cash -= qty*limit*unit
    assert [(o.stage, o.limit, o.qty) for o in ex.s.open(BUY)] == wanted and bool(wanted) is (left > 0)
    account.market.tick(ex, 174000)
    account.market.tick(ex, 169000)
    assert ex.s.qty == held+sum(qty for *_, qty in wanted) and not sales(ex) and not ex.s.halt and ex.ok


def test_the_total_limit_counts_from_the_first_day(account):
    ex = account_day(account, 'r5', weights=[2]*6)
    account.close(ex, PRICE)
    ex = account_day(account, 'r5', 50, NEXT, weights=[16]*6, stop=15)
    assert (ex.s.session['capitalCap'], ex.s.session['baseCap']) == (5_000_000, 10_000_000)
    account.market.tick(ex, 169000)
    avg, worth = ex.s.position['avg'], ex.s.worth
    assert ex.s.position['stage'] == 6
    price = next(p for p in range(169000, 100000, -100) if worth(p) <= -500_000)
    account.market.tick(ex, price)
    assert ex.s.hits == ['DAY'] and avg*(1-.15) < price         # 10 % of the half is not the limit
    price = next(p for p in range(price, 100000, -100) if worth(p) <= -1_000_000)
    account.market.tick(ex, price+1000)
    assert 'TOTAL' not in ex.s.hits
    account.market.tick(ex, price)
    assert 'TOTAL' in ex.s.hits and not (account.market.cfg.root/'KILL').exists()
    assert live.approval(ex.folder, account.market.now, '010060') is None
    assert control(ex.folder/'status.json')['limits']['totalLoss'] == 1_000_000


# The daily file and the approval belong together

def test_the_daily_file_needs_the_same_share(account):
    account_day(account, 'r5', 50)
    root, now = account.market.cfg.root, account.market.now
    path, arm = root/DAY/'arm.json', prepared(account)
    assert arm['share'] == 50 and arm['capitalCap'] == 5_000_000
    for share in (100, 45, '50', None, 'gone'):
        save(path, {k: v for k, v in dict(arm, share=share).items() if (k, v) != ('share', 'gone')})
        assert live.approval(path.parent, now, '010060') is None
    save(path, arm)
    assert prepared(account) == arm
    standing = root/'standing-r5.json'
    record = control(standing)
    for share in (95, 100, 52, None):
        rules = {k: v for k, v in dict(record['rules'], share=share).items() if (k, v) != ('share', None)}
        save(standing, dict(record, rules=rules))
        assert prepared(account) is None
        save(path, dict(arm, share=share))          # the changed amount alone does not repair it either
        assert prepared(account) is None
        save(path, arm)
    save(standing, record)
    assert prepared(account) == arm


def test_a_whole_approval_does_not_take_a_part(account):
    account_day(account, 'r5')
    path, arm = account.market.cfg.root/DAY/'arm.json', prepared(account)
    save(path, dict(arm, share=50))
    assert prepared(account) is None


# Twice the money at 50 % is the money at 100 %

def pretend(tmp_path, monkeypatch, name, money):
    m = Market(tmp_path/name)
    m.cfg = replace(m.cfg, policy='r5')
    account = Account(m, monkeypatch)
    account.broker.begin(money)
    return account


CRASH = dict(r5=159000, r7=122000)


def five_days(account, policy, share, amounts=None):
    """Partial and full fills, a carried position, a crash through the stop and the day limit, a new start and its end."""
    m, found = account.market, []
    crash = CRASH[policy]
    end = crash*97//10000*100
    path = [
        (PRICE, {}, [(PRICE, {}), (178900, dict(ask1=178900, askQty1=1)), (178900, dict(ask1=178900, askQty1=2)), (177000, {})]),
        (177000, {}, [(176000, {}), (175000, {}), (173300, dict(askQty1=1)), (171500, {})]),
        (171500, {}, [(171400, {}), (crash, dict(bidQty1=3)), (crash, {}), (crash, {}), (crash, {})]),
        (crash, dict(hold=2), [(crash, {}), (crash*975//100000*100, {}), (end, {})]),
        (end, dict(hold=2), [(end, {}), ('15:10:01', end+500), ('15:10:05', end+500), ('15:10:09', end+500)])]
    for n, (prior, plan, prices) in enumerate(path):
        day = (date.fromisoformat(DAY)+timedelta(n)).isoformat()
        if amounts:
            account.broker.begin(amounts[n])
        ex = account_day(account, None if n else policy, share, day, prior, weights=[16]*6, **plan)
        for price, more in prices:
            if type(price) is str:
                account.at(ex, price, more)
            else:
                m.tick(ex, price, **more)
        last = control(m.cfg.feed)['symbols']['010060']['price']
        account.close(ex, last)
        arm = control(ex.folder/'arm.json')
        found.append(SimpleNamespace(
            arm=arm, status=control(ex.folder/'status.json'), hits=ex.s.hits, orders=list(ex.s.orders.values()), state=ex.s,
            events=[{k: v for k, v in e.items() if k not in ('arm', 'binding')} for e in ex.ledger.events]))
        assert not ex.s.halt and ex.ok
    return found


def steps(found, *more):
    return [[(o.at.isoformat()[11:19], o.side, o.stage, o.limit, o.reason, *(getattr(o, k) for k in more)) for o in day.orders] for day in found]


@pytest.mark.parametrize('money', [10_000_000, 7_654_321, 30_000_001])
@pytest.mark.parametrize('policy', ['r5', 'r7'])
def test_half_of_twice_the_money_is_the_money(tmp_path, monkeypatch, r5_market, policy, money):  # noqa: F811
    half = five_days(pretend(tmp_path, monkeypatch, 'half', 2*money), policy, 50)
    assert half[0].arm['capitalCap'] == money and [d.arm['share'] for d in half] == [50]*5
    # The days hold what they should: buys in steps, shares over night, the stop and the day limit, a new start and its end.
    assert half[0].state.position and half[1].arm['qty'] and half[2].arm['qty'] and not half[3].arm['qty'] and half[4].arm['qty']
    assert 'DAY' in half[2].hits and {o.reason for o in half[2].orders if o.side == SELL} == {'STOP'} and not half[2].state.qty
    assert (half[4].state.exit == 'TIME') is (policy == 'r5')
    assert len({o.stage for d in half[:2] for o in d.orders if o.side == BUY and o.filled}) == 5

    # 1. An account that holds just the amount of each morning. Every event and the shown state are the same.
    same = five_days(pretend(tmp_path, monkeypatch, 'same', money), policy, 100, [d.arm['cash'] for d in half])
    for ours, theirs in zip(half, same):
        assert ours.events == theirs.events and ours.status == theirs.status
        assert {k: v for k, v in ours.arm.items() if k not in ('share', 'standing', 'binding')} == {
            k: v for k, v in theirs.arm.items() if k not in ('standing', 'binding')}

    # 2. An account that started with the money and is left alone. The first day is the same. From the second day on it carries
    # its whole profit or loss, while the share of the other account takes half of it. After a loss the half is the larger one,
    # and an order differs by the shares which that difference buys. Prices, times, sales and stops are the same.
    alone = five_days(pretend(tmp_path, monkeypatch, 'alone', money), policy, 100)
    assert half[0].events == alone[0].events
    assert steps(half) == steps(alone)
    for ours, theirs in zip(half, alone):
        gain = theirs.arm['capitalCap']-money
        assert ours.hits == theirs.hits
        assert ours.arm['capitalCap'] == pytest.approx(money+gain/2, abs=.02*abs(gain)+3)
        for a, b in zip(ours.orders, theirs.orders):
            if a.side == BUY:       # no step is worth more than 16 % here
                assert abs(a.qty-b.qty) <= 1+abs(ours.arm['capitalCap']-theirs.arm['capitalCap'])*.16/a.limit


# The checks around the program

@pytest.mark.parametrize('policy', ['r5', 'r7'])
def test_the_morning_check_accepts_more_money_than_is_used(days, monkeypatch, policy):  # noqa: F811
    """The whole way of the next days: approval at 08:15, the real check at 08:46, the start at 08:51, with shares and without."""
    rest(days, monkeypatch, '2026-12-29', '2026-12-30')
    _, _, ex = checked_morning(days, '2026-12-24', PRICE, approve='r5')
    trade(days, ex, PRICE)
    days.close(ex, PRICE)
    m = days.market
    m.now = datetime.fromisoformat('2026-12-28T08:15:00+09:00')
    m.quote(PRICE)
    approve(days, policy, 50)
    used, checked, ex = checked_morning(days, '2026-12-28', PRICE)
    assert (used, checked['decision'], missed(checked)) == (policy, 'GO', {})
    cash = next(c['reason'] for c in checked['checks'] if c['id'] == 'broker_cash')
    assert cash == '예수금, 익일·정산 예수금, 미수 없는 매수 가능 금액을 모두 확인했습니다.'
    assert ex.s.session['capitalCap'] == 5_000_000 and ex.s.session['baseCap'] == 10_000_000
    trade(days, ex, PRICE, 178800)
    held = ex.s.qty
    assert held == int(5_000_000*(.14 if policy == 'r7' else .1)//(178900*(1+ex.s.session['fee']+ex.s.session['slip'])))
    days.close(ex, 180000)
    assert control(ex.folder/'status.json')['lastReconcile']['ok'] is True
    assert live_day(ex.ledger.events)['equity'] == 5_000_000        # the daily report counts in percent of the money in use
    for day, buys in (('2026-12-29', False), ('2026-12-30', False), ('2027-01-04', True)):
        used, checked, ex = checked_morning(days, day, 180000)
        assert (used, checked['decision'], missed(checked)) == (policy, 'GO', {})
        whole = int(days.broker._load()['cash'])+held*180000
        assert ex.s.session['capitalCap'] == whole//2 and ex.s.session['baseCap'] == 10_000_000
        trade(days, ex, 180000)
        # 3 % of the half is less than one share here, so the ladder of R7 ends after its first step.
        assert bool(resting(ex)) is (buys and policy == 'r5') and ex.s.qty == held and not sales(ex) and not ex.s.halt
        days.close(ex, 180000)


def test_the_release_check_accepts_an_approval_with_a_share(account, monkeypatch):
    approve(account, 'r7', 75)
    monkeypatch.setattr(guard, 'revision', lambda *_: None)
    monkeypatch.setattr(guard, 'stopped_services', lambda: None)
    monkeypatch.setattr('tools.swing_health.calendar_info', lambda now: (None, None, None))
    root, now = account.market.cfg.root, account.market.now+timedelta(hours=8)
    cfg, consent = guard.static_check(root, 'a'*40, 'b'*40, now)
    assert cfg.policy == 'r7' and consent['rules']['share'] == 75
    record = control(root/'standing-r7.json')
    save(root/'standing-r7.json', dict(record, rules=dict(record['rules'], share=100)))
    with pytest.raises(ValueError):
        guard.static_check(root, 'a'*40, 'b'*40, now)
