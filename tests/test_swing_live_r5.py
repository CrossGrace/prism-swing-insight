"""R5: one saved AI plan per day drives the same executor. No network, broker, approval files or model calls."""
from dataclasses import replace
from datetime import datetime, timedelta
import json
import random

import pytest

from tests.test_swing_live_executor import Market, market, standing_fixture  # noqa: F401
from tools import r5_packet, r5_session, swing_live_executor as live, swing_live_r5 as r5, swing_offline_guard, swing_preflight
from tools.pointb_local import save
from tools.swing_live_ledger import BUY, SELL
from tools.swing_live_policy import R4, engine

DAY = '2026-12-23'
ANSWER = dict(action='ALLOW', risk='LOW', firstDip=2, gaps=[1, 1, 1, 1, 1], weights=[20, 20, 15, 15, 15, 15],
              targets=[3, 5, 7], stop=5, dayLow=[-1, -2, -4], rebound=3, rationale='근거', warning='주의')


def terms(**changes):
    return dict(r5_session.terms(dict(m=ANSWER), 'm/1/1/own/1/c3/six/own'), **changes)


def write_plan(day=DAY, prior=182600, **changes):
    plan = dict(terms(), version=1, policy='r5', ticker='010060', date=day, completed=day+'T08:21:00+09:00',
                priorClose=prior, recipe='m/1/1/own/1/c3/six/own', sources={}, packet='x')
    plan.update(changes)
    save(r5.path('010060', day), plan)
    return plan


@pytest.fixture
def r5_market(market, monkeypatch, tmp_path):  # noqa: F811
    monkeypatch.setattr(r5, 'HOME', tmp_path/'r5')
    market.cfg = replace(market.cfg, policy='r5')
    return market


def buys(ex):
    return [(o.stage, o.limit, o.qty) for o in ex.s.open(BUY)]


def test_same_numbers_as_the_r4_engine():
    """With R4's own depths and weights this ladder must equal the paper engine's, share for share."""
    weights = [10, 10, 10, 20, 20, 30]
    rnd = random.Random(3)
    for _ in range(40):
        prior = rnd.randrange(100000, 199900, 100)
        cash = rnd.randrange(3_000_000, 9_000_000)
        row = Market.decide(Market, None, None, dict(date=DAY))
        row['priorCompleteClose'] = prior
        costs = engine('costs')
        theirs = engine('ladder', row=row, seed=dict(cash=cash, shares=0, position=None))
        plan = terms(levels=[100*(1-.9*.9925**j) for j in range(6)], weights=weights)
        ours = r5.ladder(dict(priorCompleteClose=prior, allow=True, plan=plan),
                         dict(cash=cash, shares=0, position=None), costs['fee'], costs['slip'])
        assert ours['buys'] == theirs['buys'] and len(ours['buys']) == 6 and ours['anchor'] == theirs['anchor']
        avg = prior*.88+rnd.random()
        for stage, sold, age in ((6, 0, 0), (6, 1, 1), (3, 2, 2), (6, 3, 2)):
            have = dict(qty=41, avg=avg, stage=stage, sold=sold, age=age)
            old = engine('exits', **have)
            new = r5.exits(terms(targets=[7, 9, 11], stop=5), **have)
            assert new['stop'] == pytest.approx(old['stop']) and new['lastDay'] == old['lastDay']
            assert new['target'] == old['target']


def test_plan_orders_targets_and_no_reentry(r5_market):
    write_plan()
    ex = r5_market.start()
    ex.tick()
    assert ex.ledger.book == 'DRY_RUN/r5'
    assert [limit for _, limit, _ in buys(ex)] == [178900, 177100, 175200, 173400, 171600, 169800]
    r5_market.tick(ex, 177000)
    assert ex.s.position['stage'] == 2 and ex.levels(ex.s)['stop'] is None
    held = ex.s.qty
    for _ in range(5):
        r5_market.tick(ex, 192000)
    sells = [o.qty for o in ex.s.orders.values() if o.side == SELL]
    assert sum(sells) == held and len(sells) == 3 and not ex.s.qty
    r5_market.tick(ex, 170000)
    assert not ex.s.open() and not ex.s.qty


