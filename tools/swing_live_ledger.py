"""Append-only order events and the state they imply. No broker access and no trading rules.

One day folder may hold several books: practice R4, real R4 and the one-share test never mix.
Broker order numbers live only in order-refs.jsonl (mode 600), never in events or status.
"""
from dataclasses import dataclass, field
from datetime import datetime
import os
import re

from mi_service.store import decode, encode, require
from tools.swing_live_h1 import REASON as CORE, traded

PRACTICE, LIVE = 'DRY_RUN', 'LIVE'
ONE_BOOK = ('r5', 'r6', 'r7', 'a1', 'r10')       # these policies go on in the book of R5 (tools/swing_live_r6.py)
BUY, SELL = 'buy', 'sell'
# Why nothing can start, and what the user has to restore. Alerts repeat these texts, so they hold no number.
CAUSES = dict(
    LEDGER='실행기의 거래 기록 파일이 손상되었습니다. 백업에 있는 같은 날짜의 기록으로 되돌려야 합니다.',
    ACCOUNT='계좌 설정이나 계좌 표식 파일이 이 주식을 산 때와 다릅니다. 원래 설정과 파일로 되돌려야 합니다.',
    OTHER_BOOK='다른 운용 방식의 기록에 보유분이나 미확인 주문이 남아 있습니다. 그 기록을 먼저 정리해야 합니다.')


class Stopped(ValueError):
    """A condition that only the user can end. `cause` is a key of CAUSES."""

    def __init__(self, cause, day=None):
        super().__init__(cause)
        self.cause, self.text = cause, (day+' ' if day else '')+CAUSES[cause]


@dataclass
class Order:
    id: str
    side: str
    stage: int | None
    limit: int
    qty: int
    reason: str | None
    plan: int
    at: datetime
    state: str = 'intent'   # intent, accepted, partially_filled, filled, cancelled, rejected, unknown
    filled: int = 0
    amount: int = 0
    cancel: str | None = None       # intent, accepted, unknown
    cancel_at: datetime | None = None

    @property
    def live(self):
        return self.state not in ('filled', 'cancelled', 'rejected', 'not_submitted')

    @property
    def unresolved(self):
        """The broker may or may not have acted. Nothing new is sent until a query answers it."""
        return self.live and (self.state in ('intent', 'unknown') or self.cancel in ('intent', 'unknown'))

    @property
    def rest(self):
        return self.qty-self.filled if self.live else 0


@dataclass
class State:
    """What one book's events add up to."""
    session: dict | None = None
    cash: float = 0
    realized: float = 0
    position: dict | None = None
    basis: dict = field(default_factory=dict)   # anchor and weights of the latest ladder
    plan: dict | None = None
    plans: int = 0
    signal: int | None = None
    late: bool = False              # A1 and R10: today's first buy pays the best ask
    seen: int | None = None         # R7: the last normal price just before the closing auction
    orders: dict = field(default_factory=dict)
    exit: str | None = None
    exited: bool = False
    hits: list = field(default_factory=list)
    split: str | None = None        # shares of A1 or R10 after a new base price of the exchange: YES, or MAYBE until it is proved
    frozen: float | None = None     # the last price in the old money of these shares
    doubts: list = field(default_factory=list)      # base prices not yet compared with the official close before them
    core_off: bool = False          # H1: the price is at the upper limit, so the core is not bought today
    halt: dict | None = None
    ended: bool = False

    def open(self, side=None):
        return [o for o in self.orders.values() if o.live and side in (None, o.side)]

    @property
    def qty(self):
        return self.position['qty'] if self.position else 0

    @property
    def unresolved(self):
        return any(o.unresolved for o in self.orders.values())

    def reserved(self):
        return sum(o.rest*o.limit for o in self.open(BUY))*(1+self.session['fee'])

    def worth(self, price):
        """Profit of the open position at a price, after the cost of buying and of selling it."""
        if not self.position:
            return 0
        s, p = self.session, self.position
        return p['qty']*(price*(1-s['fee']-s['tax'])-p['avg']*(1+s['fee']))


def _sides(p):
    """After the shares of H1 changed: the day of the oldest share, and a side without shares begins anew."""
    if not traded(p):
        p.update(stage=0, sold=0, lastLimit=None)
        for key in ('turn', 'steps'):
            p.pop(key, None)
    p['entry'] = min(p['core']['entry'], p.get('turn', p['core'])['entry'])


