"""What the owner hears and what is kept when several stocks trade real money. Made-up folders, no channel, no broker.

With OCI alone every text and key stays as it was. The expected texts for OCI were taken from the version before.
"""
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest

from mi_service.store import encode
from tests.test_swing_live_many import PRIOR, below, two, world  # noqa: F401
from tests.test_swing_live_r5 import write_plan
from tools import (selected_paper, swing_alert as alert, swing_daily, swing_events, swing_feed_state as feed_state,
                   swing_live_executor as live, swing_live_kis as kis, swing_live_many as many, swing_live_r5,
                   swing_live_symbols as symbols, swing_paper_diff, swing_preflight, swing_session as jobs, watch_prices)
from tools.status_mcp.monitor import BLOCKS
from tools.swing_live_ledger import Ledger, control
from tools.swing_live_policy import engine

OCI, SL, SAM = '010060', '005850', '005930'
DAY = '2027-01-05'
SESSION = dict(date=DAY, open='09:00', continuousEnd='15:20', close='15:30')
NO_PRICE = '실시간 시세를 받지 못하고 있습니다. '


def at(clock, day=DAY):
    return datetime.fromisoformat(f'{day}T{clock}+09:00')


@pytest.fixture
def desk(tmp_path, monkeypatch):
    """Folders with a status for each stock, and what the phone got."""
    box = SimpleNamespace(root=tmp_path/'prism-live-oci', sent=[], ok=True)
    for name, value in (('HOME', tmp_path/'alerts'), ('LIVE', box.root), ('FEED', tmp_path/'feed.json'), ('channel', lambda: None),
                        ('health', lambda _: {}), ('tested', lambda *_: True)):
        monkeypatch.setattr(alert, name, value)
    monkeypatch.setattr(alert.ops_alert, 'send_ops_alert_sync', lambda text: box.sent.append(text) or box.ok)
    monkeypatch.setattr(alert.h, 'calendar_info', lambda now: (
        '2027-01-04', dict(SESSION, date=now.date().isoformat()) if now.weekday() < 5 else None, None))
    monkeypatch.setattr(selected_paper, 'HOME', tmp_path/'paper')

    def folder(ticker):
        return symbols.config(ticker, box.root).root

    def join(*tickers, given=DAY+'T07:00:00+09:00'):
        for ticker in tickers:
            live.save(folder(ticker)/'standing-r5.json', dict(at=given))

    def status(ticker, now, **more):
        live.save(folder(ticker)/now.date().isoformat()/'status.json', dict(dict(
            date=now.date().isoformat(), ticker=ticker, mode='LIVE', at=now.isoformat(), halt=None, limits=dict(hit=None), position=None,
            openOrders=[], capitalCap=1, lastReconcile=dict(ok=True, problems=[])), **more))

    def feed(now, connected=True, gaps=(), **rows):
        good = dict(price=100, receivedAt=now.isoformat(), tradeAt=now.isoformat(), bookAt=now.isoformat())
        rows = {OCI: good, SL: good, SAM: good, **{dict(oci=OCI, sl=SL)[k]: v and {**good, **v} for k, v in rows.items()}}
        alert.save(alert.FEED, dict(connected=connected, at=now.isoformat(), session=SESSION, gaps=list(gaps),
                                    symbols={k: v for k, v in rows.items() if v is not None}))

    def look(now, **faults):
        """One round of the monitor. Returns the texts of this round."""
        before = len(box.sent)
        alert.update({**alert.faults(now), **faults}, now)
        return box.sent[before:]

    def hold(ticker, qty=5, day='2027-01-04'):
        """Shares in the real ledger of this stock."""
        (folder(ticker)/day).mkdir(parents=True, exist_ok=True)
        Ledger(folder(ticker)/day, 'LIVE/r5', lambda: at('15:30:00', day)).log(
            'session', date=day, policy='r5', cash=0, realized=0, **engine('costs'),
            position=dict(qty=qty, avg=100, stage=1, sold=0, lastLimit=1, entry=day))
    box.folder, box.join, box.status, box.feed, box.look, box.hold = folder, join, status, feed, look, hold
    return box


def fine(box, now, *tickers):
    for ticker in tickers or (OCI, SL):
        box.status(ticker, now)
        live.save(box.folder(ticker)/DAY/'preflight.json', dict(date=DAY, decision='NO_GO', checks=[dict(id='alert', ok=False, reason='x')]))
    box.feed(now)


def body(text):
    return text.split('\n', 1)[1]


# Faults

def test_oci_alone_keeps_its_texts(desk):
    now = at('10:00:00')
    fine(desk, now, OCI)
    desk.status(OCI, now, mode='HALTED', halt=dict(reason='x'))
    desk.feed(now, connected=False)
    alert.save(desk.root/DAY/'daily.json', dict(date=DAY, state='REVIEW', paperDiff=dict(attention=True, summary='차이')))
    assert alert.stocks(now) == [None]
    assert alert.faults(now) == {
        'live.halt': '실전 실행기가 정지했습니다. 대시보드에서 사유를 확인하십시오.',
        'live.feed': 'OCI 실시간 시세가 끊겼습니다. 시세가 돌아올 때까지 자동 매수와 매도를 하지 못합니다.',
        'preflight': '[장전 판정] 실행 금지. 다음 항목을 확인하십시오.\n알림 시험',
        'daily.review': '[확인] OCI 마감 보고에 확인할 항목이 있습니다. 잔고와 주문 기록을 확인하십시오.\n[확인] OCI 모의와 실제가 다릅니다. 차이.'}
    desk.look(now)
    assert set(alert.load()) == {'active', 'deliveries', 'criticalFailures'}
    # An approval that the owner has taken back does not make a second stock.
    desk.join(SL)
    live.save(desk.folder(SL)/'revoked.json', dict(at=DAY+'T08:00:00+09:00', reason='REVOKED'))
    assert alert.stocks(now) == [None]


