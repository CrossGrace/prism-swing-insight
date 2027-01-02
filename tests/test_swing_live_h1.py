"""H1: its small rules, the approval and the commands. Made-up prices, no network, model or approval file."""
from dataclasses import replace
import json
import sys

import pytest

from mi_service.store import digest
from tests.test_swing_live_a1_days import close_of_yesterday, morning, session  # noqa: F401
from tests.test_swing_live_ahead import ahead, move  # noqa: F401
from tests.test_swing_live_command import SATURDAY, change, desk, later, owner, phrases, renewed  # noqa: F401
from tests.test_swing_live_day_lines import END, desk as ledger_desk, session as ledger_session, shares  # noqa: F401
from tests.test_swing_live_executor import market  # noqa: F401
from tests.test_swing_live_first_days import days  # noqa: F401
from tests.test_swing_live_many import OCI, SL, world  # noqa: F401
from tests.test_swing_live_r5 import r5_market  # noqa: F401
from tests.test_swing_live_r6 import account  # noqa: F401
from tests.test_swing_live_r7 import remembered  # noqa: F401
from tests.test_swing_live_offline_guard import MORNING_FILE, SESSION, holding, moment, release, synthetic_guard_source  # noqa: F401
from tools import swing_live_kis as kis, swing_live_approval as approval, swing_live_command as command, swing_live_executor as live, swing_live_h1 as h1
from tools.swing_live_ledger import BUY, SELL, State, apply, control
from tools.swing_live_symbols import config
from tools.swing_preflight import kept_name

COSTS = dict(fee=.001, tax=.002, slip=.002)
PLAN = dict(anchor=100000, r5=dict(policy='r10', levels=[2.0], parts=[30, 9, 10, 11, 12, 14, 14], amount=8_000_000))


def put(s, **e):
    apply(s, dict(e, at='2027-01-04T09:00:00+09:00'))


def day(s, date, **more):
    """A new session, as the ledger writes it."""
    new = State()
    put(new, type='session', date=date, policy='r10', cash=s.cash if s.session else 10_000_000, capitalCap=10_000_000, realized=s.realized,
        position=s.position, age=1, priorClose=100000, **COSTS, **more)
    put(new, type='plan', signal=None, anchor=PLAN['anchor'], r5=PLAN['r5'], weights=[], buys=[])
    return new


def trade(s, side, qty, price, stage=None, reason=None):
    key = f'{side}-{len(s.orders)+1}'
    put(s, type='intent', id=key, side=side, stage=stage, limit=price, qty=qty, reason=reason, plan=1)
    put(s, type='accepted', id=key, ref=['1', '1'])
    put(s, type='fill', id=key, filled=qty, amount=qty*price)


# The book

def test_the_two_sides_of_the_book():
    s = day(State(), '2027-01-04', coreCash=2_000_000)
    assert h1.mixed(s) and h1.side(s).session['cash'] == h1.side(s).session['capitalCap'] == h1.side(s).cash == 8_000_000
    trade(s, BUY, 20, 99000, 0, 'CORE')
    assert h1.traded(s.position) is None and h1.side(s).cash == pytest.approx(8_000_000) and h1.side(s).position is None
    assert not h1.side(s).orders and s.cash == pytest.approx(10_000_000-20*99000*1.001)
    trade(s, BUY, 10, 90000, 1)
    trade(s, BUY, 10, 80000, 2)
    mine = h1.traded(s.position)
    assert (mine['qty'], mine['avg'], mine['stage'], mine['entry']) == (20, 85000, 2, '2027-01-04') and 'core' not in mine and 'turn' not in mine
    assert (s.position['qty'], s.position['avg']) == (40, 92000) and mine['steps'] == [[1, 10, 900000], [2, 10, 800000]]
    assert h1.side(s).cash == pytest.approx(8_000_000-1_700_000*1.001)
    s = day(s, '2027-01-05')
    before = json.dumps(s.session['position'])
    trade(s, SELL, 7, 110000, 1, 'TARGET')
    assert s.position['sold'] == 1 and h1.traded(s.position)['avg'] == 85000 and s.position['avg'] == 92000 and not s.exited
    trade(s, SELL, 13, 120000, 2, 'TARGET')
    assert s.exited and h1.traded(s.position) is None and s.position['qty'] == 20 and s.position['stage'] == s.position['sold'] == 0
    assert s.position['core'] == dict(qty=20, paid=1_980_000, entry='2027-01-04') and json.dumps(s.session['position']) == before
    # Realized and unrealized together are the money of the account, whichever average counts.
    assert s.realized+s.worth(95000) == pytest.approx(s.cash+20*95000*(1-.003)-10_000_000)
    s = day(s, '2027-01-06')
    trade(s, BUY, 5, 88000, 1)
    mine = h1.traded(s.position)
    assert (mine['qty'], mine['avg'], mine['entry'], mine['steps']) == (5, 88000, '2027-01-06', [[1, 5, 440000]]) and s.position['entry'] == '2027-01-04'


