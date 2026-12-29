"""Several live stocks in one process with one broker login. Never imported while OCI is the only one.

Each stock keeps its own Executor, ledger and approval. Only three things are shared: the login, one look at the account
per pass, and the total loss limit.
"""
from datetime import timedelta
import fcntl
import os
import time
from time import monotonic

from tools import swing_health as h, swing_live_executor as live
from tools.swing_live_approval import invalidate, killed
from tools.swing_live_kis import KisBroker, daily_rows, own_orders
from tools.swing_live_ledger import LIVE, Stopped, control, exposed
from tools.swing_live_policy import Config, minutes
from tools.swing_live_a1 import holds, rebased
from tools.swing_live_symbols import NAMES, base_of, config, given, history

# Whether one inquiry without a symbol lists the orders of all stocks. The real account has not confirmed it yet. A list
# that leaves out an order could make a lost order look never sent, so until then every stock is asked for by itself.
TOGETHER = False
AGAIN = timedelta(minutes=1)        # before another try with a stock whose executor could not be created
LATER = timedelta(seconds=10)       # before another look at a stock that waits for its GO. It reads every day of its ledger.
FRESH = 5                           # seconds for which another stock may use an answer. An unanswered order counts them.


class Reading:
    """One look at the account: order list, balance, order list again. Every stock gets the same three answers in this order.

    So the second list a stock sees was read after the balance it saw. A stock that asks for more than that, for example
    before a sale, starts a new look. A new pass, an order, a cancel and a few slow seconds end it as well.
    """

    def __init__(self, first, tickers=()):
        self.first, self.tickers = first, tickers       # those that ask. run() sets them before every pass.
        self.end()

    def end(self):
        self.answers, self.seen, self.began = [], {}, monotonic()

    def take(self, ticker, place, read):
        if len(self.answers) == place:
            self.answers.append(read())     # a failed inquiry leaves nothing behind and can be repeated
        self.seen[ticker] = place+1
        return self.answers[place]

    def rows(self, ticker, day):
        def read():
            get = self.first._paged(self.first._get_once)
            return [row for one in (('',) if TOGETHER else self.tickers) for row in daily_rows(get, day, one)]
        seen = self.seen.get(ticker, 0)
        if seen not in (0, 2) or not seen and monotonic()-self.began > FRESH:
            self.end()
        return self.take(ticker, 2 if seen == 2 else 0, read)

    def balance(self, ticker):
        """The shared balance only between the two lists. The last check before a sale always asks the broker."""
        return self.take(ticker, 1, self.first.balance) if self.seen.get(ticker) == 1 else self.first.balance()


class StockBroker(KisBroker):
    """One stock over the connection of the first broker."""

    def __init__(self, first, ticker, reading):
        self.ticker, self.reading = ticker, reading
        self._api, self.ids, self.day = first._api, first.ids, first.day
        self.hurry, self._paged = first.hurry, first._paged     # their state belongs to that connection

    def orders_once(self, day):
        self._account()
        return own_orders(self.reading.rows(self.ticker, day), self.ticker, day)

    def holdings(self):
        self._account()
        return self.held(self.reading.balance(self.ticker))

    def submit(self, side, limit, qty):
        self.reading.end()
        try:
            return super().submit(side, limit, qty)
        finally:
            self.reading.end()

    def cancel(self, ref, side, qty):
        try:
            return super().cancel(ref, side, qty)
        finally:
            self.reading.end()