def test_a_halt_names_its_stock_and_recovers_alone(desk):
    now = at('10:00:00')
    desk.join(SL)
    fine(desk, now)
    first, = desk.look(now)
    assert body(first).splitlines() == ['[OCI홀딩스] [장전 판정] 실행 금지. 다음 항목을 확인하십시오.', '알림 시험',
                                        '[에스엘] [장전 판정] 실행 금지. 다음 항목을 확인하십시오.', '알림 시험']
    halted = dict(mode='HALTED', halt=dict(reason='x'))
    desk.status(SL, now, **halted)
    text, = desk.look(now)
    assert body(text) == '[장애] [에스엘] 실전 실행기가 정지했습니다. 대시보드에서 사유를 확인하십시오.'
    assert alert.load()['deliveries'][-1]['kind'] == 'critical' and 'live.halt@005850' in alert.load()['active']
    desk.status(OCI, now, **halted)
    text, = desk.look(now)
    assert body(text) == '[장애] [OCI홀딩스] 실전 실행기가 정지했습니다. 대시보드에서 사유를 확인하십시오.'
    desk.status(SL, now)
    text, = desk.look(now)
    assert body(text) == '[복구] 해결됨: [에스엘] 실전 실행기가 정지했습니다. 대시보드에서 사유를 확인하십시오.'
    assert 'live.halt' in alert.load()['active'] and not desk.look(now)


@pytest.mark.parametrize('damage', ['broken', 'folder', 'closed'])
def test_a_damaged_folder_of_one_stock_does_not_hide_the_other(desk, damage):
    now = at('10:00:00')
    desk.join(SL)
    fine(desk, now)
    desk.status(OCI, now, limits=dict(hit='TOTAL'))
    desk.status(SL, now, mode='HALTED', halt=dict(reason='x'))
    desk.look(now)
    folder = desk.folder(SL)
    if damage == 'broken':
        (folder/DAY/'status.json').write_text('{')
    elif damage == 'folder':
        (folder/DAY).rename(folder/'away')
        (folder/DAY).write_text('')
    else:
        (folder/DAY).chmod(0)
    desk.status(OCI, now, limits=dict(hit='TOTAL'), mode='HALTED', halt=dict(reason='x'))
    try:
        text = '\n'.join(desk.look(now))
    finally:
        (folder/DAY).chmod(0o700)
    assert '[장애] [에스엘] 실행기 상태를 읽지 못했습니다.' in text and '[장애] [OCI홀딩스] 실전 실행기가 정지했습니다.' in text
    assert '[복구]' not in text         # nobody can see that the halt of the second stock is over
    if damage == 'broken':
        desk.status(OCI, now)           # but that of the first is
        text, = desk.look(now)
        assert sorted(body(text).splitlines()) == ['[복구] 해결됨: [OCI홀딩스] 실전 실행기가 손실 한도에 걸렸습니다.',
                                                   '[복구] 해결됨: [OCI홀딩스] 실전 실행기가 정지했습니다. 대시보드에서 사유를 확인하십시오.']


@pytest.mark.parametrize('ticker', [OCI, SL])
def test_an_executor_that_cannot_start_solves_nothing(desk, ticker):
    """Its record then holds nothing it has measured, so what was wrong before may still be."""
    now, name = at('10:00:00'), {OCI: 'OCI홀딩스', SL: '에스엘'}[ticker]
    desk.join(SL)
    fine(desk, now)
    wrong = dict(mode='HALTED', halt=dict(reason='x'), lastReconcile=dict(ok=False, problems=['x']), limits=dict(hit='TOTAL'))
    desk.status(ticker, now, **wrong)
    told = '\n'.join(desk.look(now))
    assert '정지했습니다' in told and '손실 한도에 걸렸습니다' in told and f'[장애] [{name}]' in told
    before = {k for k in alert.load()['active'] if k.startswith('live.')}
    desk.status(ticker, now, failing=True)
    text, = desk.look(now)
    assert body(text).startswith(f'[장애] [{name}] 실전 실행기가 오류로 시작하지 못해 자동 매도가 돌고 있지 않습니다.') and '[복구]' not in text
    assert before < set(alert.load()['active']) and not desk.look(now)
    desk.status(ticker, now)
    text = '\n'.join(desk.look(now))       # now it has looked again
    assert text.count('[복구] 해결됨: ') == len(before)+1 and '[장애]' not in text
    assert not [k for k in alert.load()['active'] if k.startswith('live.')]


def test_an_unexpected_error_about_one_stock_is_told_as_unreadable(desk, monkeypatch):
    now, real = at('10:00:00'), alert.executor
    desk.join(SL)
    fine(desk, now)
    monkeypatch.setattr(alert, 'executor', lambda at, trading, cfg=None: real(at, trading, cfg) if cfg.ticker == OCI else {}['x'])
    assert alert.faults(now)['live@005850'] == '[에스엘] 실행기 상태를 읽지 못했습니다.' and 'preflight' in alert.faults(now)


def test_if_the_list_of_stocks_fails_oci_goes_on_alone(desk, monkeypatch):
    now = at('10:00:00')
    desk.join(SL)
    fine(desk, now)
    desk.status(SL, now, mode='HALTED', halt=dict(reason='x'))
    desk.look(now)
    monkeypatch.setattr(symbols, 'taking_part', lambda *_, **__: 1/0)
    text = '\n'.join(desk.look(now))
    assert '복구' not in text and 'live.halt@005850' in alert.load()['active']       # nobody looked at it


@pytest.mark.parametrize('shares', [False, True])
def test_a_price_fault_of_a_stock_nobody_can_look_at_does_not_stop_the_alerts_of_oci(desk, monkeypatch, shares):
    now = at('10:01:00')
    desk.join(SL)
    if shares:
        desk.hold(OCI)
    fine(desk, now)
    desk.feed(now, sl=dict(receivedAt=None, tradeAt=None, bookAt=None, price=None), gaps=[dict(to=at('09:58:00').isoformat())])
    desk.look(now)
    assert 'live.feed@005850' in alert.load()['active']
    monkeypatch.setattr(symbols, 'taking_part', lambda *_, **__: 1/0)
    desk.feed(now, connected=False)
    text = '\n'.join(desk.look(now))
    assert '[장애] OCI 실시간 시세가 끊겼습니다.' in text and '복구' not in text
    assert [d['kind'] for d in alert.load()['deliveries'] if 'live.feed' in d['keys']] == ['critical' if shares else 'fault']
    assert 'live.feed@005850' in alert.load()['active']


# Prices

def test_one_lost_connection_is_one_message_without_a_name(desk):
    now = at('10:00:00')
    desk.join(SL, SAM)
    fine(desk, now, OCI, SL, SAM)
    desk.look(now)
    desk.feed(now, connected=False)
    text, = desk.look(now)
    assert body(text) == '[장애] 실시간 시세가 끊겼습니다. 시세가 돌아올 때까지 자동 매수와 매도를 하지 못합니다.'
    assert [k for k in alert.load()['active'] if 'feed' in k] == ['live.feed']
    assert alert.load()['deliveries'][-1]['kind'] == 'fault'
    now += timedelta(minutes=5)
    for ticker in (OCI, SL, SAM):
        desk.status(ticker, now)
    desk.feed(now, gaps=[dict(to=now.isoformat())])
    (desk.root/DAY/'status.json').write_text('{')       # the damage of one stock does not hold the good news back
    text = '\n'.join(desk.look(now))
    assert '[복구] 해결됨: 실시간 시세가 끊겼습니다.' in text