def test_the_core_on_shares_of_r10_and_what_a_sale_by_hand_takes():
    s = day(State(), '2027-01-04')
    trade(s, BUY, 30, 90000, 1)
    r10 = s.position
    assert 'core' not in r10 and 'turn' not in r10 and h1.traded(r10) is r10 and h1.side(s) is s
    s = day(s, '2027-01-05', coreCash=2_000_000)
    trade(s, BUY, 20, 99000, 0, 'CORE')
    mine = h1.traded(s.position)
    assert (mine['qty'], mine['avg'], mine['entry'], mine['stage'], mine['steps']) == (30, 90000, '2027-01-04', 1, r10['steps'])
    put(s, type='manual', qty=8, fills=[dict(date='2027-01-05', time='100000', side=SELL, filled=42, amount=42*95000)])
    assert s.position['core'] == dict(qty=8, paid=8*99000, entry='2027-01-05') and h1.traded(s.position) is None and s.position['entry'] == '2027-01-05'
    put(s, type='manual', qty=0, fills=[dict(date='2027-01-05', time='100100', side=SELL, filled=8, amount=8*95000)])
    assert s.position is None


def test_a_buy_that_fills_after_everything_of_r10_was_sold():
    """Its withdrawal came too late. The shares belong to R10 exactly as without a core, and the core is not touched."""
    seen = []
    for core in (False, True):
        s = day(State(), '2027-01-04', **(dict(coreCash=2_000_000) if core else {}))
        if core:
            trade(s, BUY, 20, 99000, 0, 'CORE')
        trade(s, BUY, 10, 90000, 1)
        s = day(s, '2027-01-05')
        put(s, type='intent', id='late', side=BUY, stage=2, limit=80000, qty=9, reason=None, plan=1)
        put(s, type='accepted', id='late', ref=['1', '1'])
        trade(s, SELL, 10, 120000, 3, 'TARGET')
        assert s.exited and h1.traded(s.position) is None
        for filled in (4, 9):
            put(s, type='fill', id='late', filled=filled, amount=filled*80000)
        assert s.exited         # nothing more is bought today
        seen.append(h1.traded(s.position))
        if core:
            assert s.position['core'] == dict(qty=20, paid=1_980_000, entry='2027-01-04') and s.position['qty'] == 29
            s = day(s, '2027-01-06')
            trade(s, SELL, 9, 110000, 1, 'TARGET')
            assert s.position['qty'] == s.position['core']['qty'] == 20
    assert seen[0] == seen[1] and (seen[1]['qty'], seen[1]['avg'], seen[1]['stage'], seen[1]['entry']) == (9, 80000, 2, '2027-01-05')


def test_the_shares_missing_at_a_price():
    s = day(State(), '2027-01-04', coreCash=2_000_000)
    assert [h1.need(s, ask) for ask in (99000, 110000, 1_994_017, 1_994_018)] == [20, 18, 1, 0]
    trade(s, BUY, 4, 110000, 0, 'CORE')
    assert h1.need(s, 90000) == 14 and h1.need(s, 125000) == 11      # a fallen price buys no more than was ordered first


@pytest.mark.parametrize('arm,position,wanted', [
    (None, None, False), (dict(policy='r10'), None, False), (dict(policy='r10', core=20), None, True),
    (dict(policy='r10', core=20), dict(qty=1, r5=dict(policy='r10')), True), (dict(policy='r10', core=20), dict(qty=1, r5=dict(policy='r7')), False),
    (dict(policy='r10', core=20), dict(qty=1, core=dict(qty=1), r5=dict(policy='r10')), False)])
def test_when_the_core_is_bought(arm, position, wanted):
    assert h1.wanted(arm, position) is wanted


@pytest.mark.parametrize('cash,places,money', [(5_000_000, None, 2_000_000), (1_200_000, None, 1_200_000), (5_000_000, 700_000, 700_000), (-5, None, 0)])
def test_the_money_of_the_core(cash, places, money):
    assert h1.core_cash(dict(capitalCap=10_000_000, core=20), cash, places) == money


# The approval

