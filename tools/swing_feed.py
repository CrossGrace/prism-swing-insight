"""Realtime market collector: one KIS websocket, latest.json and the flow store. Never sends an order.

    python -B -m tools.swing_feed run      # one trading day, then exits
    python -B -m tools.swing_feed flows    # one round of REST investor and program flows

Exit codes: 0 finished or stopped on request, 1 fault (safe to restart), 2 usage, 3 the approval key is in use
by another client at the first connection of the day, 4 another collector is running, 5 login refused, 6 setup is incomplete.
Codes 2-6 need a person, so a service manager must not restart on them.
"""
import argparse
import asyncio
from datetime import datetime, timedelta
import fcntl
import json
import inspect
import logging
import os
from pathlib import Path
import re
import signal
import sqlite3
import sys
from urllib.request import Request

from mi_service.store import KST, decode
from tools.swing_session import watchdog
from tools import swing_feed_flow as flow, swing_feed_protocol as p, swing_health as h
from tools.swing_feed_state import INDEXES, Feed, iso, load, save
from tools.watch_prices import BASE_URL

ROOT = Path.home()/'.local/state/prism-feed'
URL = 'ws://ops.koreainvestment.com:21000/tryitout'     # As in trading/config/kis_devlp.yaml.example.
IN_USE, RUNNING, REFUSED, SETUP = 3, 4, 5, 6
LIMIT = 40              # Subscriptions per connection, as in trading/kis_auth.py.
BEAT = .5               # Seconds between writes of latest.json.
TICK = 5                # Seconds between liveness checks while nothing arrives.
SILENCE = 60            # No frame at all, not even PINGPONG, for this long is an outage.
REFUSED_WAIT = 300      # Seconds until a refused price or quote of another symbol than the first is asked for again.
ANSWER = 15             # Longest wait for all subscriptions to be answered.
WAITS = (1, 2, 4, 8, 15, 30)
IN_USE_WAIT = 45        # Seconds until the broker is asked again whether it has dropped our lost connection.
BEFORE, AFTER = timedelta(minutes=60), timedelta(minutes=15)

log = logging.getLogger('swing_feed')


class Stop(Exception):
    """Ends the collector on purpose with an exit code and a reason that is safe to print."""
    def __init__(self, code, reason):
        super().__init__(reason)
        self.code = code


class Retry(Exception):
    """This connection is no use. Try again after a pause."""


class KeyRejected(Retry):
    pass


class KeyInUse(Retry):
    pass


def now():
    return datetime.now(KST)


# ----------------------------------------------------------------- credentials

def broker():
    try:
        return flow.client()
    except (OSError, KeyError, ValueError):
        raise Stop(SETUP, 'credentials unavailable') from None


def credentials():
    """(approval function, HTS ID or None). Values stay in memory and are never logged."""
    kis = broker()
    # The loader above has checked the owner and mode of this file. It does not return the HTS ID.
    user = decode((Path.home()/'.config/prism-kis/kis_devlp.yaml').read_bytes()).get('my_htsid')
    return lambda: approval(kis), user if re.fullmatch('[A-Za-z0-9_@.-]{1,40}', str(user or '')) else None


def approval(kis):
    request = Request(BASE_URL+'/oauth2/Approval', method='POST',
                      headers={'content-type': 'application/json; charset=utf-8'},
                      data=json.dumps(dict(grant_type='client_credentials', appkey=kis.app_key,
                                           secretkey=kis.app_secret)).encode())
    try:
        key = kis._get_json(request).get('approval_key')
    except h.KISHTTPError as exc:
        # EGW00133 is the one-per-minute issue limit, not a refusal. Without a broker code a firewall may have answered.
        if exc.status in (401, 403) and h.broker_code(exc.code) not in ('EGW00133', 'UNKNOWN'):
            raise Stop(REFUSED, 'login refused '+h.broker_code(exc.code)) from None
        raise Retry('approval '+h.broker_code(exc.code)) from None
    except ValueError:
        raise Retry('approval unavailable') from None
    if not isinstance(key, str) or not key:
        raise Retry('approval empty')
    return key


# ------------------------------------------------------------------ connection

def plan(symbols, user):
    """(needed, optional) subscriptions. Prices and quotes must work, the rest may be missing."""
    needed = [(tr, code) for code in symbols for tr in (p.PRICE, p.BOOK)]
    optional = [(tr, code) for code in symbols for tr in (p.STATUS, p.PROGRAM)]
    optional += [(p.INDEX, key) for key in INDEXES] + ([(p.NOTICE, user)] if user else [])
    if len(needed+optional) > LIMIT:
        raise Stop(SETUP, f'more than {LIMIT} subscriptions')
    return needed, optional


def auction(feed, code):
    """The market phase and whether an expected price came with it. The log keeps every change of the two."""
    seen = feed.symbols.get(code, {}).get('auction')
    return seen and (seen['phase'], seen['price'] is None)


def unread(raw):
    """Keep the text of a status frame that was not understood. It is public market data. No other TR may come here."""
    parts = raw.split('|', 3)
    if len(parts) > 1 and parts[1] == p.STATUS:
        log.warning('unread %s: %d fields, %d characters, %r', p.STATUS, parts[-1].count('^')+1, len(raw), raw[:200])


