"""A slow broker delays an exit but never withholds it. New buys keep the read-to-send limit."""
from datetime import datetime, timedelta
import json
import socket
from types import SimpleNamespace

import pytest

from tools import swing_health as h, swing_live_executor as live, swing_live_kis as kis


class SlowBroker(kis.KisBroker):
    """The real submit path. Inquiries take time and the only POST is recorded, never sent."""

    def __init__(self, book, advance, latency):
        self.book, self.advance, self.latency = book, advance, latency
        self.ticker, self.ids, self.day = h.OCI, {'synthetic': '1'}, datetime.now(h.KST).date()
        self.posts, self.refs = [], {}
        self._api = SimpleNamespace(client=SimpleNamespace(
            ensure_token=lambda: 'synthetic', app_key='synthetic', app_secret='synthetic', _get_json=self.post))

    def orders_once(self, day):
        self.advance(self.latency)
        return [dict(o, ref=self.refs.get(o['ref'][1], o['ref'])) for o in self.book.orders(day)]

    orders = orders_once

    def holdings(self):
        self.advance(self.latency)
        return self.book.holdings()

    def funds(self, *limit):
        self.advance(4*self.latency)
        return self.book.funds(*limit)

    def post(self, request):
        assert request.get_method() == 'POST' and request.full_url.endswith('/order-cash')
        data = json.loads(request.data)
        side = live.SELL if request.get_header('Tr_id') == 'TTTC0011U' else live.BUY
        self.posts.append((side, int(data['ORD_QTY']), int(data['ORD_UNPR'])))
        number = self.book.submit(side, int(data['ORD_UNPR']), int(data['ORD_QTY']))[1]
        self.refs[number] = ['00001', number]
        return dict(rt_cd='0', output=dict(KRX_FWDG_ORD_ORGNO='00001', ODNO=number))


@pytest.fixture
def rig(tmp_path, monkeypatch):
    def forbidden(*args, **kwargs):
        pytest.fail('external access')

    monkeypatch.setattr(socket.socket, 'connect', forbidden)
    now = [datetime.fromisoformat('2026-12-23T09:00:00+09:00')]
    cfg = live.Config(root=tmp_path, feed=tmp_path/'feed'/'latest.json')
    feed = SimpleNamespace(price=182600, file_age=0, trade_age=0)

    def advance(seconds):
        now[0] += timedelta(seconds=seconds)
        price, trade = feed.price, (now[0]-timedelta(seconds=feed.trade_age)).isoformat()
        q = dict(price=price, bid1=price-100, ask1=price+100, bidQty1=100, askQty1=100,
                 halted=False, vi=False, receivedAt=trade, tradeAt=trade)
        live.save(cfg.feed, dict(version=1, connected=True, symbols={cfg.ticker: q},
                                 at=(now[0]-timedelta(seconds=feed.file_age)).isoformat()))

    def calendar(at):
        day = at.date().isoformat()
        return day, dict(date=day, open='09:00', close='15:30'), None

    def decision(cfg, at, session):
        return dict(date=session['date'], priorCompleteClose=182600, sessionStartMinute=540,
                    continuousLast=919, signals=[], bars=[], ids=['PRICE'], answer=dict(
                        risk='LOW', action='ALLOW', entryFactor=1, spacingFactor=1,
                        weights=[35,25,10,10,10,10,0], targetFactors=[1,1,1],
                        rationale='example', warning='risk', evidence_ids=['PRICE'], links=[]))

    monkeypatch.setattr(live, 'time', SimpleNamespace(sleep=advance))
    monkeypatch.setattr(h, 'inquiry_ids', lambda: {'synthetic': '1'})
    monkeypatch.setattr(live, 'binding', lambda *args, **kwargs: ex.s.session['binding'])
    monkeypatch.setattr(live, 'invalidate', lambda *args, **kwargs: None)
    advance(0)
    ex = live.practice_executor(cfg, 7000000, lambda: now[0], calendar=calendar, decide=decision)

    def go_live(latency):
        ex.mode, ex.live_gate = live.LIVE, lambda *args: []
        ex.broker = SlowBroker(ex.broker, advance, latency)
        ex.broker.authorize = ex.authorized
        return ex.broker

    def tick(price, wait=2):
        feed.price = price
        advance(wait)
        ex.tick()

    return SimpleNamespace(ex=ex, feed=feed, tick=tick, live=go_live, now=now)


