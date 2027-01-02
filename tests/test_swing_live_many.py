"""Several live stocks in one process, on a pretend broker that answers like the real one: one account, many stocks.

The real broker client, executors, ledgers and approvals run. Prices, amounts and order numbers are made up.
"""
from collections import Counter
from datetime import datetime, timedelta
from functools import partial
import json
import os
import random
import shutil
import sys
from types import SimpleNamespace
from urllib.parse import parse_qsl, urlsplit

import pytest

from tools import (r5_session, swing_alert, swing_health as h, swing_live_approval as approval, swing_live_executor as live,
                   swing_live_kis as kis, swing_live_many as many, swing_live_r5 as r5, swing_live_symbols as symbols,
                   swing_preflight as preflight)
from tools.swing_live_ledger import BUY, SELL, Ledger, Stopped, control
from tools.swing_live_policy import REPO, Config, engine

OCI, SL, SAM = '010060', '005850', '005930'
DAY, NEXT, THIRD = '2026-12-23', '2026-12-24', '2026-12-28'
DAYS = (DAY, NEXT, THIRD, '2026-12-29')
PRIOR = {OCI: 180000, SL: 60000, SAM: 90000}
PLAN = dict(levels=[2, 3, 4, 5, 6, 7], weights=[16]*6, targets=[], stop=15, stopFrom=6, hold=10, exitAt='close')


class Enough(BaseException):
    """The end of a scene. Like a stopped service, no handler of the program sees it."""