UNSURE = '거래 정지·변동성완화장치 상태를 확인하지 못해 새 주문과 손절이 멈춰 있습니다. 증권사 앱에서 직접 확인하십시오.'
LONG = '거래 정지나 변동성완화장치가 길어져 새 주문과 손절이 멈춰 있습니다. 증권사 앱에서 직접 확인하십시오.'


def state(desk, now, ticker=SL, connected=True, vi=None, halted=None, mode='LIVE', **since):
    """One round with a stock that is not clear since the given times."""
    fine(desk, now)
    desk.status(ticker, now, mode=mode)
    row = {'oci' if ticker == OCI else 'sl': dict(vi=vi, halted=halted)}
    desk.feed(now, connected=connected, **row)
    data = alert.read(alert.FEED)
    alert.save(alert.FEED, dict(data, unclear={ticker: {k: at(v).isoformat() for k, v in since.items()}}) if since else data)
    return [body(text) for text in desk.look(now) if '장전' not in text]


@pytest.mark.parametrize('held', [False, True])
def test_a_state_nobody_knows_is_told_once_after_three_minutes_and_once_when_it_is_over(desk, held):
    desk.join(SL)
    if held:
        desk.hold(SL)
    since = dict(unknown='11:54:17', blocked='11:54:17')
    assert state(desk, at('11:57:16'), **since) == []
    assert state(desk, at('11:57:17'), **since) == ['[장애] [에스엘] '+UNSURE]
    assert alert.load()['deliveries'][-1]['kind'] == ('critical' if held else 'fault')
    assert state(desk, at('12:30:00'), **since) == []
    # A new connection starts the clock again. That is no recovery.
    assert state(desk, at('12:31:00'), unknown='12:30:50', blocked='12:30:50') == []
    assert state(desk, at('12:32:00'), vi=True, halted=False, blocked='12:30:50') == []
    assert state(desk, at('12:33:00'), vi=False, halted=False) == ['[복구] 해결됨: [에스엘] '+UNSURE]
    assert state(desk, at('12:34:00'), vi=False, halted=False) == []


def test_a_lost_connection_does_not_end_the_unknown_state(desk):
    desk.join(SL)
    since = dict(unknown='11:54:17', blocked='11:54:17')
    state(desk, at('11:58:00'), **since)
    text, = state(desk, at('11:59:00'), connected=False, vi=False, halted=False)
    assert text.startswith('[장애] 실시간 시세가 끊겼습니다.') and '복구' not in text
    assert 'live.status@005850' in alert.load()['active']


def test_an_interruption_that_was_read_well_is_no_fault_for_its_few_minutes(desk):
    desk.join(SL)
    # The book alternates between C and B, so a single look can see either.
    assert state(desk, at('10:04:00'), vi=True, halted=False, blocked='10:00:00') == []
    assert state(desk, at('10:05:00'), vi=None, halted=False, blocked='10:00:00', unknown='10:04:59') == []
    assert state(desk, at('10:10:00'), vi=True, halted=False, blocked='10:00:00') == ['[장애] [에스엘] '+LONG]
    assert state(desk, at('10:11:00'), vi=False, halted=False) == ['[복구] 해결됨: [에스엘] '+LONG]
    assert state(desk, at('10:23:00'), vi=False, halted=True, blocked='10:20:00') == ['[장애] [에스엘] '+LONG]


def test_the_unknown_state_counts_from_the_open_and_until_the_closing_auction(desk):
    assert symbols.taking_part(desk.root, lambda: at('09:00:00')) is not None
    early = dict(ticker=OCI, unknown='08:45:00', blocked='08:45:00')
    assert state(desk, at('08:59:00'), **early) == state(desk, at('09:02:59'), **early) == []
    assert state(desk, at('09:03:00'), **early) == ['[장애] '+UNSURE]        # OCI alone has no name
    assert not any(UNSURE in text for clock in ('15:20:00', '15:29:00') for text in state(desk, at(clock), **early))
    text, = state(desk, at('15:31:00'), **early)
    assert '[종료] 장이 끝나 더 확인하지 않습니다: '+UNSURE in text


def test_an_executor_that_does_not_trade_real_money_has_no_blocked_orders(desk):
    since = dict(unknown='11:54:17', blocked='11:54:17')
    assert UNSURE not in str(state(desk, at('12:00:00'), ticker=OCI, mode='DRY_RUN', **since))


def test_a_lost_connection_is_urgent_when_any_stock_holds_shares(desk):
    now = at('10:00:00')
    desk.join(SL)
    fine(desk, now)
    desk.hold(SL)
    desk.look(now)
    desk.feed(now, connected=False)
    desk.look(now)
    assert alert.load()['deliveries'][-1]['kind'] == 'critical'


@pytest.mark.parametrize('held', [False, True])
def test_a_refused_subscription_names_the_stock_after_two_minutes(desk, held):
    """The feed goes on without one stock: the row has no trade and no quote."""
    gone = dict(receivedAt=None, tradeAt=None, bookAt=None, price=None)
    desk.join(SL)
    if held:
        desk.hold(SL)

    def round_(clock, row, back='09:59:00'):
        fine(desk, at(clock))
        desk.status(SL, at(clock), position=dict(qty=5) if held else None)
        desk.feed(at(clock), sl=row, gaps=[dict(to=at(back).isoformat())])
        return [body(text) for text in desk.look(at(clock)) if '장전' not in text]
    assert round_('10:00:00', gone) == round_('10:00:59', gone) == []
    text, = round_('10:01:00', gone)
    assert text == '[장애] [에스엘] '+NO_PRICE+('새로 사지 않으며 보유한 주식의 자동 매도도 하지 못합니다. 증권사 앱에서 직접 확인하십시오.'
                                            if held else '새로 사지 않습니다.')
    assert alert.load()['deliveries'][-1]['kind'] == ('critical' if held else 'fault')
    assert round_('10:05:00', gone) == []
    text, = round_('10:06:00', dict(price=100))
    assert text.startswith('[복구] 해결됨: [에스엘] '+NO_PRICE)
    # From the open on, also when the feed does not know the stock at all.
    desk.feed(at('09:01:59'), sl=None, gaps=[])
    desk.status(SL, at('09:01:59'))
    assert not any('feed' in key for key in alert.about(at('09:01:59'), SESSION, symbols.config(SL, desk.root)))
    desk.feed(at('09:02:00'), sl=None, gaps=[])
    desk.status(SL, at('09:02:00'))
    assert list(alert.executor(at('09:02:00'), True, symbols.config(SL, desk.root))) == ['live.feed']