def _fill(s, o, filled, amount):
    """Fills are cumulative per order, so a repeated notice changes nothing."""
    qty, paid = filled-o.filled, amount-o.amount
    if qty <= 0:
        return
    o.filled, o.amount = filled, amount
    if filled == o.qty:
        o.state, o.cancel = 'filled', None
    elif o.live:
        o.state = 'partially_filled'
    fee, tax = s.session['fee'], s.session['tax']
    if o.side == BUY:
        p = s.position = s.position or dict(qty=0, avg=0, stage=0, sold=0, lastLimit=None, entry=s.session['date'], **s.basis)
        mine, core = traded(p), p.get('core')
        if o.reason == CORE:
            if not core and p['qty']:
                p['turn'] = dict(avg=p['avg'], entry=p['entry'])
            core = core or dict(qty=0, paid=0, entry=s.session['date'])
            p['core'] = dict(core, qty=core['qty']+qty, paid=core['paid']+paid)
        elif core:
            have, avg = (mine['qty'], mine['avg']) if mine else (0, 0)
            if not mine:
                p.update(s.basis)
            p['turn'] = dict(avg=(avg*have+paid)/(have+qty), entry=mine['entry'] if mine else s.session['date'])
        p['avg'] = (p['avg']*p['qty']+paid)/(p['qty']+qty)
        p['qty'] += qty
        if o.reason == CORE:
            _sides(p)
            s.cash -= paid*(1+fee)
            return
        # A stage counts from its first share, which arms the sixth-buy stop as early as possible.
        if (o.stage or 0) > p['stage']:
            p.update(stage=o.stage, lastLimit=o.limit)
        policy = p.get('r5', {}).get('policy')
        if policy == 'r10':     # shares and money of every stage, 0 for a buy by hand. The next sale is the first one again.
            stage, steps = o.stage or 0, {n: (have, cost) for n, have, cost in p.get('steps', ())}
            have, cost = steps.get(stage, (0, 0))
            steps[stage] = have+qty, cost+paid
            p.update(sold=0, steps=[[n, *steps[n]] for n in sorted(steps)])
        if o.stage == 1 and policy == 'a1':
            have = p.get('first') or (0, 0)
            p['first'] = [have[0]+qty, have[1]+paid]        # shares and money of the first stage: P1 in swing_live_a1.py
        s.cash -= paid*(1+fee)
        return
    p = s.position
    s.cash += paid*(1-fee-tax)
    s.realized += paid*(1-fee-tax)-qty*p['avg']*(1+fee)
    p['qty'] -= qty
    if o.reason == 'TARGET':
        p['sold'] = max(p['sold'], o.stage)
    if p.get('core') and p['qty']:
        core = p['core']
        if p['qty'] < core['qty']:      # only a sale by hand gets here. It takes the other shares first.
            p['core'] = dict(core, qty=p['qty'], paid=core['paid']*p['qty']/core['qty'])
        if not traded(p):
            s.exited = True             # nothing is bought until the next session, as after a sale of everything
        _sides(p)
    if not p['qty']:
        # R5 can sell out while a buy below is still being withdrawn. Shares from that buy are sold for the same reason.
        s.position, s.exited, s.exit = None, True, s.exit if s.session.get('policy') in ONE_BOOK else None