def test_partial_fill_and_restart_keep_the_plan(r5_market):
    write_plan()
    ex = r5_market.start()
    ex.tick()
    r5_market.tick(ex, 178900, ask1=178900, askQty1=1)
    assert ex.s.qty == 1
    ex = r5_market.start()
    ex.tick()
    assert ex.s.position['r5']['levels'] == [2, 3, 4, 5, 6, 7] and len(ex.s.orders) == 6


@pytest.mark.parametrize('kind', ['none', 'wait', 'late', 'other_price', 'damaged', 'stale'])
def test_no_usable_plan_means_no_buy(r5_market, kind):
    if kind == 'wait':
        write_plan(status='WAIT')
    if kind == 'late':
        write_plan(completed=DAY+'T08:55:00+09:00')
    if kind == 'other_price':
        write_plan(prior=182700)
    if kind == 'damaged':
        write_plan(weights=[50, 50, 10, 10, 10, 10])
    if kind == 'stale':
        path = r5.path('010060', DAY)
        write_plan(day='2026-12-22')
        path.parent.mkdir(parents=True)
        r5.path('010060', '2026-12-22').rename(path)
    ex = r5_market.start()
    ex.step()
    r5_market.tick(ex, 170000)
    assert not ex.s.orders or kind == 'other_price'
    if kind == 'other_price':       # the executor sizes from the plan; the morning check rejects the difference
        assert swing_preflight.ai_decision(DAY, r5_market.now, 182600, 'r5')[0] is False


def next_day(r5_market, date, price, time='09:00:00', **plan):
    r5_market.now = datetime.fromisoformat(f'{date}T{time}+09:00')
    r5_market.prior = price
    r5_market.quote(price)
    if plan is not None:
        write_plan(day=date, prior=price, **plan)
    return r5_market.start()


def test_entry_day_plan_stays_until_closed(r5_market):
    write_plan(targets=[20, 21, 22])
    ex = r5_market.start()
    ex.tick()
    r5_market.tick(ex, 177000)
    entry = dict(ex.s.position)
    r5_market.now = r5_market.now.replace(hour=15, minute=30, second=5)
    r5_market.quote(177000)
    ex.tick()
    assert ex.s.ended
    # The next day's plan differs in every number, but the position continues with its own.
    ex = next_day(r5_market, '2026-12-24', 177000, levels=[1.5, 2, 2.5, 3, 3.5, 4], targets=[1, 2, 3], hold=2,
                  exitAt='open')
    ex.tick()
    assert ex.s.position['r5'] == entry['r5'] and ex.s.qty == entry['qty']
    assert [limit for _, limit, _ in buys(ex)] == [175200, 173400, 171600, 169800]
    assert not ex.s.exit and not ex.s.open(SELL)


def test_wait_day_stops_further_buys_but_not_sales(r5_market):
    write_plan()
    ex = r5_market.start()
    ex.tick()
    r5_market.tick(ex, 177000)
    r5_market.now = r5_market.now.replace(hour=15, minute=30, second=5)
    r5_market.quote(177000)
    ex.tick()
    ex = next_day(r5_market, '2026-12-24', 177000, status='WAIT')
    ex.tick()
    assert ex.s.qty and not ex.s.open(BUY)
    r5_market.tick(ex, 184000)
    assert [o.reason for o in ex.s.open(SELL)] == ['TARGET']


