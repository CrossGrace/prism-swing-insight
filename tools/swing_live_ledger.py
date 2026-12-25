"""Append-only order events and the state they imply. No broker access and no trading rules.

One day folder may hold several books: practice R4, real R4 and the one-share test never mix.
Broker order numbers live only in order-refs.jsonl (mode 600), never in events or status.
"""
from dataclasses import dataclass, field
from datetime import datetime
import os
import re

from mi_service.store import decode, encode, require

PRACTICE, LIVE = 'DRY_RUN', 'LIVE'
BUY, SELL = 'buy', 'sell'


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
    orders: dict = field(default_factory=dict)
    exit: str | None = None
    exited: bool = False
    hits: list = field(default_factory=list)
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
        p['avg'] = (p['avg']*p['qty']+paid)/(p['qty']+qty)
        p['qty'] += qty
        # A stage counts from its first share, which arms the sixth-buy stop as early as possible.
        if (o.stage or 0) > p['stage']:
            p.update(stage=o.stage, lastLimit=o.limit)
        s.cash -= paid*(1+fee)
        return
    p = s.position
    s.cash += paid*(1-fee-tax)
    s.realized += paid*(1-fee-tax)-qty*p['avg']*(1+fee)
    p['qty'] -= qty
    if o.reason == 'TARGET':
        p['sold'] = max(p['sold'], o.stage)
    if not p['qty']:
        # R5 can sell out while a buy below is still being withdrawn. Shares from that buy are sold for the same reason.
        s.position, s.exited, s.exit = None, True, s.exit if s.session.get('policy') == 'r5' else None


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
        s.exit = e.get('carryExit')
        if e.get('carryHalt'):
            s.halt = dict(reason=e['carryHalt'], at=e['at'])
    elif kind == 'plan':
        s.plan, s.plans, s.signal = e, s.plans+1, e['signal']
        s.basis = {k: e[k] for k in ('anchor', 'weights', 'r5') if k in e}
    elif kind == 'signal':
        s.plan, s.signal = None, e['signal']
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
    elif kind == 'halt':
        s.halt = s.halt or dict(reason=e['reason'], at=e['at'])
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
        self.events, self.torn = read_lines(self.path)
        require([e['seq'] for e in self.events] == list(range(1, len(self.events)+1)))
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


def previous(root, day, book, clock):
    """The latest earlier day of the same book. Practice and real money never inherit from each other."""
    for folder in books(root, before=day):
        ledger = Ledger(folder, book, clock)
        if ledger.state.session:
            return ledger
    return None


def exposed(root, day, clock, but=None):
    """Real books that still hold shares or have an open or unanswered order."""
    seen, found = set(), []
    for folder in books(root, through=day):
        for book in {e['book'] for e in read_lines(folder/'events.jsonl')[0]}-seen:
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