def test_an_approval_of_r10_is_what_it_was(account):
    """Its record has the same keys and the same files as before H1, and is valid."""
    cfg = replace(account.market.cfg, policy='r10')
    files = ('tools/swing_live_policy.py', 'tools/oci_r4.mjs', 'tools/point_b_agentic.mjs', 'server/handlers/live-policy.mjs', 'tools/swing_live_r5.py',
             'tools/r5_session.py', 'tools/r5_packet.py', 'tools/swing_live_a1.py', 'tools/swing_live_r10.py')
    bound = digest([digest((approval.REPO/name).read_text()) for name in files])
    expected = dict(ticker=OCI, policy='r10', funding=approval.FUNDING, dayLoss=cfg.day_loss_pct, totalLoss=cfg.total_loss_pct, noBuyDates=list(cfg.no_buy_dates),
                    emergency=None, revision=bound, onTotal='HOLD', share=50)
    assert approval.rules(cfg, 50) == expected and list(approval.rules(cfg, 50)) == list(expected)
    morning(account, approve='r10')
    record = control(cfg.root/'standing-r10.json')
    assert record['rules'] == {k: v for k, v in expected.items() if k != 'share'} and approval.core_of(record) == 0
    assert 'core' not in control(cfg.root/session(1)/'arm.json') and 'core' not in control(cfg.root/'approval-status.json')
    h = approval.rules(cfg, 50, 20)
    assert h['core'] == 20 and h['revision'] != bound and {k: v for k, v in h.items() if k not in ('core', 'revision')} == {
        k: v for k, v in expected.items() if k != 'revision'}


@pytest.mark.parametrize('value', [0, 10, 21, '20', 20.0, True, None])
def test_a_damaged_core_is_no_approval(account, value):
    morning(account, approve='h1')
    path = account.market.cfg.root/'standing-r10.json'
    cfg, record = replace(account.market.cfg, policy='r10'), control(path)
    assert approval.core_of(approval.standing(cfg, account.market.now)) == 20
    path.write_text(json.dumps(dict(record, rules=dict(record['rules'], core=value))))
    with pytest.raises(ValueError):
        approval.standing(cfg, account.market.now)
    with pytest.raises(ValueError):
        approval.rules(cfg, 100, value) if value != 0 else approval.core_of(control(path))


def test_the_amount_of_the_day_has_to_agree_with_the_approval(account):
    morning(account, approve='h1')
    m, path = account.market, account.market.cfg.root/session(1)/'arm.json'
    arm = control(path)
    assert arm['core'] == 20 and live.approval(path.parent, m.now, OCI) == arm
    for changed in ({k: v for k, v in arm.items() if k != 'core'}, dict(arm, core=10)):
        path.write_text(json.dumps(changed))
        try:
            assert not live.approval(path.parent, m.now, OCI)
        except ValueError:
            pass


def test_the_screen(account, capsys, monkeypatch):
    monkeypatch.setattr(sys.stdout, 'isatty', lambda: True)
    morning(account, approve='h1')
    shown = capsys.readouterr().out
    for said in ('방식 H1K20 (기본 보유 20%를 사서 들고 있고, 나머지는 R10O1과 같음. 손절 없음)', '장 시작 10분 뒤에', '20%만큼을 그때의 시장 가격', '절대 팔지 않습니다',
                 '증권사 앱에서 직접', '더 깊이 잃습니다', '누적 손실 한도에 더 빨리 닿을 수', '나머지 80%는 아래의 R10 규칙대로', 'R10과 H1K20만 승인할 수 있습니다', '입증된 방식이 아닙니다',
                 '30, 9, 10, 11, 12, 14, 14%이고', '손절이 없습니다.'):
        assert said in shown, said
    assert shown.index('기본 보유') < shown.index('나누어 사고파는 80%의 규칙입니다') < shown.index('손절이 없습니다. 계좌가')
    assert '기본 보유를 사지 못하고' not in shown and '한 주가 첫 매수의 몫' not in shown


def test_the_screen_names_the_money_and_the_upper_limit(account, capsys, monkeypatch):
    monkeypatch.setattr(sys.stdout, 'isatty', lambda: True)
    morning(account, approve='h1')
    shown = capsys.readouterr().out
    assert '지금 계좌로 셈하면 약 2,000,000원이고, 실제 금액은 그날 아침에 다시 정합니다.' in shown
    assert '상한가에 가까우면(전 거래일 종가보다 29.5% 이상 오르면) 그날은 사지 않고 다음 거래일에 삽니다.' in shown
    assert 'R4~R7로 산 주식은 모두 팝니다. H1K20으로 산 주식은 팔지 않고 그대로 들고 있습니다.' in shown and '기본 보유는 팔지 않고 그대로 둡니다.' not in shown