class Group:
    """The total loss limit of all stocks together, also of those that are sold out."""

    def __init__(self, root, clock):
        self.root, self.clock = root, clock
        self.executors, self.known, self.reached = {}, {}, set()
        self.unread = set()     # stocks whose last day is missing from the sum, so nobody else buys
        for ticker in NAMES:
            self.load(ticker)

    def load(self, ticker):
        root = config(ticker, self.root).root
        self.unread.discard(ticker)
        try:
            last, reached = history(root, self.clock)
        except Exception:
            self.unread.add(ticker)     # its executor reports what is wrong
            if ticker in self.known:
                return      # that is newer than the last day that can be read
            try:
                last, reached = history(root, self.clock, strict=False)
            except Exception:
                return
        self.reached.update(reached)
        if last:
            self.known[ticker] = last

    def states(self):
        out = dict(self.known)
        out.update({ticker: ex.s for ticker, ex in self.executors.items() if ex.s.session})
        return out

    def price(self, ticker, session, feed):
        """The last trade of today, however old. Yesterday's price without one, or if it cannot be true.

        None before the stock has begun its day: the price in its last session is that of the day before yesterday.
        """
        prior = session['priorClose']
        try:
            q = feed['symbols'][ticker]
            if live.same_day(q['tradeAt'], self.clock()) and type(q['price']) is int and abs(q['price']-prior)*10 <= 3*prior:
                return q['price']
        except (TypeError, KeyError, ValueError):
            pass
        return prior if session['date'] == self.clock().date().isoformat() else None

    def doubtful(self, ticker, s, feed):
        """Whether a split of today may hide in the price of shares of A1 or R10: no base price yet, or one its executor has not judged."""
        today, close = self.clock().date().isoformat(), s.session['priorClose']
        if not holds(s.position) or rebased(s) or s.position['entry'] == today:
            return False
        if s.session['date'] == today and 'REBASED' in s.hits:
            return False
        try:
            q = feed['symbols'][ticker]
            base = live.same_day(q['tradeAt'], self.clock()) and live.base_price(q['price'], q.get('changePct'))
        except (TypeError, KeyError, ValueError):
            base = None
        return not base or bool(s.session.get('guessedClose')) or live.far(base, close)

    def lost(self, base, cfg):
        """Once one stock has reached it, every other one of the group has reached it too. None if a price is unknown."""
        known = self.states()
        states = {ticker: s for ticker, s in known.items() if base_of(s.session) == base}
        if base in self.reached or any('TOTAL' in s.hits for s in states.values()):
            return True
        feed = control(cfg.feed)
        # Shares of A1 or R10 that were kept when this base was made count from their value of that moment, whatever base they have.
        beside = {ticker: since for s in states.values() for ticker, since in s.session.get('beside', {}).items()}
        states.update({ticker: known.get(ticker) for ticker in beside})
        if None in (*beside.values(), *states.values()) or any(self.doubtful(ticker, s, feed) for ticker, s in states.items()):
            return None
        # After a split nobody knows what the shares of A1 or R10 are worth. They count with the last price before it.
        prices = {ticker: s.frozen if rebased(s) else self.price(ticker, s.session, feed) for ticker, s in states.items() if s.position}
        if None in prices.values():
            return None
        total = sum(s.realized+s.worth(prices.get(ticker))-beside.get(ticker, s.session['totalFrom']) for ticker, s in states.items())
        return total <= -base*cfg.total_loss_pct/100


class StockExecutor(live.Executor):
    batch = 1       # so that a stock with shares never waits for the ladders of the others

    def __init__(self, cfg, group, broker, **more):
        self.group = group
        super().__init__(cfg, LIVE, broker, **more)

    def stored(self, now):
        if self.cfg.ticker == Config.ticker:
            return super().stored(now)
        try:
            from tools.swing_preflight import anchor
            return anchor(self.calendar(now)[0], now, self.cfg.ticker)
        except Exception:
            raise ValueError('store') from None     # begin() goes on without it

    def buy_blocks(self, minute):
        return super().buy_blocks(minute)+['OTHER_RECORD']*bool(self.group.unread-{self.cfg.ticker})

    def lost(self, total):
        together = None
        try:
            together = self.group.lost(self.total_base(self.s.session), self.cfg)
        except Exception as exc:
            self.note('group_error', error=type(exc).__name__)      # must not hold back a sale
        return super().lost(total) if together is None else together


def failed(cfg, clock, exc):
    """Say that no executor runs for this stock. Figures it published today stay and only show their age."""
    print(cfg.name, '실행기를 시작하지 못했습니다.', type(exc).__name__, flush=True)
    try:
        path = cfg.root/clock().date().isoformat()/'status.json'
        published = control(path) or {}
        if not published or published.get('failing') is True:
            live.report_failure(cfg, clock, exc=exc)
        elif isinstance(exc, Stopped):
            live.save(path, dict(published, cause=exc.cause))
    except Exception as error:
        print(cfg.name, '상태를 기록하지 못했습니다.', type(error).__name__, flush=True)


def wanted(cfg, now, clock):
    """Shares or orders need an executor at any time. Without them it takes today's approval and GO."""
    if killed(cfg.root):
        invalidate(cfg.root, now, 'KILL_SWITCH')
    folder = cfg.root/now.date().isoformat()
    return bool(live.approval(folder, now, cfg.ticker) and live.preflight(now, cfg.root)
                or exposed(cfg.root, folder.name, clock))


def needed(cfg, now, clock):
    try:
        return wanted(cfg, now, clock)
    except Exception:
        return True     # its records are damaged, and nobody follows its shares either


