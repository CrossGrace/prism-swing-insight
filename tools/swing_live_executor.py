"""Swing order executor. DRY_RUN unless --live is given, and --live alone sends nothing.

New buys need a current approval, GO, alert delivery evidence and a valid decision.
Exits only manage ledger positions corroborated by the same account. Both sides require
fresh quotes, safe trading conditions, reconciliation and durable order intents.
"""
import argparse
from contextlib import nullcontext
from copy import deepcopy
from dataclasses import replace
from datetime import date, datetime, timedelta
import fcntl
import hmac
import os
import re
import sys
import time

# A person types these commands in the release folder, and launch.sh refuses a folder with cache files. Without -B
# Python has already saved this module before its first line runs.
sys.dont_write_bytecode = True
if __name__ == '__main__' and __spec__ and os.path.lexists(__spec__.cached):
    os.unlink(__spec__.cached)

from mi_service.dbv1.core import Fault
from mi_service.store import KST, digest, encode, instant, require
from tools import swing_health as h
from tools import pointb_local, swing_live_r5, swing_live_r6, swing_live_r7, swing_live_a1, swing_live_r10, swing_live_h1, swing_live_h1_view
from tools.pointb_local import save
from tools.swing_events import later_days
from tools.swing_live_approval import (SHARES, STANDING, active_since, approve, core_of, interactive, invalidate, killed, private, publish_authority,
                                       revoke, rules, share_of, sold_by_limit, standing, way_name)
from tools.swing_live_broker import VALUE_REASONS, NotSubmitted, PracticeBroker, held_back
from tools.swing_live_ledger import (BUY, LIVE, PRACTICE, SELL, Ledger, State, Stopped, apply, books, control, exposed,
                                     finished_trial, previous, read_lines)
from tools.swing_live_policy import ONE_SHARE, R4, Config, engine, minutes, stored_decision
from tools.swing_live_r6 import R5, R6, R7, SIXTH
from tools.swing_live_a1 import KEEP, MORNING, A1, R10, book as book_of, keeps, rebased
from tools.swing_live_h1 import CORE, traded
from tools.swing_live_symbols import (NAMES, allotted, base_of, config, history, main_root, missing, own_days,
                                      taking_part)
from tools.swing_services.units import SLOTS

LADDERS = (R4, *MORNING)        # policies that trade the whole account under a standing approval
HALTS = dict(KILL_SWITCH='비상 정지 파일이 있습니다.', TOTAL_LOSS='누적 손실 한도에 도달했습니다.',
             ORDER_UNKNOWN='주문 결과를 확인하지 못했습니다. 증권사 화면을 확인해 주십시오.',
             MISMATCH='증권사 기록과 내부 기록이 다릅니다. 증권사 화면을 확인해 주십시오.',
             EXTERNAL_CANCEL='실행기가 요청하지 않은 주문 취소가 있습니다.',
             ORDER_REJECTED='주문이 여러 번 거절되었습니다.', EXECUTOR_ERROR='실행기 오류가 반복되었습니다.')
SHORT_TRIAL = 'SHORT_TRIAL'     # the user typed an explicit acceptance of a shorter trial
SHORT_MINUTES = 60              # observed practice minutes that acceptance still needs
AFTER_TRIAL = 'arm-r4.json'     # R4 approval on a day whose arm.json was the finished one-share test
RECONCILE_RETRY_DELAY = .35     # Match the broker client's minimum request interval.
SLOW_READ = 1.5                 # seconds. A late answer holds up the whole loop, so it is recorded like a failure.
BALANCE_EVERY = 10              # seconds, while nothing is held and the order list has not changed
SETTLE = 15                     # minutes after the close in which the executor and the daily report finish the ledger
ORDER_QUOTE_MAX_DELAY = 15      # Buys only: maximum seconds from reading a decision quote to submitting.
NO_AUCTION_SELL = 'NO_AUCTION_SELL'     # A file with this name beside KILL turns the closing auction sale off.
# Percent between the exchange's base price and the stored 15:19 price beyond which nothing new is bought that day (ex-rights
# day, split, capital reduction). On 815 ordinary days of six symbols the official close was -2.02% to +5.41% from it.
# A base below the stored price puts the planned buys above the market. Above it they only lie further away.
REBASED_BELOW, REBASED_ABOVE = 5, 10
MAX_REJECTED = 3                # Rejections of one side: buys stop for the day, sells halt everything.
# An order whose answer was lost is never sent again while its result is unknown. The broker's records decide.
# All 14 real orders of 2026-12-23 and 24 were in the first complete list after their answer. An accepted sale also lowers
# the sellable quantity, and the broker refuses to sell the same shares twice. An unfilled buy shows in the list only, so
# its absence takes longer to prove.
NOT_LISTED_CHECKS = 3           # complete checks in a row that show no trace of it
NOT_LISTED_SPAN = {SELL: 20, BUY: 60}       # seconds between the first and the last of them
UNCLEAR_LIMIT = 60              # seconds of contradicting records before a halt. Finding a sale takes about 25.
# Not a contradiction: the broker does not show an order of ours, or has not released all shares yet. Nothing is sent
# meanwhile, the user is told, and it goes on by itself as soon as the records are complete.
WAITS = {'ORDER_UNSEEN', 'LOCKED'}


def seconds(now, then):
    return (now-then).total_seconds()


def same_day(value, now):
    """An aware timestamp from today that is not in the future."""
    at = datetime.fromisoformat(value)
    return at.astimezone(KST).date() == now.date() and seconds(now, at) >= 0


def base_price(price, rate):
    """The exchange's base price, read back from a trade and its percent change of two decimals.

    None if no price on the tick grid explains that change. The 15:19 price of the ladder is not this price.
    """
    if type(rate) not in (int, float) or not -40 < rate < 40:
        return None
    step = h.tick(price/(1+rate/100))
    base = round(price/(1+rate/100)/step)*step
    return base if base and abs(100*(price/base-1)-rate) < .011 else None


def far(base, close):
    """Whether the base price of a day is too far from the close before it for an ordinary day."""
    return not (100-REBASED_BELOW)*close <= 100*base <= (100+REBASED_ABOVE)*close


def lower_limit(base):
    """KRX daily limit. The width is 30% of the base price, cut to the tick of the base price."""
    step = h.tick(base)
    return base-base*3//10//step*step


def approval(folder, now, ticker):
    """Validate the entire approval before the preflight or executor uses any of it."""
    after = os.path.lexists(folder/AFTER_TRIAL)
    path = folder/(AFTER_TRIAL if after else 'arm.json')
    try:
        private(path)
        a = control(path)
        require(not after or a['policy'] == R4)
        require(a['version'] == 2 or a['policy'] not in MORNING)     # they trade only under a standing approval
        require(a['version'] in (1, 2) and a['date'] == now.date().isoformat() and same_day(a['at'], now)
                and a['ticker'] == ticker and a['policy'] in (*LADDERS, ONE_SHARE)
                and all(type(a[k]) is int for k in ('cash', 'qty', 'price', 'capitalCap'))
                and a['qty'] >= 0 and a['cash'] >= 0 and a['price'] > 0
                and a['capitalCap'] == a['cash'] + a['qty']*a['price'] > 0
                and type(a['reapproved']) is bool and re.fullmatch('[a-f0-9]{64}', a['binding'])
                and isinstance(a['noBuyDates'], list)
                and ('accountBase' not in a or type(a['accountBase']) is int and a['accountBase'] > 0)
                and ('placesCash' not in a or type(a['placesCash']) is int and 0 <= a['placesCash'] <= a['cash'])
                and isinstance(a.get('beside', {}), dict)
                and set(Config.no_buy_dates) | own_days(ticker) <= set(a['noBuyDates']))
        pct = a['emergencyStopPct']
        require(pct is None or type(pct) in (float, int) and 0 < pct < 30)
        active_since(folder.parent, now, a['at'])
        if a['version'] == 2:
            require(a['policy'] in LADDERS)
            cfg = Config(root=folder.parent, ticker=ticker, policy=a['policy'], no_buy_dates=tuple(a['noBuyDates']),
                         emergency_stop_pct=pct)
            consent = standing(cfg, now)
            require(a.get('share', 100) == share_of(consent) and a.get('core', 0) == core_of(consent))
            require(a['standing'] == digest(consent) and a['binding'] == consent['binding']
                    and datetime.fromisoformat(consent['at']) <= datetime.fromisoformat(a['at']))
        return a
    except (OSError, TypeError, ValueError, KeyError):
        return None


def binding(root, broker, create=False):
    """Bind all live sessions to one account without persisting its identifiers."""
    path = root/'account.key'
    if create and not os.path.lexists(path):
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as f:
            f.write(os.urandom(32))
            f.flush()
            os.fsync(f.fileno())
    private(path)
    key = path.read_bytes()
    require(len(key) == 32 and broker.ids)
    return hmac.digest(key, encode(broker.ids).encode(), 'sha256').hex()


def system_ready(now, root, policy, *, proof=None):
    """The operator confirms alert delivery and feed recovery. The ledger must corroborate the trials.

    Under SHORT_TRIAL the user accepted, in their own words at a terminal, a partial practice day, a one-share test
    that recovered from an unanswered cancel, and both on the day R4 starts. A halt, an error, a real mismatch or an
    incomplete round trip still disqualifies.

    R5 to R7, A1 and R10 send, fill, reconcile and exit through the same code, so they need the evidence R4 needed. Their own rules
    have no trial. Their approval texts say so. The trials proved the program, so those of OCI count for every stock.
    """
    root = main_root(root)
    policy = R4 if policy in MORNING else policy
    try:
        if proof is None:
            path = root/'system-ready.json'
            private(path)
            proof = control(path)
        checked = datetime.fromisoformat(proof['at'])
        require(checked <= now and proof['version'] == 1 and proof['ticker'] == Config.ticker
                and proof['practiceVerified'] is True and proof['alertsReceived'] is True)
        short = proof.get('accepted') == SHORT_TRIAL
        require(short or proof.get('accepted') is None)
        bad = ('error', 'unknown') if short else ('error', 'unknown', 'cancel_unknown')

        def trial(day, book):
            require(datetime.fromisoformat(day).date().isoformat() == day <= checked.astimezone(KST).date().isoformat())
            ledger = Ledger(root/day, book, lambda: now)
            s = ledger.state
            require(s.session and s.session['date'] == day and not s.halt and not s.unresolved)
            events = [e for e in ledger.events if e['book'] == book]
            # None is an inquiry that was discarded and repeated with orders blocked. False is a real difference.
            compared = [e['ok'] for e in events if e['type'] == 'reconcile']
            require(compared and compared[-1] is True and all(ok in (True, None) for ok in compared)
                    and not any(e['type'] in bad for e in events))
            require(any(e['type'] == ('observed' if book.startswith(PRACTICE) else 'fill')
                        and datetime.fromisoformat(e['at']) <= checked for e in events))
            if book.startswith(LIVE):
                require(all(datetime.fromisoformat(e['at']) <= checked for e in events if e['type']=='fill'))
            if policy == R4 and book.startswith(PRACTICE):
                seen = {e['minute'] for e in events if e['type'] == 'observed'
                        and datetime.fromisoformat(e['at']) <= checked}
                if short:
                    require(len(seen) >= SHORT_MINUTES)
                    return s
                require(seen == set(range(s.session['opened'], s.session['last']+1)))
                require(any(e['type']=='session_end' and datetime.fromisoformat(e['at']) <= checked for e in events))
            return s
        practice = trial(proof['practiceDate'], f'{PRACTICE}/{R4}')
        require(practice.plans > 0)
        if policy == ONE_SHARE:
            return True
        if short:
            today = now.date().isoformat()
            require(policy == R4 and proof['oneShareVerified'] is True and practice.session['policy'] == R4
                    and proof['practiceDate'] <= today and proof['oneShareDate'] <= today)
            trial(proof['oneShareDate'], f'{LIVE}/{ONE_SHARE}')
            return finished_trial(root/proof['oneShareDate'], lambda: now)
        require(policy == R4 and proof['feedRecovered'] is True and proof['oneShareVerified'] is True
                and proof['practiceDate'] < now.date().isoformat() and practice.ended
                and practice.session['beforeOpen'] and not practice.open() and proof['oneShareDate'] < now.date().isoformat())
        test = trial(proof['oneShareDate'], f'{LIVE}/{ONE_SHARE}')
        return (not test.qty and not test.open() and len(test.orders) == 2 and
                [(o.side, o.filled, o.state) for o in test.orders.values()] == [(BUY,1,'filled'),(SELL,1,'filled')])
    except (OSError, KeyError, TypeError, ValueError, AttributeError):
        return None


def verify_system(cfg, now, practice_day, test_day=None, ask=input, short=False):
    """Record only observations the executor itself cannot verify. This does not authorize orders."""
    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        raise SystemExit('사용자가 대화형 터미널에서 직접 확인해야 합니다.')
    policy = R4 if test_day else ONE_SHARE
    proof = dict(version=1, ticker=cfg.ticker, at=now.isoformat(), practiceDate=practice_day,
                 oneShareDate=test_day, practiceVerified=True, alertsReceived=True,
                 feedRecovered=bool(test_day) and not short, oneShareVerified=bool(test_day))
    if short:
        require(test_day)
        proof['accepted'] = SHORT_TRIAL
    if system_ready(now, cfg.root, policy, proof=proof) is not True:
        raise SystemExit('확인할 시험 기록이 부족하거나 대조에 실패했습니다.')
    print(f'{practice_day} 연습 기록과 텔레그램 장애 알림 수신을 직접 확인해 주십시오.')
    if short:
        print(f'{test_day} 1주 매수·매도 체결과 잔고 대조도 확인해 주십시오.')
        print('종일 연습, 오류 없는 1주 시험, 시험 다음 날 시작이라는 기준을 채우지 못한 상태입니다.')
        print('나눠 사는 주문과 일부만 체결된 주문은 실제 돈으로 시험하지 않았습니다.')
        phrase = '시험을 줄이고 시작하는 위험을 감수합니다'
        if ask(f'동의하시면 “{phrase}”를 입력해 주십시오. ').strip() != phrase:
            raise SystemExit('기록하지 않았습니다.')
    elif test_day:
        print(f'종일 연습, 시세 복구와 {test_day} 1주 매수·매도 체결 및 잔고 대조를 확인해 주십시오.')
    if ask('모두 확인하셨다면 “확인했습니다”를 입력해 주십시오. ').strip() != '확인했습니다':
        raise SystemExit('기록하지 않았습니다.')
    save(cfg.root/'system-ready.json', proof)
    print('시험 확인을 기록했습니다. 주문 승인은 별도입니다.')


def preflight(now, root):
    try:
        from tools.swing_preflight import decision
        return decision(now, root) == 'GO'
    except Exception:
        return False


def lookalikes(ledger, rows, o):
    """Listed orders that belong to none of ours and equal this one in side, limit and quantity, as far as they can be read."""
    claimed = {int(ref[1]) for (book, _), ref in ledger.refs.items() if book == ledger.book}
    return [r for r in rows if not (r['ref'] and int(r['ref'][1]) in claimed)
            and all(r[k] in (None, getattr(o, k)) for k in ('side', 'limit', 'qty'))]


def unseen(ledger, rows):
    """Accepted orders that are open here and that the broker's list does not show, or not in a readable way."""
    listed = {int(r['ref'][1]) for r in rows if 'odd' not in r}
    return [o for o in ledger.state.open() if o.state not in ('intent', 'unknown')
            and not (ledger.ref(o) and int(ledger.ref(o)[1]) in listed)]