def test_the_screen_of_r10_while_a_core_is_held(account, capsys, monkeypatch):
    monkeypatch.setattr(sys.stdout, 'isatty', lambda: True)
    ex = morning(account, approve='h1')
    for clock in ('09:10:00', '09:10:02'):
        account.at(ex, clock, 182600)
    assert ex.s.position['core']
    account.close(ex, 182600)
    capsys.readouterr()
    morning(account, session(2), approve='r10')
    shown = capsys.readouterr().out
    assert shown.index('기본 보유는 팔지 않고 그대로 둡니다. 아래는 나누어 산 주식의 규칙입니다.') < shown.index('손절이 없습니다. 계좌가')
    assert '기본 보유가 있는 동안에는 R10과 H1K20만 승인하실 수 있습니다.' in shown and '나중에 다른 방식을 승인하셔도' not in shown


def test_the_names_where_the_shares_are_kept(tmp_path):
    oci = replace(config(OCI, tmp_path/'prism-live-oci'), policy='r10')
    sl = replace(config(SL, oci.root), policy='r10')
    sl.root.mkdir(parents=True)
    path = sl.root/approval.STANDING['r10']

    def names(cfg, core):
        return approval.sold_by_limit(cfg, core).split('팝니다. ')[1].split('으로')[0]
    path.write_text(json.dumps(dict(rules=dict(policy='r10'))))
    assert [names(oci, c) for c in (20, 0)] == ['H1K20과 R10', 'R10O1과 R10']
    path.write_text(json.dumps(dict(rules=dict(policy='r10', core=20))))
    assert [names(oci, c) for c in (20, 0)] == ['H1K20', 'R10O1과 H1K20']
    for damaged in ('', '{', '[]', '{"rules": null}', '{"rules": {"core": "20"}}'):       # the screen still opens
        path.write_text(damaged)
        assert names(oci, 20) == 'H1K20과 R10'
    kept = dict(policy='r10')
    assert [kept_name(kept, OCI, c) for c in (None, dict(qty=0), dict(qty=5))] == ['R10O1', 'R10O1', 'H1K20']


HELD = dict(shares(30, 90, terms=dict(policy='r10')), core=dict(qty=10, paid=900, entry='2026-12-24'), turn=dict(avg=90, entry='2026-12-24'))
ALONE = dict(shares(10, 90, 0, terms=dict(policy='r10')), core=dict(qty=10, paid=900, entry='2026-12-24'))


@pytest.mark.parametrize('held,left,said', [
    (HELD, 25, '나누어 산 주식을 일부 팔았습니다(직접 매도). 보유 중입니다.'),
    (HELD, 10, '나누어 산 주식을 모두 팔았습니다(직접 매도). 기본 보유는 그대로 있습니다. 보유 중입니다.'),
    (HELD, 4, '나누어 산 주식을 모두 팔았습니다(직접 매도). 기본 보유도 일부 파셨습니다. 보유 중입니다.'),
    (HELD, 0, '나누어 산 주식을 모두 팔았습니다(직접 매도). 기본 보유도 모두 파셨습니다.'),
    (ALONE, 4, '기본 보유를 일부 파셨습니다. 보유 중입니다.'), (ALONE, 0, '기본 보유를 모두 파셨습니다.')])
def test_the_closing_message_after_a_sale_by_hand(ledger_desk, held, left, said):
    sold = held['qty']-left
    ledger_desk.write(ledger_session(held), dict(type='manual', qty=left, fills=[dict(side='sell', filled=sold, amount=sold*100)]), END)
    assert ledger_desk.look('15:45:00')[0][0] == '[마감] OCI홀딩스: '+said


def test_the_screen_warns_of_a_dear_share(account, capsys, monkeypatch):
    monkeypatch.setattr(sys.stdout, 'isatty', lambda: True)
    account.broker.begin(700_000)       # the core has 140,000 and the first buy 168,000. A share costs 182,600.
    morning(account, approve='h1')
    shown = capsys.readouterr().out
    assert '이대로는 기본 보유를 사지 못하고' in shown and '지금 한 주가 첫 매수의 몫(기본 보유를 뺀 금액의 30%)보다 비쌉니다' in shown


@pytest.mark.parametrize('args', [['--policy', 'r7', '--core', '20'], ['--policy', 'r10', '--core', '30'], ['--core', '20']])
def test_the_core_belongs_to_r10(args, capsys):
    with pytest.raises(SystemExit) as error:
        live.main(['approve', *args])
    assert error.value.code == 2 and '--core 는 r10에서만 쓰며 20만 됩니다' in capsys.readouterr().err