def test_a_quiet_stock_is_no_fault_of_the_feed(desk):
    now = at('10:00:00')
    desk.join(SL)
    fine(desk, now)
    old = (now-timedelta(seconds=90)).isoformat()
    desk.feed(now, sl=dict(receivedAt=old, tradeAt=old))
    assert alert.faults(now)['live.trades@005850'] == '[에스엘] 1분 넘게 에스엘 체결이 없습니다. 호가는 들어오고 있습니다.'
    # Neither a trade nor a quote for 90 seconds is not told yet, after two minutes it is.
    desk.feed(now, sl=dict(receivedAt=old, tradeAt=old, bookAt=old))
    assert not any('005850' in k and k.startswith('live') for k in alert.faults(now))
    # A quote counts as well as a trade.
    desk.feed(now, sl=dict(receivedAt=DAY+'T09:50:00+09:00', tradeAt=DAY+'T09:50:00+09:00', bookAt=old))
    assert 'live.feed@005850' not in alert.faults(now)
    late = now+timedelta(seconds=30)
    fine(desk, late)
    desk.feed(late, sl=dict(receivedAt=old, tradeAt=old, bookAt=old))
    assert 'live.feed@005850' in alert.faults(late)


@pytest.mark.parametrize('refused', [False, True])
def test_the_executor_sells_nothing_without_prices_of_its_stock(world, refused):  # noqa: F811
    """What the text above says. The broker is not asked for a price before a sale."""
    two(world)
    world.at('09:01:00', world.move, SL, below(SL, 7))      # all six buys

    def fall():
        if refused:
            world.silent.add(SL)
            world.rows[SL] = feed_state.Feed([SL], world.now).snapshot(world.now)['symbols'][SL]
        world.move(SL, below(SL, 25))       # under the stop
    world.at('09:03:00', fall)
    world.at('09:06:00')
    world.run()
    sold = [o for o in world.orders if o['ticker'] == SL and o['side'] == '01']
    assert world.book(SL).state.qty == world.held[SL]
    assert (not sold and world.held[SL] > 0) if refused else (sold and not world.held[SL])


# Fills

BUY = [dict(type='session', date=DAY, priorClose=100), dict(type='plan', signal=1, anchor=120, buys=[]),
       dict(type='intent', id='b', side='buy', stage=1, limit=90, qty=3, reason=None)]


def ledger(folder, *events, day=DAY):
    rows = [dict(dict(seq=i+1, at=day+'T10:00:40+09:00', book='LIVE/r5'), **e) for i, e in enumerate(events)]
    (folder/day).mkdir(parents=True, exist_ok=True)
    (folder/day/'events.jsonl').write_bytes(b''.join(encode(row).encode()+b'\n' for row in rows))
    (folder/day/'events.jsonl').chmod(0o600)


def test_fills_of_two_stocks_are_two_messages_each_once(desk):
    now, cfgs = at('10:01:00'), [symbols.config(t, desk.root) for t in (OCI, SL)]
    for cfg in cfgs:
        ledger(cfg.root, *BUY, dict(type='fill', id='b', filled=3, amount=1))
    for cfg in [*cfgs, *cfgs]:
        assert alert.fills(now, cfg=cfg)
    line = '[체결] 10:00 1차 매수가 모두 체결됐습니다. (전 거래일 종가 대비 -10.0%)'
    assert desk.sent == [f'[PRISM 스윙] 01/05 10:01 {name}\n{line}' for name in ('OCI홀딩스', '에스엘')]
    state = alert.load()
    assert state['fills'] == state['fills@005850'] == dict(day=DAY, seq=4)
    assert [d['keys'] for d in state['deliveries']] == [[], ['fills@005850']]


def test_failed_messages_of_one_stock_do_not_use_the_attempts_of_the_other(desk):
    a, b = (symbols.config(t, desk.root) for t in (OCI, SL))
    ledger(b.root, *BUY, dict(type='fill', id='b', filled=3, amount=1))
    desk.ok = False
    for i in range(alert.HOURLY_LIMIT):
        assert not alert.fills(at('10:01:00')+timedelta(minutes=i), cfg=b)
    assert alert.fills(at('10:10:00'), cfg=b)       # rests
    desk.ok = True
    ledger(a.root, *BUY, dict(type='fill', id='b', filled=3, amount=1))
    before = len(desk.sent)
    assert alert.fills(at('10:10:00'), cfg=a) and len(desk.sent) == before+1


# The hourly limit

@pytest.mark.parametrize('others,limit', [((), 6), ((SL,), 9), ((SL, SAM), 12)])
def test_every_other_stock_adds_three_messages_an_hour(desk, others, limit):
    desk.join(*others)
    for i in range(20):
        alert.update({'health': str(i)}, at('10:00:00')+timedelta(minutes=i))
    faults = [d for d in alert.load()['deliveries'] if d['kind'] == 'fault']
    assert len(faults) == limit == alert.HOURLY_LIMIT+alert.HOURLY_MORE*len(others)


# The decision before the open and the evening