async def listen(ws, feed, key, wanted, notify):
    """Subscribe one by one, then read until the connection fails. `feed.connected` needs the needed ones.

    Only the first symbol is worth a new connection. A refused price or quote of another one is asked for again on this
    connection, so that the prices of the first go on meanwhile.
    """
    needed, optional = wanted
    waiting, refused, again = needed+optional, [], False
    secret, started = None, now()
    await ws.send(p.subscription(key, *waiting[0]))
    while True:
        try:
            raw = await asyncio.wait_for(ws.recv(), TICK)
        except (TimeoutError, asyncio.TimeoutError):
            raw = None
        at = now()
        if refused and not waiting and at-started > timedelta(seconds=REFUSED_WAIT):
            waiting, refused, started, again = refused, [], at, True
            await ws.send(p.subscription(key, *waiting[0]))
        # Wall-clock time, so a PC that slept is noticed on waking.
        if raw is None or waiting:
            if waiting and at-started > timedelta(seconds=ANSWER):
                if not again:
                    raise Retry('subscription not answered')
                waiting, refused = [], refused+waiting[1:]+waiting[:1]      # later once more, this one last
            if raw is None:
                if at-feed.heard > timedelta(seconds=SILENCE):
                    raise Retry('silent')
                continue
        if isinstance(raw, bytes):
            raw = raw.decode('utf-8', 'replace')
        feed.heard = at
        try:
            if raw[:1] in ('0', '1'):
                tr, rows = p.records(raw, secret)
                if tr == p.NOTICE:
                    for row in rows:
                        notify('fill' if row['filled'] == '2' else 'order', row['key'], at)
                else:
                    ignored = False
                    for row in rows:
                        before = auction(feed, row['key'])
                        ignored = feed.apply(tr, row, at) or ignored
                        if tr == p.BOOK and auction(feed, row['key']) != before:
                            log.info('book %s phase=%.4r expected=%.12r quantity=%.12r',
                                     *(row[name] for name in ('key', 'phase', 'expected', 'expectedQty')))
                        if tr == p.STATUS and row["key"] in feed.symbols:
                            log.info('status %s vi=%.4r halted=%.4r operation=%.6r',
                                     *(row[name] for name in ('key', 'vi', 'halted', 'operation')))
                    if tr == p.STATUS and ignored:
                        unread(raw)
                continue
            answer = p.control(raw, waiting[0] if waiting else None)
        except p.Malformed as exc:
            feed.malformed(exc.tr, at)
            if exc.tr == p.STATUS:
                unread(raw)
            if exc.tr == p.NOTICE:
                notify('unreadable', None, at)      # Something happened to an order. Go and look.
            continue
        if answer['tr'] == 'PINGPONG':
            await ws.pong(raw)
        elif answer['inUse']:
            raise KeyInUse('approval key in use')
        elif answer['badKey']:
            raise KeyRejected('approval key rejected')
        elif not waiting or not answer['matches']:
            log.warning('control message %s', answer['code'])
        else:
            tr, code = waiting.pop(0)
            if not answer['ok']:
                log.warning('subscription %s refused %s', tr, answer['code'])
                if tr in (p.PRICE, p.BOOK):
                    if code == needed[0][1]:
                        raise Retry('needed subscription refused')
                    log.warning('no %s of %s, asked again in %ss', tr, code, REFUSED_WAIT)
                    refused.append((tr, code))
            elif tr == p.NOTICE:
                secret = answer['secret']
            if len(waiting) == len(optional) and not again:
                feed.connect(at)
                log.info('connected')
                notify('gap', None, at)             # Notices may have been missed while away.
            if waiting:
                await ws.send(p.subscription(key, *waiting[0]))


async def collect(feed, wanted, approve, notify, url, known=False):
    """Keep one connection open. Ends only by Stop, cancellation or a bug.

    `known`: a collector was already running today, or a connection of this one was open and then lost. If the key is in
    use then, it may be our own lost connection, which the broker has not dropped yet. Giving up would leave held shares
    without prices for the rest of the day. Another client is still noticed: the feed stays disconnected, and the alert
    monitor says so. Only a key that is taken in the first answer of the day's first connection ends the collector.
    """
    from websockets import connect
    from websockets.exceptions import WebSocketException
    # Recent websockets releases otherwise send the approval key via environment proxies.
    options = {'proxy': None} if 'proxy' in inspect.signature(connect).parameters else {}
    key, failures, opened = None, 0, False
    while True:
        try:
            if key is None:
                key = await asyncio.to_thread(approve)
            async with connect(url, open_timeout=10, close_timeout=2, **options) as ws:
                opened = True
                await listen(ws, feed, key, wanted, notify)
        except (Retry, OSError, WebSocketException, TimeoutError, asyncio.TimeoutError) as exc:
            if isinstance(exc, KeyRejected):
                key = None
            known = known or feed.connected or opened and not isinstance(exc, KeyInUse)
            if isinstance(exc, KeyInUse) and not known:
                raise Stop(IN_USE, 'approval key in use by another client') from None
            pause = IN_USE_WAIT if isinstance(exc, KeyInUse) else None
            failures = 0 if feed.connected else failures+1
            reason = str(exc) if isinstance(exc, Retry) else type(exc).__name__
        feed.disconnect()
        wait = pause or WAITS[min(failures, len(WAITS)-1)]
        log.warning('outage: %s, retry in %ss', reason, wait)
        await asyncio.sleep(wait)


