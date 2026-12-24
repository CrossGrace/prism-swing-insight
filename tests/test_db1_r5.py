"""R5's morning inputs and the executor's carried shares give the same answer before and after the move to DB1."""
from datetime import datetime, timedelta
import json
import os

import pytest

from mi_service.locate import locate
from tests.test_db1 import OCI, SL, CHART, bar, quiet
from tests.test_swing_live_executor import market  # noqa: F401
from tests.test_swing_live_r5 import ANSWER, r5_market, quotes_until, rows, write_plan  # noqa: F401
from tools import db1, r5_packet, r5_session, swing_health, swing_live_executor as live, swing_live_r5, swing_preflight, watch_inputs
from tools import watch_prices as w
from tools.swing_live_ledger import BUY, SELL

DAYS = ('2026-12-16', '2026-12-17', '2026-12-18')
ENTRY, MONDAY = DAYS[-1], '2026-12-21'
SEEN = '2026-12-19T00:00:00.000000+00:00'
MORNING = datetime.fromisoformat(MONDAY+'T08:20:00+09:00')


def calendar_days(n):
    return [(datetime.fromisoformat(ENTRY)-timedelta(days=n-1-i)).date().isoformat() for i in range(n)]


@pytest.fixture(params=['old places', 'DB1'])
def place(request):
    return request.param


@pytest.fixture
def state(tmp_path, monkeypatch, place):
    """Three complete sessions in the watch store, as collected on Saturday, used on Monday morning."""
    state = tmp_path/'state'
    source = dict(source='KRX.test', coverage={'from': '2026-12-01', 'to': '2027-12-31'},
                  sessions=[dict(date=d, open='09:00', close='15:30') for d in (*DAYS, MONDAY)])
    for name in ('prism-watchlist', 'prism-minute-archive', 'prism-minute-archive-research'):
        (state/name).mkdir(parents=True, mode=0o700)
        w.initialize(state/name/'market', w.calendar(source, [OCI, SL]), 'archive')
    store = w.Store(state/'prism-watchlist/market')
    store.clock = lambda: SEEN
    for i, day in enumerate(DAYS):
        labels = w.labels(store.cal.session(day), SEEN)
        w.append(store, OCI, '1m', [(day, [t, 1000+i, 1010+i, 990+i, 1000+i+n % 5, 10+n]) for n, t in enumerate(labels)], SEEN)
        w.append(store, OCI, '1d', [(day, dict(bar(1000+i), stck_bsop_date=day.replace('-', '')))], SEEN)
    monkeypatch.setattr(watch_inputs, 'now', lambda: '2026-12-20T22:30:00.000000+00:00')     # Monday 07:30
    watch_inputs.keep(store, [(symbol, item, day, str(100+i)) for i, day in enumerate(calendar_days(61)) for symbol, item in (
        ('KOSPI', 'close'), ('KOSDAQ', 'close'), *((OCI, x) for x in (*watch_inputs.HELD, 'foreignPct')))], ENTRY)
    paper = state/'prism-agent-db1/paper'
    (paper/'prices').mkdir(parents=True, mode=0o700)
    (paper/'prices'/(ENTRY+'.json')).write_text(json.dumps([['151900', 1, 1, 1, 176000.0, 1]]))
    fred = state/'prism-display-fred'
    fred.mkdir(mode=0o700)
    end = datetime.fromisoformat(MONDAY)
    series = [dict(date=(end-timedelta(days=n)).date().isoformat(), value=str(n+1)) for n in range(40, 0, -1)]
    (fred/'history.json').write_text(json.dumps(dict(series={'FRED.'+c: dict(rows=series) for c in r5_packet.LAGS})))
    (state/CHART).parent.mkdir(mode=0o700)
    w.initialize(state/CHART, w.calendar(source, [OCI]), 'archive')
    (state/'prism-feed').mkdir(mode=0o700)
    from tools import swing_feed_flow
    swing_feed_flow.Store(state/'prism-feed/flows.sqlite3')
    (state/'prism-watchlist/symbols.json').write_text(json.dumps({OCI: 'OCI홀딩스', SL: '에스엘'}))
    monkeypatch.setattr(w, 'HOME', state/'prism-watchlist')
    monkeypatch.setattr(swing_health.watch, 'HOME', state/'prism-watchlist')
    monkeypatch.setattr(live.pointb_local, 'STATE', paper)
    if place == 'DB1':
        db1.copy(state, state/CHART, True, quiet)
        db1.on(state, state/CHART, True, quiet, versions=list)
        # Only DB1 can answer from here on.
        for old in ('prism-watchlist/market', 'prism-minute-archive/market', CHART, 'prism-feed/flows.sqlite3'):
            (state/old).rename(state/(old.replace('/', '-')+'-put-away'))
    return state


