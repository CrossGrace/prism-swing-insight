"""The collector against a local fake KIS server. Nothing here can reach the broker."""
import asyncio
from contextlib import closing
from datetime import datetime, timedelta
import json
import logging
import os
import signal
import sqlite3
import time

import pytest
from websockets.asyncio.server import serve

from tests.fixtures.swing_feed.frames import encrypted, frame
from tools import swing_feed as sf, swing_feed_flow as flow, swing_feed_protocol as p

OCI = '010060'
KEY, IV = 'k'*32, 'i'*16
SESSION = dict(date='2026-12-23', open='09:00', close='15:30')
SECRETS = ('FAKEUSER', 'approval-', '9999999901', '8888888888', '7777777777', 'FAKENAME', KEY, IV)


def calendar(session=SESSION):
    return lambda at: ('2026-12-22', session, '2026-12-24')


@pytest.fixture(autouse=True)
def quick(monkeypatch, caplog):
    start = time.monotonic()
    base = datetime.fromisoformat('2026-12-23T10:00:05+09:00')
    monkeypatch.setattr(sf, 'now', lambda: base+timedelta(seconds=time.monotonic()-start))
    monkeypatch.setattr(sf, 'WAITS', (.01,))
    monkeypatch.setattr(sf, 'BEAT', .01)
    monkeypatch.setattr(sf, 'TICK', .05)
    caplog.set_level(logging.INFO, logger='swing_feed')


class Broker:
    """`script(ws, n)` runs after the n-th connection has subscribed."""
    def __init__(self, script, refuse=None, subscriptions=6):
        self.subscriptions = subscriptions
        self.script, self.refuse = script, refuse or {}
        self.subscribed, self.keys, self.pongs = [], [], 0

    async def __call__(self, ws):
        seen = []
        self.subscribed.append(seen)
        n = len(self.subscribed)
        async for raw in ws:
            message = json.loads(raw)
            tr, key = message['body']['input']['tr_id'], message['body']['input']['tr_key']
            self.keys.append(message['header']['approval_key'])
            seen.append((tr, key))
            code, text = self.refuse.get((tr, key), self.refuse.get((n, tr), self.refuse.get(tr, ('OPSP0000', 'SUBSCRIBE SUCCESS'))))
            output = dict(output=dict(key=KEY, iv=IV)) if tr == p.NOTICE else {}
            await ws.send(json.dumps(dict(header=dict(tr_id=tr, tr_key=key, encrypt='N'), body=dict(
                rt_cd='0' if code == 'OPSP0000' else '9', msg_cd=code, msg1=text, **output))))
            if len(seen) == self.subscriptions:
                await self.script(ws, n)


async def play(root, broker, until, user='FAKEUSER', approve=None, stop=None, symbols=(OCI,)):
    """Run one day against the fake until `until(latest)` holds, then stop it as systemd would."""
    issued = []

    def approval():
        issued.append(1)
        return f'approval-{len(issued)}'
    async with serve(broker, '127.0.0.1', 0) as server:
        url = f'ws://127.0.0.1:{server.sockets[0].getsockname()[1]}/tryitout'
        task = asyncio.create_task(sf.day(list(symbols), root, lambda: (approve or approval, user), url, calendar()))
        try:
            for _ in range(500):
                await asyncio.sleep(.01)
                if task.done() or until(sf.load(root/'latest.json')):
                    break
            else:
                pytest.fail('condition not reached: '+str(sf.load(root/'latest.json')))
            if not task.done():
                (stop or (lambda: os.kill(os.getpid(), signal.SIGTERM)))()
            return await asyncio.wait_for(task, 5)
        finally:
            task.cancel()


def price(latest):
    return latest.get('symbols', {}).get(OCI, {}).get('price')


def current(latest):
    return latest.get('symbols', {}).get(OCI, {}).get('receivedAt')