# ------------------------------------------------------------------------- day

def notifier(path):
    """reconcile.json: a counter that says "compare with the broker now". It carries no fill data."""
    count = load(path).get('seq')
    count = count if type(count) is int else 0

    def notify(reason, ticker, at):
        nonlocal count
        count += 1
        ticker = ticker if re.fullmatch('[0-9A-Z]{6}', ticker or '') else None
        save(path, dict(version=1, seq=count, at=iso(at), reason=reason, ticker=ticker))
    return notify


async def beat(feed, path, store, until):
    """Write latest.json twice a second and one program observation per minute, until the day ends."""
    minutes, failing, told = {}, False, set()
    while now() < until:
        at = now()
        try:
            save(path, feed.snapshot(at))
            watchdog()
            for code, row in feed.symbols.items():
                program = row['program']
                slot = program and program['at'][11:16]
                if slot and slot != minutes.get(code):
                    await asyncio.to_thread(store.add, code, 'program_live',
                                            [(program['at'][:10], slot, program)], at, 'derived')
                    minutes[code] = slot
            failing = False
        except (OSError, sqlite3.Error) as exc:
            # Readers see `at` standing still. Keep trying, but log once.
            if not failing:
                log.error('cannot write: %s', type(exc).__name__)
            failing = True
        for name in feed.dropped.keys()-told:
            told.add(name)
            log.warning('ignoring %s: %s', *name)
        await asyncio.sleep(BEAT)


async def day(symbols, root, login=credentials, url=URL, calendar=h.calendar_info):
    at, path = now(), root/'latest.json'
    _, session, _ = calendar(at)
    previous = load(path)
    today = at.date().isoformat()
    if session:
        opened, closed = (datetime.fromisoformat(f'{today}T{session[name]}+09:00') for name in ('open', 'close'))
    if session is None or at >= closed+AFTER:
        if str(previous.get('at', ''))[:10] != today:
            save(path, Feed(symbols, at).snapshot(at))
        log.info('market closed')
        return 0
    approve, user = login()
    import websockets       # noqa: F401  Fail before connecting, not at the first encrypted notice.
    if user:
        import Crypto.Cipher.AES        # noqa: F401
    wanted = plan(symbols, user)
    if not user:
        log.warning('no HTS ID configured: fill notices are off')
    store = flow.Store(root/'flows.sqlite3')
    feed = Feed(symbols, at, previous)
    feed.session = session

    async def work():
        await asyncio.sleep(max(0, (opened-BEFORE-now()).total_seconds()))
        feed.heard = now()
        await collect(feed, wanted, approve, notifier(root/'reconcile.json') if user else lambda *_: None, url,
                      known=str(previous.get('at', ''))[:10] == today)

    stopped = asyncio.Event()
    loop = asyncio.get_running_loop()
    for name in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(name, stopped.set)
    tasks = [asyncio.create_task(job) for job in (work(), beat(feed, path, store, closed+AFTER), stopped.wait())]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
        log.info('finished')
        return 0
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        feed.close()
        save(path, feed.snapshot(now()))
        if feed.dropped:
            log.warning('ignored records: %s', {' '.join(name): count for name, count in feed.dropped.items()})


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=('run', 'flows'))
    parser.add_argument('--symbols', nargs='+', help='default: the local watchlist')
    args = parser.parse_args(argv)
    if args.symbols and not all(re.fullmatch('[0-9]{6}', code) for code in args.symbols):
        parser.error('symbols must be six digits')
    logging.basicConfig(level=logging.INFO, format='%(name)s %(levelname)s %(message)s')
    logging.getLogger('websockets').setLevel(logging.WARNING)       # Its debug log prints the approval key.
    os.umask(0o077)
    try:
        ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
        try:
            symbols = list(dict.fromkeys(args.symbols or sorted(h.watch.active())))
        except ValueError:
            raise Stop(SETUP, 'watchlist unavailable') from None
        if not symbols:
            raise Stop(SETUP, 'empty watchlist')
        if args.command == 'flows':
            store = flow.Store(ROOT/'flows.sqlite3')
            return int(bool(flow.collect(flow.reader(broker()), store, symbols, now)))
        with (ROOT/'collector.lock').open('a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Stop(RUNNING, 'another collector is running') from None
            return asyncio.run(day(symbols, ROOT))
    except Stop as exc:
        log.error('stopped: %s', exc)
        return exc.code
    except ImportError as exc:
        log.error('stopped: missing package %s', exc.name)
        return SETUP
    except (KeyError, TypeError, ValueError, OSError, sqlite3.Error) as exc:
        log.error('stopped: %s', type(exc).__name__)
        return 1


if __name__ == '__main__':
    sys.exit(main())