class World:
    """The clock, the feed and the broker."""

    def __init__(self, root, cash=10_000_000):
        self.root, self.cash, self.now = root, cash, datetime.fromisoformat(DAY+'T08:46:00+09:00')
        self.feed = root.parent/'feed/latest.json'
        self.prices, self.held, self.orders = dict(PRIOR), Counter(), []
        self.rows, self.silent, self.go, self.asked, self.sent = {}, set(), {OCI, SL, SAM}, [], []
        self.answers, self.logins, self.script = {}, 0, []
        self.auction = '15:20'  # from then on the feed does not say whether trading is halted
        self.thin = {}          # how many shares of a stock trade at most at its price
        self.quote()

    def clock(self):
        return self.now

    def calendar(self, now):
        day = now.date().isoformat()
        return (max((d for d in DAYS if d < day), default='2026-12-22'),
                dict(date=day, open='09:00', continuousEnd='15:20', close='15:30') if day in DAYS else None,
                min((d for d in DAYS if d > day), default=None))

    # The broker

    def move(self, ticker, price, size=None):
        self.prices[ticker] = price
        self.thin[ticker] = size
        for o in self.orders:
            if o['ticker'] == ticker:
                self.match(o)
        self.quote()

    def match(self, o):
        price, buy = self.prices[o['ticker']], o['side'] == '02'
        size = self.thin.get(o['ticker'])
        qty = min(o['rest'], o['rest'] if size is None else size) if (price <= o['limit'] if buy else price >= o['limit']) else 0
        if size is not None:
            self.thin[o['ticker']] = size-qty
        sign = 1 if buy else -1
        o['rest'] -= qty
        o['filled'] += qty
        o['amount'] += qty*price
        self.held[o['ticker']] += sign*qty
        self.cash -= sign*qty*price

    def free(self):
        return self.cash-sum(o['rest']*o['limit'] for o in self.orders if o['side'] == '02')

    def row(self, o):
        return dict(ord_gno_brno='1', odno=str(o['number']), sll_buy_dvsn_cd=o['side'], ord_tmd=o['time'], pdno=o['ticker'],
                    ord_dt=o['day'], ord_qty=str(o['qty']), ord_unpr=str(o['limit']), tot_ccld_qty=str(o['filled']),
                    tot_ccld_amt=str(o['amount']), rmn_qty=str(o['rest']), cncl_cfrm_qty='0', rjct_qty='0',
                    ord_dvsn_cd=o.get('kind', '00'), excg_id_dvsn_cd='KRX', psbl_qty=str(o['rest']), orgn_odno=str(o.get('of', '')),
                    sll_buy_dvsn_cd_name='매수취소*' if 'of' in o else '현금')

    def add(self, **o):
        self.orders.append(dict(dict(number=len(self.orders)+1, day=self.now.strftime('%Y%m%d'), time=self.now.strftime('%H%M%S'),
                                     filled=0, amount=0, rest=0), **o))
        return self.orders[-1]

    def answer(self, req):
        """What the client gets for one request."""
        url = urlsplit(req.full_url)
        api = url.path.rsplit('/', 1)[1]
        if req.get_method() == 'POST':
            return self.order(api, json.loads(req.data))
        q = dict(parse_qsl(url.query, keep_blank_values=True))
        self.asked.append((api, q.get('PDNO', '')))
        if self.answers.get(api):
            fault = self.answers[api].pop(0)
            if fault:
                raise fault
        stock = sum(n*self.prices[t] for t, n in self.held.items())
        if api == 'inquire-daily-ccld':
            rows = [self.row(o) for o in self.orders if o['day'] == q['INQR_STRT_DT'] and q['PDNO'] in ('', o['ticker'])]
            return dict(rt_cd='0', output1=rows[::-1])
        if api == 'inquire-balance':
            rows = [dict(pdno=t, hldg_qty=str(n), loan_amt='0', prpr=str(self.prices[t]), evlu_amt=str(n*self.prices[t]), ord_psbl_qty=str(
                n-sum(o['rest'] for o in self.orders if o['ticker'] == t and o['side'] == '01'))) for t, n in self.held.items() if n]
            zero = {f'{day}_{kind}_amt': '0' for day in ('bfdy', 'thdt') for kind in ('sll', 'buy', 'tlex')}
            both = str(self.cash+stock)
            return dict(rt_cd='0', output1=rows, output2=[dict(
                zero, tot_evlu_amt=both, nass_amt=both, scts_evlu_amt=str(stock), tot_loan_amt='0',
                **dict.fromkeys(('dnca_tot_amt', 'nxdy_excc_amt', 'prvs_rcdl_excc_amt'), str(self.cash)))])
        if api == 'inquire-account-balance':
            return dict(rt_cd='0', output2=dict(tot_asst_amt=str(self.cash+stock), tot_dncl_amt=str(self.cash), crdt_fncg_amt='0',
                                                thdt_rcvb_amt='0', cma_auto_loan_amt='0'))
        if api == 'inquire-price':
            ticker = q['FID_INPUT_ISCD']
            return dict(rt_cd='0', output=dict(stck_shrn_iscd=ticker, temp_stop_yn='N', stck_prpr=str(self.prices[ticker])))
        if api == 'inquire-psbl-order':
            free = max(0, self.free())
            return dict(rt_cd='0', output=dict(ord_psbl_cash=str(free), nrcvb_buy_amt=str(free),
                                               nrcvb_buy_qty=str(free//int(q['ORD_UNPR']))))
        assert api == 'inquire-psbl-rvsecncl'
        return dict(rt_cd='0', output=[self.row(o) for o in self.orders if o['rest']])

    def order(self, api, data):
        ticker = data.get('PDNO')
        fault = self.answers.pop((api, ticker), None)
        self.sent.append((api, ticker, self.now))
        if fault == 'refused':
            return dict(rt_cd='1', msg_cd='APBK0001')
        if fault == 'never arrived':
            raise TimeoutError
        if api == 'order-cash':
            o = self.add(ticker=ticker, side='02' if data['SLL_TYPE'] == '' else '01', qty=int(data['ORD_QTY']),
                         limit=int(data['ORD_UNPR']), rest=int(data['ORD_QTY']))
            assert o['side'] == '01' or self.free() >= 0, 'more was ordered than the account can pay'
            self.match(o)
        else:
            old = next(o for o in self.orders if o['number'] == int(data['ORGN_ODNO']))
            o = self.add(ticker=old['ticker'], side=old['side'], qty=old['rest'], limit=0, of=old['number'])
            old['rest'] = 0
        if fault == 'answer lost':
            raise TimeoutError
        return dict(rt_cd='0', output=dict(KRX_FWDG_ORD_ORGNO='1', ODNO=str(o['number'])))

    # The feed and the clock

    def quote(self):
        at, rows = self.now.isoformat(), self.rows
        for t, price in self.prices.items():
            if t in self.silent:
                continue        # its last trade gets older
            step = h.tick(price)
            rows[t] = dict(price=price, bid1=price-step, ask1=price+step, bidQty1=100, askQty1=100, halted=False,
                           vi=None if self.now.strftime('%H:%M') >= self.auction else False, receivedAt=at, tradeAt=at, bookAt=at)
        live.save(self.feed, dict(version=1, connected=True, at=at, symbols=rows))

    def sleep(self, _):
        """Two seconds for ten steps after something happened, then on to the next thing."""
        self.calm = getattr(self, 'calm', 0)+1
        soon = self.now+timedelta(seconds=2)
        if self.script and (self.calm > 10 or self.script[0][0] <= soon):
            self.now, action = self.script.pop(0)
            self.calm = 0
            action()
        elif not self.script and self.calm > 10:
            raise Enough
        else:
            self.now = soon
        self.quote()

    # What people and timers do

    def cfg(self, ticker=OCI, **more):
        return symbols.config(ticker, self.root, feed=self.feed, **more)

    def stocks(self):
        return symbols.taking_part(self.root, self.clock, counted=True, feed=self.feed)      # as main() asks for them

    def at(self, clock, *action):
        """At this time of the day: a function and what it takes."""
        day = self.now.date().isoformat()
        self.script.append((datetime.fromisoformat(f'{day}T{clock}+09:00'), lambda: action and action[0](*action[1:])))

    def approve(self, ticker, share, policy='r5', again=False):
        cfg = self.cfg(ticker, policy=policy)
        part = '' if share == 100 else f'{share}% '
        live.confirm(cfg, kis.KisBroker(ticker), policy, clock=self.clock, calendar=self.calendar, action='approve', share=share,
                     others=[c for c in self.stocks() if c.ticker != ticker],
                     ask=lambda _: f'{ticker} {policy.upper()} {part}상시 {"재승인" if again else "승인"}')

    def login(self):
        return kis.KisBroker(OCI)

    def morning(self, day, *approve, **plans):
        """The amounts of one day, 14 minutes before the open. The plan of a stock can differ: SL={...}."""
        self.now = datetime.fromisoformat(day+'T08:46:00+09:00')
        self.script, self.calm = [], 0
        for o in self.orders:
            o['rest'] = 0
        for ticker, price in self.prices.items():
            plan = dict(PLAN, version=1, policy='r5', ticker=ticker, date=day, completed=day+'T08:21:00+09:00', priorClose=price,
                        recipe=r5.RECIPE, sources={}, packet='x', status='ALLOW', veto=False)
            live.save(r5.path(ticker, day), dict(plan, **plans.get(dict(zip((OCI, SL, SAM), ('OCI', 'SL', 'SAM')))[ticker], {})))
        self.quote()
        for ticker, share in approve:
            self.approve(ticker, share)
        return many.prepare(self.stocks(), self.clock)

    def run(self, start='08:52:00'):
        """Until the script is over. The exit code, or None when the scene ended before the day."""
        self.now = datetime.fromisoformat(self.now.date().isoformat()+f'T{start}+09:00')
        self.quote()
        try:
            return many.run(self.stocks(), self.clock)
        except Enough:
            return None

    # What is left on the disk

    def book(self, ticker, day=None):
        return Ledger(self.cfg(ticker).root/(day or self.now.date().isoformat()), 'LIVE/r5', self.clock)

    def arm(self, ticker, day=None):
        return control(self.cfg(ticker).root/(day or self.now.date().isoformat())/'arm.json')

    def buys(self, ticker):
        return [o for o in self.book(ticker).state.orders.values() if o.side == BUY]


@pytest.fixture
def world(tmp_path, monkeypatch):
    w = World(tmp_path/'prism-live-oci')
    w.root.mkdir()
    client = SimpleNamespace(app_key='a', app_secret='b', token='c', ensure_token=lambda: 'c', _opener=None, _get_json=w.answer)

    class Login:
        ids = dict(CANO='fixture')

        def __init__(self):
            w.logins += 1
            fault = w.answers.pop('login', None)
            if fault:
                raise fault
            self.client = SimpleNamespace(**vars(client))

        def get(self, api, tr, **params):
            return kis.penny.request(api, h.kis, self.client, 'trading/'+api, tr, dict(**self.ids, **params))

    repo = tmp_path/'repo'
    for name in ('tools/swing_live_policy.py', 'tools/oci_r4.mjs', 'tools/point_b_agentic.mjs', 'server/handlers/live-policy.mjs',
                 'tools/swing_live_r5.py', 'tools/r5_session.py', 'tools/r5_packet.py', 'tools/swing_live_r6.py', 'tools/swing_live_r7.py', 'tools/swing_live_a1.py',
                 'tools/swing_live_r10.py', 'tools/swing_morning.py', 'tools/swing_live_h1.py'):
        (repo/name).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(REPO/name, repo/name)
    costs = engine('costs')

    def ask(op, **data):
        if op == 'costs':
            return dict(costs)
        assert op == 'capital'
        return dict(limit=min(data['funds'][k] for k in ('cash', 'available', 'noMargin', 'nextCash', 'settlement')), blocked=None)
    for at, name, value in (
            (approval, 'REPO', repo), (approval, 'interactive', lambda: None), (live, 'interactive', lambda: None),
            (live, 'engine', ask), (live, 'system_ready', lambda *_: True), (live, 'missing', lambda *_: []), (kis.penny, 'Broker', Login),
            (live, 'preflight', lambda now, root: symbols.ticker_of(root) in w.go),
            (kis, 'ended', lambda day: day < w.now.date().isoformat()), (h, 'inquiry_ids', lambda: dict(CANO='fixture')),
            (h, 'calendar_info', w.calendar), (r5, 'HOME', tmp_path/'r5'), (swing_alert, 'check', lambda at: None),
            (live.pointb_local, 'prices', lambda *_, **__: (_ for _ in ()).throw(OSError())),
            (preflight, 'anchor', lambda previous, at, ticker=OCI: w.prices[ticker]),
            (r5.selected_paper, 'opinion', lambda *_: None),
            (many, 'time', SimpleNamespace(sleep=w.sleep)), (live, 'time', SimpleNamespace(sleep=lambda _: None))):
        monkeypatch.setattr(at, name, value)
    return w


def two(world, day=DAY, **plans):
    assert world.morning(day, (OCI, 35), (SL, 35), **plans) == 0


def below(ticker, percent):
    return r5.limit(PRIOR[ticker]*(1-percent/100))


# How the money is divided

def test_the_amounts_of_a_morning(world):
    two(world)
    a, b = world.arm(OCI), world.arm(SL)
    assert (a['cash'], b['cash']) == (3_500_000, 3_500_000) and a['accountBase'] == b['accountBase'] == 10_000_000
    assert world.logins == 3        # two approvals, one preparation of both
    assert control(world.cfg(SL).root/'approval-status.json')['ticker'] == SL
    assert control(world.root/'approval-status.json')['ticker'] == OCI
    before = {p: p.read_bytes() for p in world.root.parent.rglob('*') if p.is_file()}
    assert many.prepare(world.stocks(), world.clock) == 0 and world.logins == 3        # both have their file
    assert before == {p: p.read_bytes() for p in world.root.parent.rglob('*') if p.is_file()}


def test_one_refusal_does_not_stop_the_other_and_a_failed_inquiry_is_repeated(world, capsys):
    two(world)
    world.held[SL] = 3      # bought by hand
    assert world.morning(NEXT) == 1
    assert world.arm(OCI) and not world.arm(SL) and '에스엘 증권사 보유 수량과 내부 기록이 다릅니다' in capsys.readouterr().out
    world.held.clear()
    world.answers['inquire-balance'] = [TimeoutError()]
    assert world.morning(THIRD) == os.EX_TEMPFAIL
    assert not world.arm(OCI) and world.arm(SL)
    assert many.prepare(world.stocks(), world.clock) == 0 and world.arm(OCI)['cash'] == world.arm(SL)['cash'] == 3_500_000
    for fault, code in ((TimeoutError(), os.EX_TEMPFAIL), (ValueError('settlement'), None)):
        for path in world.root.parent.glob(f'*/{THIRD}/arm.json'):
            path.unlink()
        world.answers['login'], logins = fault, world.logins
        if code:
            assert many.prepare(world.stocks(), world.clock) == code
        else:
            with pytest.raises(ValueError, match='settlement'):
                many.prepare(world.stocks(), world.clock)
        assert world.logins == logins+1 and not world.arm(OCI)


# The approval

def test_shares_over_the_whole_account_are_refused(world, capsys, monkeypatch):
    world.approve(OCI, 100)
    files = {p for p in world.root.parent.rglob('*')}
    with pytest.raises(SystemExit) as error:
        world.approve(SL, 35)
    assert str(error.value) == 'OCI홀딩스 100% + 에스엘 35% = 135%입니다. 먼저 OCI홀딩스의 비중을 줄여 다시 승인해 주십시오.'
    assert files == {p for p in world.root.parent.rglob('*')}
    world.now += timedelta(seconds=10)
    world.approve(OCI, 35)
    capsys.readouterr()
    world.approve(SL, 35)
    shown = capsys.readouterr().out
    assert control(world.cfg(SL).root/'standing-r5.json')['rules']['share'] == 35
    for line in ('오늘 기준 금액 3,500,000원 = 계좌 평가금 10,000,000원의 35%', '종목별 비중: OCI홀딩스 35%, 에스엘 35%. 나머지 30%는 새로 쓰지 않습니다.',
                 '이 종목으로는 시험하지 않은 방식입니다. 주문 기능은 OCI홀딩스로 시험한 것을 그대로 씁니다.'):
        assert line in shown.splitlines()
    assert '누적 손실 한도 1,000,000원 (−10%): 모든 실전 종목의 손익을 합쳐 셉니다.' in shown
    assert '114거래일' not in shown and 'OCI 보유분' not in shown and 'R4 때의 손익' not in shown
    with pytest.raises(SystemExit, match='에스엘 35% . OCI홀딩스 70% = 105%'):
        world.approve(OCI, 70)
    # Options of this approval say nothing about the approvals of the others.
    monkeypatch.setattr(live, 'datetime', type('Clock', (datetime,), dict(now=classmethod(lambda cls, tz=None: world.now))))
    monkeypatch.setattr(live, 'Config', lambda: world.cfg())
    live.Config.no_buy_dates = Config.no_buy_dates
    monkeypatch.setattr(live, 'confirm', partial(live.confirm, calendar=world.calendar))
    with pytest.raises(SystemExit, match='70% = 105%'):
        live.main(['approve', '--policy', 'r5', '--share', '70', '--emergency-stop-pct', '8', '--no-buy-dates', NEXT])
    with pytest.raises(SystemExit, match='삼성전자 35% = 105%입니다'):
        world.approve(SAM, 35)
    world.approve(SAM, 30)


@pytest.mark.parametrize('policy', ['r6', 'r7'])
def test_the_other_policies_for_another_stock(world, capsys, policy):
    world.approve(SL, 50, policy)
    shown = capsys.readouterr().out
    assert '이 종목으로는 시험하지 않은 방식입니다.' in shown and '114거래일' not in shown and '이어서 셉니다' not in shown
    assert live.part_of(world.cfg(SL), world.now, world.clock) == 50


def test_r4_and_a_missing_morning_session(world):
    with pytest.raises(ValueError):
        world.approve(SL, 100, 'r4')
    (approval.REPO/'tools/swing_morning.py').unlink()
    with pytest.raises(SystemExit, match='아침 준비 프로그램이 아직 없어'):
        world.approve(SL, 35)
    assert not world.cfg(SL).root.exists()
    world.approve(OCI, 100)


def test_a_damaged_record_of_another_stock_refuses_an_approval(world):
    two(world)
    world.at('09:00:02')
    world.run()
    world.book(SL).path.write_text('damaged\n')
    (world.cfg(SL).root/DAY/'status.json').unlink()
    world.now = datetime.fromisoformat(NEXT+'T08:00:00+09:00')
    with pytest.raises(SystemExit, match='다른 종목의 거래 기록을 읽지 못해 비중을'):
        world.approve(OCI, 50)


# OCI alone

def test_oci_alone_never_loads_this_program(world, monkeypatch):
    monkeypatch.setitem(sys.modules, 'tools.swing_live_many', None)
    monkeypatch.delattr('tools.swing_live_many')
    monkeypatch.setattr(live, 'Config', lambda: world.cfg())
    live.Config.no_buy_dates = Config.no_buy_dates
    monkeypatch.setattr(live, 'datetime', type('Clock', (datetime,), dict(now=classmethod(lambda cls, tz=None: world.now))))
    asked = []
    monkeypatch.setattr(live, 'confirm', lambda *_, action, others, **__: asked.append((action, others)))
    live.main(['approve', '--policy', 'r5'])
    live.save(world.root/'standing-r5.json', dict(at=DAY+'T08:00:00+09:00'))
    monkeypatch.setattr(live, 'standing', lambda *_: {})
    live.main(['prepare'])
    assert asked == [('approve', []), ('prepare', [])]
    with pytest.raises(SystemExit, match='신규 매수에는 오늘 승인과 장전 판정 GO가 필요합니다'):
        live.main(['run', '--live'])
    # A second stock changes the way.
    folder = world.cfg(SL).root
    folder.mkdir()
    (folder/'standing-r5.json').write_text('{}')
    for command in (['prepare'], ['run', '--live']):
        with pytest.raises(ImportError):
            live.main(command)


def test_the_commands_take_a_stock(world, monkeypatch, capsys):
    seen = []
    monkeypatch.setattr(live, 'Config', lambda: world.cfg())
    live.Config.no_buy_dates = Config.no_buy_dates
    monkeypatch.setattr(live, 'announce', seen.append)
    monkeypatch.setattr(live, 'confirm', lambda cfg, broker, policy, **more: seen.append((cfg.ticker, cfg.root.name, broker.ticker)) or DAY)
    monkeypatch.setattr(live, 'revoke', lambda cfg, clock: seen.append(cfg.root.name))
    live.main(['approve', '--policy', 'r5', '--symbol', '에스엘', '--share', '35'])
    live.main(['revoke', '--symbol', SL])
    live.main(['revoke'])
    assert seen == [(SL, 'prism-live-005850', SL), f'에스엘 · R5 · 계좌의 35% 상시 승인을 기록했습니다. {DAY}부터 적용됩니다.',
                    'prism-live-005850', '에스엘 · 신규 매수 승인을 해제했습니다. 보유한 주식의 매도는 계속합니다.',
                    'prism-live-oci', 'OCI홀딩스 · 신규 매수 승인을 해제했습니다. 보유한 주식의 매도는 계속합니다.']
    for wrong in (['approve', '--symbol', SL], ['approve', '--policy', 'r5', '--symbol', '000000'], ['arm', '--symbol', SL],
                  ['revoke', '--symbol', 'SL']):
        with pytest.raises(SystemExit) as error:
            live.main(wrong)
        assert error.value.code == 2


# Trading together

def test_both_fill_in_the_same_second_and_keep_their_own_books(world):
    two(world)

    def fall():
        world.move(OCI, below(OCI, 3))
        world.move(SL, below(SL, 2), size=4)
    world.at('09:01:00', fall)
    world.at('09:05:00', world.move, SL, 60000)
    world.run()
    oci, sl = world.book(OCI).state, world.book(SL).state
    assert world.logins == 4
    assert (oci.position['stage'], oci.qty) == (2, world.held[OCI]) and (sl.position['stage'], sl.qty) == (1, 4)
    assert len(world.buys(OCI)) == len(world.buys(SL)) == 6 and not oci.halt and not sl.halt
    refs = [[int(ref[1]) for ref in world.book(t).refs.values()] for t in (OCI, SL)]
    assert not set(refs[0]) & set(refs[1])
    for ticker, numbers in zip((OCI, SL), refs):
        assert {o['number'] for o in world.orders if o['ticker'] == ticker} == set(numbers)
    # one buy of a stock per step
    assert max(Counter((ticker, at) for _, ticker, at in world.sent).values()) == 1


def test_a_whole_day_and_its_exit_code(world):
    two(world)
    world.at('09:01:00', world.move, SL, below(SL, 2))
    for clock in ('15:20:05', '15:31:00', '15:32:05'):
        world.at(clock)
    assert world.run() == 0
    assert all(world.book(t).state.ended for t in (OCI, SL)) and world.book(SL).state.qty
    assert world.morning(NEXT) == 0
    held, arm = world.held[SL], world.arm(SL)
    assert arm['qty'] == held and arm['capitalCap'] == (world.cash+held*below(SL, 2))*35//100
    world.at('09:01:00')
    world.run()
    assert world.book(SL).state.qty == held and world.book(SL).state.session['accountBase'] == 10_000_000
    assert len(world.buys(SL)) == 5         # its first step was bought yesterday


def test_a_halted_stock_leaves_the_other_alone(world):
    two(world)
    world.at('09:01:00', world.move, SL, below(SL, 2))
    world.at('09:02:00', world.held.update, {SL: 5})        # shares that nobody ordered here
    world.at('09:03:00')
    world.at('09:04:00', world.move, OCI, below(OCI, 7))
    world.at('09:05:00', world.move, OCI, below(OCI, 25))
    for clock in ('15:20:05', '15:31:00', '15:32:05', '16:00:05'):
        world.at(clock)
    assert world.run() == 3
    sl, oci = world.book(SL).state, world.book(OCI).state
    assert sl.halt['reason'] == 'MISMATCH' and not sl.open()
    assert not oci.halt and not world.held[OCI] and [o.reason for o in oci.orders.values() if o.side == SELL]
    assert not any(o.side == SELL for o in sl.orders.values())


def damage(world, ticker):
    """Its record cannot be read any more, and the next event cannot be written. Returns what repairs it."""
    path = world.book(ticker).path
    good = path.read_bytes()
    path.write_text('damaged\n')
    path.chmod(0o644)

    def repair():
        path.write_bytes(good)
        path.chmod(0o600)
    return repair


@pytest.mark.parametrize('when', ['before', 'during', 'not approved'])
def test_while_one_record_is_damaged_nobody_buys(world, when):
    """Nobody knows the sum of all stocks then."""
    if when == 'not approved':
        assert world.morning(DAY, (OCI, 35)) == 0
    else:
        two(world)
    repair = []
    if when != 'during':
        path = world.cfg(SL).root/'2026-12-22/events.jsonl'
        path.parent.mkdir(parents=True)
        path.write_text('damaged\n')
        repair.append(path.unlink)
    else:
        world.at('09:00:30', world.move, OCI, below(OCI, 2))
        world.at('09:01:00', lambda: repair.append(damage(world, SL)))
        world.at('09:01:05', world.move, SL, below(SL, 2))      # something it has to write down

    def resting(ticker):
        return [o for o in world.orders if o['ticker'] == ticker and o['side'] == '02' and o['rest']]

    def look():
        status = control(world.cfg(SL).root/DAY/'status.json')
        assert status['cause'] == 'LEDGER' and (status.get('failing') is True) is (when != 'during')
        status = control(world.root/DAY/'status.json')
        assert status['buyBlocks'] == ['OTHER_RECORD'] and not status['halt']
        assert not resting(OCI) and bool(world.held[OCI]) is (when == 'during')
        seen.append(world.now)
    seen = []
    world.at('09:01:20')
    world.at('09:01:50', look)
    world.at('09:02:00', lambda: repair[0]())
    world.at('09:04:00')
    world.run()
    left = 5 if when == 'during' else 6
    assert seen and len(resting(OCI)) == left and len(resting(SL)) == (0 if when == 'not approved' else left)
    assert len(world.buys(SL)) == (0 if when == 'not approved' else 6)
    assert control(world.root/DAY/'status.json')['buyBlocks'] == []


def test_a_sale_goes_on_while_another_record_is_damaged(world):
    two(world)
    world.at('09:01:00', world.move, OCI, below(OCI, 7))
    world.at('09:02:00', damage, world, SL)
    world.at('09:03:00', world.move, OCI, below(OCI, 25))
    world.at('09:04:00')
    world.run()
    assert len(world.buys(OCI)) == 6 and not world.held[OCI]


def test_a_damaged_day_does_not_bring_back_the_day_before(world):
    """What a stock had in memory is newer than the last day that can still be read."""
    held = []
    for day, percent in ((DAY, 2), (NEXT, 4)):
        two(world) if day == DAY else world.morning(day)
        world.at('09:01:00', world.move, SL, below(SL, percent))
        world.at('09:02:00')
        world.run()
        held.append(world.book(SL).state.qty)
    group = many.Group(world.root, world.clock)
    damage(world, SL)
    group.load(SL)
    assert 0 < held[0] < held[1] == group.known[SL].qty and group.unread == {SL}
    again = many.Group(world.root, world.clock)
    assert again.known[SL].qty == held[0] and again.unread == {SL}          # the best there is after a new start


# The total loss limit

def crash(world, percent=25):
    """Both buy everything, then both fall. Neither has lost a tenth of the account by itself."""
    for ticker in (OCI, SL):
        world.at('09:01:00', world.move, ticker, below(ticker, 7))
    for ticker in (OCI, SL):
        world.at('09:02:00', world.move, ticker, below(ticker, percent))
    world.at('09:03:00')


@pytest.mark.parametrize('silent', [False, True])
def test_the_sum_of_both_reaches_the_limit(world, silent):
    assert world.morning(DAY, (OCI, 45), (SL, 45)) == 0
    if silent:          # no trade since its fall
        world.at('09:01:00', world.move, SL, below(SL, 7))
        world.at('09:02:00', world.move, SL, below(SL, 19.5))
        world.at('09:02:10', world.silent.add, SL)
        world.at('09:05:00', world.move, OCI, below(OCI, 7))
        world.at('09:06:00', world.move, OCI, below(OCI, 19.5))
        world.at('09:07:00')
    else:
        crash(world, 19.5)
    world.run()
    for ticker in (OCI, SL):
        s = world.book(ticker).state
        price = world.prices[ticker]
        assert 'TOTAL' in s.hits and s.realized+s.worth(price)-s.session['totalFrom'] > -1_000_000
        assert control(world.cfg(ticker).root/'revoked.json')['reason'] == 'TOTAL_LOSS'
        assert live.part_of(world.cfg(ticker), world.now, world.clock) == 0
    assert not world.held[OCI] and bool(world.held[SL]) is silent       # without a price nothing can be sold
    if silent:
        world.silent.clear()
        world.at('09:08:00')
        world.at('09:09:00')
        world.run(world.now.strftime('%H:%M:%S'))
        assert not world.held[SL]


def test_the_last_price_counts_when_a_stock_is_silent(world):
    two(world)
    world.at('09:01:00', world.move, SL, below(SL, 2))
    world.run()
    group = many.Group(world.root, world.clock)
    session = world.book(SL).state.session
    old = (world.now-timedelta(hours=1)).isoformat()

    def price(value, at=old):
        return group.price(SL, session, dict(symbols={SL: dict(price=value, tradeAt=at)}))
    assert price(50000) == 50000 and price(42000) == 42000
    assert {price(41900), price(78100), price(None), price(True), price(50000, NEXT+'T09:00:00+09:00'),
            price(50000, '2026-12-22T15:00:00+09:00'), group.price(SL, session, None)} == {60000}


def test_the_first_pass_of_a_day_uses_no_price_of_the_day_before_yesterday(world):
    """One stock begins its day while the last session of the other still knows the price before its big rise."""
    assert world.morning(DAY, (OCI, 45), (SL, 45)) == 0
    for ticker in (OCI, SL):
        world.at('09:01:00', world.move, ticker, below(ticker, 4))
    world.at('09:02:00')
    world.run()
    quiet = dict(OCI=dict(veto=True), SL=dict(veto=True))
    for day, first, then in ((NEXT, (SL, 45000), None), (THIRD, (SL, 58000), (OCI, 124000))):
        world.morning(day, **quiet)
        world.at('09:01:00', world.move, *first)
        world.at('09:02:00', *((world.move, *then) if then else ()))
        world.at('09:03:00')
        world.run()
    fourth = '2026-12-29'
    world.morning(fourth, **quiet)
    states = [world.book(t, THIRD).state for t in (OCI, SL)]
    assert sum(s.realized+s.worth(price)-s.session['totalFrom'] for s, price in zip(states, (124000, 45000))) < -1_000_000
    world.run()                 # before the open, and no trade yet
    assert all(world.book(t).state.session for t in (OCI, SL)) and not any(world.book(t).state.hits for t in (OCI, SL))
    group = many.Group(world.root, world.clock)
    old = states[1].session
    assert old['priorClose'] == 45000 and group.price(SL, old, None) is None
    assert group.price(SL, world.book(SL).state.session, None) == 58000
    world.now += timedelta(days=1)          # nobody has begun this day
    assert group.lost(10_000_000, world.cfg()) is None


def test_one_stock_alone_is_not_enough(world):
    assert world.morning(DAY, (OCI, 45), (SL, 45)) == 0
    world.at('09:01:00', world.move, SL, below(SL, 7))
    world.at('09:02:00', world.move, SL, below(SL, 16))
    world.at('09:03:00')
    world.run()
    assert world.held[SL] and not any('TOTAL' in world.book(t).state.hits for t in (OCI, SL))
    assert control(world.cfg(SL).root/DAY/'status.json')['limits']['totalLoss'] == 1_000_000


def test_the_limit_stays_reached_for_the_others_when_prices_recover(world):
    two(world)
    for ticker in (OCI, SL):
        world.at('09:01:00', world.move, ticker, below(ticker, 2))
    world.at('09:02:00')
    world.run()
    group = many.Group(world.root, world.clock)
    assert group.known[OCI].qty and group.known[SL].qty and not group.lost(10_000_000, world.cfg())
    group.known[SL].hits.append('TOTAL')
    assert group.lost(10_000_000, world.cfg()) and not group.lost(9_000_000, world.cfg())


def test_after_a_new_approval_the_old_losses_do_not_count(world):
    assert world.morning(DAY, (OCI, 45), (SL, 45)) == 0
    crash(world)
    world.run()
    assert not +world.held
    # Nobody trades without a new approval.
    assert world.morning(NEXT) == 1 and not world.arm(OCI) and not world.arm(SL)
    whole = world.cash
    world.approve(OCI, 45, again=True)
    assert many.prepare(world.stocks(), world.clock) == 1
    assert world.arm(OCI)['accountBase'] == whole != 10_000_000 and world.arm(OCI)['reapproved']
    world.at('09:01:00', world.move, OCI, r5.limit(world.prices[OCI]*.98))
    world.at('09:02:00')
    world.run()
    s = world.book(OCI).state
    assert s.qty and 'TOTAL' not in s.hits and s.session['accountBase'] == whole and s.session['totalFrom'] == s.session['realized'] < 0
    # The other one joins the new limit.
    world.morning(THIRD)
    world.approve(SL, 45, again=True)
    assert many.prepare(world.stocks(), world.clock) == 0
    assert world.arm(SL)['accountBase'] == world.arm(OCI)['accountBase'] == whole
    world.at('09:01:00')
    world.run()
    assert len(world.buys(SL)) == 6 and not any('TOTAL' in world.book(t).state.hits for t in (OCI, SL))


def take_back(world, ticker):
    live.revoke(world.cfg(ticker), world.clock, ask=lambda _: ticker+' 승인 해제')


def test_the_loss_of_a_stock_that_left_still_counts(world):
    assert world.morning(DAY, (OCI, 45), (SL, 45)) == 0
    world.at('09:01:00', world.move, SL, below(SL, 7))
    world.at('09:02:00', world.move, SL, below(SL, 25))
    world.at('09:03:00')
    world.run()
    assert not world.held[SL] and not any('TOTAL' in world.book(t).state.hits for t in (OCI, SL))
    take_back(world, SL)
    world.now += timedelta(days=1)
    assert [cfg.ticker for cfg in symbols.taking_part(world.root, world.clock)] == [OCI]        # no plan and no check for it
    assert [cfg.ticker for cfg in world.stocks()] == [OCI, SL]
    assert world.morning(NEXT) == 0 and not world.arm(SL)
    world.at('09:01:00', world.move, OCI, below(OCI, 7))
    world.at('09:02:00', world.move, OCI, below(OCI, 16))
    world.at('09:03:00')
    world.run()
    s = world.book(OCI).state
    assert 'TOTAL' in s.hits and -500_000 < s.realized < 0 and not world.held[OCI]


def test_oci_keeps_the_limit_of_the_account_after_the_others_have_left(world, capsys):
    assert world.morning(DAY, (OCI, 45), (SL, 45)) == 0
    crash(world)
    world.run()
    world.morning(NEXT)
    whole = world.cash
    assert [cfg.ticker for cfg in symbols.taking_part(world.root, world.clock)] == [OCI, SL]    # its approval ended, not by its owner
    take_back(world, SL)
    world.approve(OCI, 45, again=True)
    assert many.prepare(world.stocks(), world.clock) == 0
    world.at('09:01:00')
    world.run()
    book = world.book(OCI)
    assert book.state.session['accountBase'] == whole
    world.now = world.now.replace(hour=18)
    book.log('session_end')
    for o in book.state.open():
        book.log('closed', id=o.id, state='cancelled', reason='EXPIRED')
    world.now = datetime.fromisoformat(THIRD+'T08:00:00+09:00')
    assert [cfg.ticker for cfg in world.stocks()] == [OCI]          # a new count has begun without the other one
    capsys.readouterr()
    world.approve(OCI, 50)
    assert f'누적 손실 한도 {whole//10:,}원' in capsys.readouterr().out
    world.morning(THIRD)
    broker = world.login()
    ex = live.Executor(world.cfg(), live.LIVE, broker, clock=world.clock, calendar=world.calendar)
    broker.authorize = ex.authorized
    world.now = world.now.replace(hour=9)
    world.quote()
    ex.tick()
    assert ex.s.session['accountBase'] == whole != ex.s.session['baseCap']
    assert control(world.root/THIRD/'status.json')['limits']['totalLoss'] == whole/10


def test_who_takes_part_after_an_approval_was_taken_back(world):
    folder = world.cfg(SL).root
    assert not symbols.given(folder)
    two(world)
    assert symbols.given(folder)
    world.now += timedelta(minutes=1)
    take_back(world, SL)
    assert not symbols.given(folder) and len(symbols.taking_part(world.root, world.clock)) == 2         # today's amount is fixed
    world.now = datetime.fromisoformat(NEXT+'T07:00:00+09:00')
    assert len(symbols.taking_part(world.root, world.clock)) == 1
    world.approve(SL, 35)
    assert symbols.given(folder)
    (folder/'revoked.json').write_text('damaged')
    assert symbols.given(folder)        # whoever uses the approval refuses it and says so


def test_a_stock_that_did_not_run_when_the_limit_was_reached_needs_a_new_approval(world):
    """It is sold out and got no GO that day, so its own ledger does not know about the limit."""
    assert world.morning(DAY, (OCI, 45), (SL, 30), (SAM, 20)) == 0
    world.at('09:01:00')
    world.run()
    assert world.morning(NEXT) == 0
    world.go.remove(SAM)
    crash(world, 25)
    world.at('09:04:00', world.move, OCI, below(OCI, 29))
    world.at('09:05:00')
    world.run()
    assert all('TOTAL' in world.book(t).state.hits for t in (OCI, SL)) and not world.book(SAM).events
    world.go.add(SAM)
    assert world.morning(THIRD) == 1 and not world.arm(SAM)
    assert control(world.cfg(SAM).root/'revoked.json')['reason'] == 'TOTAL_LOSS'
    with pytest.raises(SystemExit):
        world.approve(SAM, 20)          # it says 재승인 now
    world.now += timedelta(seconds=5)
    world.approve(SAM, 20, again=True)
    many.prepare(world.stocks(), world.clock)
    assert world.arm(SAM)['accountBase'] == world.cash and world.arm(SAM)['reapproved']
    world.at('09:01:00')
    world.run()
    s = world.book(SAM).state
    assert len(world.buys(SAM)) == 6 and not s.hits and s.session['baseCap'] == world.arm(SAM)['capitalCap']


def test_a_new_stock_joins_the_limit_of_the_first_day(world):
    """OCI began with the whole account and had no accountBase."""
    world.approve(OCI, 100)
    live.confirm(world.cfg(policy='r5'), world.login(), 'r5', clock=world.clock, calendar=world.calendar, action='prepare')
    assert 'accountBase' not in world.arm(OCI)
    world.morning(DAY)
    broker = world.login()
    ex = live.Executor(world.cfg(), live.LIVE, broker, clock=world.clock, calendar=world.calendar)
    broker.authorize = ex.authorized
    world.now = world.now.replace(hour=9)
    world.quote()
    ex.tick()
    assert ex.s.session['baseCap'] == 10_000_000 and 'accountBase' not in ex.s.session and len(ex.s.open()) == 6
    world.cash += 5_000_000         # paid in later
    world.now = world.now.replace(hour=18)
    ex.ledger.log('session_end')
    for o in ex.s.open():
        ex.ledger.log('closed', id=o.id, state='cancelled', reason='EXPIRED')
    assert world.morning(NEXT, (OCI, 35), (SL, 35)) == 0
    assert world.arm(OCI)['accountBase'] == world.arm(SL)['accountBase'] == 10_000_000
    assert world.arm(OCI)['cash'] == world.arm(SL)['cash'] == 5_250_000


def test_an_error_in_the_common_limit_leaves_the_own_one(world, monkeypatch):
    two(world)
    monkeypatch.setattr(many.Group, 'lost', lambda *_: 1/0)
    world.at('09:01:00', world.move, SL, below(SL, 7))
    world.at('09:02:00', world.move, SL, below(SL, 25))
    world.at('09:03:00')
    world.run()
    s = world.book(SL).state
    assert not world.held[SL] and not s.hits.count('ERROR') and [e for e in world.book(SL).events if e['type'] == 'group_error']


# Lost answers and the shared look

@pytest.mark.parametrize('lost', ['answer lost', 'never arrived'])
def test_a_lost_answer_does_not_block_the_other(world, lost):
    two(world)
    world.answers['order-cash', SL] = lost
    world.at('09:02:00')
    world.at('09:03:00')
    world.run()
    assert len(world.buys(OCI)) == 6 and all(o.state == 'accepted' for o in world.buys(OCI))
    sent = [t for _, t, _ in world.sent].count(SL)
    if lost == 'answer lost':
        assert sent == len(world.buys(SL)) == 6 and all(o.state == 'accepted' for o in world.buys(SL))
        assert len({o['limit'] for o in world.orders if o['ticker'] == SL}) == 6        # nothing twice
    else:
        assert sent == 1 and [o.state for o in world.buys(SL)] == ['not_submitted']


@pytest.fixture
def looks(world, monkeypatch):
    """Three brokers over one connection, without executors."""
    def make(tickers, together=True):
        monkeypatch.setattr(many, 'TOGETHER', together)
        reading = many.Reading(world.login(), tickers)
        world.asked.clear()
        return reading, [many.StockBroker(reading.first, t, reading) for t in tickers]
    return make


def look(broker):
    return broker.orders_once(DAY), broker.holdings(), broker.orders_once(DAY)


LISTS, BALANCE = ('inquire-daily-ccld', ''), ('inquire-balance', '')


def test_three_stocks_ask_as_often_as_one(world, looks):
    for tickers in ([OCI], [OCI, SL, SAM]):
        reading, brokers = looks(tickers)
        for _ in range(2):
            reading.end()
            world.asked.clear()
            for broker in brokers:
                look(broker)
            assert world.asked == [LISTS, BALANCE, LISTS]
    # Without the common list only the lists are asked per stock, and still around the one balance.
    reading, brokers = looks([OCI, SL], together=False)
    for broker in brokers:
        look(broker)
    lists = [('inquire-daily-ccld', t) for t in (OCI, SL)]
    assert world.asked == [*lists, BALANCE, *lists]


def test_the_second_list_is_never_older_than_the_balance(world, looks):
    for together in (True, False):
        for seed in range(150):
            rnd = random.Random(seed)
            reading, brokers = looks([OCI, SL, SAM], together)
            for broker in brokers:
                broker.authorize = lambda: True
            made = []           # every answer with its number
            monotone = iter(range(10**6))
            real_rows, real_balance = many.daily_rows, reading.first.balance
            try:
                many.daily_rows = lambda *_: made.append(next(monotone)) or [made[-1]]
                reading.first.balance = lambda: made.append(next(monotone)) or made[-1]
                for _ in range(12):
                    ticker = rnd.choice((OCI, SL, SAM))
                    before = len(made)
                    first = reading.rows(ticker, DAY)
                    if rnd.random() < .3:
                        continue                        # nothing new: this stock needs no balance
                    middle = reading.balance(ticker)
                    if rnd.random() < .1:
                        reading.end()                   # an order in between, which no executor does
                        continue
                    second = reading.rows(ticker, DAY)
                    assert max(first) < middle < min(second)
                    if rnd.random() < .3:               # the check before a sale of the same stock is a new look
                        again = reading.rows(ticker, DAY)
                        assert min(again) > max(second) and before <= len(made)
            finally:
                many.daily_rows = real_rows


def test_an_order_a_cancel_and_a_lost_answer_end_the_look(world, looks):
    reading, (oci, sl) = looks([OCI, SL])
    oci.authorize = lambda: True
    for fault in (None, 'answer lost', 'refused', 'cancel'):
        reading.end()
        look(oci)
        if fault == 'cancel':
            number = next(o['number'] for o in world.orders if o['rest'])
            oci.cancel(['1', str(number)], BUY, 1)
        else:
            world.answers['order-cash', OCI] = fault
            try:
                oci.submit(BUY, 170000, 1)
            except (TimeoutError, h.BrokerRejected):
                assert fault
        world.asked.clear()
        rows, *_ = look(sl)
        assert world.asked == [LISTS, BALANCE, LISTS] and not rows


def test_a_slow_step_of_one_stock_ends_the_look(world, looks, monkeypatch):
    """An unanswered order counts the seconds until a list without it. An old list would shorten that time."""
    seconds = [100]
    monkeypatch.setattr(many, 'monotonic', lambda: seconds[0])
    reading, (oci, sl, sam) = looks([OCI, SL, SAM])
    look(oci)
    seconds[0] += many.FRESH
    look(sl)
    assert world.asked == [LISTS, BALANCE, LISTS]
    seconds[0] += 1
    look(sam)
    assert world.asked == [LISTS, BALANCE, LISTS]*2


def test_a_failed_inquiry_is_repeated_and_not_shared(world, looks):
    reading, (oci, sl) = looks([OCI, SL])
    world.answers['inquire-balance'] = [TimeoutError(), None]
    oci.orders_once(DAY)
    with pytest.raises(TimeoutError):
        oci.holdings()
    assert oci.holdings() == (0, 0) and oci.orders_once(DAY) == [] and look(sl)[1] == (0, 0)
    assert world.asked == [LISTS, BALANCE, BALANCE, LISTS]


def test_the_last_check_before_a_sale_asks_the_broker(world, looks):
    reading, (oci, sl) = looks([OCI, SL])
    world.held[SL] = 5
    look(oci)
    look(sl)
    sl.authorize = lambda: True
    world.held[SL] = 2
    assert sl.holdings() == (2, 2)          # after its whole look the shared balance is not used again
    with pytest.raises(live.NotSubmitted):
        sl.submit(SELL, 60000, 5)
    assert not world.sent


@pytest.mark.parametrize('together', [True, False])
def test_a_fill_between_the_lists_is_noticed_by_its_own_stock(world, monkeypatch, together):
    monkeypatch.setattr(many, 'TOGETHER', together)
    two(world)
    real, once = h.inquire_balance, []

    def balance(*args):
        body = real(*args)
        if world.now.strftime('%H:%M') == '09:01' and not once and sys._getframe(2).f_code.co_name == 'balance':
            once.append(1)
            world.move(SL, below(SL, 3))        # after the balance was read
        return body
    monkeypatch.setattr(h, 'inquire_balance', balance)
    world.at('09:00:40', world.move, SL, below(SL, 2))      # with shares it compares the balance every time
    world.at('09:01:00')
    world.at('09:01:40')
    world.run()

    def changed(ticker):
        return [e for e in world.book(ticker).events if e['type'] == 'reconcile' and e.get('problems') == ['ORDERS_CHANGED']]
    assert once and changed(SL) and not changed(OCI)
    assert world.book(SL).state.qty == world.held[SL] > 0 and not world.book(SL).state.halt


# Who runs

def test_a_late_go_joins_and_a_missing_one_is_left_out(world):
    assert world.morning(DAY, (OCI, 35), (SL, 30), (SAM, 30)) == 0
    world.go = {OCI}
    world.at('08:58:00', world.go.add, SL)
    world.at('09:00:02')
    world.at('09:00:10', world.go.add, SAM)
    world.at('09:02:00')
    world.run()
    assert len(world.buys(OCI)) == len(world.buys(SL)) == 6 and not world.book(SAM).events
    assert not (world.cfg(SAM).root/DAY/'status.json').exists()


def test_without_any_go_nothing_logs_in(world, monkeypatch):
    two(world)
    world.go, logins, looked, real = set(), world.logins, [], many.exposed
    monkeypatch.setattr(many, 'exposed', lambda root, *more: looked.append((root.name, world.now)) or real(root, *more))
    world.at('08:52:20')
    world.at('09:00:10')
    with pytest.raises(SystemExit, match='신규 매수에는 오늘 승인과 장전 판정 GO가 필요합니다'):
        world.run()
    assert world.logins == logins and not world.sent
    # Every look reads all days of the ledger, so it is not repeated in every pass.
    times = [at for name, at in looked if name == 'prism-live-005850']
    assert len(times) > 2 and all(b-a >= timedelta(seconds=10) for a, b in zip(times, times[1:]))


def test_a_failed_login_ends_the_process(world):
    two(world)
    world.answers['login'] = TimeoutError()
    with pytest.raises(TimeoutError):
        world.run()
    world.at('09:01:00')
    world.run()
    assert len(world.buys(OCI)) == 6         # every lock was given back


def test_a_stock_with_shares_comes_first(world, monkeypatch):
    two(world)
    world.at('09:01:00', world.move, SL, below(SL, 2))
    world.at('09:02:00')
    world.run()
    world.morning(NEXT)
    turns, step = [], many.StockExecutor.step
    monkeypatch.setattr(many.StockExecutor, 'step', lambda ex: turns.append((world.now, ex.cfg.ticker)) or step(ex))
    world.at('09:01:00')
    world.run()
    last = max(at for at, _ in turns)
    assert [t for at, t in turns if at == last] == [SL, OCI]


def test_a_locked_stock_is_tried_again(world):
    import fcntl
    two(world)
    with (world.cfg(SL).root/'run.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        world.at('08:54:00', fcntl.flock, lock, fcntl.LOCK_UN)
        world.at('09:01:00')
        world.run()
    assert len(world.buys(SL)) == 6
    world.now = world.now.replace(hour=8)
    with (world.root/'run.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with pytest.raises(BlockingIOError):
            world.run()


@pytest.mark.parametrize('where', [OCI, SL])
def test_the_emergency_stop(world, where):
    two(world)
    world.at('09:01:00', (world.cfg(where).root/'KILL').touch)
    world.at('09:02:00')
    world.run()
    stopped = {t for t in (OCI, SL) if (world.book(t).state.halt or {}).get('reason') == 'KILL_SWITCH'}
    assert stopped == ({OCI, SL} if where == OCI else {SL})
    for ticker in (OCI, SL):
        assert approval.killed(world.cfg(ticker).root) is (ticker in stopped)
        assert preflight.kill_switch(world.cfg(ticker).root, NEXT)[0] is (ticker not in stopped)
        assert bool(world.book(ticker).state.open()) is (ticker not in stopped)
        assert (live.part_of(world.cfg(ticker), world.now, world.clock) == 0) is (ticker in stopped)


@pytest.mark.parametrize('base', [0, -1, True, 1.5, '1', None])
def test_a_wrong_account_base_is_no_approval(world, base):
    two(world)
    path = world.cfg(SL).root/DAY/'arm.json'
    assert live.approval(path.parent, world.now, SL)
    live.save(path, dict(world.arm(SL), accountBase=base))
    assert live.approval(path.parent, world.now, SL) is None