def test_one_day_from_subscription_to_clean_stop(tmp_path, caplog):
    seen = []

    async def script(ws, n):
        waiter = await ws.ping(b'')
        await waiter
        await ws.send('{"header":{"tr_id":"PINGPONG","datetime":"20261223100000"}}')
        for tr in (p.PRICE, p.BOOK, p.PROGRAM, p.STATUS, p.INDEX):
            await ws.send(frame(tr))
    broker = Broker(script)
    assert asyncio.run(play(tmp_path, broker, lambda v: current(v) and v['index']['KOSPI'] and not seen.append(v))) == 0
    assert broker.subscribed == [[(p.PRICE, OCI), (p.BOOK, OCI), (p.STATUS, OCI), (p.PROGRAM, OCI),
                                  (p.INDEX, '0001'), (p.NOTICE, 'FAKEUSER')]]
    live = seen[-1]
    assert live['connected'] and live['gaps'] == [] and live['symbols'][OCI]['bid1'] == 164200
    after = sf.load(tmp_path/'latest.json')
    assert (after['connected'], price(after), current(after), after['gaps']) == (False, 164300, None, [])
    assert flow.Store(tmp_path/'flows.sqlite3').latest(OCI, 'program_live', '2026-12-23') == {
        '10:00': dict(netQty=-200, netAmount=-32860000, at='2026-12-23T10:00:02+09:00')}
    assert not any(secret in caplog.text for secret in SECRETS)


def test_every_change_of_the_book_phase_is_logged(tmp_path, caplog):
    async def script(ws, n):
        for phase, expected in (('0', '0'), ('0', '0'), ('A', '0'), ('A', '164000'), ('A', '164100'), ('0', '0')):
            await ws.send(frame(p.BOOK, dict(HOUR_CLS_CODE=phase, ANTC_CNPR=expected, ANTC_CNQN='7')))
        await ws.send(frame(p.PRICE))
    assert asyncio.run(play(tmp_path, Broker(script), current)) == 0
    assert [line.split('book ')[1] for line in caplog.messages if line.startswith('book ')] == [
        f"{OCI} phase='{phase}' expected='{expected}' quantity='7'"
        for phase, expected in (('0', '0'), ('A', '0'), ('A', '164000'), ('0', '0'))]


def test_pingpong_is_answered():
    async def scenario():
        got = asyncio.get_running_loop().create_future()

        async def server(ws):
            waiting = json.dumps(dict(header=dict(tr_id='PINGPONG', datetime='20261223100000')))
            pong = await ws.ping(waiting)       # Resolves only when a pong carries the same text back.
            await ws.recv()
            await ws.send(waiting)
            await pong
            got.set_result(True)
        async with serve(server, '127.0.0.1', 0) as listener:
            from websockets import connect
            async with connect(f'ws://127.0.0.1:{listener.sockets[0].getsockname()[1]}') as ws:
                sent = []
                real = ws.pong
                ws.pong = lambda data=b'': sent.append(data) or real(data)
                task = asyncio.create_task(sf.listen(ws, sf.Feed([OCI], sf.now()), 'k', sf.plan([OCI], None), None))
                await asyncio.wait_for(got, 5)
                for _ in range(100):
                    if sent:
                        break
                    await asyncio.sleep(.01)
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                return sent
    assert json.loads(asyncio.run(scenario())[0])['header']['tr_id'] == 'PINGPONG'


def test_drop_records_a_gap_resubscribes_and_stays_stale(tmp_path):
    stale = []

    async def script(ws, n):
        await ws.send(frame(p.PRICE))
        if n == 1:
            await asyncio.sleep(.1)
            await ws.close()
        else:
            await asyncio.sleep(.2)             # Only the old trade was repeated so far.
            stale.append(sf.load(tmp_path/'latest.json'))
            await ws.send(frame(p.PRICE, dict(STCK_CNTG_HOUR='100004', ACML_VOL='1200', STCK_PRPR='164000')))
    broker = Broker(script)
    seen = []
    asyncio.run(play(tmp_path, broker, lambda v: price(v) == 164000 and not seen.append(v)))
    assert len(broker.subscribed) == 2 and broker.subscribed[0] == broker.subscribed[1]
    assert set(broker.keys) == {'approval-1'}
    assert stale[0]['connected'] and price(stale[0]) == 164300 and current(stale[0]) is None
    gap, = seen[-1]['gaps']
    assert gap['from'] < gap['to'] and current(seen[-1])


def test_key_in_use_stops_the_first_connection_of_the_day(tmp_path):
    async def script(ws, n):
        await ws.close()
    broker = Broker(script, {(1, p.PRICE): ('OPSP8996', 'ALREADY IN USE appkey')})
    with pytest.raises(sf.Stop) as stopped:
        asyncio.run(play(tmp_path, broker, lambda v: False))
    assert stopped.value.code == sf.IN_USE and 'in use' in str(stopped.value)
    assert len(broker.subscribed) == 1
    after = sf.load(tmp_path/'latest.json')
    assert after['connected'] is False and current(after) is None