def apply(s, e):
    kind = e['type']
    o = s.orders.get(e.get('id'))
    at = datetime.fromisoformat(e['at'])
    if kind == 'session':
        s.session, s.cash, s.realized, s.position = e, e['cash'], e['realized'], e['position'] and dict(e['position'])
        s.basis = {k: s.position[k] for k in ('anchor', 'weights', 'r5') if k in s.position} if s.position else {}
        # Keep overnight risk state in the same durable record as the position.
        if e.get('carryTotal'):
            s.hits.append('TOTAL')
        if e.get('carryRebased'):       # A1 and R10 only: their places and sale prices stay wrong until the shares are gone
            s.hits.append('REBASED')
            s.split = 'MAYBE' if e.get('doubts') else 'YES'
        s.frozen, s.doubts = e.get('frozenPrice'), list(e.get('doubts', ()))
        s.exit = e.get('carryExit')
        if e.get('carryHalt'):
            s.halt = dict(reason=e['carryHalt'], at=e['at'])
    elif kind == 'plan':
        s.plan, s.plans, s.signal = e, s.plans+1, e['signal']
        s.basis = {k: e[k] for k in ('anchor', 'weights', 'r5') if k in e}
        s.late = s.late or e.get('late', False)
    elif kind == 'signal':
        s.plan, s.signal = None, e['signal']
    elif kind == 'core_off':
        s.core_off = True
    elif kind == 'seen':
        s.seen = e['price']
    elif kind == 'intent':
        s.orders[e['id']] = Order(e['id'], e['side'], e['stage'], e['limit'], e['qty'], e['reason'], e['plan'], at)
    elif kind == 'accepted':
        o.state = 'accepted'
    elif kind == 'unknown':
        o.state = 'unknown'
    elif kind == 'fill':
        _fill(s, o, e['filled'], e['amount'])
    elif kind == 'closed':
        o.state, o.cancel = e['state'], None
        if e.get('reason') == 'NOT_LISTED' and o.side == BUY:
            s.hits.append('NOT_LISTED')     # no more buys today
    elif kind.startswith('cancel_'):
        o.cancel, o.cancel_at = dict(cancel_open=None, cancel_rejected=None).get(kind, kind[7:]), at
    elif kind == 'exit':
        s.exit = e['reason']
    elif kind == 'limit':
        s.hits.append(e['hit'])
        if e.get('split', False) is not False:
            s.split, s.frozen = 'YES' if e['split'] else 'MAYBE', s.session['priorClose']
            if not e['split']:
                s.doubts.append(dict(date=s.session['date'], base=e['base'], careful=True))
    elif kind == 'halt':
        s.halt = s.halt or dict(reason=e['reason'], at=e['at'])
    elif kind == 'manual':      # finished orders that this program did not send, confirmed by the user
        for f in e['fills']:
            require(s.position and (f['side'] == BUY or f['filled'] <= s.qty))
            _fill(s, Order('manual', f['side'], None, 0, f['filled'], 'MANUAL', 0, at), f['filled'], f['amount'])
        require(s.qty == e['qty'])
    elif kind == 'reviewed':
        require(s.halt and e['halt'] == s.halt and not s.open() and e['qty'] == s.qty)
        s.halt = None
        s.hits.append('REVIEWED')
    elif kind == 'session_end':
        s.ended = True
    return s


class Ledger:
    """events.jsonl for one day, viewed through one book."""

    def __init__(self, folder, book, clock):
        self.folder, self.book, self.clock = folder, book, clock
        self.path, self.ref_path = folder/'events.jsonl', folder/'order-refs.jsonl'
        self.reload()

    def reload(self):
        try:
            self.events, self.torn = read_lines(self.path)
            require([e['seq'] for e in self.events] == list(range(1, len(self.events)+1)))
        except (KeyError, TypeError, ValueError):
            raise Stopped('LEDGER', self.folder.name) from None
        self.state = State()
        for e in self.events:
            if e['book'] == self.book:
                apply(self.state, e)
        rows, self.refs_torn = read_lines(self.ref_path, skip=True)
        self.refs = {(r['book'], r['id']): r['ref'] for r in rows}

    def log(self, kind, **data):
        """Durable before the caller acts on it. A failed write raises, so nothing is sent."""
        e = dict(seq=len(self.events)+1, at=self.clock().isoformat(), book=self.book, type=kind, **data)
        _append(self.path, e, self.torn)
        self.torn = False
        self.events.append(e)
        apply(self.state, e)

    def save_ref(self, order, ref):
        _append(self.ref_path, dict(book=self.book, id=order, ref=ref), self.refs_torn)
        self.refs_torn = False
        self.refs[self.book, order] = ref

    def ref(self, order):
        return self.refs.get((self.book, order.id))


def read_lines(path, skip=False):
    """A line cut short by a crash was never acted on. Anything else unreadable stops the caller.

    `skip` leaves such a line out. A lost order number is found again in the broker's list.
    """
    if not os.path.lexists(path):
        return [], False
    require(not path.is_symlink())
    *lines, tail = path.read_bytes().split(b'\n')
    rows = []
    # A torn line is closed with CAN+newline before the next append, never rewritten.
    for line in (x for x in lines if not x.endswith(b'\x18')):
        try:
            rows.append(decode(line))
        except ValueError:
            if not skip:
                raise
    return rows, bool(tail)