def test_minutes_anchor_calendar_and_us_closes(state, place):
    minutes = r5_packet.recent_minutes(OCI, MORNING, w.HOME/'market')
    assert list(minutes) == list(DAYS) and [len(x) for x in minutes.values()] == [380]*3
    assert minutes[ENTRY][0] == dict(minute=540, open=1002, high=1012, low=992, close=1002, volume=10)
    assert swing_preflight.anchor(ENTRY, MORNING) == 1002+379 % 5
    previous, today, _ = swing_health.calendar_info(MORNING)
    assert (previous, today['date']) == (ENTRY, MONDAY)
    closes = r5_packet.rates(MONDAY, MORNING, state/'prism-display-fred')
    assert closes['SP500'][-1][0] == '2026-12-20' and closes['DGS2'][-1][0] == '2026-12-19'
    # Neither the reference series nor the decision records move.
    assert locate(state/'prism-display-fred') == state/'prism-display-fred'
    assert locate(state/'prism-r5/010060') == state/'prism-r5/010060'
    assert (locate(w.HOME/'market') == w.HOME/'market') is (place == 'old places')


def test_a_later_receipt_is_not_visible_before_its_time(state):
    """A collector that knows only the old path corrects the last minute. The morning keeps what was known then."""
    store = w.Store(w.HOME/'market')
    later = '2026-12-21T01:00:00.000000+00:00'
    store.clock = lambda: later
    w.append(store, OCI, '1m', [(ENTRY, ['151900', 1, 9999, 1, 9999, 1])], later)
    assert swing_preflight.anchor(ENTRY, MORNING) == 1006
    assert swing_preflight.anchor(ENTRY, MORNING+timedelta(hours=3)) == 9999


def test_the_morning_session_writes_the_same_plan(state, monkeypatch, tmp_path):
    monkeypatch.setattr(swing_live_r5, 'HOME', state/'prism-r5')
    monkeypatch.setattr(r5_session, 'stamp', lambda: MONDAY+'T08:22:00+09:00')
    monkeypatch.setattr(swing_live_r5, 'RECIPE', 'm/1/1/own/1/c3/six/own')
    daily = [[day, *x[1:]] for day, x in zip(calendar_days(300), rows())]
    monkeypatch.setattr(r5_packet, 'daily', lambda *a: daily)
    us = r5_packet.rates(MONDAY, MORNING, state/'prism-display-fred')
    monkeypatch.setattr(r5_packet, 'rates', lambda *a: us)

    def asking(folder, evidence, model, effort):
        folder.mkdir(parents=True)
        result = dict(answer=ANSWER, invalid=None)
        (folder/'answer.json').write_text(json.dumps(result))
        return result
    assert r5_session.run(OCI, lambda: MORNING, asking=asking) == 0
    root = state/'prism-r5'/OCI/MONDAY
    packet, plan = (json.loads((root/name).read_text()) for name in ('packet.json', 'plan.json'))
    assert plan['priorClose'] == 1006 and plan['status'] == 'ALLOW'
    # The minute part is computed from the store and does not fall back to a missing block.
    data, missing = r5_packet.load(OCI, MONDAY, ENTRY, MORNING, w.HOME/'market')
    assert missing == [] and 'MISSING' not in packet.values()
    assert data['kospi'][-1] == [ENTRY, 160.0] and data['flow'][ENTRY]['foreignPct'] == 160
    assert packet == json.loads(json.dumps(r5_packet.build(data)))
    assert not (state/'prism-agent-db1/prism-r5').exists()


def carried(r5_market, state):  # noqa: F811
    """Buy on Friday, keep the shares, and return the executor of Monday morning before its first tick."""
    r5_market.calendar = swing_health.calendar_info
    r5_market.now = datetime.fromisoformat(ENTRY+'T09:00:00+09:00')
    r5_market.quote()
    write_plan(day=ENTRY)
    ex = r5_market.start()
    ex.tick()
    r5_market.tick(ex, 177000)
    quotes_until(r5_market, ex, 930, 177000)
    assert ex.s.ended and ex.s.qty
    r5_market.now = datetime.fromisoformat(MONDAY+'T09:00:00+09:00')
    r5_market.prior = 176000
    r5_market.quote(176000)
    write_plan(day=MONDAY, prior=176000)
    return r5_market.start()


@pytest.fixture
def stored_close(monkeypatch):
    return live.pointb_local.prices      # taken before r5_market replaces it


def test_carried_shares_start_from_the_stored_close(stored_close, r5_market, state, monkeypatch):  # noqa: F811
    monkeypatch.setattr(live.pointb_local, 'prices', stored_close)
    ex = carried(r5_market, state)
    ex.tick()
    assert ex.s.session['priorClose'] == 176000 and ex.s.qty
    assert ex.s.open(BUY)       # The plan's price equals the stored close, so the plan is traded.
    r5_market.tick(ex, 184000)
    assert [o.reason for o in ex.s.open(SELL)] == ['TARGET']


@pytest.mark.parametrize('place', ['DB1'], indirect=True)
@pytest.mark.parametrize('text', ['{', '[]', '{"version":1,"stores":[]}'])
def test_a_broken_setting_does_not_stop_the_exits_of_a_started_session(stored_close, r5_market, state, monkeypatch, text):  # noqa: F811
    monkeypatch.setattr(live.pointb_local, 'prices', stored_close)
    ex = carried(r5_market, state)
    ex.tick()
    (state/db1.SWITCH).write_text(text)
    r5_market.tick(ex, 184000)
    assert [o.reason for o in ex.s.open(SELL)] == ['TARGET']
    # Starting a session needs the trading calendar and refuses to guess where it is, like an unreadable store.
    with pytest.raises(ValueError):
        r5_market.start()


def test_real_home_was_not_used(state):
    assert not str(w.HOME).startswith(os.path.expanduser('~/.local'))