@pytest.mark.parametrize('name', ['noBuyDates', 'laterNoBuyDates'])
def test_the_decision_of_each_stock(desk, monkeypatch, name):
    desk.join(SL)
    early = at('08:47:00')
    for ticker, checks in ((OCI, [dict(id='events', ok=False)]), (SL, [dict(id='events', ok=None)])):
        live.save(desk.folder(ticker)/DAY/'preflight.json', dict(date=DAY, decision='NO_GO', checks=checks))
    assert list(alert.faults(early)) == ['preflight']       # the other check is not finished
    assert alert.faults(at('09:00:00'))['preflight@005850'].startswith('[에스엘] [장전 판정] 실행 금지.')
    # A no-buy day of one stock is a planned day for this stock only.
    monkeypatch.setitem(swing_events.CALENDAR, 'stocks', {SL: {
        'from': '2026-12-22', 'through': '2027-02-04', 'noBuyDates': {}, name: {DAY: '배당락일입니다. 더 긴 설명.'}}})
    live.save(desk.folder(SL)/DAY/'preflight.json', dict(date=DAY, decision='NO_GO', checks=[dict(id='events', ok=False)]))
    found = alert.faults(early)
    assert found['preflight@005850'] == '[에스엘] [장전 판정] 오늘은 새로 사지 않는 날입니다. 따로 하실 일은 없습니다.\n배당락일입니다.'
    assert '배당락일입니다' not in found['preflight']
    # The complete check is that of its own folder.
    live.save(desk.folder(SL)/DAY/'preflight.json', dict(date=DAY, decision='GO', checks=[]))
    monkeypatch.setattr(swing_preflight, 'decision', lambda at, root: 'GO' if root == desk.folder(SL) else 'NO_GO')
    assert alert.faults(early)['preflight@005850'] == ('[에스엘] [장전 판정] 모든 점검을 통과했습니다. '
                                                      '오늘은 새로 사지 않고 가진 주식만 관리합니다.\n배당락일입니다.')
    # A common day is one of both.
    monkeypatch.setitem(swing_events.CALENDAR, name, {DAY: '연말입니다. 더 긴 설명.'})
    found = alert.faults(early)
    assert found['preflight'].endswith('새로 사지 않는 날입니다. 따로 하실 일은 없습니다.\n연말입니다.')
    assert found['preflight@005850'].endswith('\n연말입니다.')


def test_the_morning_message_of_r6_says_that_it_does_not_buy_below_the_average(desk, monkeypatch):
    desk.join(SL)
    monkeypatch.setattr(swing_preflight, 'decision', lambda at, root: 'GO')
    monkeypatch.setattr(alert, 'executor', lambda *_: {})
    monkeypatch.setattr(alert, 'declined', lambda *_: False)
    go, low = '[장전 판정] 실행 가능. 모든 점검을 통과했습니다.', ('[장전 판정] 모든 점검을 통과했습니다. 전 거래일 종가가 200일 평균보다 높지 않아 '
                                                 '오늘은 새로 사지 않고 가진 주식만 관리합니다.')
    for ticker, policy in ((OCI, 'r6'), (SL, 'r5')):
        live.save(desk.folder(ticker)/DAY/'preflight.json', dict(date=DAY, at=DAY+'T08:46:05+09:00', decision='GO', checks=[]))
        live.save(desk.folder(ticker)/DAY/'arm.json', dict(policy=policy))

    def told(clock):
        return [line for text in desk.look(at(clock)) for line in text.split('\n')[1:]]
    # The executor of R6 knows it at 08:51. The other stock does not wait for that.
    assert told('08:47:00') == ['[에스엘] '+go] and told('08:51:00') == []
    desk.status(OCI, at('08:51:01'), buyBlocks=['MA200'], capitalCap=None)      # its day has not begun
    assert told('08:51:10') == []
    desk.status(OCI, at('08:52:00'), buyBlocks=['MA200', 'HOURS'])
    assert told('08:52:00') == ['[OCI홀딩스] '+low]
    assert told('09:00:00') == [] and told('15:00:00') == []
    # A damaged state after the open does not bring back the other sentence.
    for state in (dict(buyBlocks=['EXECUTOR_ERROR'], capitalCap=None), dict(buyBlocks=['MA200'])):
        desk.status(OCI, at('10:00:00'), **state)
        assert told('10:00:00') == []


@pytest.mark.parametrize('blocks,clock,expected', [
    (['HOURS'], '08:52:00', '실행 가능'), (['MA200_UNKNOWN', 'HOURS'], '08:52:00', '실행 가능'), (None, '08:53:00', None),
    (None, '08:54:05', '실행 가능'), (['MA200'], '08:54:05', '높지 않아')])
def test_the_morning_message_of_r6_waits_only_a_few_minutes(desk, monkeypatch, blocks, clock, expected):
    monkeypatch.setattr(swing_preflight, 'decision', lambda at, root: 'GO')
    monkeypatch.setattr(alert, 'declined', lambda *_: False)
    live.save(desk.root/DAY/'preflight.json', dict(date=DAY, at=DAY+'T08:46:05+09:00', decision='GO', checks=[]))
    live.save(desk.root/DAY/'arm.json', dict(policy='r6'))
    if blocks:
        desk.status(OCI, at(clock), buyBlocks=blocks)
    found = alert.decision(at(clock), False)
    assert expected in found['preflight'] if expected else found == {}


@pytest.mark.parametrize('policy', ['r5', 'r6', 'r7'])
def test_the_morning_message_says_that_the_ai_holds_back_the_buys(desk, monkeypatch, tmp_path, policy):
    """The plan itself or the later warning of the other session. The other stock keeps its own answers."""
    desk.join(SL)
    monkeypatch.setattr(swing_live_r5, 'HOME', tmp_path/'r5')
    monkeypatch.setattr(swing_preflight, 'decision', lambda at, root: 'GO')
    monkeypatch.setattr(alert, 'executor', lambda *_: {})
    monkeypatch.setattr(alert, 'below_average', lambda *_: False)
    said, asked = {}, []

    def opinion(home, ticker, day, now):
        asked.append((home, ticker, day))
        return said.get(ticker) and dict(answer=said[ticker])
    monkeypatch.setattr(selected_paper, 'opinion', opinion)
    for ticker in (OCI, SL):
        live.save(desk.folder(ticker)/DAY/'preflight.json', dict(date=DAY, at=DAY+'T08:46:05+09:00', decision='GO', checks=[]))
        live.save(desk.folder(ticker)/DAY/'arm.json', dict(policy=policy))
    live.save(swing_live_r5.path(SL, DAY), write_plan(DAY, ticker=SL, veto=True))
    write_plan(DAY, status='WAIT')
    go = '[장전 판정] 실행 가능. 모든 점검을 통과했습니다.'
    no = '[장전 판정] 모든 점검을 통과했습니다. AI가 오늘은 사지 말라고 답해 새로 사지 않고 가진 주식만 관리합니다.'
    lost = '[장전 판정] 모든 점검을 통과했습니다. 아침에 받은 AI의 답을 읽지 못해 새로 사지 않고 가진 주식만 관리합니다.'

    def told(clock):
        return [line for text in desk.look(at(clock)) for line in text.split('\n')[1:]]
    assert told('08:47:00') == ['[OCI홀딩스] '+no, '[에스엘] '+go] and asked == [(selected_paper.HOME, SL, DAY)]
    for answer in (dict(action='ALLOW', risk='MEDIUM'), dict(action='WAIT', risk='MEDIUM')):
        said[SL] = answer
        assert told('08:48:00') == []           # only a warning holds the buys back
    said[SL] = dict(action='ALLOW', risk='HIGH')        # came after the first message
    assert told('08:49:00') == ['[에스엘] '+no]
    said[SL] = dict(action='AVOID', risk='LOW')
    assert told('08:50:00') == told('09:00:00') == told('15:00:00') == []
    swing_live_r5.path(OCI, DAY).write_text('{')
    assert told('15:01:00') == ['[OCI홀딩스] '+lost]