@pytest.mark.parametrize('when,early,due', [('close', '15:09:00', '15:10:00'), ('open', None, '09:00:00')])
def test_time_exit_at_close_or_open(r5_market, when, early, due):
    write_plan(hold=2, exitAt=when, targets=[])
    ex = r5_market.start()
    ex.tick()
    r5_market.tick(ex, 177000)
    r5_market.tick(ex, 200000)
    assert ex.s.qty and not ex.s.open(SELL)         # no targets
    r5_market.now = r5_market.now.replace(hour=15, minute=30, second=5)
    r5_market.quote(177000)
    ex.tick()
    if early:
        ex = next_day(r5_market, '2026-12-24', 177000, early)
        ex.tick()
        assert not ex.s.exit
    ex = next_day(r5_market, '2026-12-24', 177000, due)
    ex.tick()
    assert ex.s.exit == 'TIME'
    r5_market.tick(ex, 177000)
    r5_market.tick(ex, 170000)
    assert not ex.s.qty and not ex.s.open(BUY)      # and no new entry on the day of the sale


@pytest.mark.parametrize('start,stage,stopped', [(1, 1, True), (6, 1, False), (6, 6, True)])
def test_stop_from_first_or_sixth_buy(r5_market, start, stage, stopped):
    write_plan(stop=5, stopFrom=start, targets=[], levels=[2, 2.5, 3, 3.5, 4, 4.5] if stage == 6 else [2, 20, 21, 22, 23, 24])
    ex = r5_market.start()
    ex.tick()
    r5_market.tick(ex, 174000 if stage == 6 else 178000)
    assert ex.s.position['stage'] == stage
    r5_market.tick(ex, 165000)
    assert (ex.s.exit == 'STOP') is stopped


def test_web_search_warning_blocks_new_buys(r5_market, monkeypatch):
    write_plan(veto=True)
    said = dict(action='ALLOW', risk='LOW')
    monkeypatch.setattr(r5.selected_paper, 'opinion', lambda *a: said and dict(answer=said))
    allow = lambda: r5.decision(r5_market.cfg, r5_market.now, None)['allow']  # noqa: E731
    assert allow() is True
    said = dict(action='AVOID', risk='HIGH')
    assert allow() is False
    said = None
    assert allow() is True


def test_levels_below_the_daily_limit_are_not_sent(r5_market):
    write_plan(levels=[5, 10, 20, 29, 31, 60])
    ex = r5_market.start()
    ex.tick()
    assert [stage for stage, *_ in buys(ex)] == [1, 2, 3, 4]


# Approval

def test_r5_approval_is_separate_from_r4(r5_market, monkeypatch, capsys):
    monkeypatch.setattr(live, 'exposed', lambda *a, **k: [])
    cfg = replace(r5_market.cfg, policy=R4)
    r5_market.cfg = cfg
    broker, run = standing_fixture(r5_market, monkeypatch)
    run('approve')
    before = (cfg.root/'standing.json').read_bytes()
    assert live.standing_policy(cfg.root, r5_market.clock) == R4
    ask = lambda text: '010060 R5 상시 승인'  # noqa: E731
    live.confirm(replace(cfg, policy='r5'), broker, 'r5', clock=r5_market.clock, calendar=r5_market.calendar,
                 ask=ask, action='approve')
    assert 'R5 승인이 있는 동안에는' in capsys.readouterr().out
    assert (cfg.root/'standing.json').read_bytes() == before
    assert live.standing_policy(cfg.root, r5_market.clock) == 'r5'
    assert live.standing(replace(cfg, policy='r5'), r5_market.now)['rules']['policy'] == 'r5'
    assert live.standing(cfg, r5_market.now)['rules']['policy'] == R4
    live.confirm(replace(cfg, policy='r5'), broker, 'r5', clock=r5_market.clock, calendar=r5_market.calendar,
                 action='prepare')
    arm = live.approval(cfg.root/DAY, r5_market.now, '010060')
    assert arm['policy'] == 'r5' and arm['version'] == 2


def test_r4_leftovers_are_finished_by_r4(r5_market, monkeypatch):
    root = r5_market.cfg.root
    root.mkdir(exist_ok=True)
    (root/'standing-r5.json').write_text('{}')
    monkeypatch.setattr(live, 'exposed', lambda *a, **k: ['LIVE/r4'])
    assert live.standing_policy(root, r5_market.clock) == R4
    monkeypatch.setattr(live, 'exposed', lambda *a, **k: [])
    assert live.standing_policy(root, r5_market.clock) == 'r5'