# The commands

def test_h1_is_approved_by_name_and_asked_again_as_h1(desk, capsys):  # noqa: F811
    assert desk.run('approve h1k20 50') == 0 and desk.run('approve H1K20 50% 에스엘') == 0
    out = capsys.readouterr().out
    assert phrases(desk) == ['010060 H1K20 50% 상시 승인', '005850 H1K20 50% 상시 승인'] and '승인하시면 H1K20(계좌의 50%)로 바뀝니다.' in out
    assert out.splitlines()[-1] == '휴대폰 현황의 “운영 기록과 승인”에 “H1K20 · 계좌의 50% 상시 승인 기록”이 보이면 됩니다.'
    for ticker in (OCI, SL):
        cfg = desk.world.cfg(ticker)
        assert command.present(cfg, desk.world.now)[:2] == ('h1k20', 50) and control(cfg.root/'standing-r10.json')['rules']['core'] == 20
        assert control(cfg.root/'approval-status.json')['core'] == 20
    assert desk.run('approve h1 50') == 0 and '이미 H1K20(계좌의 50%)로 승인되어 있습니다.' in capsys.readouterr().out and len(desk.asked) == 2
    assert desk.run('status') == 0 and capsys.readouterr().out.count('H1K20(계좌의 50%)') == 2
    later(desk)
    desk.asked.clear()
    change(desk)
    code, out = renewed(desk, capsys)
    assert code == 0 and phrases(desk) == ['010060 H1K20 50% 상시 승인', '005850 H1K20 50% 상시 승인'] and 'OCI홀딩스: H1K20(계좌의 50%)' in out
    later(desk)
    assert desk.run('approve r10 50') == 0 and command.present(desk.world.cfg(OCI), desk.world.now)[:2] == ('r10', 50)
    assert 'core' not in control(desk.world.cfg(OCI).root/'standing-r10.json')['rules']


def test_another_h1_file_ends_only_h1(desk, capsys):
    desk.run('approve h1 50')
    desk.run('approve r10 50 에스엘')
    later(desk)
    with (approval.REPO/'tools/swing_live_h1.py').open('a') as file:
        file.write('\n# another version\n')
    assert desk.approved(OCI, SL) == [SL]


@pytest.mark.parametrize('answer', ['010060 R10 50% 상시 승인', '010060 H1 50% 상시 승인', '010060 H1K20 상시 승인', '010060 h1k20 50% 상시 승인', '010060 H1K20 50% 상시 재승인', ''])
def test_a_wrong_phrase_approves_nothing(desk, answer):
    desk.answers.append(answer)
    assert desk.run('approve h1 50') == 1 and not (desk.root/'standing-r10.json').exists()


def test_more_than_the_whole_account_is_refused(desk, capsys):
    desk.run('approve r10 70')
    capsys.readouterr()
    assert desk.run('approve h1 35 에스엘') == 1 and '= 105%입니다' in capsys.readouterr().err
    assert not (desk.world.cfg(SL).root/'standing-r10.json').exists()


def test_an_approval_ahead(owner, capsys):  # noqa: F811
    move(owner.account, SATURDAY)
    assert owner.run('approve h1') == 0
    record = control(owner.root/'standing-r10.json')
    assert record['rules']['core'] == 20 and '다음 거래일' in capsys.readouterr().out


# A new version

def approved(world, ticker, share):
    world.now = moment('2026-12-23T18:00:00')
    world.end(ticker)
    cfg = world.cfg(ticker, policy='r10')
    world.now = moment('2026-12-23T18:01:00')
    live.confirm(cfg, kis.KisBroker(ticker), 'r10', clock=world.clock, calendar=world.calendar, action='approve', share=share, core=20,
                 others=[c for c in world.stocks() if c.ticker != ticker], ask=lambda _: f'{ticker} H1K20 {share}% 상시 승인')


@pytest.mark.parametrize('name,ends', [('tools/swing_live_h1.py', f'{SL}:r10'), (MORNING_FILE, f'{SL}:r10'), (SESSION, f'{OCI}:r5 {SL}:r10')])
def test_a_release_with_another_rule_of_h1_has_to_name_it(release, name, ends):  # noqa: F811
    approved(release.world, SL, 50)
    release.world.now = moment('2026-12-23T19:00:00')
    assert release.ask('begin') == 'OK'
    release.world.proof.unlink()
    release.change(name)
    assert release.ask('begin') == 'RULES_CHANGED '+name
    assert release.ask('begin', name) == release.ask('verify', name) == ends