def test_an_answer_that_no_rule_asks_for_is_not_read(desk, monkeypatch):
    """R4 has a decision of its own, and a day without the approval of the day has no rule at all."""
    monkeypatch.setattr(swing_live_r5, 'decision', lambda *_: pytest.fail('asked'))
    assert alert.declined(at('08:47:00')) is False
    live.save(desk.root/DAY/'arm.json', dict(policy='r4'))
    assert alert.declined(at('08:47:00')) is False


def test_a_new_or_ended_approval_is_no_failed_check_of_its_stock(desk, monkeypatch):
    """The user hears of the own command at once. What a limit ended is told for each stock, because each needs a new approval."""
    desk.join(SL)
    valid = {desk.folder(OCI), desk.folder(SL)}
    monkeypatch.setattr(swing_preflight, 'decision', lambda at, root: 'GO' if root in valid else 'NO_GO')
    monkeypatch.setattr(alert, 'executor', lambda *_: {})
    for ticker in (OCI, SL):
        live.save(desk.folder(ticker)/DAY/'preflight.json', dict(date=DAY, at=DAY+'T08:46:05+09:00', decision='GO', checks=[]))
    assert '실행 가능' in desk.look(at('08:52:00'))[0]

    def change(ticker, clock, event, **more):
        valid.discard(desk.folder(ticker))
        live.save(desk.folder(ticker)/'approval-status.json', dict(event=event, at=f'{DAY}T{clock}+09:00', **more))
        return desk.look(at(clock)+timedelta(minutes=1))
    assert change(SL, '15:50:00', 'STANDING') == change(SL, '18:00:00', 'INVALIDATED', reason='REVOKED') == []
    first, second = change(OCI, '10:00:00', 'INVALIDATED', reason='TOTAL_LOSS'), change(SL, '10:00:00', 'INVALIDATED', reason='TOTAL_LOSS')
    assert '[OCI홀딩스] [승인] ' in first[0] and '[에스엘] [승인] ' in second[0] and '실행 금지' not in first[0]+second[0]


CHANGED = ('[장전 판정] 승인이 지금 프로그램과 맞지 않아 새로 사지 않습니다. 가진 주식은 계속 관리합니다. '
           '다시 승인하시려면 PC에서 prism-swing live approve 를 입력해 주십시오.')
WHY = dict(REVOKED='[장전 판정] 승인을 해제하신 상태라 새로 사지 않습니다. 가진 주식은 계속 관리합니다.', CONFIG=CHANGED,
           CONFIG_OR_REVOKED=CHANGED, TOTAL_LOSS='[장전 판정] 누적 손실 한도에 닿아 승인이 끝난 상태입니다. 새로 사지 않습니다.')
GENERAL = '[장전 판정] 실행 금지. 다음 항목을 확인하십시오.\n당일 승인'
FAILED = ('approval', 'system_ready')


def verdict(desk, ticker, *failed, clock='08:46:20'):
    live.save(desk.folder(ticker)/DAY/'preflight.json', dict(date=DAY, at=f'{DAY}T{clock}+09:00', decision='NO_GO', checks=[
        dict(id='session', ok=True), *(dict(id=key, ok=False, reason='비공개') for key in failed)]))


def ended(desk, stock, reason, when='2027-01-04T18:00:00', event='INVALIDATED', ticker=None):
    live.save(desk.folder(stock)/'approval-status.json', dict(ticker=ticker or stock, event=event, at=when+'+09:00', reason=reason))


@pytest.mark.parametrize('reason', WHY)
def test_the_morning_says_why_there_is_no_approval(desk, reason):
    ended(desk, OCI, reason)
    verdict(desk, OCI, *FAILED)
    assert [body(text) for text in desk.look(at('08:47:00'))] == [WHY[reason]]
    desk.join(SL)
    ended(desk, SL, reason)
    verdict(desk, SL, *FAILED, 'preopen_data', 'ai_decision')
    text, = desk.look(at('08:48:00'))
    assert body(text).split('\n') == ['[OCI홀딩스] '+WHY[reason], '[에스엘] '+WHY[reason]]
    assert '생략' not in ''.join(desk.sent) and '비공개' not in ''.join(desk.sent)


def test_checks_that_follow_from_the_missing_approval_bring_no_second_message(desk):
    desk.join(SL)
    for ticker in (OCI, SL):
        ended(desk, ticker, 'CONFIG_OR_REVOKED', DAY+'T08:46:02')
    verdict(desk, OCI, *FAILED)
    verdict(desk, SL, 'preopen_data', 'ai_decision', *FAILED)
    assert len(desk.look(at('08:52:00'))) == 1
    verdict(desk, OCI, 'loss_limit', *FAILED, clock='08:55:10')
    verdict(desk, SL, 'daily_bar', 'preopen_data', 'ai_decision', 'loss_limit', *FAILED, clock='08:58:10')
    assert desk.look(at('08:58:30')) == []
    # Another failed check is news.
    verdict(desk, OCI, 'loss_limit', 'disk', 'clock', *FAILED, clock='08:58:10')
    text, = desk.look(at('08:59:00'))
    assert body(text) == f'[OCI홀딩스] {CHANGED}\n그 밖에 확인할 항목: 디스크 여유, 시계 오차'


def test_an_ended_approval_on_a_day_without_buying(desk, monkeypatch):
    monkeypatch.setitem(swing_events.CALENDAR, 'noBuyDates', {DAY: '연말입니다.'})
    ended(desk, OCI, 'CONFIG')
    verdict(desk, OCI, 'events', *FAILED)
    assert alert.decision(at('08:47:00'), False) == {'preflight': CHANGED}