def test_morning_check_reads_the_r5_plan(r5_market):
    def check(price=182600):
        return swing_preflight.ai_decision(DAY, r5_market.now, price, 'r5')[0]
    assert check() is None
    write_plan()
    assert check() is True and check(None) is None and check(182700) is False
    write_plan(status='WAIT')
    assert check() is True
    write_plan(stop=50)
    assert check() is False


def test_guard_snapshot_covers_the_r5_approval(tmp_path):
    (tmp_path/'standing.json').write_text('{}')
    (tmp_path/'standing.json').chmod(0o600)
    before = swing_offline_guard.snapshot(tmp_path)
    (tmp_path/'standing-r5.json').write_text('{}')
    assert swing_offline_guard.snapshot(tmp_path) != before


# Morning session

def test_recipe_changes():
    a, b = ANSWER, dict(ANSWER, firstDip=5, gaps=[2]*5, weights=[25, 21, 15, 15, 10, 10], targets=[4, 6, 9], stop=8)
    assert r5_session.terms(dict(m=a, h=None), 'mh/1/1/own/1/c3/six/own') is None
    both = r5_session.terms(dict(m=a, h=b), 'mh/2/0.5/own/1.5/o6/any7/both')
    assert both['levels'] == [7, 7.75, 8.5, 9.25, 10, 10.75] and both['weights'] == [22, 20, 15, 15, 12, 12]
    assert both['targets'] == [5.25, 8.25, 12] and (both['stop'], both['stopFrom']) == (7, 1)
    assert (both['hold'], both['exitAt'], both['veto']) == (6, 'open', True)
    assert r5_session.terms(dict(m=a, h=dict(b, action='WAIT')), 'mh/1/1/own/1/c3/six/own')['status'] == 'WAIT'
    three = dict(m=a, h=dict(b, action='WAIT'), l=a)
    assert r5_session.terms(three, 'mhl/1/1/back/none/c10/six/own')['status'] == 'ALLOW'
    plain = r5_session.terms(three, 'mhl/1/1/back/none/c10/six/own')
    assert plain['weights'] == [10, 10, 10, 20, 20, 30] and plain['targets'] == [] and plain['hold'] == 10
    low, high = (r5_session.terms(dict(m=dict(a, firstDip=x)), 'm/'+d+'/1/own/1/c3/six/own')['levels'][0]
                 for x, d in ((2, '0.5'), (12, '2')))
    assert (low, high) == (1.5, 20)


@pytest.mark.parametrize('change,reason', [
    (dict(firstDip=1), 'LADDER'), (dict(gaps=[1]*4), 'LADDER'), (dict(weights=[40]*6), 'WEIGHTS'),
    (dict(targets=[3, 3, 5]), 'EXITS'), (dict(stop=11), 'EXITS'), (dict(risk='HIGH'), 'RISK'),
    (dict(dayLow=[-3, -2, -1]), 'FORECAST'), (dict(extra=1), 'FIELDS'), (dict(), None)])
def test_unusable_answers(change, reason):
    assert r5_session.problem(dict(ANSWER, **change)) == reason


def rows(n=400):
    rnd, out, price, day = random.Random(5), [], 100000, datetime(2025, 6, 2)
    while len(out) < n:
        if day.weekday() < 5:
            o = price
            price = round(price*(1+rnd.gauss(0, .025)))
            out.append([day.date().isoformat(), o, max(o, price)+500, min(o, price)-700, price, rnd.randrange(50000, 900000)])
        day += timedelta(days=1)
    return out