@pytest.mark.parametrize('case', ['reconnect', 'restarted process'])
def test_key_in_use_later_in_the_day_waits_for_our_own_lost_connection(tmp_path, monkeypatch, caplog, case):
    """The broker may still know the connection that was lost. Held shares have no exit without prices."""
    assert 30 <= sf.IN_USE_WAIT <= 60
    monkeypatch.setattr(sf, 'IN_USE_WAIT', .05)
    first = 1 if case == 'restarted process' else 2
    if first == 1:      # killed while it was connected
        sf.save(tmp_path/'latest.json', dict(version=1, at='2026-12-23T09:59:50.000+09:00', connected=True, symbols={}))
    states = []

    async def script(ws, n):
        if n < first:
            await ws.close()
        else:
            await ws.send(frame(p.PRICE))
    refused = {(n, p.PRICE): ('OPSP8996', 'ALREADY IN USE appkey') for n in range(first, first+3)}
    broker = Broker(script, refused)
    until = lambda v: len(broker.subscribed) > first+2 and current(v) or states.append(v.get('connected')) and False  # noqa: E731
    assert asyncio.run(play(tmp_path, broker, until)) == 0
    assert len(broker.subscribed) == first+3 and set(broker.keys) == {'approval-1'}
    assert caplog.text.count('approval key in use, retry in 0.05s') == 3
    assert False in states          # meanwhile the feed says that it is disconnected, and the monitor tells the user


def test_key_in_use_after_a_first_connection_that_was_cut_early(tmp_path, monkeypatch, caplog):
    """Cut after the first subscription, before the feed was connected. The broker may still hold that connection."""
    monkeypatch.setattr(sf, 'IN_USE_WAIT', .05)

    async def script(ws, n):
        if n == 1:
            broker.subscriptions = 6
            await ws.close()
        else:
            await ws.send(frame(p.PRICE))
    broker = Broker(script, {(n, p.PRICE): ('OPSP8996', 'ALREADY IN USE appkey') for n in (2, 3)}, subscriptions=1)
    assert asyncio.run(play(tmp_path, broker, current)) == 0
    assert [len(seen) for seen in broker.subscribed] == [1, 1, 1, 6]
    assert caplog.text.count('approval key in use, retry in 0.05s') == 2


def test_rejected_approval_key_is_replaced(tmp_path):
    async def script(ws, n):
        await ws.send(frame(p.PRICE))
    broker = Broker(script, {(1, p.PRICE): ('OPSP0011', 'invalid approval : NOT FOUND')})
    asyncio.run(play(tmp_path, broker, current))
    assert broker.keys[0] == 'approval-1' and set(broker.keys[1:]) == {'approval-2'}


def test_refused_subscription(tmp_path, caplog):
    async def script(ws, n):
        await ws.send(frame(p.PRICE))
    asyncio.run(play(tmp_path, Broker(script, {p.STATUS: ('OPSP0009', 'no right')}), current))
    assert 'subscription H0STMKO0 refused OPSP0009' in caplog.text
    # Without quotes the feed must not call itself connected.
    broker = Broker(script, {p.BOOK: ('OPSP0009', 'no right')})
    states = []
    asyncio.run(play(tmp_path, broker, lambda v: states.append(v['connected']) or len(broker.subscribed) > 2))
    assert not any(states)


def test_a_refused_second_symbol_leaves_the_prices_of_the_first(tmp_path, caplog, monkeypatch):
    second, states, asked = '005850', [], []
    monkeypatch.setattr(sf, 'REFUSED_WAIT', .4)

    class Twice(Broker):
        async def __call__(self, ws):
            send = ws.send

            async def noted(raw):
                if '"H0STASP0", "tr_key": "005850"' in raw:
                    asked.append(time.monotonic())
                    if len(asked) == 2:
                        self.refuse.clear()        # the third answer is a yes
                await send(raw)
            ws.send = noted
            await super().__call__(ws)

    async def script(ws, n):
        await ws.send(frame(p.PRICE))
        await ws.send(frame(p.PRICE, dict(MKSC_SHRN_ISCD=second)))
    broker = Twice(script, {(p.BOOK, second): ('OPSP0009', 'no right')}, subscriptions=10)

    def until(latest):
        states.append((latest.get('connected'), price(latest)))
        return len(asked) >= 3 and time.monotonic()-asked[2] > .8       # nothing more is asked after a yes
    assert asyncio.run(play(tmp_path, broker, until, symbols=(OCI, second))) == 0
    assert len(broker.subscribed) == 1 and broker.subscribed[0][10:] == [(p.BOOK, second)]*2 and len(asked) == 3
    assert all(b-a >= .4 for a, b in zip(asked[1:], asked[2:])) and asked[1]-asked[0] >= .35
    connected = states[next(i for i, state in enumerate(states) if state == (True, 164300)):]
    assert set(connected) == {(True, 164300)}
    assert sf.load(tmp_path/'reconcile.json')['seq'] == 1
    assert caplog.text.count('no H0STASP0 of 005850, asked again') == 2


