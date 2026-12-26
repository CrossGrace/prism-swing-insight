"""Which stocks trade real money, and how they share one account. No broker access and no trading rule.

Every stock keeps its own folder, ledger, approval and daily amount. OCI alone works as if this file did not exist.
"""
from datetime import datetime
import os

from mi_service.store import instant
from tools import swing_events
from tools.swing_live_ledger import LIVE, Ledger, Stopped, books, closed, control, exposed, real_book
from tools.swing_live_policy import R4, Config
from tools.swing_live_r6 import R5

NAMES = {Config.ticker: Config.name, '005850': '에스엘', '005930': '삼성전자'}     # the stocks inspect_equity() accepts
PREFIX = 'prism-live-'


def main_root(root):
    """OCI's folder beside any live folder. The proof of the trials and the emergency stop for all stocks are there."""
    return root.parent/Config.root.name if root.name.startswith(PREFIX) else root


def ticker_of(root):
    ticker = root.name.removeprefix(PREFIX)
    return ticker if ticker in NAMES else Config.ticker


def own_days(ticker):
    """The no-buy days that only another stock has."""
    return set((ticker != Config.ticker and swing_events.reviewed(ticker) or {}).get('noBuyDates', ()))


def config(ticker, root=Config.root, **more):
    """`root` is OCI's folder. Another stock buys neither on the common no-buy days nor on its own."""
    if ticker != Config.ticker:
        root = root.parent/(PREFIX+ticker)
        more['no_buy_dates'] = tuple(sorted({*more.get('no_buy_dates', Config.no_buy_dates), *own_days(ticker)}))
    return Config(ticker=ticker, name=NAMES[ticker], root=root, **more)


def given(root):
    """Whether the owner approved this stock and has not taken it back. An approval that ended otherwise is still reported."""
    from tools.swing_live_approval import STANDING
    files = [root/name for name in STANDING.values() if os.path.lexists(root/name)]
    try:
        last = control(root/'revoked.json') or {}
        return any(last.get('reason') != 'REVOKED' or datetime.fromisoformat(control(f)['at']) > datetime.fromisoformat(last['at'])
                   for f in files)
    except Exception:
        return True     # whoever uses it says what is wrong


def taking_part(root, clock, counted=False, **more):
    """OCI, and every other stock that is approved or still holds shares or an open order.

    `counted`: also one that has left, as long as its result belongs to the total limit that OCI is in.
    """
    day = clock().date().isoformat()

    def part(cfg):
        if cfg.ticker == Config.ticker or given(cfg.root) or os.path.lexists(cfg.root/day/'arm.json'):
            return True
        try:
            if exposed(cfg.root, day, clock):
                return True
            last = counted and history(cfg.root, clock)[0]
            first = last and history(root, clock)[0]
            return bool(first) and base_of(first.session) == base_of(last.session)
        except Exception:
            return True     # its own executor reports what is wrong with the records
    return [cfg for cfg in (config(ticker, root, **more) for ticker in NAMES) if part(cfg)]


def missing(ticker, at, starts=None):
    """What another stock still needs before its approval, as sentences for the user. Stored data only, no network.

    `starts` is the first day of the approval, by default the day of `at`.
    """
    from tools import r5_packet, swing_health as h, swing_preflight
    from tools.db1 import connect
    from tools.swing_policy import lab
    starts, home = starts or at.date().isoformat(), h.watch.HOME/'market'

    def read(fn):
        try:
            return fn()
        except Exception:
            return None     # not to be read counts as missing

    def days():
        with connect() as db:
            return [day for day in lab.daily(db, ticker, instant(at.isoformat()), {}) if day < at.date().isoformat()]
    previous, daily, own = read(lambda: h.calendar_info(at)[0]), read(days) or [], swing_events.reviewed(ticker)
    common = swing_events.CALENDAR
    return [text for fine, text in (
        (ticker in (read(h.watch.active) or {}), '관심종목에 등록되어 있지 않습니다.'),
        (previous in daily, '지난 거래일의 일봉이 저장되어 있지 않습니다.'),
        (read(lambda: swing_preflight.anchor(previous, at, ticker)), '지난 거래일의 분봉이 빠짐없이 저장되어 있지 않습니다.'),
        (own and all(review['from'] <= starts <= review['through'] for review in (common, own)),
         f'{starts}의 배당락일과 행사 일정을 아직 확인하지 않았습니다.'),
        (read(lambda: r5_packet.recent_minutes(ticker, at, home)), '최근 5거래일 중 3거래일 이상의 분봉이 없어 AI에게 줄 자료를 만들 수 없습니다.'),
        (len(daily) > 280, f'저장된 일봉이 {len(daily)}개입니다. AI에게 줄 자료에는 280개보다 많이 필요합니다.')) if not fine]


def allotted(cash, value, percent, others=()):
    """The cash one stock may use today.

    `others`: (percent, value of its shares, cash already fixed today or None) of each other live stock.
    """
    whole = cash+value+sum(worth for _, worth, _ in others)

    def want(percent, worth):
        return max(0, whole*percent//100-worth)
    left = max(0, cash-sum(fixed for *_, fixed in others if fixed is not None))
    mine = want(percent, value)
    rest = sum(want(p, worth) for p, worth, fixed in others if fixed is None)
    return mine if mine+rest <= left else left*mine//(mine+rest)


# One total loss limit for all stocks. Those whose sessions have the same base belong together.

def base_of(session):
    return session.get('accountBase') or session['baseCap']


def history(root, clock, strict=True):
    """The state after the last real session, and every base whose total limit was reached here, with the time.

    `strict` raises when the last session cannot be read. An older day that cannot be read is left out.
    """
    last, reached = None, {}
    for folder in books(root):
        for book in (real_book(R5), real_book(R4)):
            try:
                ledger = Ledger(folder, book, clock)
            except Stopped:
                if strict and not last and not closed(folder):
                    raise
                break
            s = ledger.state
            if not s.session:
                continue
            last = last or s
            if 'TOTAL' in s.hits:       # newest first, so the day that reached it is written last
                reached[base_of(s.session)] = next((e['at'] for e in ledger.events if e['book'] == book and
                                                    e['type'] == 'limit' and e['hit'] == 'TOTAL'), s.session['at'])
    return last, reached