def test_session_writes_one_plan_and_never_asks_twice(r5_market, monkeypatch):
    from tools import swing_health
    now = [datetime.fromisoformat(DAY+'T08:20:00+09:00')]
    monkeypatch.setattr(swing_health, 'calendar_info', lambda at: ('2026-12-22', dict(date=DAY), None))
    monkeypatch.setattr(swing_preflight, 'anchor', lambda *a: 182600.0)
    monkeypatch.setattr(r5_session, 'stamp', lambda: DAY+'T08:22:00+09:00')
    monkeypatch.setattr(r5_session, 'RECIPE', 'mh/1/1/own/1/c3/six/own')
    data = dict(daily=rows(), flow=None, kospi=None, kosdaq=None, fred=None, minutes={
        '2026-12-22': [dict(minute=540+i, open=100, high=101+i % 7, low=99-i % 5, close=100, volume=1) for i in range(380)]})
    asked = []

    def asking(folder, evidence, model, effort):
        asked.append((folder.name, effort))
        folder.mkdir(parents=True)
        text = json.dumps(evidence)
        assert evidence['FLOW'] == evidence['MARKET'] == evidence['US'] == 'MISSING'
        assert '010060' not in text and '2026-' not in text and '182600' not in text
        if folder.name == 'm':
            raise ValueError('CODEX_FAILED_1')      # no answer at all, so a second session may start
        result = dict(answer=ANSWER, invalid=None)
        (folder/'answer.json').write_text(json.dumps(result))
        return result

    def run():
        return r5_session.run('010060', lambda: now[0], load=lambda *a: (data, ['flow:X']), asking=asking)
    assert run() == 0 and sorted(asked) == [('h', 'high'), ('m', 'medium'), ('m-2', 'medium')]
    plan = r5.saved('010060', DAY)
    assert plan['status'] == 'ALLOW' and plan['levels'] == [2, 3, 4, 5, 6, 7] and set(plan['sources']) == {'m', 'h'}
    assert run() == 0 and len(asked) == 3


def test_invalid_answer_is_not_asked_again(tmp_path):
    asked = []

    def asking(folder, *a):
        asked.append(folder.name)
        folder.mkdir(parents=True)
        result = dict(answer=dict(ANSWER, stop=99), invalid='EXITS')
        (folder/'answer.json').write_text(json.dumps(result))
        return result
    clock = lambda: datetime.fromisoformat(DAY+'T08:20:00+09:00')  # noqa: E731
    assert r5_session.source(tmp_path, 'm', {}, clock, asking) is None
    assert r5_session.source(tmp_path, 'm', {}, clock, asking) is None and asked == ['m']


def test_packet_uses_only_earlier_sessions(monkeypatch):
    table = rows(500)
    text = str([['날짜', '시가', '고가', '저가', '종가', '거래량'], *[[x[0].replace('-', ''), *x[1:]] for x in table]])
    monkeypatch.setattr(r5_packet, 'get', lambda *a: text)
    day = table[-3][0]
    got = r5_packet.daily('010060', day)
    assert got == table[:-3]


def test_flow_takes_the_newest_session_from_the_plain_list(monkeypatch):
    def row(day, foreign, volume, held):
        return dict(itemCode='010060', bizdate=day, foreignerPureBuyQuant=foreign, organPureBuyQuant='+10', individualPureBuyQuant='-7',
                    accumulatedTradingVolume=volume, foreignerHoldRatio=held)
    urls = []

    def get(url, encoding='utf-8'):
        urls.append(url)
        dated = [row('20261222', '-5,431', '-', '-'), row('20261221', '+12', '69,905', '14.98%')]
        return json.dumps(dated if 'bizdate' in url else [row('20261223', '+1', '5', '14.90%'),
                                                         row('20261222', '-5,431', '68,827', '14.93%'), dated[1]])
    monkeypatch.setattr(r5_packet, 'get', get)
    got = r5_packet.flow('010060', '2026-12-23')
    assert list(got) == ['2026-12-21', '2026-12-22'] and len(urls) == 2      # today's own row is never used
    assert got['2026-12-22'] == dict(volume=68827, foreign=-5431, institution=10, person=-7, foreignPct=14.93)
    r5_packet.flow('010060', '2026-12-22')
    assert len(urls) == 4
