"""The stocks that trade real money and their parts of one account. Made-up amounts, temporary folders, no broker."""
from dataclasses import replace
from datetime import datetime
import random

import pytest

from mi_service.store import digest
from tools import swing_health as h, swing_live_approval as approval, swing_live_executor as live, swing_live_symbols as symbols
from tools.swing_equity import inspect_equity
from tools.swing_live_policy import Config
from test_swing_live_many import two, world  # noqa: F401

OCI, SL, SAM = '010060', '005850', '005930'
DAY = '2026-12-23'


def test_oci_alone_gets_what_it_got_before():
    rnd = random.Random(1)
    for _ in range(3000):
        cash, value, share = rnd.randrange(20_000_000), rnd.choice((0, rnd.randrange(20_000_000))), rnd.choice(approval.SHARES)
        old = cash if share == 100 else max(0, min(cash, (cash+value)*share//100-value))
        assert symbols.allotted(cash, value, share) == old


def slow(cash, value, percent, others):
    """The same rule in steps: what everybody still wants, what is still free, and less for everybody if it is short."""
    whole = cash+value
    for _, worth, _ in others:
        whole += worth
    wants = []
    for p, worth, fixed in [(percent, value, None), *others]:
        if fixed is None:
            part = whole*p//100
            wants.append(part-worth if part > worth else 0)
    free = cash
    for *_, fixed in others:
        free -= fixed or 0
    free = max(free, 0)
    return wants[0] if sum(wants) <= free else free*wants[0]//sum(wants)


def test_the_cash_is_never_given_out_twice():
    rnd = random.Random(2)
    for _ in range(4000):
        cash = rnd.choice((0, rnd.randrange(1000), rnd.randrange(50_000_000)))
        n = rnd.randint(1, 3)
        # Shares of the account, up to 100 together. A stock can hold more than its part, also without an approval.
        parts, room = [], 100
        for _ in range(n):
            parts.append(rnd.choice((0, 5*rnd.randint(0, room//5))))
            room -= parts[-1]
        values = [rnd.choice((0, rnd.randrange(30_000_000))) for _ in range(n)]
        fixed, order = [None]*n, rnd.sample(range(n), n)
        for i in order:         # one after the other in the morning
            others = [(parts[j], values[j], fixed[j]) for j in range(n) if j != i]
            fixed[i] = symbols.allotted(cash, values[i], parts[i], others)
            assert fixed[i] == slow(cash, values[i], parts[i], others) >= 0
            assert fixed[i] == 0 or fixed[i]+values[i] <= (cash+sum(values))*parts[i]//100
        assert sum(fixed) <= cash
        # Files that are already written count, whatever is in them.
        some = [(p, v, rnd.choice((None, rnd.randrange(40_000_000)))) for p, v in zip(parts[1:], values[1:])]
        mine = symbols.allotted(cash, values[0], parts[0], some)
        assert mine == slow(cash, values[0], parts[0], some) and mine <= max(0, cash-sum(c or 0 for *_, c in some))


DIGESTS = dict(r4='3500206c8514b5a0', r5='47738b562751cffc', r6='31d8ffcba1487882', r7='1b304e6f4858cbd8')
# The rules before 2026-12-29 and 2026-12-30 became usual days (#299). Nothing but these two days differs.
WITH_REST = dict(r4='30e3ffe2f26a599f', r5='7b62750dcd6fe052', r6='4b2849184eca80c4', r7='0aec474f09b41313')


def test_the_rules_of_oci_are_the_approved_ones():
    assert {p: digest(approval.rules(Config(policy=p)))[:16] for p in DIGESTS} == DIGESTS
    rested = Config(no_buy_dates=('2026-12-29', '2026-12-30'))
    assert {p: digest(approval.rules(replace(rested, policy=p)))[:16] for p in WITH_REST} == WITH_REST


def test_the_folders_of_the_stocks(tmp_path, monkeypatch):
    monkeypatch.setattr(h, 'inquiry_ids', lambda: None)
    root = tmp_path/'prism-live-oci'
    assert symbols.config(OCI) == Config() and symbols.config(SL).root == Config.root.parent/'prism-live-005850'
    assert symbols.main_root(symbols.config(SL, root).root) == symbols.main_root(root) == root
    for ticker in symbols.NAMES:
        with pytest.raises(ValueError, match='configuration'):      # and not the ticker
            inspect_equity(None, ticker)
    assert symbols.main_root(tmp_path) == tmp_path and symbols.ticker_of(tmp_path) == symbols.ticker_of(root) == OCI
    assert symbols.ticker_of(symbols.config(SAM, root).root) == SAM

    def clock():
        return datetime.fromisoformat(DAY+'T10:00:00+09:00')

    def part():
        return [c.ticker for c in symbols.taking_part(root, clock)]
    assert part() == [OCI]
    folder = symbols.config(SL, root).root
    (folder/DAY).mkdir(parents=True)
    assert part() == [OCI]
    (folder/DAY/'arm.json').touch()
    assert part() == [OCI, SL]
    (folder/DAY/'arm.json').unlink()
    (folder/DAY/'events.jsonl').write_text('damaged\n')
    assert part() == [OCI, SL]
    (symbols.config(SAM, root).root).mkdir()
    (symbols.config(SAM, root).root/'standing-r7.json').touch()
    assert part() == [OCI, SL, SAM]


def test_the_trials_are_read_in_the_folder_of_oci(tmp_path, monkeypatch):
    read = []
    monkeypatch.setattr(live, 'private', lambda path: read.append(path))
    root = tmp_path/'prism-live-oci'
    now = datetime.fromisoformat(DAY+'T10:00:00+09:00')
    assert live.system_ready(now, symbols.config(SL, root).root, 'r5') is None and read == [root/'system-ready.json']


@pytest.fixture
def gaps(world, monkeypatch):  # noqa: F811
    """Shares are held, and the total of the account differs from the balance by these amounts, one per inquiry."""
    two(world)
    world.held[SAM] = 3
    left, ask = [], h.kis

    def kis(client, api, tr, params):
        body = ask(client, api, tr, params)
        if tr == 'CTRP6548R' and left:
            gap = left[0] if len(left) == 1 else left.pop(0)
            body['output2']['tot_asst_amt'] = str(int(body['output2']['tot_asst_amt'])+gap)
        return body
    monkeypatch.setattr(h, 'kis', kis)
    return left


def held_back(capsys):
    return [line for line in capsys.readouterr().out.splitlines() if 'HELD_BACK' in line]


def test_a_buy_goes_out_at_once_when_only_a_tick_moved(world, gaps, capsys):  # noqa: F811
    gaps.append(3*100)
    world.at('09:00:00')
    world.run()
    for ticker in (OCI, SL):
        orders = world.buys(ticker)
        assert len(orders) == 6 and all(o.state == 'accepted' for o in orders)
        # One order per pass of two seconds, as without any gap.
        assert [at.strftime('%H:%M:%S') for _, t, at in world.sent if t == ticker] == [f'09:00:{n:02}' for n in range(0, 12, 2)]
    assert not held_back(capsys)


def test_a_gap_nobody_explains_holds_the_buy_back_and_says_so(world, gaps, capsys):  # noqa: F811
    gaps.append(3*100+1)
    world.at('09:00:00')
    world.at('09:01:00', gaps.clear)
    world.at('09:02:00')
    world.run()
    assert {at.strftime('%H:%M') for *_, at in world.sent} == {'09:01'} and len(world.buys(OCI)) == len(world.buys(SL)) == 6
    lines = held_back(capsys)
    assert set(lines) == {f'{DAY} LIVE HELD_BACK {ticker} buy settlement' for ticker in (OCI, SL)}


def test_a_buy_stopped_right_before_it_is_sent_says_why(world, gaps, capsys):  # noqa: F811
    gaps.extend((0, 0, 1, 0))       # the ladder, the order and the last check of the first stock
    world.at('09:00:00')
    world.at('09:01:00')
    world.run()
    assert held_back(capsys) == [f'{DAY} LIVE HELD_BACK {OCI} buy settlement']
    first, *others = world.buys(OCI)
    assert first.state == 'not_submitted' and len(others) == 6 and all(o.state == 'accepted' for o in others)
    closed, = [e for e in world.book(OCI).events if e.get('reason') == 'PRE_SEND_GUARD']
    assert set(closed) == {'type', 'at', 'seq', 'book', 'id', 'state', 'reason'}       # the ledger keeps its format