def _append(path, value, torn):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        require(not os.fstat(fd).st_mode & 0o077)
        raw = (b'\x18\n' if torn else b'')+encode(value).encode()+b'\n'
        require(os.write(fd, raw) == len(raw))
        os.fsync(fd)
        parent = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
    finally:
        os.close(fd)


def books(root, before=None, through=None):
    """Day folders with events, newest first."""
    if not root.is_dir():
        return
    for folder in sorted(root.iterdir(), reverse=True):
        day = folder.name
        if (re.fullmatch(r'\d{4}-\d\d-\d\d', day) and (folder/'events.jsonl').exists()
                and (before is None or day < before) and (through is None or day <= through)):
            yield folder


def real_book(policy):
    return f"{LIVE}/{'r5' if policy in ONE_BOOK else policy}"


def named(folder):
    """The books that the still readable lines of a damaged day name, and that day's last status."""
    status = control(folder/'status.json') or {}
    names = {str(e['book']) for e in read_lines(folder/'events.jsonl', skip=True)[0] if isinstance(e, dict) and 'book' in e}
    if status.get('mode') in (LIVE, 'HALTED'):
        names.add(real_book(status.get('policy')))
    return names, status


def closed(folder, newer=()):
    """Whether a past day can be left out although its events cannot be read.

    A newer day of the same book took everything over, or the last status after the last event shows that nothing was
    left. Any other real book of that day was the one-share test, which has to end flat before R4 or practice starts.
    """
    try:
        names, status = named(folder)
        left = {name for name in names if name.startswith(LIVE)}-set(newer)
        if names and not left:
            return True
        last = decode(folder.joinpath('events.jsonl').read_bytes().rstrip(b'\n').rsplit(b'\n', 1)[-1])
        return (status['version'] == 1 and status['date'] == folder.name and status['mode'] in (LIVE, PRACTICE)
                and status['halt'] is None and status['position'] is None and status['openOrders'] == []
                and datetime.fromisoformat(last['at']) <= datetime.fromisoformat(status['at'])
                and left <= {real_book(status['policy']), f'{LIVE}/one-share-test'})
    except (KeyError, TypeError, ValueError):
        return False


def previous(root, day, book, clock):
    """The latest earlier day of the same book. Practice and real money never inherit from each other."""
    for folder in books(root, before=day):
        try:
            ledger = Ledger(folder, book, clock)
        except Stopped:
            names = named(folder)[0]
            if not names or book in names:
                raise               # today goes on from the result of that day
            continue
        if ledger.state.session:
            return ledger
    return None


def exposed(root, day, clock, but=None):
    """Real books that still hold shares or have an open or unanswered order."""
    seen, found = set(), []
    for folder in books(root, through=day):
        try:
            names = {e['book'] for e in Ledger(folder, None, clock).events}
        except Stopped:
            if folder.name < day and closed(folder, seen):
                continue
            raise
        for book in names-seen:
            state = Ledger(folder, book, clock).state
            if not state.session:
                continue
            seen.add(book)
            if book.startswith(LIVE) and book != but and (state.qty or state.open()):
                found.append(book)
    return found


def finished_trial(folder, clock):
    """The day's one-share test ended flat: one share bought, the same share sold, nothing open, halted or unmatched."""
    ledger = Ledger(folder, f'{LIVE}/one-share-test', clock)
    s = ledger.state
    compared = [e['ok'] for e in ledger.events if e['book'] == ledger.book and e['type'] == 'reconcile']
    return bool(s.session and s.session['date'] == folder.name and not s.halt and not s.qty and not s.open()
                and not ledger.torn and compared and compared[-1] is True
                and [(o.side, o.filled, o.state) for o in s.orders.values()] == [(BUY, 1, 'filled'), (SELL, 1, 'filled')])


def control(path, limit=1_000_000):
    """A control or feed file as a dict, or None when it is missing, unsafe or unreadable."""
    try:
        require(not path.is_symlink() and path.is_file() and path.stat().st_size < limit)
        data = decode(path.read_bytes())
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None