def test_an_unanswered_second_question_does_not_end_the_connection(tmp_path, monkeypatch):
    second, silent = '005850', []
    monkeypatch.setattr(sf, 'REFUSED_WAIT', .2)
    monkeypatch.setattr(sf, 'ANSWER', .1)

    async def script(ws, n):
        await ws.send(frame(p.PRICE))
        broker.refuse.clear()
        async for raw in ws:        # from here on the broker says nothing
            silent.append(json.loads(raw)['body']['input']['tr_id'])
    broker = Broker(script, {(p.PRICE, second): ('OPSP0009', 'x'), (p.BOOK, second): ('OPSP0009', 'x')}, subscriptions=10)
    assert asyncio.run(play(tmp_path, broker, lambda latest: len(silent) >= 3, symbols=(OCI, second))) == 0
    assert len(broker.subscribed) == 1 and set(silent) == {p.PRICE, p.BOOK}


@pytest.mark.parametrize('tr', [p.PRICE, p.BOOK])
def test_a_refused_first_symbol_ends_the_connection_at_once(tmp_path, tr):
    async def script(ws, n):
        pytest.fail('all subscriptions were sent')
    states, broker = [], Broker(script, {(tr, OCI): ('OPSP0009', 'no right')}, subscriptions=10)
    asyncio.run(play(tmp_path, broker, lambda v: states.append(v['connected']) or len(broker.subscribed) > 2, symbols=(OCI, '005850')))
    assert not any(states) and {key for seen in broker.subscribed for _, key in seen} == {OCI}


def test_fill_notice_only_asks_for_reconciliation(tmp_path, caplog):
    seen = []

    async def script(ws, n):
        await asyncio.sleep(.05)
        seen.append(sf.load(tmp_path/'reconcile.json'))
        await ws.send(encrypted(p.NOTICE, KEY, IV))
        await ws.send(encrypted(p.NOTICE, KEY, IV))         # A duplicate only asks again.
        await ws.send(encrypted(p.NOTICE, 'x'*32, IV))      # Unreadable is still a reason to look.
        await ws.send(frame(p.PRICE))
    asyncio.run(play(tmp_path, Broker(script), current))
    note = sf.load(tmp_path/'reconcile.json')
    assert (seen[0]['reason'], seen[0]['seq']) == ('gap', 1)
    assert (note['reason'], note['seq'], note['ticker']) == ('unreadable', 4, None)
    assert set(note) == {'version', 'seq', 'at', 'reason', 'ticker'}
    sf.notifier(tmp_path/'reconcile.json')('fill', OCI, sf.now())
    assert sf.load(tmp_path/'reconcile.json')['seq'] == 5
    written = ''.join(path.read_bytes().decode('latin1') for path in tmp_path.iterdir())
    assert not any(secret in written+caplog.text for secret in SECRETS)