def contradicted(ledger, rows, o):
    """Whether the list may show this order after all, or shows it with fills that this ledger does not have."""
    return bool(lookalikes(ledger, rows, o)) or any(
        'odd' in r and r['ref'] and r['ref'] == ledger.ref(o) and r['filled'] != o.filled for r in rows)


def unanswered(state):
    return [o for o in state.open() if o.state == 'unknown']


def expired(ledger, rows):
    """Whether every order that an earlier day left open is known and shows neither a rest nor a new fill."""
    s = ledger.state
    refs = {o.id: ledger.ref(o) for o in s.open()}
    if s.unresolved or None in refs.values():
        return False
    filled = {int(ref[1]): s.orders[key].filled for key, ref in refs.items()}
    return all((r['remaining'], r['filled']) == (0, filled[int(r['ref'][1])]) for r in rows
               if r['ref'] and int(r['ref'][1]) in filled)


def match_orders(ledger, rows, now, cfg, final=False, closed=False):
    """Bring one day's orders in line with the broker's list. Returns what cannot be explained.

    A day order cannot rest after the close. In the final check a rest that is still listed has therefore expired.
    """
    s, problems = ledger.state, []
    orders = [r for r in rows if 'odd' not in r]
    listed = {int(r['ref'][1]): r for r in orders}
    require(len(listed) == len(orders))
    claimed = {int(ref[1]) for (book, _), ref in ledger.refs.items() if book == ledger.book}
    require(len(claimed) == sum(book == ledger.book for book, _ in ledger.refs))
    for o in list(s.orders.values()):
        if o.live and ledger.ref(o) is None:
            first, last = ((o.at+timedelta(seconds=x)).strftime('%H%M%S') for x in (-5, cfg.unknown_wait))
            found = [r for r in lookalikes(ledger, rows, o) if r['time'] is None or first <= r['time'] <= last]
            # A single order like ours from those seconds is taken as ours. Even if somebody placed it by hand,
            # the ledger then describes the account: it exists, its fills change the holdings, it can be cancelled.
            if len(found) != 1 or 'odd' in found[0]:
                if o.state == 'intent':
                    ledger.log('unknown', id=o.id, error='INTERRUPTED')
                elif o.state != 'unknown':
                    problems.append('ORDER_UNSEEN')     # accepted, but its number is lost
                continue        # Executor.settle() judges the other evidence
            ledger.save_ref(o.id, found[0]['ref'])
            claimed.add(int(found[0]['ref'][1]))
        if o.state in ('intent', 'unknown'):
            ledger.log('accepted', id=o.id, recovered=True)
        ref = ledger.ref(o)
        if ref is None:     # definitely rejected, so the broker has nothing to list
            continue
        r = listed.get(int(ref[1]))
        if r is None:
            if o.live or not final:
                problems.append('ORDER_UNSEEN')
            continue
        if (list(r['ref']) != list(ref)
                or (r['side'], r['qty'], r['limit']) != (o.side, o.qty, o.limit)
                or not o.filled <= r['filled'] <= o.qty or not 0 <= r['remaining'] <= o.qty-r['filled']
                or (not o.live and (r['remaining'] and not final or r['filled'] != o.filled))
                or (o.filled == r['filled'] and o.amount != r['amount'])):
            problems.append('ORDER_RECORD')
            continue
        if r['filled'] > o.filled:
            qty, amount = r['filled']-o.filled, r['amount']-o.amount
            if amount <= 0 or (amount > qty*o.limit if o.side == BUY else amount < qty*o.limit or qty > s.qty):
                problems.append('FILL_RECORD')
                continue
            ledger.log('fill', id=o.id, filled=r['filled'], amount=r['amount'])
        if not o.live:
            continue
        if final or not r['remaining']:
            refused = r.get('rejected')                 # by the exchange, after the broker had accepted it
            ours = refused or final or closed or o.cancel_at        # day orders end by themselves after the close
            ledger.log('closed', id=o.id, state='rejected' if refused and not o.filled else 'cancelled',
                       reason='REFUSED' if refused else 'EXPIRED' if final or closed else 'REQUESTED' if ours else 'EXTERNAL')
            if not ours:
                problems.append('EXTERNAL_CANCEL')
        elif o.cancel and seconds(now, o.cancel_at) >= (30 if o.cancel == 'accepted' else 5):
            ledger.log('cancel_open', id=o.id)      # still resting, so asking again is not blind
    # On a past day a stranger's rest has expired as well. On the same day it still tells of trading by hand.
    past = final and s.session['date'] < now.date().isoformat()
    if not past and any(r['remaining'] != 0 for r in rows if not (r['ref'] and int(r['ref'][1]) in claimed)):
        problems.append('FOREIGN_ORDER')
    return problems