@pytest.mark.parametrize('case', ['damaged', 'another stock', 'other reason', 'no reason', 'valid', 'missing', 'approval passed'])
def test_the_usual_list_when_the_reason_is_not_certain(desk, case):
    ended(desk, OCI, 'CONFIG')
    verdict(desk, OCI, 'disk' if case == 'approval passed' else 'approval')
    if case == 'damaged':
        (desk.root/'approval-status.json').write_text('{')
    elif case == 'missing':
        (desk.root/'approval-status.json').unlink()
    elif case != 'approval passed':
        ended(desk, OCI, **{'another stock': dict(reason='CONFIG', ticker=SL), 'other reason': dict(reason='MISMATCH'),
                            'no reason': dict(reason=None), 'valid': dict(reason='CONFIG', event='PREPARED')}[case])
    text = alert.decision(at('08:47:00'), False)['preflight']
    assert text == (GENERAL if case != 'approval passed' else GENERAL.replace('당일 승인', '디스크 여유'))


def test_an_approval_typed_after_the_check_brings_no_list(desk):
    ended(desk, OCI, 'CONFIG')
    verdict(desk, OCI, *FAILED)
    assert len(desk.look(at('08:47:00'))) == 1
    ended(desk, OCI, None, DAY+'T15:50:00', event='STANDING')
    assert desk.look(at('15:51:00')) == []
    ended(desk, OCI, 'REVOKED', DAY+'T16:00:00')
    assert desk.look(at('16:01:00')) == []


def test_the_total_limit_is_told_once_when_shares_are_left(desk):
    """The executor of the shares says it at 08:51. Without it the verdict says it at the open."""
    desk.hold(OCI)
    ended(desk, OCI, 'TOTAL_LOSS')
    verdict(desk, OCI, *FAILED)
    assert alert.decision(at('08:47:00'), False) == {}
    assert alert.decision(at('09:00:00'), True) == {'preflight': WHY['TOTAL_LOSS']}
    desk.status(OCI, at('08:52:00'), limits=dict(hit='TOTAL'))
    assert alert.executor(at('08:52:00'), False) == {'live.limit': '실전 실행기가 손실 한도에 걸렸습니다.'}
    assert alert.decision(at('09:00:00'), True) == {}
    ended(desk, OCI, 'CONFIG')
    assert alert.decision(at('08:47:00'), False) == {'preflight': CHANGED}      # shares silence no other reason
    ended(desk, OCI, 'TOTAL_LOSS')
    verdict(desk, OCI, *FAILED, 'disk')
    assert alert.decision(at('09:00:00'), True) == {'preflight': WHY['TOTAL_LOSS']+'\n그 밖에 확인할 항목: 디스크 여유'}


def test_a_stock_approved_after_the_open_is_not_missing_today(desk):
    fine(desk, at('10:00:00'), OCI)
    desk.join(SL, given=DAY+'T15:50:00+09:00')
    assert alert.stocks(at('16:00:00')) == [None]
    assert [cfg.ticker for cfg in alert.stocks(at('08:00:00', '2027-01-06'))] == [OCI, SL]
    desk.join(SL, given=DAY+'T07:50:00+09:00')
    assert alert.faults(at('16:00:00'))['preflight@005850'] == '[에스엘] [장전 판정] 실행 금지: 오늘 판정 기록이 없습니다.'


def test_the_close_report_names_the_stock(desk):
    desk.join(SL)
    now = at('16:00:00')
    fine(desk, now)
    live.save(desk.folder(SL)/DAY/'daily.json', dict(date=DAY, state='REVIEW'))
    live.save(desk.folder(SL)/'compare'/f'{DAY}.json', dict(paperDiff=dict(attention=True, summary='차이')))
    found = alert.faults(now)
    assert found['daily.review@005850'].splitlines() == [
        '[에스엘] [확인] 에스엘 마감 보고에 확인할 항목이 있습니다. 잔고와 주문 기록을 확인하십시오.', '[확인] 에스엘 모의와 실제가 다릅니다. 차이.']
    assert 'daily.review' not in found
    (desk.folder(SL)/DAY/'daily.json').write_text('{')
    assert alert.faults(now)['daily.read@005850'] == '[에스엘] 에스엘 마감 보고를 읽지 못했습니다.'


# The jobs

@pytest.fixture
def clock(desk, monkeypatch):
    class Clock(datetime):
        current = None

        @classmethod
        def now(cls, zone=None):
            return cls.current
    box = SimpleNamespace(running={'feed', 'live'}, timers={'live'})
    monkeypatch.setattr(jobs, 'datetime', Clock)
    monkeypatch.setattr(jobs, 'watchdog', lambda: None)
    monkeypatch.setattr(jobs, 'active', lambda job: job in box.running)
    monkeypatch.setattr(jobs, 'enabled', lambda job: job in box.timers)
    monkeypatch.setattr(watch_prices, 'Store', lambda _: SimpleNamespace(cal=SimpleNamespace(sessions=[])))
    monkeypatch.setattr(swing_events, 'review_due', lambda *_: False)

    def run(job, time):
        Clock.current = at(time)
        before = len(desk.sent)
        code = jobs.main(job)
        return code, desk.sent[before:]
    box.run = run
    return box


def test_the_monitor_misses_the_executor_of_every_stock_that_needs_it(desk, clock):
    desk.join(SL)
    fine(desk, at('09:10:30'))      # OCI has nothing to do today, and neither has the other one
    clock.running = {'feed'}
    assert not any('실행기' in text for text in clock.run('monitor', '09:10:30')[1])
    desk.hold(SL)
    Ledger(desk.folder(SL)/'2027-01-04', 'LIVE/r5', lambda: at('15:32:00', '2027-01-04')).log('session_end')
    code, (text,) = clock.run('monitor', '09:10:30')
    assert not code and body(text) == '[장애] [에스엘] 에스엘 실행기가 중지되었습니다.'
    assert alert.load()['deliveries'][-1]['kind'] == 'critical'
    assert 'live.executor@005850' in alert.load()['active'] and 'live.executor' not in alert.load()['active']
    clock.running = {'feed', 'live'}
    (desk.folder(SL)/DAY/'status.json').unlink()
    _, (text,) = clock.run('monitor', '09:10:40')
    assert body(text) == '[장애] [에스엘] 에스엘 실행기 상태 기록이 없습니다.'
    # An executor that says itself that it does not run needs no second alert, and says nothing for the other stock.
    desk.status(SL, at('09:11:00'), failing=True)
    desk.status(OCI, at('09:11:00'))
    desk.feed(at('09:11:00'))
    clock.running = {'feed'}
    _, texts = clock.run('monitor', '09:11:00')
    assert '중지되었습니다' not in '\n'.join(texts) and '오류로 시작하지 못해' in texts[0]
    clock.running = set()
    assert '실시간 시세가 끊겼습니다' in ''.join(clock.run('monitor', '09:12:00')[1])
    assert alert.load()['active']['live.feed']['text'] == alert.FEED_DOWN