def test_only_the_text_of_an_unread_status_is_logged(tmp_path, caplog):
    private = '^'.join(['FAKEUSER', '9999999901', '8888888888'])

    async def script(ws, n):
        for tr in p.LAYOUT:
            if tr != p.STATUS:
                await ws.send(f'0|{tr}|001|{private}')                      # refused, each of them
                await ws.send(f'1|{tr}|001|{private}')
        await ws.send(f'0|OTHER|001|H0STMKO0|{private}')
        await ws.send(f'{p.STATUS}|{private}')
        await ws.send('{"header":{"tr_id":"H0STMKO0","tr_key":"FAKEUSER"}, "approval-x"')
        await ws.send(encrypted(p.NOTICE, 'x'*32, IV))
        await ws.send(f'0|{p.STATUS}|001|{OCI}^N^first\n'+'z'*300)
        await ws.send(frame(p.STATUS, dict(VI_CLS_CODE='7', TR_SUSP_REAS_CNTT='second')))
        await ws.send(frame(p.STATUS, dict(TR_SUSP_REAS_CNTT='third')))     # read well
        await ws.send(frame(p.PRICE))
    asyncio.run(play(tmp_path, Broker(script), current))
    lines = [line for line in caplog.messages if line.startswith('unread')]
    assert len(lines) == 2 and lines[0].startswith("unread H0STMKO0: 3 fields, 330 characters, '0|H0STMKO0|001|010060^N^first\\nzz")
    assert lines[0].count('z') == 200-len('0|H0STMKO0|001|010060^N^first\n') and 'second' in lines[1] and '11 fields' in lines[1]
    assert not any(secret in caplog.text for secret in SECRETS)


def test_silence_is_an_outage(tmp_path, monkeypatch):
    monkeypatch.setattr(sf, 'SILENCE', .2)

    async def script(ws, n):
        await ws.send(frame(p.PRICE))
    broker = Broker(script)
    asyncio.run(play(tmp_path, broker, lambda v: any(gap['to'] for gap in v.get('gaps', []))))
    assert len(broker.subscribed) >= 2


def test_unanswered_subscription_is_retried(tmp_path, monkeypatch):
    monkeypatch.setattr(sf, 'ANSWER', .1)
    connections = []

    async def mute(ws):
        connections.append(1)
        await ws.wait_closed()
    asyncio.run(play(tmp_path, mute, lambda v: len(connections) > 1))
    after = sf.load(tmp_path/'latest.json')
    assert after['connected'] is False and len(after['gaps']) == 1


def test_market_closed_touches_neither_login_nor_network(tmp_path):
    def forbidden():
        raise AssertionError('login')
    sf.save(tmp_path/'latest.json', dict(at='2026-12-22T15:30:00+09:00', connected=True))
    assert asyncio.run(sf.day([OCI], tmp_path, forbidden, 'ws://127.0.0.1:1', calendar(None))) == 0
    after = sf.load(tmp_path/'latest.json')
    assert after['connected'] is False and price(after) is None and after['at'][:10] == '2026-12-23'
    # After the session, today's last picture is kept.
    early = dict(SESSION, open='07:00', close='09:00')
    sf.save(tmp_path/'latest.json', dict(after, kept=True))
    assert asyncio.run(sf.day([OCI], tmp_path, forbidden, 'ws://127.0.0.1:1', calendar(early))) == 0
    assert sf.load(tmp_path/'latest.json')['kept']


def test_ends_by_itself_after_the_session(tmp_path):
    async def script(ws, n):
        await ws.send(frame(p.PRICE))
    sf_calendar = dict(SESSION, close='09:45')      # Closes 15 minutes before the fake clock.

    async def scenario():
        async with serve(Broker(script, subscriptions=5), '127.0.0.1', 0) as server:
            url = f'ws://127.0.0.1:{server.sockets[0].getsockname()[1]}'
            return await asyncio.wait_for(sf.day([OCI], tmp_path, lambda: (lambda: 'approval-1', None), url,
                                                 calendar(sf_calendar)), 10)
    sf.AFTER, keep = timedelta(minutes=15, seconds=6), sf.AFTER
    try:
        assert asyncio.run(scenario()) == 0
    finally:
        sf.AFTER = keep
    after = sf.load(tmp_path/'latest.json')
    assert price(after) == 164300 and not after['connected'] and after['gaps'] == []


def test_approval_errors_are_sorted_and_silent():
    class Kis:
        app_key, app_secret = 'FAKE-APP', 'FAKE-SECRET'

        def __init__(self, answer):
            self.answer = answer

        def _get_json(self, request):
            assert request.full_url.endswith('/oauth2/Approval') and request.get_method() == 'POST'
            if isinstance(self.answer, Exception):
                raise self.answer
            return self.answer
    assert sf.approval(Kis(dict(approval_key='approval-1'))) == 'approval-1'
    for answer, kind in ((sf.h.KISHTTPError(403, 'EGW00105'), sf.Stop), (sf.h.KISHTTPError(403, 'EGW00133'), sf.Retry),
                         (sf.h.KISHTTPError(403, 'UNKNOWN'), sf.Retry), (sf.h.KISHTTPError(401, 'UNKNOWN'), sf.Retry),
                         (sf.h.KISHTTPError(500, 'EGW00300'), sf.Retry), (ValueError('KIS_TRANSPORT_FAILED'), sf.Retry),
                         ({}, sf.Retry), (dict(approval_key=''), sf.Retry)):
        with pytest.raises(kind) as caught:
            sf.approval(Kis(answer))
        assert 'FAKE' not in str(caught.value)