class Executor:
    steady = None       # the order list and time of the last complete check without a problem
    absent = None       # since when, and in how many complete checks in a row, an unanswered order left no trace
    unclear = None      # since when the records contradict each other about an unanswered order
    foreign = False     # an order that this program did not send rests at the broker, or cannot be read
    batch = None        # how many buys one step may send. None is all of them
    no_plan = False     # the last look found no plan of today, and nothing went wrong

    def __init__(self, cfg, mode, broker, *, clock, calendar=h.calendar_info, decide=stored_decision, practice=None, alert=None):
        self.cfg, self.mode, self.broker, self.clock = cfg, mode, broker, clock
        self.calendar, self.decide, self.practice = calendar, decide, practice
        now = clock()
        self.day = now.date().isoformat()
        self.session = calendar(now)[1]
        require(self.session and self.session['date'] == self.day)
        self.opened, self.close = minutes(self.session)
        self.last = self.close-11       # final minute of continuous trading
        self.folder = cfg.root/self.day
        self.carried = self.waits = None
        self.feed_at = now
        self.row = self.looked = self.row_key = None
        self.feed_seq = self.observed = None
        self.checked = self.suspect = self.ok = self.unknown_since = self.order_quote = None
        self.sellable = 0
        self.lower = None               # today's lower price limit from the broker, once a buy has asked for funds
        self.after = {BUY: now, SELL: now}
        self.core_after = now           # H1: when the core may be tried again
        self.level_key, self.level = None, None
        self.notes = {}
        self.alert, self.notify = alert, False
        self.errors = 0
        policy = cfg.policy
        if mode == LIVE:
            arm = self.arm(now)
            books = {e['book'].split('/')[1] for e in Ledger(self.folder, '', clock).events if e['book'].startswith(LIVE)}
            # R4 may follow the one-share test on the same day, but an unfinished test keeps its own book and exits.
            tested = ONE_SHARE in books and finished_trial(self.folder, clock)
            if len(books) > 1 and not (books == {ONE_SHARE, R4} and tested):
                raise Stopped('OTHER_BOOK')
            if R4 in books or tested and arm and arm['policy'] == R4:
                policy = R4
            elif books:
                policy = books.pop()
            else:
                carried_books = exposed(cfg.root, self.day, clock)
                if len(carried_books) > 1:
                    raise Stopped('OTHER_BOOK')
                if carried_books:
                    policy = carried_books[0].split('/')[1]
                elif arm:
                    policy = arm['policy']
            if policy in MORNING:       # one book: today's approval names the rules for new buys, else the last session does
                old = Ledger(self.folder, book_of(LIVE, policy), clock).state.session
                if not old and not arm and any(os.path.lexists(cfg.root/STANDING[p]) for p in MORNING if p != R5):
                    old = getattr(previous(cfg.root, self.day, book_of(LIVE, policy), clock), 'state', State()).session
                policy = old['policy'] if old else arm['policy'] if arm and arm['policy'] in MORNING else policy
        self.use(policy)
        if self.s.session:
            if mode == LIVE:
                self.same_account(self.s.session)
            self.ledger.log('restart')
            if mode == LIVE and self.s.halt:
                self.notify = True
                invalidate(self.cfg.root, self.clock(), self.s.halt['reason'])

    def same_account(self, session):
        try:
            same = session['binding'] == binding(self.cfg.root, self.broker)
        except (OSError, ValueError):       # the key file is missing or unreadable
            same = False
        if not same:
            raise Stopped('ACCOUNT')

    def use(self, policy):
        self.policy = policy
        self.ledger = Ledger(self.folder, book_of(self.mode, policy), self.clock)

    @property
    def s(self):
        return self.ledger.state

    def note(self, kind, **data):
        """Record a condition when it changes, not on every tick."""
        if self.notes.get(kind) != data:
            self.notes[kind] = data
            self.ledger.log(kind, **data)

    def wait(self, reason):
        """Show why the day has not begun. It writes no live record, because prepare refuses once there is one."""
        data = dict(orders=[], buys=[reason], waiting=True)     # never equal to a note(), which must still be recorded
        if self.notes.get('blocked') != data:
            self.notes['blocked'] = data
            print(self.day, self.mode, 'WAITING', reason, flush=True)

    def held_back(self, side, word):
        """Say in the output why no order was sent. The ledger keeps its format, so that older versions can read it."""
        print(self.day, self.mode, 'HELD_BACK', self.cfg.ticker, side, word, flush=True)

    def halt(self, reason):
        if self.s.session and not self.s.halt:
            self.ledger.log('halt', reason=reason)
            if self.mode == LIVE:
                self.notify = True
                invalidate(self.cfg.root, self.clock(), reason)
            print(self.day, self.mode, 'HALTED', reason, flush=True)

    # Inputs. Anything missing, old or unreadable is None and blocks orders.

    def quote(self, side=BUY):
        """The last trade and the best quotes. In continuous trading a sell accepts an older trade while quiet() holds.

        `receivedAt` is empty until a trade arrives on the current connection, so an older trade is still the last one.
        """
        data = control(self.cfg.feed)
        now = self.clock()
        try:
            q = data['symbols'][self.cfg.ticker]
            ages = [seconds(now, datetime.fromisoformat(x)) for x in (data['at'], q['receivedAt'], q['tradeAt'])]
            require(data['version'] == 1 and data['connected'] is True and min(ages) >= -2)
            quiet = side == SELL and now.hour*60+now.minute <= self.last and self.quiet()
            require(ages[0] <= self.cfg.feed_age and (max(ages[1:]) <= self.cfg.quote_age or quiet))
            # At a daily limit one side of the book is empty. order_quote_fresh() keeps that from starting a buy.
            sides = [side for side in ((q['bid1'], q['bidQty1']), (q['ask1'], q['askQty1'])) if side != (None, None)]
            require(sides and all(type(x) is int and x > 0 for x in (q['price'], *(x for side in sides for x in side))))
            shown = [side[0] for side in sides]
            require(shown == sorted(shown) and all(x % h.tick(x) == 0 for x in (q['price'], *shown)))
            return dict({k: q[k] for k in ('receivedAt', 'price', 'bid1', 'ask1', 'bidQty1', 'askQty1', 'vi', 'halted')},
                        base=base_price(q['price'], q.get('changePct')), readAt=now.isoformat())
        except (TypeError, KeyError, ValueError):
            return None

    def quiet(self):
        """No recent trade, but the connection works and the order book still moves. Not an outage.

        It never allows a buy. It keeps the buys that are already resting and lets a sell use the last trade.
        """
        now = self.clock()
        try:
            data = control(self.cfg.feed)
            q = data['symbols'][self.cfg.ticker]
            ages = [seconds(now, datetime.fromisoformat(x)) for x in (data['at'], q['bookAt'])]
            return (data['version'] == 1 and data['connected'] is True and q['vi'] is False and q['halted'] is False
                    and min(ages) >= -2 and ages[0] <= self.cfg.feed_age and ages[1] <= self.cfg.quote_age)
        except (TypeError, KeyError, ValueError):
            return False

    def due(self):
        """Why everything has to be sold, decided without any new price. None if nothing was decided."""
        s = self.s
        if not s.qty:
            return None
        return s.exit or ('TOTAL_LOSS' if 'TOTAL' in s.hits and not keeps(s.position) else 'TIME' if self.levels(s)['lastDay'] else None)

    def waits_for_auction(self, now=None):
        """R6 and R7: the closing auction ends these shares, from 15:10 on. A stop or a loss limit never waits for it."""
        s, now = self.s, now or self.clock()
        if (not self.close-20 <= now.hour*60+now.minute < self.close or not s.position
                or s.position.get('r5', {}).get('policy') not in SIXTH or s.exit not in (None, 'TIME')):
            return False
        lv = self.levels(s)
        return lv['lastDay'] and not lv['atOpen'] or bool(lv.get('look')) and self.due() in (None, 'TIME')

    def looking(self, minute):
        """R7 from the tenth day on, and nothing else ends the shares: this close decides whether they stay."""
        s = self.s
        return (bool(s.position) and s.position.get('r5', {}).get('policy') == R7 and self.levels(s)['look']
                and minute >= self.last and not s.halt and not self.due())

    def judge(self, last, now, minute):
        """The last normal price of continuous trading decides. It is saved, so a restart decides the same.

        Until 15:20 the answer can change, so nothing is sold before. Only where no closing auction can take the order
        the first loss of the last minute sells at once. Without a price of that minute the shares stay, the user is told,
        and the next close asks again. The sixth price goes on selling everything.
        """
        s = self.s
        if not self.looking(minute) or minute >= self.close:
            return
        if (minute == self.last and last and last['vi'] is False and last['halted'] is False and last['price'] != s.seen):
            self.ledger.log('seen', price=last['price'])
        if s.seen is None:
            if minute > self.last and 'unseen' not in self.notes:
                self.note('unseen')
                self.notify = True
        elif not swing_live_r7.ahead(s.position, s.seen, s.session['fee'], s.session['tax']) and (
                minute > self.last or not self.session.get('continuousEnd')
                or os.path.lexists(self.cfg.root/NO_AUCTION_SELL)):
            self.ledger.log('exit', reason='TIME')

    def closing_price(self, now):
        """The limit for that sale. Everybody gets the one final price, so the lowest allowed limit costs nothing.

        It needs no quote. It starts a minute after continuous trading, where such a limit would sweep the bids, and is
        repeated until 15:29 only when no trace of the last order is left. A refusal may mean that the estimated lower
        limit was too low, so the next one is 1% below the last price. The third refusal would halt the executor.
        """
        minute, end = now.hour*60+now.minute, self.close-10
        refused = sum(o.side == SELL and o.state == 'rejected' for o in self.s.orders.values())
        if (not self.session.get('continuousEnd') or not end < minute < self.close-1 or refused >= MAX_REJECTED-1
                or os.path.lexists(self.cfg.root/NO_AUCTION_SELL)):
            return None
        try:
            data = control(self.cfg.feed)
            q = data['symbols'][self.cfg.ticker]
            require(same_day(q['tradeAt'], now))
            fresh = max(seconds(now, datetime.fromisoformat(x)) for x in (data['at'], q['bookAt'])) <= self.cfg.quote_age
            if fresh and q['halted'] is True:
                return None
            base, price = base_price(q['price'], q.get('changePct')), q['price']
            continuous = fresh and (q.get('auction') or {}).get('phase') == '0'
        except (TypeError, KeyError, ValueError):
            base = price = continuous = None
        if price and (refused or continuous):
            return self.down(price, base)
        low = self.lower or (lower_limit(base) if base else lower_limit(self.s.session['priorClose'])*1.03)
        return swing_live_r5.limit(low*1.03 if refused else low, up=True)

    def auction(self):
        """The expected price of the closing auction, only to finish an exit that is already due. Otherwise None.

        The calendar tells when the auction is. A missing or odd price or phase code means no order. A stop is not
        judged here: the approved rules judge it during continuous trading only.
        """
        now, end = self.clock(), self.session.get('continuousEnd')
        if self.waits_for_auction(now):
            limit = self.due() and self.closing_price(now)      # nothing is due while R7 keeps the shares
            return dict(limit=limit) if limit else None
        if (not end or not end <= now.strftime('%H:%M') < self.session['close'] or not self.due()
                or os.path.lexists(self.cfg.root/NO_AUCTION_SELL)
                # One refusal ends it. The usual three would halt the executor and withdraw the approval.
                or any(o.side == SELL and o.state == 'rejected' and o.at.strftime('%H:%M') >= end
                       for o in self.s.orders.values())):
            return None
        data = control(self.cfg.feed)
        try:
            q = data['symbols'][self.cfg.ticker]
            ages = [seconds(now, datetime.fromisoformat(x)) for x in (data['at'], q['bookAt'])]
            price, phase = q['auction']['price'], q['auction']['phase']
            require(data['version'] == 1 and data['connected'] is True and min(ages) >= -2)
            require(ages[0] <= self.cfg.feed_age and ages[1] <= self.cfg.quote_age)
            require(q['halted'] is False and q['vi'] is not True and type(phase) is str and phase not in ('0', 'C'))
            require(type(price) is int and price > 0 and price % h.tick(price) == 0)
            # Early in the auction few orders make the expected price. One above the last trade may not last, and a
            # limit over the final price sells nothing. Everybody gets the final price, so the lower one costs nothing.
            last = q['price']
            if type(last) is int and last > 0:
                price = min(price, last)
            return dict(price=price, base=base_price(q['price'], q.get('changePct')))
        except (TypeError, KeyError, ValueError):
            return None

    def order_quote_fresh(self, q, now):
        # quote() checks file and trade ages. Bound the time spent acting on that snapshot as well.
        try:
            return (q is not None and None not in (q['bid1'], q['ask1'])
                    and 0 <= seconds(now, datetime.fromisoformat(q['readAt'])) <= ORDER_QUOTE_MAX_DELAY)
        except (TypeError, KeyError, ValueError):
            return False

    def arm(self, now):
        a = approval(self.folder, now, self.cfg.ticker)
        if self.mode == LIVE and a and a['version'] == 2:
            try:
                require(standing(replace(self.cfg, policy=a['policy']), now)['binding'] == binding(self.cfg.root, self.broker))
            except (OSError, TypeError, ValueError, KeyError):
                invalidate(self.cfg.root, now, 'CONFIG')
                return None
        return a

    def awaited(self, now):
        """Whether today's amount can still come: only under a valid standing approval, given last, of this very policy."""
        try:
            return (standing_policy(self.cfg.root, self.clock) == self.policy
                    and standing(replace(self.cfg, policy=self.policy), now)['binding'] == binding(self.cfg.root, self.broker))
        except (OSError, TypeError, ValueError, KeyError):
            return False

    def live_gate(self, side=BUY):
        """Approval, readiness and preflight authorize new risk only."""
        if side == SELL:
            return []
        now, out = self.clock(), []
        a = self.arm(now)
        if not a or a['policy'] != self.policy or self.s.session and digest(a) != self.s.session['arm']:
            out.append('NOT_ARMED')
        if not preflight(now, self.cfg.root):
            out.append('PREFLIGHT')
        if system_ready(now, self.cfg.root, self.policy) is not True:
            out.append('SYSTEM')
        return out

    def valid_decision(self):
        return (self.row and self.row.get('date') == self.day
                and self.row.get('priorCompleteClose') == self.s.session['priorClose']
                and (self.policy not in MORNING or self.row['key'] == self.s.session['key']))

    def undecided(self):
        """Whether nothing allows a buy today. The shares of A1 and R10 are added to without a plan of today.

        Only a plan that does not exist counts as none. One that says no, does not fit or cannot be read holds the buys back.
        """
        if self.row is None and self.no_plan and swing_live_a1.holds(traded(self.s.position)):
            return swing_live_a1.warned(self.cfg, self.clock()) or self.s.session.get('key') is not None or self.s.session.get('guessedClose', False)
        return not self.valid_decision() or self.policy in MORNING and not self.row['allow']

    def buy_blocks(self, minute):
        s, kept = self.s, swing_live_a1.holds(self.s.position)       # the 200-day average is a rule of R6 for its own buys
        lv = self.levels(s) if s.position and s.position.get('r5', {}).get('policy') == R7 else {}
        return [key for key, on in dict(
            UNTRACKED_FILES=os.environ.get('PRISM_SWING_UNTRACKED') == '1',
            # A plan that says not to buy, or a warning of the other morning session, is named like a missing plan.
            DECISION=self.undecided(),
            DAY_LOSS='DAY' in s.hits, TOTAL_LOSS='TOTAL' in s.hits,
            EXECUTOR_ERROR='ERROR' in s.hits, REVIEWED='REVIEWED' in s.hits, REBASED='REBASED' in s.hits,
            DATE=self.day in s.session['noBuyDates'], EXITED=s.exited, BUY_REJECTED=self.rejected(BUY),
            FOREIGN_ORDER=self.foreign, MA200=not kept and s.session.get('aboveAverage') is False,
            MA200_UNKNOWN=not kept and s.session.get('aboveAverage', True) is None,
            HOLD_ONLY=lv.get('full') or lv.get('look') and minute >= self.close-20,
            HOURS=not self.opened <= minute <= self.last, PNL_UNKNOWN=s.session['openingTotal'] is None,
            SELLING=bool(s.exit or s.open(SELL) or s.position and swing_live_r10.way(s.position).ending(s.position))).items() if on]

    def rejected(self, side, core=False):
        """Whether today's rejections of this side reached the limit. Read from the ledger, so a restart keeps it.

        One buy that got lost on the way also ends the buys: it could still turn up. A lost sale does not count, because
        the broker did not refuse it and the holdings limit what can be sold.

        Refusals of the core of H1 count apart: they end only the core of that day (`core`), not the buys of R10.
        """
        return (sum(o.side == side and o.state == 'rejected' and (o.reason == swing_live_h1.REASON) == core
                    for o in self.s.orders.values()) >= MAX_REJECTED
                or side == BUY and 'NOT_LISTED' in self.s.hits)

    def authorized(self, side=None):
        """KIS calls without arguments after intent logging, including immediately before POST."""
        s = self.s
        pending = [o for o in s.open() if o.unresolved]
        if side is None:
            if len(pending) != 1 or pending[0].state != 'intent':
                return False
            side = pending[0].side
        elif pending:
            return False
        if side not in (BUY, SELL) or not s.session or s.ended or s.halt or self.ok is not True:
            return False
        if self.mode == LIVE and (binding(self.cfg.root, self.broker) != s.session['binding']
                                  or self.live_gate(side)):
            return False
        q = self.quote(side)
        now = self.clock()
        minute = now.hour*60+now.minute
        if side == BUY:
            if q:
                self.watch(q)
            if self.buy_blocks(minute):
                return False
        if side == SELL and (not s.qty or not self.sellable):
            return False
        # The decision quote can age while reconciliation or the final broker guard is running. That blocks new
        # risk only. A slow broker must not hold back an exit, whose feed was just checked again and whose limit
        # already caps the price.
        now = self.clock()
        minute = now.hour*60+now.minute
        return (now.date().isoformat() == self.day and self.opened <= minute < self.close
                and (side != BUY or minute <= self.last)
                and not killed(self.cfg.root)
                and (q is not None
                     and (side == SELL or self.order_quote_fresh(q, now)
                          and (self.order_quote is None or self.order_quote_fresh(self.order_quote, now)))
                     and q['vi'] is False and q['halted'] is False
                     or side == SELL and self.auction() is not None))

    def look(self, now):
        minute = now.strftime('%H%M')
        if self.looked == minute:
            return
        self.looked = minute
        try:
            decide = {R5: swing_live_r5.decision, R6: swing_live_r6.decision, R7: swing_live_r7.decision,
                      A1: swing_live_a1.decision, R10: swing_live_r10.decision}.get(self.policy, self.decide)
            self.row = decide(self.cfg, now, self.session)
            self.no_plan = self.row is None
        except Exception as exc:
            self.row, self.no_plan = None, False
            if self.s.session:
                self.note('decision', error=type(exc).__name__)

    # Day start

    def carry(self):
        """Yesterday's book, after completing any order it left open from the broker's own list.

        None while the result of an order is still being checked. An order that stays unclear starts the day halted.
        """
        if self.carried is None:
            old = previous(self.cfg.root, self.day, self.ledger.book, self.clock)
            if old and self.mode == LIVE:
                self.same_account(old.state.session)
            if old and old.state.open():
                now, rows = self.clock(), self.broker.orders(old.state.session['date'])
                problems = match_orders(old, rows, now, self.cfg, final=True)
                if problems or old.state.open():
                    stuck = self.settle(old, rows, self.broker.holdings(), problems, now, ended=True)
                    if (set(problems)-{'ORDER_UNSEEN'} or old.state.open()) and not stuck:
                        self.note('blocked', orders=['ORDER_UNKNOWN'], buys=[])
                        return None
                    if stuck and not old.state.halt:
                        reason = 'ORDER_UNKNOWN' if unanswered(old.state) else 'MISMATCH'
                        old.log('halt', reason=reason)      # begin() carries it into today's session
                        if self.mode == LIVE:
                            self.notify = True
                            invalidate(self.cfg.root, now, reason)
            self.carried = old.state if old else State()
        return self.carried

    def age(self, entry):
        at, count = self.clock(), 0
        while at.date().isoformat() > entry:
            at = datetime.fromisoformat(self.calendar(at)[0]).replace(tzinfo=KST)
            count += 1
        return count

    def stored(self, now):
        """The last continuous price of the day before, from the local store. Any problem raises."""
        previous_day = self.calendar(now)[0]
        data = pointb_local.prices(self.day, local_previous=previous_day)
        day, bars = data['sessions'][-1]
        require(data['ticker'] == self.cfg.ticker and day == previous_day)
        from swing_insight.minute_simulator import continuous_session_last_minute
        closing = self.calendar(datetime.fromisoformat(day).replace(tzinfo=KST))[1]['close']
        require(bars[-1][0] == continuous_session_last_minute(closing.replace(':','')+'00'))
        return bars[-1][4]

    def official(self, day):
        """The official close of the session before `day`, after its closing auction. None if it was not stored in time.

        Only what was stored before `day` began counts: a price read later can already be divided by a split of that day.
        """
        try:
            from tools.watch_prices import Store, close_info
            begun = datetime.fromisoformat(day).replace(tzinfo=KST)
            return close_info(Store(h.watch.HOME/'market'), self.cfg.ticker, self.calendar(begun)[0],
                              instant(begun.isoformat()), None)['regularClose']
        except Exception:
            return None

    def moved(self, day, base):
        """Whether the base price of `day` proves a split or an issue of rights. None without the official close."""
        close = self.official(day)
        return None if close is None else far(base, close)

    def rebase(self, old):
        """What the session of today takes over about a split of shares of A1 or R10. Missing data never clears it."""
        s, sure, frozen, left = old.session, old.split == 'YES', old.frozen, []
        if not swing_live_a1.holds(old.position):
            return {}
        # On a day without a stored close its base price stood in for it, so a split did not show.
        for doubt in old.doubts+[dict(date=s['date'], base=s['priorClose'], careful=False)]*bool(s.get('guessedClose')):
            answer = self.moved(doubt['date'], doubt['base'])
            if answer is None:
                left.append(doubt)
            elif answer:
                sure, frozen = True, frozen or self.official(doubt['date'])
        if sure:
            return dict(carryRebased=True, frozenPrice=frozen)
        return dict(**(dict(doubts=left) if left else {}),
                    **(dict(carryRebased=True, frozenPrice=frozen) if any(d['careful'] for d in left) else {}))

    def begin(self, now, minute):
        if self.s.session:
            return True
        if minute < self.opened-10 or minute >= self.close:
            return False
        old, arm = self.carry(), None
        if old is None:
            return False
        account = None
        if self.mode == LIVE:
            candidate = self.arm(now)
            if not candidate and not old.qty:
                return False
            account = binding(self.cfg.root, self.broker)
            gate = self.live_gate() if candidate and candidate['binding'] == account else None
            if gate == []:
                arm = candidate
            if not arm and not old.qty:
                return False
            if exposed(self.cfg.root, self.day, self.clock, but=self.ledger.book):
                raise Stopped('OTHER_BOOK')
            if not candidate and not old.halt and minute < self.opened-1 and self.awaited(now):
                # Shares are held, and the preparation is repeated until two minutes before the open. Nothing can be
                # sold before the open, so this wait delays no sale either.
                self.wait('NOT_ARMED')
                return False
            if gate == ['PREFLIGHT'] and candidate['qty'] == old.qty and not old.halt and minute < self.opened-1:
                # The check runs again until two minutes before the open, and a session that begins without a GO never
                # buys. Nothing can be sold before the open, so waiting for the last check delays no sale.
                self.note('blocked', orders=[], buys=gate)
                return False
        planned, guessed = self.row, False
        prior = planned.get('priorCompleteClose') if planned and planned.get('date') == self.day else None
        known = type(prior) in (int, float) and 0 < prior < 2**53 and int(prior) == prior
        # Shares from an earlier day are managed at the stored close, not at the price a plan file claims.
        if old.qty and (self.policy in MORNING or not known):
            self.row = None
            try:
                stored = self.stored(now)
                require(type(stored) in (int, float) and 0 < stored < 2**53 and int(stored) == stored)
                if known and prior == stored:
                    self.row = planned
                prior = stored
            except (Fault, OSError, ValueError, KeyError, IndexError, TypeError):
                # An unreadable store must not stop the exits. Without a plan the exchange's base price, which is
                # yesterday's close, replaces it with the first trade of the day. Buying still needs a plan.
                self.row = planned if known else None
                if not known:
                    q = self.quote()
                    prior, guessed = q and q['base'], True      # a split of today would not show
                    if not prior:
                        self.note('blocked', orders=['PRIOR_CLOSE'], buys=['DECISION'])
                        return False
        elif not self.row or self.row.get('date') != self.day:
            self.note('blocked', orders=[], buys=['DECISION'])
            return False
        # SQLite minute bars can carry a whole won close as a JSON float.
        if type(prior) is float and prior.is_integer():
            prior = int(prior)
        require(type(prior) is int and 0 < prior < 2**53)
        p, costs = old.position, engine('costs')
        managing = self.mode == LIVE and not arm
        cap = arm['capitalCap'] if arm else old.session['capitalCap'] if managing else self.practice
        cash = arm['cash'] if arm else old.cash if managing else max(0, cap-(p['qty']*prior if p else 0))
        probe = State(session=costs, position=p)
        rebase = self.rebase(old)
        opening = old.realized+probe.worth(rebase.get('frozenPrice') or prior)
        # The total limit can have been reached by all stocks together while this one had no session.
        # Shares that this limit does not sell stay, and the new limit counts from their value of today.
        fresh = ((not old.qty or keeps(p)) and arm is not None and arm['reapproved'] and ('TOTAL' in old.hits or 'accountBase' in arm))
        first = old.session is None or fresh
        shared = arm and arm.get('accountBase') or (None if first else old.session.get('accountBase'))
        beside = arm and arm.get('beside') if first else old.session.get('beside')
        places = arm.get('placesCash') if arm else swing_live_a1.money(old) if managing else None
        core = swing_live_h1.core_cash(arm, cash, places) if swing_live_h1.wanted(arm, p) else 0
        if self.mode == PRACTICE:
            self.broker.begin(cash)
        stop = old.halt['reason'] if old.halt and self.mode == LIVE else None
        if arm and arm['qty'] != old.qty:
            stop = 'MISMATCH'
        self.ledger.log('session', binding=account, beforeOpen=minute <= self.opened,
                        carryTotal='TOTAL' in old.hits and not fresh, carryHalt=stop,
                        carryExit=old.exit if old.qty else None,
                        opened=self.opened, last=self.last, date=self.day, policy=self.policy, capitalCap=cap, cash=cash,
                        capitalSource='USER_CONFIRMED' if arm else 'CARRY_ONLY' if managing else 'PRACTICE_AMOUNT', arm=digest(arm) if arm else None,
                        baseCap=cap if first else old.session['baseCap'], realized=old.realized, position=p,
                        age=self.age(p['entry']) if p else 0, priorClose=prior, openingTotal=opening,
                        totalFrom=(opening or 0) if fresh else old.session['totalFrom'] if old.session else 0,
                        emergencyStopPct=(old.session['emergencyStopPct'] if managing else
                                          arm['emergencyStopPct'] if arm else self.cfg.emergency_stop_pct),
                        noBuyDates=sorted({*(arm['noBuyDates'] if arm else self.cfg.no_buy_dates), *later_days(self.cfg.ticker)}),
                        **(dict(accountBase=shared) if shared else {}),
                        **(dict(beside=beside) if beside else {}), **rebase,
                        **(dict(placesCash=places) if places is not None and swing_live_a1.holds(p) else {}),
                        **(dict(coreCash=core) if core else {}),
                        # Once the approval has ended, the shares of H1 keep its name. An approval of R10 takes it away.
                        **(dict(way='H1K20') if (arm.get('core') if arm else old.session and old.session.get('way') and p and p.get('core')) else {}),
                        **(dict(guessedClose=True) if guessed and swing_live_a1.holds(p) else {}),
                        **(dict(lines=self.lines(now, prior)) if swing_live_r10.way(p, self.policy) is swing_live_r10 else {}),
                        **(dict(aboveAverage=self.above_average(now)) if self.policy == R6 else {}),
                        **(dict(key=self.row['key'] if self.row else None) if self.policy in MORNING else {}), **costs)
        if stop:
            self.ledger.log('halt', reason=stop)
            self.notify = True
            invalidate(self.cfg.root, self.clock(), stop)
        return True

    def above_average(self, now):
        """R6 buys only above the 200-day average. Whatever goes wrong here leaves it unknown and touches no sale."""
        try:
            return swing_live_r6.above_average(self.cfg.ticker, self.day, now)
        except Exception as exc:
            self.note('average', error=type(exc).__name__)
            return None

    def lines(self, now, prior):
        """R10 without lines still buys, at the price of the morning plan and 7% below the last buy."""
        try:
            return swing_live_r10.lines(self.cfg.ticker, self.day, now, prior)
        except Exception as exc:
            self.note('lines', error=type(exc).__name__)
            return None

    # Account truth

    def mark_reconcile(self, ok):
        self.ok = ok
        if ok is None:
            if self.unknown_since is None:
                self.unknown_since = self.checked
        else:
            self.unknown_since = None

    def settle(self, ledger, rows, holdings, problems, now, ended=False):
        """Judge an unanswered order by one more complete check. True if the records have contradicted for too long.

        Once its day has ended, an accepted order rests no more. If the broker does not list it, the same proof
        shows that it ended without another fill. Its shares may still be locked then.
        """
        s, lost = ledger.state, unanswered(ledger.state)
        problems = [p for p in problems if p != 'FOREIGN_ORDER']        # contradicted() tells whether it may be ours
        free = s.qty-sum(o.rest for o in s.open(SELL) if o not in lost)
        agreed = holdings == (s.qty, free) if lost else holdings[0] == s.qty
        if ended:
            lost += unseen(ledger, rows)
            problems = [p for p in problems if p != 'ORDER_UNSEEN']
        if not lost and not (problems and ledger is not self.ledger):
            self.absent = self.unclear = None
            return False
        if problems or not agreed or any(contradicted(ledger, rows, o) for o in lost):
            self.absent, self.unclear = None, self.unclear or now
            return seconds(now, self.unclear) >= UNCLEAR_LIMIT
        first, count = self.absent or (now, 0)
        self.absent, self.unclear = (first, count+1), None
        if count+1 >= NOT_LISTED_CHECKS and seconds(now, first) >= max(NOT_LISTED_SPAN[o.side] for o in lost):
            self.absent = None
            for o in lost:
                never = o.state == 'unknown'
                ledger.log('closed', id=o.id, state='not_submitted' if never else 'cancelled',
                           reason='NOT_LISTED' if never else 'EXPIRED', checks=count+1)
        return False

    def reconcile(self, now, final=False):
        notice = control(self.cfg.feed.parent/'reconcile.json') or {}
        due = self.feed_seq != notice.get('seq') or self.ok is not True or self.checked is None or seconds(now, self.checked) >= self.cfg.reconcile_every
        if not (final or due or self.s.open() or self.suspect):
            return
        steady = self.steady if self.ok is True and self.feed_seq == notice.get('seq') and not final else None
        self.feed_seq = notice.get('seq')
        self.checked = now
        self.steady = None
        try:
            def read(fn):
                # Only broker GETs can be retried. Record each failure, including a successful retry's first error.
                hurry = getattr(self.broker, 'hurry', nullcontext)
                for attempt in (1, 2):
                    began = self.clock()
                    try:
                        with hurry() if attempt == 1 and self.mode == LIVE else nullcontext():
                            result = fn()
                    except Exception as exc:
                        operation = getattr(exc, 'operation', None)
                        query = operation in ('inquire-daily-ccld', 'inquire-balance')
                        if query:
                            self.ledger.log('reconcile_read_error', attempt=attempt, **self.why(exc),
                                            seconds=round(seconds(self.clock(), began), 1))
                        if not query or self.mode != LIVE or attempt == 2 or not retryable_inquiry(exc):
                            raise
                    else:
                        if attempt == 2:
                            self.ledger.log('reconcile_read_recovered', operation=operation)
                        took = seconds(self.clock(), began)
                        if took >= SLOW_READ and self.mode == LIVE:
                            self.ledger.log('reconcile_read_slow', attempt=attempt, seconds=round(took, 1))
                        return result
                    time.sleep(RECONCILE_RETRY_DELAY)

            # A fill between the two endpoints makes either snapshot unsafe to apply.
            def snapshot():
                orders = getattr(self.broker, 'orders_once', self.broker.orders)
                return sorted(read(lambda: orders(self.day)), key=lambda row: row['ref'] or [])

            rows = snapshot()
            # Without shares or a pending request only a fill or a foreign order can change the balance, and the order
            # list shows both. The same list then stands for the last full check for a few seconds.
            if (steady and rows == steady[0] and seconds(now, steady[1]) < BALANCE_EVERY and not self.s.qty
                    and not self.s.unresolved and all(o.side == BUY and not o.cancel_at for o in self.s.open())):
                self.steady = steady
                return
            held, sellable = read(self.broker.holdings)
            after = snapshot()
            if rows != after:
                self.mark_reconcile(None)
                self.suspect = self.absent = None
                self.note('reconcile', ok=None, problems=['ORDERS_CHANGED'])
                return
        except Exception as exc:
            self.mark_reconcile(None)
            self.suspect = self.absent = None
            self.note('reconcile', ok=None, problems=[type(exc).__name__], **self.why(exc))
            return
        # The broker may release the shares of expired sales only in its evening run.
        if final and sellable == held-sum(r['remaining'] or 0 for r in rows if r['side'] == SELL):
            sellable = held
        # The list can arrive after the close although it was asked for before. Allow the broker's clock five seconds.
        seen = self.clock()+timedelta(seconds=5)
        s, known = self.s, len(self.ledger.events)
        over = seen.hour*60+seen.minute >= self.close
        problems = match_orders(self.ledger, rows, now, self.cfg, final, over)
        for side in {s.orders[e['id']].side for e in self.ledger.events[known:] if e.get('reason') == 'REFUSED'}:
            self.after[side] = now+timedelta(seconds=10)        # like a refusal at submit
            if side == SELL and self.rejected(SELL):
                self.halt('ORDER_REJECTED')
        if self.settle(self.ledger, rows, (held, sellable), problems, now, ended=final):
            problems.append('ORDER_UNKNOWN')
        free = held-sum(o.rest for o in s.open(SELL))
        if not s.unresolved and held != s.qty:
            problems.append('POSITION')
        # After the close nothing can be sold. The next morning waits until the shares are free.
        elif not s.unresolved and not (final or over) and sellable != free:
            problems.append('LOCKED' if sellable < free else 'SELLABLE')
        # An order placed by hand ends the buys. The exits go on while our own orders and the holdings are certain.
        # The stranger may also be an order of ours whose answer was lost.
        self.foreign = 'FOREIGN_ORDER' in problems
        noted = sorted(set(problems))
        lost = unanswered(s)+[s.orders[e['id']] for e in self.ledger.events
                              if e.get('reason') == 'NOT_LISTED' and e['book'] == self.ledger.book]
        stranger = set() if any(lookalikes(self.ledger, rows, o) for o in lost) else {'FOREIGN_ORDER'}
        if set(problems) <= stranger and not s.unresolved:
            problems = []
        self.mark_reconcile(False if problems else None if s.unresolved else True)
        self.sellable = sellable
        self.note('reconcile', ok=self.ok, problems=noted)
        if not problems:
            self.suspect = None
            self.steady = (rows, now) if self.ok and not self.foreign else None
        else:
            signature = (sorted(problems), rows, held, sellable, s.qty)
            if not self.suspect or self.suspect[0] != signature:
                self.suspect = (signature, self.clock())
        for reason in ('ORDER_UNKNOWN', 'EXTERNAL_CANCEL'):
            if reason in problems:
                self.halt(reason)
        limit = UNCLEAR_LIMIT if 'ORDER_UNSEEN' in problems else self.cfg.mismatch_wait
        if self.suspect and not set(problems) <= WAITS | stranger and seconds(now, self.suspect[1]) >= limit:
            self.halt('MISMATCH')

    def pnl(self, price):
        s = self.s
        gain = 0 if not s.position else s.worth(price) if price and not rebased(s) else None
        total = None if gain is None else s.realized+gain
        opening = s.session['openingTotal']
        return dict(realized=s.realized, unrealized=gain,
                    total=None if total is None else total-s.session['totalFrom'],
                    day=None if None in (total, opening) else total-opening)

    def total_base(self, session):
        """The amount whose tenth is the total loss limit."""
        return base_of(session)

    def lost(self, total):
        """Whether the total limit is reached. `total` is the result of this stock, None without a price."""
        return total is not None and total <= -self.total_base(self.s.session)*self.cfg.total_loss_pct/100

    def watch(self, q):
        s, cfg = self.s, self.cfg
        if killed(cfg.root):
            self.halt('KILL_SWITCH')
        base, prior = q and q['base'], s.session['priorClose']
        older = swing_live_a1.holds(s.position) and s.position['entry'] != self.day

        def compare():
            if base and 'REBASED' not in s.hits and far(base, prior):
                # The 15:19 price is not the close: an auction far from it looks like a split. A1 and R10 would never forget one.
                self.ledger.log('limit', hit='REBASED', **(dict(base=base, split=self.moved(self.day, base)) if older else {}))
        if older:
            compare()       # before the loss limits: it makes the result of these shares unknown
        money = self.pnl(self.mark(q, self.clock()))
        unclear = older and (not base or s.session.get('guessedClose'))      # a split of today would not show
        if 'TOTAL' not in s.hits and self.lost(None if unclear else money['total']):
            self.ledger.log('limit', hit='TOTAL')
        # On a later day of kept shares the approval ended long ago. A newer one must not end with them.
        if self.mode == LIVE and 'TOTAL' in s.hits and not s.halt and not (s.session['carryTotal'] and keeps(s.position)):
            try:
                invalidate(cfg.root, self.clock(), 'TOTAL_LOSS')
            except Exception as exc:
                # The sale must not wait for it. A file that is damaged or ahead of the clock ends every approval as
                # well (active_since), the limit ends today's buys, and the next tick tries again.
                self.note('revoke_error', error=type(exc).__name__)
        if money['day'] is not None and 'DAY' not in s.hits and (
                money['day'] <= -s.session['capitalCap']*cfg.day_loss_pct/100):
            self.ledger.log('limit', hit='DAY')
        if not older:
            compare()

    # Decisions

    def levels(self, s):
        p = traded(s.position)
        if not s.position:
            return None
        if not p:       # the core of H1 alone: nothing of it is ever sold, and R10 begins with its first buy
            return dict(stop=None, target=None, lastDay=False, emergency=None,
                        age=s.session['age'] if s.position['entry'] != self.day else 0)
        age = s.session['age'] if p['entry'] != self.day else 0
        key = p['qty'], p['avg'], p['stage'], p['sold'], age, rebased(s)
        if key != self.level_key:
            have = dict(qty=p['qty'], avg=p['avg'], stage=p['stage'], sold=p['sold'], age=age)
            out = (dict(stop=None, target=None, lastDay=False) if self.policy == ONE_SHARE else
                   swing_live_r10.way(p).exits(p['r5'], cost=1+s.session['fee']+s.session['slip'], anchor=p.get('anchor'), **have) if self.policy in MORNING else engine('exits', **have))
            if rebased(s):
                out['target'] = None        # the average price is in old money
            width = None if swing_live_a1.holds(p) else s.session['emergencyStopPct']
            self.level_key, self.level = key, dict(out, age=age, emergency=width and p['avg']*(1-width/100))
        return self.level

    def exits(self, q, now, minute):
        s = self.s
        if not s.position or not self.opened <= minute < self.close:
            return
        if 'TOTAL' in s.hits and s.exit != 'TOTAL_LOSS' and not keeps(s.position):
            self.ledger.log('exit', reason='TOTAL_LOSS')
        lv, price = None if s.exit else self.levels(s), q['price']
        if not s.exit:
            reason = ('STOP' if lv['stop'] and price <= lv['stop'] else
                      'EMERGENCY_STOP' if lv['emergency'] and price <= lv['emergency'] else
                      'TIME' if lv['lastDay'] and (lv.get('atOpen') or minute >= self.close-20)
                      and not self.waits_for_auction(now) else
                      'TEST' if self.policy == ONE_SHARE else None)
            if reason:
                self.ledger.log('exit', reason=reason)
        if self.waits_for_auction(now) and (not s.exit or minute >= self.close-10):
            if s.signal != 0:
                self.ledger.log('signal', signal=0)     # withdraws the buys
            return self.finish(now)
        selling = s.open(SELL)
        if s.exit:
            for o in s.open(BUY) if self.policy in MORNING else ():
                self.cancel(o, now)     # they can stop out above their own resting buys
            touch = min(q['bid1'] or price, price)
            for o in selling:
                if o.reason == 'TARGET' or seconds(now, o.at) >= self.cfg.chase and o.limit > touch:
                    self.cancel(o, now)
            if not s.open(SELL) and self.spare():
                self.send(SELL, None, self.down(touch, q['base']), self.spare(), s.exit)
        elif lv['target'] and not selling and price >= lv['target']['price']:
            t = lv['target']
            limit = t['price']
            if swing_live_a1.holds(s.position):     # it can be below what the exchange accepts today
                limit = max(limit, swing_live_r5.limit(min(self.lowest(q['base']), price), True))
            self.send(SELL, t['stage'], limit, t['qty'], 'TARGET')

    def finish(self, now):
        """Closing auction: put out the rest of a due exit that has no order. A resting sale keeps its place."""
        s, q = self.s, self.auction()
        if q is None:
            return
        if not s.exit:
            self.ledger.log('exit', reason=self.due())
        for o in s.open(BUY):
            self.cancel(o, now)
        if not s.open(SELL) and self.spare():
            self.send(SELL, None, q.get('limit') or self.down(q['price'], q['base']), self.spare(), s.exit)

    def spare(self):
        """The shares that may be sold and are not in a resting sale. The core of H1 never belongs to them."""
        return (traded(self.s.position) or {}).get('qty', 0)-sum(o.rest for o in self.s.open(SELL))

    def lowest(self, base):
        """The lowest price the exchange accepts today, or 3% above the estimate from the 15:19 price."""
        return self.lower or (lower_limit(base) if base else lower_limit(self.s.session['priorClose'])*1.03)

    def down(self, touch, base):
        """One percent through the bid fills at the bids above it but still caps the slippage.

        The exchange refuses a price below the lower limit, so the limit is the floor. Without the exact limit
        the 15:19 price only estimates it. The bid is then offered as it is from 3% above the estimate, because
        a price that is being traded is never below the limit.
        """
        price = int(max(touch*.99, min(self.lowest(base), touch)))
        return price-price % h.tick(price)

    def allowed(self):
        """A plan of today that says yes. Shares of R10 are added to without one, the core of H1 is not bought."""
        return bool(self.valid_decision() and self.row['allow'])

    def core(self, q, now, minute):
        """H1: buy the core at the best ask, until the first day with a share of it is over. True if an order was sent.

        It has its own order, its own money and its own pause after a failure, so it and the places never wait for each other.
        """
        s = self.s
        if not s.session.get('coreCash') or s.core_off or minute < self.opened+swing_live_h1.AFTER_OPEN:
            return False
        if not self.allowed() or not s.position and s.basis.get('r5', {}).get('policy') != R10:     # the places come first
            return False
        if q['ask1'] >= s.session['priorClose']*swing_live_a1.LATE_HIGHEST:
            self.ledger.log('core_off')         # for the whole day, as with the late first buy. A resting order is withdrawn.
            return False
        for o in s.open(BUY):
            if o.reason == swing_live_h1.REASON:
                if o.limit < q['ask1'] and seconds(now, o.at) >= self.cfg.chase:
                    self.cancel(o, now)         # the rest follows the price once the cancel is confirmed
                return False
        need = swing_live_h1.need(s, q['ask1'])
        if not need or self.rejected(BUY, core=True) or now < max(self.after[BUY], self.core_after):
            return False
        power = self.power()
        self.note('funds', known=power is not None)
        qty = min(need, int(max(0, min(power or 0, s.cash-s.reserved()))//(q['ask1']*(1+s.session['fee']))))
        sent = bool(qty) and self.send(BUY, swing_live_h1.STAGE, q['ask1'], qty, swing_live_h1.REASON)
        if not sent or qty < need:
            self.core_after = now+timedelta(seconds=60)
        return sent

    def buys(self, q, now):
        s = self.s
        if self.policy == ONE_SHARE and (s.qty or any(o.side == BUY for o in s.orders.values())):
            return      # one attempt, one share
        if self.policy in MORNING and s.signal == 0:
            return
        if self.late():
            if q['ask1'] >= s.session['priorClose']*swing_live_a1.LATE_HIGHEST:
                self.ledger.log('signal', signal=0)     # at the upper limit. The next session tries again.
                return
            if s.plan is not None and (not s.late or self.behind(q, now)):
                self.ledger.log('signal', signal=1)     # withdraws the order. The new plan waits until that is confirmed.
        if s.plan is None:
            if swing_live_h1.side(s).open(BUY):
                return  # the old ladder must be confirmed gone before sizing a new one
            self.replan(q)
        todo = []
        for b in s.plan['buys'] if s.plan else []:
            mine = [o for o in s.orders.values() if o.side == BUY and o.plan == s.plans and o.stage == b['stage']]
            if any(o.state == 'rejected' for o in mine):
                break
            need = b['qty']-sum(o.filled+o.rest for o in mine)
            if need > 0:
                todo.append((b, need))
        if not todo or now < self.after[BUY]:
            return
        power = self.power()
        self.note('funds', known=power is not None)
        if power is None:
            self.after[BUY] = now+timedelta(seconds=10)
            return
        for b, need in todo[:self.batch]:
            unit = b['limit']*(1+s.session['fee'])
            qty = min(need, int(max(0, min(power, s.cash-s.reserved()))//unit))
            sent = qty and self.send(BUY, b['stage'], b['limit'], qty)
            if qty and not sent:
                return
            if qty < need:
                self.after[BUY] = now+timedelta(seconds=60)
                self.note('reduced', stage=b['stage'], planned=need, affordable=qty)
                break
            power -= qty*unit

    def waited(self):
        """A1 and R10: swing_live_a1.waited() for today, read again only when an approval was given or ended."""
        root = self.cfg.root
        way = swing_live_h1 if swing_live_h1.mixed(self.s if self.s.session else self.carried or State()) else swing_live_a1
        files = [way, *(control(root/name) for name in ('revoked.json', STANDING[self.policy]))]
        if self.waits is None or self.waits[0] != files:
            self.waits = files, way.waited(root, self.day, self.ledger.book, self.clock, self.policy)
        return self.waits[1]

    def late(self):
        """A1 and R10: whether the first stage is bought at the best ask now. Not when a part was bought at the price of the plan."""
        s, now = swing_live_h1.side(self.s), self.clock()
        if self.policy not in KEEP or not self.last+1-swing_live_a1.LATE_MINUTES <= now.hour*60+now.minute <= self.last:
            return False
        return s.late or not s.position and not any(o.filled for o in s.orders.values()) and (
            self.waited() or 0) >= swing_live_a1.LATE_DAY-1

    def behind(self, q, now):
        """The best ask went above the late order. Like an all-out exit it follows after a few seconds."""
        s = swing_live_h1.side(self.s)
        return any(b['limit'] < q['ask1'] and b['qty'] > sum(o.filled for o in s.orders.values() if o.side == BUY and o.plan == s.plans)
                   for b in s.plan['buys']) and all(seconds(now, o.at) >= self.cfg.chase for o in s.open(BUY))

    def touched(self, q, minute):
        """R6 and R7 without shares: the price is already at the one that sells everything, so nothing is bought."""
        stop = swing_live_r6.sixth(self.row['plan'], self.s.session['priorClose'])
        return bool(stop and not self.s.position and q and minute >= self.opened and q['price'] <= stop)

    def replan(self, q):
        s = self.s
        if self.policy == ONE_SHARE:
            if q['ask1']:
                self.ledger.log('plan', signal=None, anchor=s.session['priorClose'], weights=[],
                                buys=[dict(stage=1, limit=int(q['ask1']), qty=1)])
            return
        s = swing_live_h1.side(s)       # its amount and cash are those without the core
        p = s.position
        if swing_live_a1.holds(p) or not p and self.policy in KEEP:
            day, way = s.session, swing_live_r10.way(p, self.policy)
            if self.late():
                self.ledger.log('plan', **way.late(self.row, day, s.cash, q['ask1']))
                return
            self.ledger.log('plan', **way.ladder(self.row, p, day['priorClose'], day['capitalCap'], swing_live_a1.money(s),
                                                 p and self.levels(s)['age'], day['fee'], day['slip'], day.get('lines')))
            return
        seed = dict(cash=max(0, s.cash), shares=s.qty, position=p and dict(
            {k: p[k] for k in ('anchor', 'weights', 'stage', 'sold', 'avg', 'lastLimit', 'r5') if k in p},
            budget=0, age=self.levels(s)['age']))
        if self.policy in MORNING:
            self.ledger.log('plan', **swing_live_r6.ladder(self.row, seed, s.session['fee'], s.session['slip']))
            return
        self.ledger.log('plan', **engine('ladder', row=self.row, seed=seed))

    def power(self, limit=None, qty=None):
        """Cash the broker will let us use now without margin. None when unknown or in debt."""
        try:
            funds = self.broker.funds() if limit is None else self.broker.funds(limit)
            out = engine('capital', ticker=self.cfg.ticker, funds=funds)
            self.lower = funds.get('lower') or self.lower
        except Exception as exc:
            self.held_back(BUY, held_back(exc))
            return None
        if out['blocked']:
            self.held_back(BUY, out['blocked'])
            return None
        if limit is not None and qty > funds['maxQty']:
            # A known broker cap must not produce a stream of unsent intents.
            self.note('quantity_cap', requested=qty, limit=limit, allowable=funds['maxQty'])
            return 0
        return min(out['limit'], min(funds[k] for k in ('cash', 'nextCash', 'settlement'))-self.s.reserved())

    def trade(self, q, now, minute):
        s, cfg = self.s, self.cfg
        if q or self.quiet():
            self.feed_at = now
        try:
            gate = self.live_gate()
        except Exception as exc:
            gate = ['APPROVAL_ERROR']
            self.note('approval_error', error=type(exc).__name__)
        hard, wait, stop = [], [], []
        if s.halt:
            hard.append('HALTED')
        if self.mode == LIVE:
            stop += gate
        else:
            self.note('live_gate', would_block=gate)
        last = q or self.quote(SELL)
        if last is None:
            (hard if seconds(now, self.feed_at) >= cfg.feed_lost else wait).append('FEED')
        elif not (last['vi'] is False and last['halted'] is False):
            wait.append('VI_OR_HALT')
        if self.ok is not True:
            wait.append('UNRECONCILED')
        if s.unresolved:
            wait.append('ORDER_UNKNOWN')
        self.judge(last, now, minute)
        if (not s.exit and not s.halt and minute < self.close-10 and self.waits_for_auction(now) and self.levels(s)['lastDay']
                and (hard or wait or q is None or self.sellable != s.qty or not self.session.get('continuousEnd')
                     or os.path.lexists(cfg.root/NO_AUCTION_SELL))):
            self.ledger.log('exit', reason='TIME')      # anything odd before the auction: sell from 15:10 like R5
        if not hard and not wait:
            self.exits(last, now, minute)
        elif not {'HALTED', 'UNRECONCILED', 'ORDER_UNKNOWN'}.intersection(hard+wait):
            self.finish(now)        # The closing auction never passes the price checks above and has its own.
        stop += self.buy_blocks(minute)
        self.note('blocked', orders=hard+wait, buys=stop)
        if self.policy in MORNING and s.signal != 0 and self.row and self.row['date'] == self.day and (
                not self.row['allow'] or self.touched(last, minute)):
            self.ledger.log('signal', signal=0)     # no buys for the rest of the day, also when the reason disappears
        if not hard and not stop and self.policy == R4 and digest(self.row) != self.row_key:
            change = engine('signal', row=self.row)
            self.row_key = digest(self.row)
            if change is not None and change != s.signal:
                self.ledger.log('signal', signal=change)
        for o in s.open(BUY):
            stale = self.policy == ONE_SHARE and seconds(now, o.at) >= cfg.chase
            if hard or stop or (s.core_off or not self.allowed() if o.reason == swing_live_h1.REASON else s.plan is None or o.plan != s.plans or stale):
                self.cancel(o, now)
        if not hard and not stop and not wait and not s.unresolved and self.order_quote_fresh(q, self.clock()):
            if not self.core(q, now, minute) or self.batch is None:
                self.buys(q, now)

    # Writes

    def send(self, side, stage, limit, qty, reason=None):
        s, now = self.s, self.clock()
        require(type(limit) is int and limit > 0 and limit % h.tick(limit) == 0 and type(qty) is int and qty > 0)
        prior = s.session['priorClose']
        # The exchange counts 30% from the closing auction. down() keeps a sale inside that limit, so its bound here is
        # wider and only stops an absurd price.
        if prior and not prior*(.7 if side == BUY else .65) <= limit <= prior*1.3:
            self.note('price_band', side=side, limit=limit)
            return False
        if side == SELL:
            if s.position and s.position.get('core') and qty > self.spare():
                self.note('core_kept', qty=qty, spare=self.spare())     # the last guard: no way of this program sells the core
                return False
            require(qty <= s.qty-sum(o.rest for o in s.open(SELL)))
            if self.checked != now and self.mode == LIVE:
                self.checked = None
                self.reconcile(now)
        if s.unresolved or now < self.after[side] or not self.authorized(side):
            return False
        if self.mode == LIVE and side == BUY:
            power = self.power(limit, qty)
            self.note('funds', known=power is not None)
            if power is None or power < qty*limit*(1+s.session['fee']):
                self.after[BUY] = self.clock()+timedelta(seconds=10)
                return False
        if side == BUY:
            if s.hits or self.day in s.session['noBuyDates'] or now.hour*60+now.minute > self.last:
                return False
            require(s.reserved()+qty*limit*(1+s.session['fee']) <= s.cash+.01)
            if self.policy == ONE_SHARE:
                require(qty+sum(o.filled+o.rest for o in s.orders.values() if o.side == BUY) <= 1)
        elif qty > self.sellable or qty > self.spare():     # the check above can have recorded a fill
            return False
        order = f'{side}-{len(s.orders)+1}'
        checked = self.clock()
        if not self.authorized(side) or side == BUY and checked.hour*60+checked.minute > self.last:
            return False
        self.ledger.log('intent', id=order, side=side, stage=stage, limit=limit, qty=qty, reason=reason, plan=s.plans)
        try:
            ref = self.broker.submit(side, limit, qty)
        except NotSubmitted as exc:
            # No POST. Reconcile the account and re-evaluate the guards before another intent.
            self.ledger.log('closed', id=order, state='not_submitted', reason='PRE_SEND_GUARD')
            self.ok, self.checked = None, None
            if self.unknown_since is None:
                self.unknown_since = self.clock()
            # A sell waits for that clean check only. Nothing was sent, so it cannot use up the rejections.
            self.after[side] = self.clock()+timedelta(seconds=10 if side == BUY else 0)
            self.held_back(side, exc)
            return False
        except h.BrokerRejected as exc:
            self.ledger.log('closed', id=order, state='rejected', brokerCode=exc.code)
            self.after[side] = now+timedelta(seconds=10)
            if side == SELL and self.rejected(SELL):
                self.halt('ORDER_REJECTED')
            return False
        except Exception as exc:
            self.ledger.log('unknown', id=order, **self.why(exc))
            return False
        self.ledger.save_ref(order, ref)
        self.ledger.log('accepted', id=order)
        return True

    def cancel(self, o, now):
        ref = self.ledger.ref(o)
        if self.clock().date().isoformat() != self.day or self.mode == LIVE and (
                binding(self.cfg.root, self.broker) != self.s.session['binding']):
            return
        if ref is None or o.unresolved or o.cancel or o.cancel_at and seconds(now, o.cancel_at) < 5:
            return
        self.ledger.log('cancel_intent', id=o.id)
        try:
            self.broker.cancel(ref, o.side, o.rest)
        except h.BrokerRejected as exc:
            self.ledger.log('cancel_rejected', id=o.id, brokerCode=exc.code)    # often already filled
        except Exception as exc:
            self.ledger.log('cancel_unknown', id=o.id, **self.why(exc))
        else:
            self.ledger.log('cancel_accepted', id=o.id)

    def why(self, exc):
        details = getattr(self.broker, 'diagnosis', lambda e: {})(exc)
        result = dict(error=type(exc).__name__)
        if 'operation' in details:
            operations = ('local', 'auth', 'inquire-daily-ccld', 'inquire-balance', 'inquire-psbl-rvsecncl',
                          'inquire-psbl-order', 'inquire-account-balance', 'price', 'book',
                          'order-cash', 'order-rvsecncl')
            operation = details['operation']
            result['operation'] = next((op for op in operations if type(operation) is str and operation == op), 'local')
        if type(details.get('httpStatus')) is int and 100 <= details['httpStatus'] <= 599:
            result['httpStatus'] = details['httpStatus']
        if 'brokerCode' in details:
            result['brokerCode'] = h.broker_code(details['brokerCode'])
        if type(exc) is ValueError:
            value = exc.args[0] if len(exc.args) == 1 else None
            result['valueReason'] = next((reason for reason in VALUE_REASONS if type(value) is str and value == reason),
                                         'OTHER')
        return result

    # Loop

    def mark(self, q, now):
        """Price for the loss limits and the result. After the close it is the day's last trade, however old that is."""
        if q or now.hour*60+now.minute < self.close:
            return q and q['price']
        try:
            last = control(self.cfg.feed)['symbols'][self.cfg.ticker]
            require(same_day(last['tradeAt'], now) and type(last['price']) is int and last['price'] > 0)
            return last['price']
        except (TypeError, KeyError, ValueError):
            return None

    def view(self, state):
        """What the pages and alerts say about shares of A1 and R10. The core of H1 alone has no places."""
        s, way = swing_live_h1.side(state), swing_live_r10.way(state.position)
        return way.view(s, self.day) if s.position else dict(
            policy=R10, p1=None, gain=None, sales=[], **swing_live_a1.told(state, self.day), places=[])

    def publish(self, q, now):
        # A pre-send guard can also invalidate reconciliation between checks.
        self.mark_reconcile(self.ok)
        s = self.s if self.s.session else self.carried or State()
        # Without a session today, a real halt that yesterday's book still has is shown as today's state.
        halt = self.s.halt or (s.halt if self.mode == LIVE else None)
        cap = self.s.session and self.s.session['capitalCap']
        p, lv = s.position, self.levels(s) if s.position else None
        stops = [x for x in (lv['stop'], lv['emergency']) if x] if lv else []
        base = s.session and self.total_base(s.session)
        label = '[연습] ' if self.mode == PRACTICE else ''
        save(self.folder/'status.json', dict(
            version=1, date=self.day, at=now.isoformat(), mode='HALTED' if halt else self.mode,
            armed=self.mode == LIVE and self.arm(now) is not None, policy=self.policy, ticker=self.cfg.ticker,
            buyBlocks=self.notes.get('blocked', {}).get('buys', []),
            capitalCap=cap, position=p and dict(qty=p['qty'], avg=p['avg'], stage=p['stage'],
                                                stopPrice=max(stops, default=None), day=lv['age']+1,
                                                **(dict(a1=dict(self.view(s), target=(lv['target'] or {}).get('price')))
                                                   if swing_live_a1.holds(p) else {})),
            **swing_live_h1_view.view(s, self.day),
            **(dict(firstBuy=dict(day=None if self.waited() is None else self.waited()+1, **swing_live_r10.way(None, self.policy).shown(
                self.row, self.s.session))) if self.policy in KEEP and not traded(p) else {}),
            openOrders=[dict(id=o.id, side=o.side, stage=o.stage, limit=o.limit, qty=o.qty, filled=o.filled,
                             state='cancelling' if o.cancel else o.state, **(dict(core=True) if o.reason == swing_live_h1.REASON else {}))
                        for o in s.open()],
            pnl=self.pnl(self.mark(q, now)) if self.s.session else dict.fromkeys(('realized', 'unrealized', 'day', 'total')),
            limits=dict(dayLoss=cap and cap*self.cfg.day_loss_pct/100, totalLoss=base and base*self.cfg.total_loss_pct/100,
                        # The day limit of the last session is over. Only the total one still holds before today's session.
                        hit='TOTAL' if 'TOTAL' in s.hits else 'DAY' if 'DAY' in self.s.hits else None),
            unsold=bool(self.s.ended and self.due()),
            unseen=bool(self.s.session and self.s.seen is None and now.hour*60+now.minute > self.last
                        and self.looking(now.hour*60+now.minute)),
            halt=halt and dict(reason=label+HALTS[halt['reason']], at=halt['at']),
            lastReconcile=dict(at=self.checked and self.checked.isoformat(), ok=self.ok,
                               problems=self.notes.get('reconcile', {}).get('problems', []),
                               since=self.unknown_since and self.unknown_since.isoformat())))

    def tick(self):
        now = self.clock()
        if now.date().isoformat() != self.day:
            return True
        minute = now.hour*60+now.minute
        if self.mode == LIVE and killed(self.cfg.root) and not self.s.session:
            invalidate(self.cfg.root, now, 'KILL_SWITCH')
        self.look(now)
        if self.begin(now, minute) and not self.s.ended:
            final_at = self.close+(2 if self.mode == LIVE else 0)
            final = minute >= final_at
            self.reconcile(now, final)
            q = self.quote()
            now = self.clock()
            if now.date().isoformat() != self.day:
                return True
            current_minute = now.hour*60+now.minute
            if current_minute != minute:
                self.look(now)
            minute = current_minute
            self.watch(q)
            # A final boundary crossed during the query is reconciled on the next tick.
            if not final and minute < final_at:
                fresh = self.order_quote_fresh(q, self.clock())
                self.order_quote = q
                try:
                    self.trade(q, now, minute)
                finally:
                    self.order_quote = None
                if (self.mode == PRACTICE and fresh and self.ok and self.row and self.observed != minute
                        and self.opened <= minute <= self.last):
                    self.ledger.log('observed', minute=minute)
                    self.observed = minute
            elif final and self.ok and not self.s.open():
                self.ledger.log('session_end', **(dict(unsold=self.s.qty) if self.due() else {}))
        else:
            q = self.quote()
        self.publish(q, now)
        if self.notify and self.alert:
            self.notify = False
            try:
                self.alert(self.clock())
            except Exception as exc:
                self.note('alert_error', error=type(exc).__name__)
        return self.s.ended or minute >= self.close+30

    def step(self):
        """One tick that survives an error by rebuilding everything from the ledger."""
        try:
            done = self.tick()
            self.errors = 0
            return done
        except Exception as exc:
            self.errors += 1
            self.ledger.reload()
            self.notes.clear()
            self.ok = None
            self.note('error', error=type(exc).__name__, count=self.errors)
            self.checked = self.suspect = self.absent = self.level_key = self.row_key = self.carried = None
            self.sellable = 0
            if self.errors >= 5 and 'ERROR' not in self.s.hits:
                self.ledger.log('limit', hit='ERROR')
            if self.mode == LIVE and not self.s.session and self.errors % 5 == 0:
                report_failure(self.cfg, self.clock, self.policy, exc)      # publish() was never reached
            return self.clock().date().isoformat() != self.day


def report_failure(cfg, clock, policy=None, exc=None):
    """Publish today's status for an executor that cannot start, so that somebody is told. It decides nothing.

    The newest records say whether shares are held. A position of {} means that they could not tell.
    """
    now, held, unknown, seen = clock(), None, False, set()
    day = now.date().isoformat()
    try:
        for folder in books(cfg.root, through=day):
            for book in {e['book'] for e in read_lines(folder/'events.jsonl')[0] if e['book'].startswith(LIVE)}-seen:
                s = Ledger(folder, book, clock).state
                policy = policy or (s.session or {}).get('policy') or book.split('/')[1]
                if s.session:
                    seen.add(book)
                    held, unknown = held or s.position, unknown or bool(s.open())
    except Exception:
        unknown = True          # an older folder cannot replace the one that is unreadable
    folder = cfg.root/day
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    save(folder/'status.json', dict(
        version=1, date=day, at=now.isoformat(), mode=LIVE, failing=True, armed=False, policy=policy or cfg.policy,
        ticker=cfg.ticker, buyBlocks=['EXECUTOR_ERROR'], capitalCap=None, openOrders=None, unsold=False,
        position=dict({k: held[k] for k in ('qty', 'avg', 'stage')}, stopPrice=None, day=None) if held else {} if unknown else None,
        pnl=dict.fromkeys(('realized', 'unrealized', 'day', 'total')), limits=dict.fromkeys(('dayLoss', 'totalLoss', 'hit')),
        cause=exc.cause if isinstance(exc, Stopped) else None,
        halt=dict(reason='오류가 이어져 실행기가 시작하지 못했습니다. 자동 매도가 돌고 있지 않습니다.'+(
            ' '+exc.text if isinstance(exc, Stopped) else ''), at=now.isoformat()),
        lastReconcile=dict(at=None, ok=None, since=None)))


def retryable_inquiry(exc):
    # The minute client normalizes socket failures and cut answers to these exact ValueErrors.
    return (isinstance(exc, (OSError, h.KISHTTPError, h.BrokerRejected))
            or type(exc) is ValueError and exc.args in (('KIS_TRANSPORT_FAILED',), ('KIS_INVALID_JSON_RESPONSE',)))


def part_of(cfg, now, clock):
    """The percent of the account that the valid standing approval of a stock gives it. None if its records are damaged."""
    try:
        given = replace(cfg, policy=standing_policy(cfg.root, clock))
        return share_of(standing(given, now))
    except Stopped:
        return None
    except (OSError, TypeError, ValueError, KeyError):
        return 0


def group_base(cfg, state, whole, day, now, clock):
    """The base of the one total limit of all stocks, and when that limit was reached without this stock's own record.

    A stock keeps its base. A new one joins the others. After the limit was reached the account value starts anew.
    """
    own, reached, bases, damaged = state.session and base_of(state.session), history(cfg.root, clock)[1], [], False
    for other in (config(ticker, main_root(cfg.root)) for ticker in NAMES if ticker != cfg.ticker):
        today = approval(other.root/day, now, other.ticker) or {}
        try:
            last, over = history(other.root, clock)
        except Stopped:
            damaged = True
            continue
        for base, at in over.items():
            reached[base] = max(at, reached.get(base, at), key=datetime.fromisoformat)
        bases += [today.get('accountBase'), last and base_of(last.session), today.get('capitalCap')]
    ended = None if 'TOTAL' in state.hits else reached.get(own)
    if own and own not in reached:
        return own, None
    if damaged:
        raise SystemExit('다른 종목의 거래 기록을 읽지 못해 누적 손실 한도의 기준을 정하지 못했습니다. 승인하지 않았습니다.')
    base = next((b for b in bases if b and b not in reached), whole)
    while base in reached:      # the same amount as before must not look like the limit that is over
        base -= 1
    return base, ended


def kept_beside(cfg, state, base, values, day, now, clock):
    """The shares of A1 and R10 that a new common base has to count although their own approval ended: {ticker: result at this moment}.

    Empty when another stock has the base already. None as a result: unknown, and the common limit is undecided.
    """
    others = [config(ticker, main_root(cfg.root)) for ticker in NAMES if ticker != cfg.ticker]
    lasts = {other.ticker: history(other.root, clock)[0] for other in others}
    if (any(s and s.session and base_of(s.session) == base for s in (state, *lasts.values()))
            or any((approval(other.root/day, now, other.ticker) or {}).get('accountBase') == base for other in others)):
        return {}
    return {ticker: s.realized+s.worth(s.frozen or values[ticker]/s.qty) if s.frozen or values.get(ticker) else None
            for ticker, s in lasts.items() if s and keeps(s.position)}


def places_cash(cfg, state, others, cash, usable, share, clock):
    """budget() of A1 and R10 for this morning."""
    def last(other):
        try:
            return history(other.root, clock)[0]
        except Exception:
            return None
    return swing_live_a1.budget(state, [last(other) for other in others], cash, usable, share)


def confirm(cfg, broker, policy, *, clock, calendar=h.calendar_info, ask=input, action='arm', share=100, others=(), core=0):
    """Interactive approval, or a daily cash snapshot under an existing standing approval.

    `others` are the other stocks that take part in live trading.

    While the market is closed, `approve` is checked and given for the next session. The others are refused.
    """
    require(action in ('arm', 'approve', 'prepare') and (action == 'arm' or policy in LADDERS))
    require(share == 100 and not core or action == 'approve')       # the daily preparation reads both from the approval
    require(cfg.ticker == h.OCI or policy in MORNING)
    if action != 'prepare':
        interactive()
    now = clock()
    _, session, coming = calendar(now)
    day, minute, frozen = now.date().isoformat(), now.hour*60+now.minute, set(cfg.root.glob('*/arm.json'))
    ahead = not session or minute >= minutes(session)[1]
    if ahead:
        if action != 'approve':
            raise SystemExit('오늘은 거래할 수 있는 시간이 아닙니다.')
        if session and minute < (ready := minutes(session)[1]+SETTLE):
            raise SystemExit(f'장 마감 정리 중입니다. {ready//60:02}:{ready%60:02}부터 다시 해 주십시오.')
        if not coming:
            raise SystemExit('다음 거래일을 확인하지 못했습니다. 승인하지 않았습니다.')
        day, session = coming, calendar(datetime.fromisoformat(coming+'T00:00:00+09:00'))[1]
    book = book_of(LIVE, policy)
    last = policy != R10 and previous(cfg.root, day, book_of(LIVE, R10), clock)
    if last and (last.state.position or {}).get('core'):
        raise SystemExit('프로그램이 팔지 않는 기본 보유 주식이 있어 R10과 H1K20만 승인할 수 있습니다. 다른 방식은 기본 보유를 지키지 못합니다. '
                         '다른 방식을 쓰시려면 기본 보유를 증권사 앱에서 직접 파신 뒤 기록을 맞추고(manual, acknowledge) 다시 승인해 주십시오.')
    tested = policy == R4 and action != 'prepare' and finished_trial(cfg.root/day, clock)
    path = cfg.root/day/(AFTER_TRIAL if tested else 'arm.json')
    if killed(cfg.root):
        invalidate(cfg.root, now, 'KILL_SWITCH')
        raise SystemExit('비상 정지 상태입니다.')
    if system_ready(now, cfg.root, policy) is not True:
        raise SystemExit('시스템 정상 확인이 필요합니다.')
    parts = {other.ticker: part_of(other, now, clock) for other in others}
    if action != 'prepare':
        if None in parts.values():
            raise SystemExit('다른 종목의 거래 기록을 읽지 못해 비중을 확인하지 못했습니다. 승인하지 않았습니다.')
        given = {**{NAMES[t]: part for t, part in parts.items() if part}, cfg.name: share}
        if sum(given.values()) > 100:
            most = max(parts, key=parts.get)
            raise SystemExit(' + '.join(f'{name} {part}%' for name, part in given.items())+f' = {sum(given.values())}%입니다. '
                             f'먼저 {NAMES[most]}의 비중을 줄여 다시 승인해 주십시오.')
        if cfg.ticker != h.OCI:
            try:
                rules(cfg, share, core)
            except FileNotFoundError:
                raise SystemExit('이 종목의 아침 준비 프로그램이 아직 없어 승인할 수 없습니다.') from None
            if needed := missing(cfg.ticker, now, day):
                raise SystemExit('\n- '.join([f'{cfg.name}에 아직 없는 것이 있어 승인할 수 없습니다.', *needed]))
            cfg.root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if any(e['book'].startswith(LIVE) and not (tested and e['book'] == f'{LIVE}/{ONE_SHARE}')
           for e in Ledger(path.parent, book, clock).events):
        raise SystemExit('오늘 실전 기록이 이미 있습니다. 재승인할 수 없습니다.')
    if os.path.lexists(path):
        raise SystemExit('오늘 승인 파일이 이미 있습니다. 금액은 하루 동안 바꿀 수 없습니다.')
    if exposed(cfg.root, day, clock, but=book):
        raise SystemExit('다른 실전 기록에 보유분이나 미확인 주문이 남아 있습니다.')
    old = previous(cfg.root, day, book, clock)
    state = old.state if old else State()
    try:
        account = binding(cfg.root, broker, create=action != 'prepare')
        consent = None
        if action == 'prepare':
            consent = standing(cfg, now)
            if consent['binding'] != account:
                invalidate(cfg.root, now, 'ACCOUNT')
                raise SystemExit('승인한 계좌가 달라 상시 승인을 해제했습니다.')
        trial = (Ledger(path.parent, f'{LIVE}/{ONE_SHARE}', clock) if tested
                 else previous(cfg.root, day, f'{LIVE}/{ONE_SHARE}', clock))
        require(not trial or trial.state.session['binding'] == account)
        require(not old or old.state.session['binding'] == account)
        try:
            # The executor finishes what an earlier day left open, but only after the daily amount is fixed.
            require(not state.open() or action == 'prepare' and expired(old, broker.orders(state.session['date'])))
            funds = broker.funds()
            held = broker.holdings()[0]
            values = broker.values() if others else {}
        except (OSError, ValueError) as exc:
            if action == 'prepare' and retryable_inquiry(exc):
                return os.EX_TEMPFAIL
            raise
        capital = engine('capital', ticker=cfg.ticker, funds=funds)
    except Exception:
        raise SystemExit('계좌를 조회하지 못했습니다. 승인하지 않았습니다.') from None
    if capital['blocked']:
        raise SystemExit('융자·미수가 있거나 잔고가 맞지 않습니다. 승인하지 않았습니다. '+capital['blocked'])
    if held != state.qty:
        raise SystemExit('증권사 보유 수량과 내부 기록이 다릅니다. 증권사 화면과 원장을 확인해 주십시오.')
    value = held*funds['price']
    cash = capital['limit']
    whole = cash+value+sum(values.get(other.ticker, 0) for other in others)
    share, core = (share_of(consent), core_of(consent)) if consent else (share, core)
    # Shares count first and are never sold for the share. More of them than the share: no cash to buy with.
    cash = allotted(cash, value, share, [
        (parts[other.ticker] or 0, values.get(other.ticker, 0), (approval(other.root/day, now, other.ticker) or {}).get('cash'))
        for other in others])
    cap = cash+value
    if cap <= 0:
        raise SystemExit('주문할 수 있는 현금이 없습니다.'+(
            ' 다른 종목의 보유분이나 오늘 금액이 계좌의 돈을 모두 쓰고 있습니다. 그 종목을 팔아 현금이 생긴 뒤에 다시 승인해 주십시오.'
            if others and action == 'approve' and whole > 0 else ''))
    again = 'TOTAL' in state.hits
    if state.halt:
        raise SystemExit('이전 정지 기록을 먼저 대조하고 확인해야 합니다.')
    base = None
    if others:
        base, ended = group_base(cfg, state, whole, day, now, clock)
        if ended and consent and datetime.fromisoformat(consent['at']) <= datetime.fromisoformat(ended):
            invalidate(cfg.root, now, 'TOTAL_LOSS')
            raise SystemExit('모든 종목을 합친 누적 손실이 한도에 도달해 상시 승인을 해제했습니다.')
        again = again or bool(ended)
    kept = held and keeps(state.position)
    if kept and consent and again:      # an approval from before the limit was reached never counts as the new one
        reached = history(cfg.root, clock)[1].get(base_of(state.session))
        if reached and datetime.fromisoformat(consent['at']) <= datetime.fromisoformat(reached):
            invalidate(cfg.root, now, 'TOTAL_LOSS')
            raise SystemExit('누적 손실 이후 사용자 재승인이 필요합니다.')
    if again and (held and not kept or consent and not consent['reapproved']):
        raise SystemExit('누적 손실 이후 청산과 사용자 재승인이 필요합니다.')
    if consent:
        require(consent == standing(cfg, clock()))
        stamp = clock()
        # Do not let a pre-open inquiry cross the opening auction.
        if stamp.date() != now.date() or now.hour*60+now.minute < minutes(session)[0] <= stamp.hour*60+stamp.minute:
            raise SystemExit('장전 준비 시간이 지났습니다.')
        beside = base and kept_beside(cfg, state, base, values, day, now, clock)
        return freeze(cfg, path, stamp, account, policy, cash, held, funds['price'], again, consent, base, **(
            dict(placesCash=places_cash(cfg, state, others, cash, capital['limit'], share, clock))
            if swing_live_a1.holds(state.position) else {}), **(dict(beside=beside) if beside else {}))
    limit = base if others else base_of(state.session) if state.session and not again else cap
    print(f'적용 {day}(다음 거래일)부터 · 종목 {cfg.name}({cfg.ticker})' if ahead else f'날짜 {day} · 종목 {cfg.name}({cfg.ticker})')
    first = swing_live_r10.parts_of(cfg.ticker)[0]
    there = (state.position or {}).get('core')
    # For H1: the money of the core, and the amount whose parts R10 buys.
    own = swing_live_h1.core_cash(dict(capitalCap=cap, core=core), cash) if core and not there else 0
    rest = cash-own if core or there else cap
    print('방식 '+('H1K20 (기본 보유 20%를 사서 들고 있고, 나머지는 '+swing_live_r10.name(cfg.ticker)+'과 같음. 손절 없음)' if core else {R4: 'R4 분할 매수', R5: 'R5 매일 아침 AI가 정하는 분할 매수',
                    R6: 'R6 매일 아침 AI가 정하는 다섯 번 분할 매수',
                    R7: 'R7 매일 아침 AI가 정하는 다섯 번 분할 매수(처음에 많이)',
                    A1: 'A1 공격형 (첫 매수 절반, 나머지는 아래 정한 자리에서. 손절 없음)',
                    R10: f'{swing_live_r10.name(cfg.ticker)} ('+(f'R10과 같고 첫 매수만 {first}%' if cfg.ticker in swing_live_r10.OWN else
                                                                  '차트의 선에서 조금씩 시작해 아래로 갈수록 더 많이')+'. 손절 없음)'}[policy] if policy in LADDERS else '1주 실주문 시험 (매도 1호가에 1주를 사고 확인 후 바로 팝니다)'))
    amount = f'{"지금 계좌로 계산한" if ahead else "오늘"} 기준 금액 {cap:,}원'
    if share == 100:
        print(f'{amount} = 미수 없는 현금 {cash:,}원 + 보유 {held}주 평가 {value:,}원')
    elif cap < whole*share//100:        # only with other stocks
        print(f'{amount} (계좌 평가금 {whole:,}원의 {share}%보다 적습니다. 다른 종목이 쓰고 있어 현금이 모자랍니다)')
    else:
        print(f'{amount} = 계좌 평가금 {whole:,}원의 {share}%' if value <= whole*share//100 else
              f'{amount} = 보유분 평가액 (계좌 평가금 {whole:,}원의 {share}%보다 많아 새로 사지 않습니다)')
    if ahead:
        fixed = minutes(session)[0]-14      # START['preflight'] in tools/swing_session.py
        print(f'실제 금액은 그날 아침 {fixed//60:02}:{fixed%60:02}에 계좌를 다시 읽어 정합니다. 그 전에 계좌의 돈이 바뀌면 금액도 바뀝니다.')
    if others:
        print('종목별 비중: '+', '.join(f'{name} {part}%' for name, part in given.items())
              + (f'. 나머지 {100-sum(given.values())}%는 새로 쓰지 않습니다.' if sum(given.values()) < 100 else ''))
        print(f'계좌 평가금 {whole:,}원에는 모든 실전 종목의 보유분이 들어 있습니다.')
    if share != 100:
        print(f'나눔: 쓸 현금 {cash:,}원 + 보유 {held}주 평가 {value:,}원')
        if state.session and not again and not others:
            print('누적 손실 한도의 기준은 처음 시작한 날의 금액이고, 비중을 줄여도 바뀌지 않습니다.')
        print(('한 자리의 돈이 한 주 값보다 적으면 건너뛰고 그 돈을 다음 자리에 더합니다. ' if policy == R10 else
               '한 단계의 돈이 한 주 값보다 적으면 그 단계와 그 아래 단계는 그날 사지 않습니다. ')
              + f"지금 한 주는 기준 금액의 {funds['price']*100/cap:.1f}%입니다.")
    if policy == R10 and funds['price']*100 > first*rest and not ((core or there) and traded(state.position)):
        print(f'지금 한 주가 첫 매수의 몫({"기본 보유를 뺀 금액" if core or there else "기준 금액"}의 {first}%)보다 비쌉니다. 이대로는 첫 매수를 하지 못하고, 셋째 날에도 사지 않습니다.')
    print(f'하루 손실 한도 {cap*cfg.day_loss_pct//100:,}원 (−{cfg.day_loss_pct}%): 신규 매수를 멈춥니다.')
    print(f'누적 손실 한도 {limit*cfg.total_loss_pct//100:,}원 (−{cfg.total_loss_pct}%): '
          + ('모든 실전 종목의 손익을 합쳐 셉니다. 닿으면 모든 종목의 ' if others else '')+'신규 매수를 중단하고 '
          + (sold_by_limit(cfg, core) or '보유분 청산을 시도합니다.'))
    print('비상 손절 '+(f'사용 안 함 ({way_name(policy, cfg.ticker, core)}에는 손절이 없습니다)' if policy in KEEP else f'평균 매수가 −{cfg.emergency_stop_pct}%' if cfg.emergency_stop_pct else
                    '사용 안 함 (여섯 번째 가격에 닿으면 모두 파는 규칙은 따로 있습니다)' if policy in SIXTH else '사용 안 함 (6회 매수 전에는 손절이 없습니다)'))
    if day in cfg.no_buy_dates or day in later_days(cfg.ticker):
        print(f'{day}에는 신규 매수를 막았습니다. 보유분만 관리합니다.' if ahead else '오늘은 신규 매수를 막은 날입니다. 보유분만 관리합니다.')
    if again:
        print(f'누적 손실 한도에 도달해 끝난 기록이 있습니다. 승인하면 {"첫 거래일의" if ahead else "오늘"} 금액으로 한도를 새로 계산합니다.')
    if action == 'approve':
        if cfg.ticker != h.OCI and not ahead and f'{now:%H:%M}' >= SLOTS['r5'] and not has_plan(cfg.ticker, day):
            print('오늘 아침 AI 판단이 없어 다음 거래일부터 삽니다.')
        about = swing_live_h1_view.told(own, funds['price'], there and there['qty'], bool(held) and (
            state.position.get('r5') or {}).get('policy') != R10) if core else swing_live_h1_view.STAYS if there else ()
        return approve(cfg, account, clock, again, ask, share, frozen=frozen, starts=day if ahead else None, several=bool(others), core=core, first=about)
    if policy == R4:
        print('현금 기준 배분의 수익성 검증 근거는 부족합니다.')
    phrase = f'{day} {cfg.ticker} {cap}'+(' 재승인' if again else '')
    if ask(f'승인하려면 다음을 그대로 입력해 주십시오: {phrase}\n> ').strip() != phrase:
        raise SystemExit('승인하지 않았습니다.')
    if clock().date() != now.date() or clock().hour*60+clock().minute >= minutes(session)[1]:
        raise SystemExit('승인 시간이 지났습니다.')
    freeze(cfg, path, clock(), account, policy, cash, held, funds['price'], again, base=base)


def standing_policy(root, clock):
    """The approval given last decides, but shares or orders that R4 left behind are finished by R4 first."""
    left = exposed(root, clock().date().isoformat(), clock, but=book_of(LIVE, R5))
    if not any(os.path.lexists(root/STANDING[p]) for p in MORNING) or f'{LIVE}/{R4}' in left:
        return R4
    try:
        given = {p: datetime.fromisoformat(control(root/name)['at']) for p, name in STANDING.items()
                 if os.path.lexists(root/name)}
        return max(given, key=lambda p: (given[p], LADDERS.index(p)))
    except (OSError, TypeError, ValueError, KeyError):
        raise ValueError('STANDING') from None      # which one was given last is unknown, so neither is used


def freeze(cfg, path, now, account, policy, cash, held, price, again, consent=None, base=None, **more):
    require(path.parent.name == now.date().isoformat() and not killed(cfg.root))
    snapshot = dict(version=1, date=path.parent.name, at=now.isoformat(), ticker=cfg.ticker, policy=policy,
                    capitalCap=cash+held*price, cash=cash, qty=held, price=price, binding=account,
                    reapproved=again, noBuyDates=list(cfg.no_buy_dates), emergencyStopPct=cfg.emergency_stop_pct,
                    **(dict(accountBase=base) if base else {}), **more)
    share, core = (share_of(consent), core_of(consent)) if consent else (100, 0)
    if consent:
        snapshot.update(version=2, standing=digest(consent), **({} if share == 100 else dict(share=share)),
                        **(dict(core=core) if core else {}))
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as f:
        f.write(encode(snapshot))
        f.flush()
        os.fsync(f.fileno())
    publish_authority(cfg.root, now, 'PREPARED' if consent else 'DAILY', policy=policy, share=share, core=core)
    print('오늘 승인을 기록했습니다. 장전 판정이 GO여야 주문이 나갑니다.')


def halted(cfg, clock):
    """The newest real session, which has to be halted."""
    for folder in books(cfg.root, through=clock().date().isoformat()):
        candidates = [Ledger(folder, f'{LIVE}/{policy}', clock) for policy in (R4, R5, ONE_SHARE)]      # R6, R7, A1 and R10 are in the book of R5
        ledgers = [ledger for ledger in candidates if ledger.state.session]
        if ledgers:
            break
    else:
        raise SystemExit('확인할 정지 기록이 없습니다.')
    ledgers = [ledger for ledger in ledgers if ledger.state.halt]
    if not ledgers:
        raise SystemExit('확인할 정지 기록이 없습니다.')
    require(len(ledgers) == 1)
    return ledgers[0]


def reviewable(cfg, broker, ledger, day, clock):
    require(not killed(cfg.root) and not exposed(cfg.root, day, clock, but=ledger.book))
    require(binding(cfg.root, broker) == ledger.state.session['binding'])
    at = clock()
    require(at.date().isoformat() == day)
    return at


def unrecorded(cfg, broker, ledger, today, clock):
    """Every fill that no ledger knows, since the last session that was not halted. Anything unclear raises.

    A halt is carried into a new session every day, so the fills behind it can be older than the newest session.
    A review compared everything, so nothing before the day of a review is searched.
    """
    before = ledger
    while (before.state.halt and 'REVIEWED' not in before.state.hits
           and (older := previous(cfg.root, before.folder.name, ledger.book, clock))):
        before = older
    day, found, known = before.folder.name, [], []
    require((date.fromisoformat(today)-date.fromisoformat(day)).days <= 31)
    while day <= today:
        own, folder = {}, cfg.root/day
        for book in {e['book'] for e in Ledger(folder, None, clock).events if e['book'].startswith(LIVE)}:
            one = Ledger(folder, book, clock)
            known += [f for e in one.events if e['book'] == book and e['type'] == 'manual' for f in e['fills']]
            for o in one.state.orders.values():
                ref = one.ref(o)
                require(ref or o.state in ('rejected', 'not_submitted'))       # its fills would look like a stranger's
                if ref:
                    own[int(ref[1])] = o.filled, o.amount
        for r in broker.orders(day):
            require(r['ref'] and None not in (r['filled'], r['amount'], r['remaining']))
            if int(r['ref'][1]) in own:
                require((r['filled'], r['amount']) == own[int(r['ref'][1])])
                continue
            require(r['remaining'] == 0 and (r['filled'] > 0) == (r['amount'] > 0))
            if r['filled']:
                require(r['side'] and r['time'])
                found.append(dict(date=day, time=r['time'], side=r['side'], filled=r['filled'], amount=r['amount']))
        day = (date.fromisoformat(day)+timedelta(days=1)).isoformat()
    for f in known:
        if f in found:
            found.remove(f)
    return sorted(found, key=lambda f: (f['date'], f['time']))


def manual(cfg, broker, clock, ask=input):
    """Record the fills behind a halt that this program did not send, if they explain the holdings exactly.

    It sends nothing and releases nothing. acknowledge() still has to compare everything again.
    """
    interactive()
    day, ledger = clock().date().isoformat(), halted(cfg, clock)

    def checked():
        try:
            at = reviewable(cfg, broker, ledger, day, clock)
            problems = match_orders(ledger, broker.orders(ledger.folder.name), at, cfg, final=ledger.folder.name < day)
            require(not problems and not ledger.state.open())
            fills, (held, free) = unrecorded(cfg, broker, ledger, day, clock), broker.holdings()
            require(fills and held == free)
            trial = apply(deepcopy(ledger.state), dict(type='manual', at=at.isoformat(), fills=fills, qty=held))
            return fills, held, trial.position and trial.position['avg']
        except ValueError:
            raise SystemExit('조회가 실패했거나 체결 기록만으로 수량 차이를 정확히 설명할 수 없어 아무것도 기록하지 않았습니다. '
                             '남은 주문이 있는지, 보유분이 모두 매도 가능한지 증권사 앱에서 확인해 주십시오.') from None

    first = fills, held, _ = checked()
    print(f'실행기 기록은 {ledger.state.qty}주, 증권사 보유는 {held}주입니다. 아래는 실행기 기록에 없는 체결입니다.')
    for f in fills:
        t = f['time']
        print(f"  {f['date']} {t[:2]}:{t[2:4]}:{t[4:]} 주문  {'매수' if f['side'] == BUY else '매도'} {f['filled']}주  "
              f"평균 {f['amount']/f['filled']:,.2f}원  합계 {f['amount']:,}원")
    phrase = f'{cfg.ticker} 직접 매매 {len(fills)}건 반영'
    if ask(f'주문은 내지 않고 기록만 맞춥니다. 모두 본인이 낸 주문이면 “{phrase}”을 입력해 주십시오. ').strip() != phrase:
        raise SystemExit('아무것도 기록하지 않았습니다.')
    if checked() != first:
        raise SystemExit('확인하는 동안 증권사 기록이 바뀌어 아무것도 기록하지 않았습니다. 다시 실행해 주십시오.')
    ledger.log('manual', fills=fills, qty=held)
    print('체결을 기록했습니다. 정지는 그대로입니다. 이어서 acknowledge 를 실행해 주십시오.')


def acknowledge(cfg, broker, clock, ask=input):
    """Explicit review under run.lock. This cannot restore a revoked buy authorization."""
    interactive()
    day, ledger = clock().date().isoformat(), halted(cfg, clock)
    folder, state = ledger.folder, ledger.state

    def checked():
        at = reviewable(cfg, broker, ledger, day, clock)
        past, rows = folder.name < day, broker.orders(folder.name)
        problems = match_orders(ledger, rows, at, cfg, final=past)
        # An unanswered order may remain, and one of an earlier day that the broker no longer shows.
        # Nothing rests and the holdings are the ledger's, so they changed nothing.
        lost = unanswered(state)+(unseen(ledger, rows) if past else [])
        require(not set(problems)-({'ORDER_UNSEEN'} if past else set()))
        require(not any(contradicted(ledger, rows, o) for o in lost if o.state != 'unknown'))
        require(len(state.open()) == len(lost) and all(seconds(at, o.at) >= cfg.unknown_wait for o in lost))
        require(all(o['remaining'] == 0 for o in broker.orders(day)))
        require(broker.holdings() == (state.qty, state.qty))
        return lost

    checked()
    print(f"{folder.name} {cfg.name} 정지 사유와 증권사 주문·잔고를 직접 대조해 주십시오. {HALTS[state.halt['reason']]}")
    phrase = f'{cfg.ticker} {state.qty}주 정지 확인'
    if ask(f'매수 승인은 복원되지 않습니다. “{phrase}”을 입력해 주십시오. ').strip() != phrase:
        raise SystemExit('정지 상태를 유지합니다.')
    for o in checked():
        ledger.log('closed', id=o.id, state='not_submitted' if o.state == 'unknown' else 'cancelled', reason='REVIEWED')
    invalidate(cfg.root, clock(), 'REVIEWED')
    ledger.log('reviewed', halt=state.halt, qty=state.qty)
    print('대조를 확인했습니다. 보유분 관리를 재개할 수 있습니다. 신규 매수는 별도 승인과 점검이 필요합니다.')


def practice_executor(cfg, amount, clock, **options):
    """DRY_RUN wiring. The real adapter is not imported on this path."""
    left = exposed(cfg.root, clock().date().isoformat(), clock)
    if left:
        raise SystemExit('실전 보유분이나 미확인 주문이 남아 있어 연습을 시작하지 않습니다. run --live 로 관리해 주십시오.')
    broker = PracticeBroker(cfg.root/'practice-broker.json', clock, lambda: None, engine('costs'))
    ex = Executor(cfg, PRACTICE, broker, clock=clock, practice=amount, **options)
    if ex.s.session and ex.s.session['capitalCap'] != amount:
        raise SystemExit('오늘 연습 금액은 이미 정해져 있습니다.')

    def tradable():
        q = ex.quote()
        return q if q and q['vi'] is False and q['halted'] is False else None
    broker.close = ex.close
    broker.quote = tradable
    return ex


def preparable(cfg, clock):
    """The config with the policy of the standing approval that the daily preparation follows."""
    try:
        cfg = replace(cfg, policy=standing_policy(cfg.root, clock))
    except ValueError:
        raise SystemExit('상시 승인 파일을 읽지 못했습니다. 신규 매수를 준비하지 않습니다.') from None
    if not os.path.lexists(cfg.root/STANDING[cfg.policy]):
        raise SystemExit('상시 승인이 없습니다.')
    try:
        standing(cfg, clock())
    except (OSError, ValueError, KeyError, TypeError):
        invalidate(cfg.root, clock(), 'CONFIG_OR_REVOKED')
        raise SystemExit('상시 승인이 유효하지 않습니다.') from None
    return cfg


def has_plan(ticker, day):
    """Whether the morning session of this day left a valid plan."""
    try:
        return bool(swing_live_r5.saved(ticker, day))
    except (OSError, KeyError, TypeError, ValueError):
        return False


def symbol(text):
    ticker = next((t for t, name in NAMES.items() if text in (t, name)), None)
    if ticker is None:
        raise argparse.ArgumentTypeError('실전 매매를 할 수 있는 종목은 '+', '.join(NAMES.values())+'입니다.')
    return ticker


NO_LOGIN = '증권사에 연결하지 못했습니다. 바꾼 것은 없습니다. 1분 뒤 같은 명령을 다시 실행해 주십시오.'


def announce(text):
    """The phone hears of every approval typed on this PC, also of one that its owner did not type. Nothing waits for it."""
    from tools import swing_alert as alert
    if alert.channel() is None:
        sent = alert.announce(text+' 직접 하신 것이 아니면 PC에서 바로 확인해 주십시오.', datetime.now(KST))
        print('휴대폰으로도 알렸습니다.' if sent else '휴대폰 알림은 보내지 못했습니다. 위의 결과는 그대로입니다.')


def main(argv=None):
    os.umask(0o077)
    parser = argparse.ArgumentParser(description='기본은 연습(DRY_RUN)입니다.')
    sub = parser.add_subparsers(dest='action', required=True)
    verify = sub.add_parser('verify')
    verify.add_argument('--practice-date', required=True)
    verify.add_argument('--one-share-date')
    verify.add_argument('--accept-short-trial', action='store_true')
    run, arm = sub.add_parser('run'), sub.add_parser('arm')
    run.add_argument('--live', action='store_true')
    run.add_argument('--practice-amount', type=int)
    arm.add_argument('--one-share-test', action='store_true')
    allow = sub.add_parser('approve')
    for p in (allow, *(sub.add_parser(name) for name in ('revoke', 'acknowledge', 'manual'))):
        p.add_argument('--symbol', type=symbol, default=h.OCI, help='종목 번호나 이름입니다. 기본은 OCI홀딩스입니다.')
    allow.add_argument('--policy', choices=LADDERS, default=R4)
    allow.add_argument('--share', type=int, default=100, metavar='N', help='계좌의 몇 %%만 쓸지 정합니다. 10~100, 5 단위입니다.')
    allow.add_argument('--core', type=int, default=0, metavar='N', help='H1K20: 이 종목 몫의 몇 %%를 사서 늘 들고 있을지입니다. r10에서만 쓰며 20만 됩니다.')
    for p in (run, arm, allow, sub.add_parser('prepare')):
        p.add_argument('--emergency-stop-pct', type=float)
        p.add_argument('--no-buy-dates', default=','.join(Config.no_buy_dates))
    args = parser.parse_args(argv)
    share = getattr(args, 'share', 100)
    if share not in SHARES or share != 100 and args.policy not in MORNING:
        parser.error('--share 는 r5, r6, r7, a1, r10에서만 쓰며 10부터 100까지 5 단위입니다.')
    core = getattr(args, 'core', 0)
    if core and (core != CORE or args.policy != R10):
        parser.error('--core 는 r10에서만 쓰며 20만 됩니다.')
    ticker = getattr(args, 'symbol', h.OCI)
    if ticker != h.OCI and getattr(args, 'policy', R5) not in MORNING:
        parser.error(f'{NAMES[ticker]}의 방식은 r5, r6, r7, a1, r10 중에서 고릅니다.')
    if getattr(args, 'policy', None) in KEEP and args.emergency_stop_pct is not None:
        parser.error(f'{args.policy}에는 손절이 없어 --emergency-stop-pct 를 함께 쓸 수 없습니다.')

    def chosen(cfg):
        own = config(ticker, cfg.root, no_buy_dates=cfg.no_buy_dates)
        return replace(cfg, ticker=ticker, name=own.name, root=own.root, no_buy_dates=own.no_buy_dates) if ticker != h.OCI else cfg
    which = NAMES[ticker]+' · '      # On the phone nothing else says which stock was meant.
    if args.action == 'verify':
        if args.accept_short_trial and not args.one_share_date:
            parser.error('--accept-short-trial 은 --one-share-date 와 함께 지정해 주십시오.')
        return verify_system(Config(), datetime.now(KST), args.practice_date, args.one_share_date,
                             short=args.accept_short_trial)
    if args.action == 'revoke':
        revoke(chosen(Config()), lambda: datetime.now(KST))
        return announce(which+'신규 매수 승인을 해제했습니다. 보유한 주식의 매도는 계속합니다.')
    if args.action in ('acknowledge', 'manual'):
        interactive()
        from tools.swing_live_kis import KisBroker
        cfg = chosen(Config())
        with (cfg.root/'run.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            review = acknowledge if args.action == 'acknowledge' else manual
            try:
                broker = KisBroker(cfg.ticker)
            except (OSError, ValueError) as exc:
                if not retryable_inquiry(exc):
                    raise
                raise SystemExit(NO_LOGIN) from None
            return review(cfg, broker, lambda: datetime.now(KST))
    width = args.emergency_stop_pct
    if width is not None and not 0 < width < 30:
        parser.error('비상 손절은 0보다 크고 30보다 작아야 합니다.')
    dates = tuple(sorted(set(Config.no_buy_dates).union(d for d in args.no_buy_dates.split(',') if d)))
    for d in dates:
        require(datetime.fromisoformat(d).date().isoformat() == d)
    cfg = replace(Config(), emergency_stop_pct=width, no_buy_dates=dates)

    def clock():
        return datetime.now(KST)
    stocks = taking_part(cfg.root, clock, counted=True, feed=cfg.feed)
    several = [replace(stock, emergency_stop_pct=width, no_buy_dates=tuple(sorted({*dates, *stock.no_buy_dates})))
               for stock in stocks] if len(stocks) > 1 else None
    if args.action in ('arm', 'approve', 'prepare'):
        cfg = chosen(cfg)
        if args.action == 'prepare':
            if several:
                from tools import swing_live_many
                return swing_live_many.prepare(several, clock)
            cfg = preparable(cfg, clock)
            policy = cfg.policy
        else:
            policy = ONE_SHARE if getattr(args, 'one_share_test', False) else getattr(args, 'policy', R4)
            if policy in LADDERS:
                cfg = replace(cfg, policy=policy)
            interactive()
        if system_ready(clock(), cfg.root, policy) is not True:
            raise SystemExit('시스템 정상 확인이 필요합니다.')
        from tools.swing_live_kis import KisBroker
        try:
            broker = KisBroker(cfg.ticker)
        except (OSError, ValueError) as exc:
            if not retryable_inquiry(exc):
                raise
            if args.action == 'prepare':
                return os.EX_TEMPFAIL
            raise SystemExit(NO_LOGIN) from None
        done = confirm(cfg, broker, policy, clock=clock, action=args.action, share=share, **(dict(core=core) if core else {}),
                       others=[other for other in stocks if other.ticker != cfg.ticker])
        if args.action != 'approve':
            return done
        return announce(f'{which}{way_name(policy, cfg.ticker, core)} · {"계좌 전체" if share == 100 else f"계좌의 {share}%"} 상시 승인을 기록했습니다. {done}부터 적용됩니다.')
    if args.live == (args.practice_amount is not None) or args.practice_amount is not None and args.practice_amount <= 0:
        parser.error('연습은 --practice-amount 금액, 실전은 --live 중 하나만 지정해 주십시오.')
    now = clock()
    session = h.calendar_info(now)[1]
    if not session or now.hour*60+now.minute >= minutes(session)[1]:
        print(now.date(), '거래 시간이 아닙니다.')
        return 0
    if args.live and several:
        from tools import swing_live_many
        return swing_live_many.run(several, clock)
    cfg.root.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (cfg.root/'run.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.live:
            from tools.swing_live_kis import KisBroker
            day = now.date().isoformat()
            if killed(cfg.root):
                invalidate(cfg.root, now, 'KILL_SWITCH')
            if not exposed(cfg.root, day, clock) and (
                    not approval(cfg.root/day, now, cfg.ticker) or not preflight(now, cfg.root)):
                raise SystemExit('신규 매수에는 오늘 승인과 장전 판정 GO가 필요합니다.')
            broker = KisBroker(cfg.ticker)
            broker.enable_watchdog()
            from tools.swing_alert import check
            ex = Executor(cfg, LIVE, broker, clock=clock, alert=check)
            broker.authorize = ex.authorized
            print(ex.day, '실전 모드입니다. 당일 승인과 장전 GO가 없으면 기존 보유분만 관리합니다.', flush=True)
        else:
            ex = practice_executor(cfg, args.practice_amount, clock)
            print(ex.day, f'연습 모드입니다. 연습 금액 {args.practice_amount:,}원이며 실제 주문은 없습니다.', flush=True)
        from tools.swing_session import watchdog
        while not ex.step():
            watchdog()
            time.sleep(cfg.interval)
        return 0 if ex.s.ended and not ex.s.halt else 3


if __name__ == '__main__':
    sys.exit(main())