def test_the_reminder_asks_for_the_reviews_of_all_live_stocks(desk, clock, monkeypatch):
    asked = []
    monkeypatch.setattr(swing_events, 'review_due', lambda sessions, day, tickers: asked.append(tickers) or '2027-01-20')
    fine(desk, at('10:01:00'))
    assert clock.run('monitor', '10:01:00')[1][-1].endswith('\n[안내] 신규 매수 제한 일정을 갱신하십시오. 검토 기한 2027-01-20')
    desk.join(SL)
    fine(desk, at('10:02:00'))
    clock.run('monitor', '10:02:00')
    assert asked == [[], [OCI, SL]]


def test_a_damaged_ledger_of_one_stock_does_not_stop_the_fills_of_the_other(desk, clock):
    desk.join(SL)
    fine(desk, at('10:01:00'))
    ledger(desk.folder(SL), *BUY, dict(type='fill', id='b', filled=3, amount=1))
    (desk.root/DAY/'events.jsonl').write_text('damaged\n')
    code, texts = clock.run('monitor', '10:01:00')
    assert code == 1 and any(text.endswith('체결됐습니다. (전 거래일 종가 대비 -10.0%)') and '에스엘\n' in text for text in texts)


def test_the_close_report_of_every_stock_with_a_record(desk, clock, capsys):
    session = dict(type='session', date=DAY, policy='r5', beforeOpen=True, cash=1, realized=0, position=None)
    end = dict(type='session_end')
    checked = dict(type='reconcile', ok=True, problems=[])
    ledger(desk.root, session, checked, end)
    assert clock.run('report', '15:42:00') == (0, []) and capsys.readouterr().out == f'{DAY} COMPLETE\n'
    assert not desk.folder(SL).exists()
    before = (desk.root/DAY/'daily.json').read_bytes()
    ledger(desk.folder(SL), session, checked, end)
    seen, real = [], swing_daily.additions
    swing_daily.additions = lambda folder, opened, paper, *more: seen.append(paper) or real(folder, opened, paper, *more)
    try:
        assert clock.run('report', '15:42:00')[0] == 0
    finally:
        swing_daily.additions = real
    assert capsys.readouterr().out == f'{DAY} COMPLETE\n에스엘 {DAY} COMPLETE\n'
    assert (desk.root/DAY/'daily.json').read_bytes() == before
    assert control(desk.folder(SL)/DAY/'daily.json')['state'] == 'COMPLETE'
    assert seen == [swing_daily.PAPER, selected_paper.HOME/SL/'forward']
    # The damage of one is told by the exit code, and the other has its report.
    for broken, other in ((SL, OCI), (OCI, SL)):
        for ticker in (OCI, SL):
            ledger(desk.folder(ticker), session, checked, end)
            (desk.folder(ticker)/DAY/'daily.json').unlink(missing_ok=True)
        (desk.folder(broken)/DAY/'events.jsonl').write_text('damaged\n')
        try:
            assert clock.run('report', '15:42:00')[0] == 1 and broken == SL
        except ValueError:
            assert broken == OCI        # as with OCI alone
        assert control(desk.folder(other)/DAY/'daily.json')['state'] == 'COMPLETE'


def test_the_comparison_with_the_paper_book_is_completed_for_a_stock_that_has_left(desk, clock, monkeypatch):
    seen = []
    monkeypatch.setattr(swing_daily, 'complete', lambda root, now, *paper: seen.append((root.name, *paper)))
    fine(desk, at('18:00:00'), OCI)
    clock.run('monitor', '18:00:00')
    assert seen == [('prism-live-oci',)]
    desk.folder(SL).mkdir()
    clock.run('monitor', '18:01:00')
    assert seen[1:] == [('prism-live-oci',), ('prism-live-005850', selected_paper.HOME/SL/'forward')]


# The one login, and the words for a stop

def test_a_failed_login_is_told_for_every_stock_that_needed_it(world, monkeypatch):  # noqa: F811
    two(world)
    world.at('09:01:00', world.move, SL, below(SL, 2))
    world.at('15:30:30')
    world.at('15:33:00')
    world.run()
    assert world.held[SL] and not world.held[OCI] and not live.exposed(world.root, '2026-12-23', world.clock)
    day = '2026-12-24'
    assert world.morning(day) == 0
    world.go = set()                # OCI may not buy, and the other one holds shares
    world.answers['login'] = TimeoutError()
    world.now = datetime.fromisoformat(day+'T08:52:00+09:00')
    with pytest.raises(TimeoutError):
        many.run(world.stocks(), world.clock)
    status = control(world.cfg(SL).root/day/'status.json')
    assert status['failing'] is True and status['position']['qty'] == world.held[SL]
    assert not (world.root/day/'status.json').exists()
    world.go = {OCI, SL}
    world.answers['login'] = TimeoutError()
    with pytest.raises(TimeoutError):
        many.run(world.stocks(), world.clock)
    assert control(world.root/day/'status.json')['failing'] is True
    monkeypatch.setattr(alert, 'LIVE', world.root)
    text = alert.executor(world.now, False, world.cfg(SL))['live.failing']
    assert '기록상 보유한 주식이 있습니다' in text
    # The service starts again, and the login works.
    world.at('09:01:00')
    world.run('08:53:00')
    assert 'failing' not in control(world.cfg(SL).root/day/'status.json')


def test_the_words_for_a_stop_because_of_another_record():
    assert 'OTHER_RECORD' in BLOCKS
    assert swing_paper_diff.block(dict(blocks=[(540, {'OTHER_RECORD'})]), 600) == '다른 종목의 거래 기록을 읽지 못해 멈춤'


def test_a_second_stock_is_refused_with_the_reason_when_no_cash_is_left(world):  # noqa: F811
    world.approve(OCI, 50)
    assert world.morning('2026-12-23') == 0
    world.held[OCI], world.cash = 3, 0
    with pytest.raises(SystemExit) as error:
        live.confirm(world.cfg(SL, policy='r5'), kis.KisBroker(SL), 'r5', clock=world.clock, calendar=world.calendar, action='approve',
                     share=35, others=[world.cfg()], ask=lambda _: pytest.fail('asked'))
    assert str(error.value) == ('주문할 수 있는 현금이 없습니다. 다른 종목의 보유분이나 오늘 금액이 계좌의 돈을 모두 쓰고 있습니다. '
                                '그 종목을 팔아 현금이 생긴 뒤에 다시 승인해 주십시오.')