def test_command_line_exit_codes(tmp_path, monkeypatch, caplog):
    import fcntl
    monkeypatch.setattr(sf, 'ROOT', tmp_path)
    monkeypatch.setattr(sf.flow, 'client', lambda: (_ for _ in ()).throw(FileNotFoundError('/home/x/secret')))
    monkeypatch.setattr(sf.day, '__defaults__', (sf.credentials, 'ws://127.0.0.1:1', calendar()))
    assert sf.main(['run', '--symbols', OCI]) == sf.SETUP
    assert sf.main(['flows', '--symbols', OCI]) == sf.SETUP
    assert 'credentials unavailable' in caplog.text and 'secret' not in caplog.text
    with (tmp_path/'collector.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        assert sf.main(['run', '--symbols', OCI]) == sf.RUNNING
    with pytest.raises(SystemExit) as usage:
        sf.main(['run', '--symbols', 'OCI'])
    assert usage.value.code == 2
    with pytest.raises(sf.Stop) as many:
        sf.plan([f'{n:06d}' for n in range(10)], 'FAKEUSER')
    assert many.value.code == sf.SETUP


def test_disk_failure_is_logged_once_and_recovers(tmp_path, monkeypatch, caplog):
    async def script(ws, n):
        await ws.send(frame(p.PRICE))
    real, fails = sf.save, []

    def flaky(path, value):
        if path.name == 'latest.json' and len(fails) < 5:
            fails.append(1)
            raise OSError('/private/path full')
        real(path, value)
    monkeypatch.setattr(sf, 'save', flaky)
    asyncio.run(play(tmp_path, Broker(script), current))
    assert caplog.text.count('cannot write') == 1 and '/private' not in caplog.text


def test_flow_store_is_its_own_file(tmp_path):
    async def script(ws, n):
        await ws.send(frame(p.PRICE))
    asyncio.run(play(tmp_path, Broker(script), current))
    assert {path.name for path in tmp_path.iterdir()} == {'latest.json', 'flows.sqlite3', 'reconcile.json'}
    with closing(sqlite3.connect(tmp_path/'flows.sqlite3')) as db:
        assert db.execute('PRAGMA application_id').fetchone()[0] == flow.APP
    assert sf.ROOT.name == 'prism-feed'


def test_wrong_subscription_reply_does_not_confirm_the_book(tmp_path, monkeypatch):
    monkeypatch.setattr(sf, 'ANSWER', .15)
    seen = []

    async def mismatch(ws):
        seen.append(True)
        async for raw in ws:
            await ws.send(json.dumps(dict(header=dict(tr_id=p.PRICE, tr_key=OCI), body=dict(rt_cd='0'))))

    states = []
    asyncio.run(play(tmp_path, mismatch, lambda v: states.append(v.get('connected')) or len(seen) > 1))
    assert not any(states)


def test_rest_reader_uses_public_quotes_only(tmp_path):
    from swing_insight.kis_minutes import KISMinuteClient
    from io import BytesIO
    paths = []

    def fake(req, timeout):
        assert req.get_method() == 'GET'
        paths.append(req.selector.split('?')[0])
        if paths[-1].endswith('/investor-trend-estimate'):
            return BytesIO(b'{"rt_cd":"0","output2":[{"bsop_hour_gb":"1","frgn_fake_ntby_qty":"40","orgn_fake_ntby_qty":"0"}]}')
        return BytesIO(b'{"rt_cd":"0","output":[]}')
    kis = KISMinuteClient(app_key='fake', app_secret='fake', access_token='fake', opener=fake, sleeper=lambda _: None)
    store = flow.Store(tmp_path/'flows.sqlite3')
    assert flow.collect(flow.reader(kis), store, [OCI], sf.now, calendar()) == 0
    assert paths == ['/uapi/domestic-stock/v1/quotations/'+name
                     for name in ('program-trade-by-stock', 'investor-trend-estimate')]
    assert store.latest(OCI, 'investor_estimate', '2026-12-23')['1']['institutionQty'] is None