def holding(r):
    r.ex.tick()
    r.tick(158000)
    assert r.ex.s.qty == 41


def empty(r):
    # Open the session without placing the ladder, so the live path makes the first buy.
    r.ex.look(r.now[0])
    assert r.ex.begin(r.now[0], 540) and not r.ex.s.orders


@pytest.mark.parametrize('latency', [3.8, 4.5])
@pytest.mark.parametrize('price,qty', [(148000, 41), (184000, 14)])
def test_slow_inquiries_do_not_withhold_an_exit(rig, latency, price, qty):
    holding(rig)
    broker = rig.live(latency)
    rig.tick(price)
    assert [p[:2] for p in broker.posts] == [(live.SELL, qty)]
    if qty == 41:
        for _ in range(3):
            rig.tick(price)
        assert len(broker.posts) == 1 and not rig.ex.s.qty and not rig.ex.s.halt


def test_exit_survives_a_decision_quote_that_expired_before_trading(rig, monkeypatch):
    holding(rig)
    broker, watch = rig.live(.35), rig.ex.watch

    def slow(q):
        watch(q)
        if not broker.posts:
            live.time.sleep(16)

    monkeypatch.setattr(rig.ex, 'watch', slow)
    rig.tick(148000)
    assert [p[0] for p in broker.posts] == [live.SELL]


@pytest.mark.parametrize('latency,sent', [(.35, True), (3.8, False), (4.5, False)])
def test_slow_inquiries_still_block_a_buy(rig, latency, sent):
    empty(rig)
    broker = rig.live(latency)
    for _ in range(3):
        rig.tick(182600)
    assert bool(broker.posts) is sent
    assert all(p[0] == live.BUY for p in broker.posts) and not rig.ex.s.halt


@pytest.mark.parametrize('file_age,trade_age', [(20, 0), (2, 61)])
@pytest.mark.parametrize('side', [live.BUY, live.SELL])
def test_old_feed_blocks_both_sides(rig, side, file_age, trade_age):
    if side == live.SELL:
        holding(rig)
    else:
        empty(rig)
    broker = rig.live(.35)
    rig.feed.file_age, rig.feed.trade_age = file_age, trade_age
    for _ in range(3):
        rig.tick(148000)
    assert not broker.posts and rig.ex.ok is True and not rig.ex.authorized(side)
    # The same state sends once the feed is current, so only the feed held it back.
    rig.feed.file_age = rig.feed.trade_age = 0
    rig.tick(148000)
    assert broker.posts and all(p[0] == side for p in broker.posts)


def test_guard_keeps_the_start_of_the_unconfirmed_period(rig, monkeypatch):
    holding(rig)
    broker = rig.live(.35)
    submit = broker.submit

    def refused(side, limit, qty):
        monkeypatch.setattr(broker, 'authorize', lambda: False)
        return submit(side, limit, qty)

    monkeypatch.setattr(broker, 'submit', refused)
    rig.tick(148000)
    since = rig.now[0].isoformat()

    def status():
        return json.loads((rig.ex.folder/'status.json').read_text())['lastReconcile']

    assert not broker.posts and status()['ok'] is None and status()['since'] == since

    def failed(day):
        raise ValueError('KIS_TRANSPORT_FAILED')

    monkeypatch.setattr(broker, 'orders_once', failed)
    rig.tick(148000)
    assert status()['ok'] is None and status()['since'] == since and status()['at'] > since