def run(cfgs, clock):
    """`cfgs` as from taking_part(): OCI comes first, and its lock also stands for the whole process."""
    from tools.swing_alert import check
    from tools.swing_session import watchdog
    opened, close = minutes(h.calendar_info(clock())[1])
    waiting, running, ended, locks = {cfg.ticker: (cfg, None) for cfg in cfgs}, {}, [], {}
    first = reading = group = None

    def lock(cfg):
        if cfg.ticker not in locks:
            cfg.root.mkdir(mode=0o700, parents=True, exist_ok=True)
            file = (cfg.root/'run.lock').open('a')
            try:
                fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BaseException:
                file.close()
                raise
            locks[cfg.ticker] = file

    try:
        lock(cfgs[0])
        while waiting or running:
            now = clock()
            minute = now.hour*60+now.minute
            for ticker, (cfg, retry) in list(waiting.items()):
                if minute >= close:
                    del waiting[ticker]
                    ended.append(False)
                    continue
                if retry and now < retry:
                    continue
                try:
                    want = wanted(cfg, now, clock)
                    if want:
                        lock(cfg)
                    if group and ticker in group.unread:
                        group.load(ticker)
                except Exception as exc:
                    if not isinstance(exc, BlockingIOError):        # a command at work on this stock reports for itself
                        failed(cfg, clock, exc)
                    waiting[ticker] = cfg, now+AGAIN
                    continue
                if not want:
                    if minute >= opened:
                        del waiting[ticker]
                    else:
                        waiting[ticker] = cfg, now+LATER
                    continue
                if first is None:       # one login for all. If it fails, nothing can run, and the service starts again.
                    try:
                        first = KisBroker(Config.ticker)
                    except Exception as exc:
                        for other, _ in waiting.values():
                            if other is cfg or needed(other, now, clock):
                                failed(other, clock, exc)
                        raise
                    first.enable_watchdog()
                    reading, group = Reading(first), Group(cfgs[0].root, clock)
                try:
                    broker = StockBroker(first, ticker, reading)
                    group.load(ticker)
                    ex = StockExecutor(cfg, group, broker, clock=clock, calendar=h.calendar_info, alert=check)
                    broker.authorize = ex.authorized
                except Exception as exc:
                    failed(cfg, clock, exc)
                    waiting[ticker] = cfg, now+AGAIN
                    continue
                del waiting[ticker]
                running[ticker] = group.executors[ticker] = ex
                print(ex.day, cfg.name, '실전 모드입니다. 당일 승인과 장전 GO가 없으면 기존 보유분만 관리합니다.', flush=True)
            if reading:
                reading.end()
                reading.tickers = list(running)
            for ticker, ex in sorted(running.items(), key=lambda item: (not item[1].s.qty, list(NAMES).index(item[0]))):
                try:
                    done = ex.step()
                except Exception as exc:
                    # Its own ledger cannot be read or written any more. The others go on.
                    failed(ex.cfg, clock, exc)
                    if ex.s.session:
                        group.known[ticker] = ex.s
                    group.unread.add(ticker)        # nobody follows its orders until it runs again
                    del running[ticker], group.executors[ticker]
                    waiting[ticker] = ex.cfg, clock()+AGAIN
                    done = False
                if done:
                    del running[ticker]
                    ended.append(bool(ex.s.ended and not ex.s.halt))
                watchdog()
            if waiting or running:
                watchdog()
                time.sleep(cfgs[0].interval)
    finally:
        for file in locks.values():
            file.close()
    if not ended:
        raise SystemExit('신규 매수에는 오늘 승인과 장전 판정 GO가 필요합니다.')
    return 0 if all(ended) else 3


def prepare(cfgs, clock):
    """Fix the amount of the day for every approved stock, one after the other. One refusal does not stop the others."""
    first, unread, refused, day = None, False, False, clock().date().isoformat()

    def refuse(cfg, exc):
        nonlocal refused
        refused = True
        print(cfg.name, exc if isinstance(exc, SystemExit) else '준비하지 못했습니다. '+type(exc).__name__, flush=True)
    for cfg in cfgs:
        if os.path.lexists(cfg.root/day/'arm.json') or not given(cfg.root):
            continue
        try:
            cfg = live.preparable(cfg, clock)
            if live.system_ready(clock(), cfg.root, cfg.policy) is not True:
                raise SystemExit('시스템 정상 확인이 필요합니다.')
        except (SystemExit, Exception) as exc:
            refuse(cfg, exc)
            continue
        if first is None:
            try:
                first = KisBroker(Config.ticker)
            except (OSError, ValueError) as exc:
                if not live.retryable_inquiry(exc):
                    raise
                return os.EX_TEMPFAIL
        try:
            broker = StockBroker(first, cfg.ticker, Reading(first, [cfg.ticker]))
            code = live.confirm(cfg, broker, cfg.policy, clock=clock, calendar=h.calendar_info, action='prepare',
                                others=[other for other in cfgs if other.ticker != cfg.ticker])
            unread = unread or code == os.EX_TEMPFAIL
        except (SystemExit, Exception) as exc:
            refuse(cfg, exc)
    return os.EX_TEMPFAIL if unread else int(refused)
