"""The current market picture behind latest.json (contract: PLAN.md section 5). No network here.

How a reader tells "current" from "old", using only the fixed contract:
- `receivedAt` is set only by a trade that arrived on the current connection within LAG of its exchange
  time. After an outage it is null until such a trade arrives; price, changePct, volume and tradeAt keep
  the last known trade so that it can be shown with its own time.
- Everything without its own arrival time (quotes, program, index, VI, halt) is null until renewed.
- `at` is the time of writing. If it stops moving, the collector is dead.
- `unclear` names the stocks for which VI and halt are not both known to be off now, with the start of it: `unknown`
  since one of the two has been null, `blocked` since they have not both been false. It starts again with a connection.
"""
from collections import Counter
from datetime import datetime, timedelta
import json
import os
import re

from tools import swing_feed_protocol as p

LAG = timedelta(seconds=15)
PROOF = timedelta(seconds=60)       # Normal trading for this long outweighs a status frame that could not be read.
OVER = timedelta(seconds=180)       # And this long one that said yes, because the frame that ends it may be the unread one.
INDEXES = {'0001': 'KOSPI'}
QUOTE = ('bid1', 'ask1', 'bidQty1', 'askQty1')
YES_NO = {'Y': True, 'N': False}
PHASE = {'0': False, 'C': True}
SUSPENDED = ('164', '174')
UNREADABLE = 'unreadable'


def iso(at):
    return at.isoformat(timespec='milliseconds')


def save(path, value):
    """Replace the file in one step. One writer per file, so one fixed temporary name is enough."""
    part = path.with_name(path.name+'.part')
    with open(part, 'w', opener=lambda name, flags: os.open(name, flags, 0o600)) as stream:
        json.dump(value, stream, ensure_ascii=False, allow_nan=False)
    os.replace(part, path)


def load(path):
    try:
        value = json.loads(path.read_bytes())
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def settle(evidence):
    """Combine sources of a yes/no state. One yes is enough, one unreadable source hides a no."""
    seen = list(evidence.values())
    if True in seen:
        return True
    return False if False in seen and UNREADABLE not in seen else None


class Feed:
    def __init__(self, symbols, at, previous=None):
        self.symbols = {code: dict(price=None, changePct=None, volume=None, tradeAt=None, receivedAt=None,
                                   **dict.fromkeys(QUOTE), program=None, auction=None) for code in symbols}
        self.index = dict.fromkeys(INDEXES.values())
        self.order = {}     # Last accepted position per stream. Outlives reconnects.
        self.dropped = Counter()
        self.connected = False
        self.heard = at
        self.session = None
        self.gaps = []
        self._forget()
        # A restart on the same day is an outage too, unless one is already open.
        if previous and str(previous.get('at', ''))[:10] == at.date().isoformat():
            self.gaps = list(previous.get('gaps') or [])
            self._open_gap(previous['at'])
            # Preserve trade ordering across a process restart without restoring freshness.
            for code, row in self.symbols.items():
                try:
                    old = previous['symbols'][code]
                    stamp = datetime.fromisoformat(old['tradeAt'])
                    volume, price = old['volume'], old['price']
                    if (stamp.tzinfo and stamp.astimezone(at.tzinfo).date() == at.date() and stamp <= at
                            and type(volume) is int and volume > 0 and type(price) is int and price > 0):
                        self.order[p.PRICE, code] = stamp, volume
                        row.update(price=price, tradeAt=stamp.isoformat(), volume=volume)
                except (KeyError, ValueError, TypeError):
                    continue

    # ------------------------------------------------------------ connection

    def _open_gap(self, since):
        if not self.gaps or self.gaps[-1]['to'] is not None:
            self.gaps.append({'from': since, 'to': None})

    def _forget(self):
        self.vi = {code: {} for code in self.symbols}
        self.halted = {code: {} for code in self.symbols}
        self.doubt = {}     # code: (since, last normal book and trade) while its status is not a clear no
        self.unclear = {code: {} for code in self.symbols}
        for row in self.symbols.values():
            row.update(receivedAt=None, bookAt=None, program=None, auction=None, **dict.fromkeys(QUOTE))
        self.index = dict.fromkeys(self.index)

    def connect(self, at):
        self.connected = True
        if self.gaps and self.gaps[-1]['to'] is None:
            self.gaps[-1]['to'] = iso(at)

    def disconnect(self):
        """An outage starts at the last frame heard, not when it was noticed."""
        self.connected = False
        self._forget()
        self._open_gap(iso(self.heard))

    def close(self):
        """A planned stop. Not an outage, but nothing is current any more."""
        self.connected = False
        self._forget()

    # --------------------------------------------------------------- records

    def malformed(self, tr, at):
        self.dropped[tr or 'control', 'malformed'] += 1
        if tr == p.STATUS:
            self._unread(at)

    def _unread(self, at):
        """Some status changed and we cannot tell which, so no symbol may claim to be clear."""
        for code in self.symbols:
            self._report(code, UNREADABLE, UNREADABLE, at)

    def _report(self, code, vi, halted, at):
        """Keep what the status source says. An unreadable value does not take back a yes that was read well."""
        for state, value in ((self.vi[code], vi), (self.halted[code], halted)):
            if value != UNREADABLE or state.get(p.STATUS) is not True:
                state[p.STATUS] = value
        self.doubt.pop(code, None)
        if not self.vi[code][p.STATUS] is self.halted[code][p.STATUS] is False:
            self.doubt[code] = at, {}

    def _witness(self, code, source, normal, stamp, at):
        """Drop a status that is not a clear no once the book and a trade both show normal trading long enough after it.

        Neither an interruption nor a halt lets a stock trade continuously. Anything else than normal starts the waiting
        again. Without a book or without a trade the status stays.
        """
        if code not in self.doubt:
            return
        if not normal:
            self.doubt[code] = at, {}
            return
        since, last = self.doubt[code]
        last[source] = stamp
        proven = min(last.values())-since if len(last) == 2 else timedelta()
        states = self.vi[code], self.halted[code]
        for state in states:
            said = state.get(p.STATUS, False)
            if said is not False and proven >= (OVER if said is True else PROOF):
                del state[p.STATUS]
        if all(state.get(p.STATUS, False) is False for state in states):
            del self.doubt[code]

    def apply(self, tr, row, at):
        """Take one record. Returns why it was ignored or not understood, or None."""
        known = INDEXES if tr == p.INDEX else self.symbols
        if row['key'] not in known:
            reason = 'unknown key'
            if tr == p.STATUS:      # Only our own symbols are subscribed, so the columns are not where we look.
                self._unread(at)
        else:
            reason = {p.PRICE: self._trade, p.BOOK: self._book, p.PROGRAM: self._program,
                      p.STATUS: self._status, p.INDEX: self._index}[tr](row['key'], row, at)
        if reason:
            self.dropped[tr, reason] += 1
        return reason

    def _advance(self, stream, stamp, at, total=None, strict=False):
        """Why a record must be ignored, or None after moving the stream forward."""
        if stamp is None or stamp.date() != at.date() or stamp > at+timedelta(seconds=2):
            return 'not now'
        last = self.order.get(stream)
        if last and last[0].date() == stamp.date():
            if stamp < last[0] or (None not in (total, last[1])
                                   and (total <= last[1] if strict else total < last[1])):
                return 'duplicate or late'
        self.order[stream] = stamp, total
        return None

    def _trade(self, code, row, at):
        price, volume = p.number(row['price']), p.number(row['volume'])
        if not price or not volume or price < 0 or volume < 0:
            return 'no price'
        stamp = p.moment(row['date'], row['time'])
        # Every trade raises the day's volume, so an equal total is the same trade again.
        reason = self._advance((p.PRICE, code), stamp, at, volume, strict=True)
        if reason:
            return reason
        live = at-stamp <= LAG
        self.symbols[code].update(price=price, changePct=p.rate(row['sign'], row['rate']), volume=volume,
                                  tradeAt=stamp.isoformat(), receivedAt=iso(at) if live else None)
        if live:
            self.halted[code][p.PRICE] = YES_NO.get(row['halted'], UNREADABLE)
            self._witness(code, p.PRICE, row['halted'] == 'N', stamp, at)
        self._quote(code, row, stamp, at)
        return None if live else 'delayed'

    def _quote(self, code, row, stamp, at):
        """Best quotes come with trades and with book changes, so they are never older than the trade."""
        reason = self._advance((p.BOOK, code), stamp, at)
        if reason:
            return reason
        ask, bid = p.number(row['ask']), p.number(row['bid'])
        quote = dict.fromkeys(QUOTE)
        if at-stamp <= LAG:
            # A price of 0 means that side of the book is empty.
            if bid and bid > 0:
                quote.update(bid1=bid, bidQty1=p.number(row['bidQty']))
            if ask and ask > 0:
                quote.update(ask1=ask, askQty1=p.number(row['askQty']))
        self.symbols[code].update(quote)
        return None

    def _book(self, code, row, at):
        stamp = p.moment(at.strftime('%Y%m%d'), row['time'])
        reason = self._quote(code, row, stamp, at)
        current = not reason and at-stamp <= LAG
        if current or row['phase'] != '0':      # Another phase counts even when it is late.
            self._witness(code, p.BOOK, row['phase'] == '0', stamp, at)
        if current:
            self.symbols[code]["bookAt"] = iso(at)
            self.vi[code][p.BOOK] = PHASE.get(row['phase'], UNREADABLE)
            # As received at `bookAt`, also outside an auction. A price of 0 means that there is none.
            price, qty = p.number(row['expected']), p.number(row['expectedQty'])
            self.symbols[code]['auction'] = dict(
                phase=row['phase'] if re.fullmatch('[0-9A-Za-z]{1,2}', row['phase']) else None,
                price=price if price and price > 0 else None, qty=qty if qty and qty > 0 else None)
        return reason

    def _program(self, code, row, at):
        names = ('sellQty', 'buyQty', 'netQty', 'sellAmount', 'buyAmount', 'netAmount')
        sold, bought, net, sold_for, bought_for, net_for = (p.number(row[name]) for name in names)
        # The net column must equal the other two. This also proves the column order on live data.
        if None in (sold, bought, net) or net != bought-sold:
            self.symbols[code]['program'] = None
            return 'inconsistent'
        stamp = p.moment(at.strftime('%Y%m%d'), row['time'])
        reason = self._advance((p.PROGRAM, code), stamp, at, sold+bought)
        if reason:
            return reason
        amount = None
        if None not in (sold_for, bought_for, net_for):
            unit = p.won(sold_for+bought_for, sold+bought, self.symbols[code]['price'])
            amount = net_for*unit if unit else None
        self.symbols[code]['program'] = dict(netQty=net, netAmount=amount, at=stamp.isoformat())
        return None

    def _status(self, code, row, at):
        vi = YES_NO.get(row['vi'], UNREADABLE)
        halted = True if row['operation'] in SUSPENDED else YES_NO.get(row['halted'], UNREADABLE)
        self._report(code, vi, halted, at)
        return 'unread value' if UNREADABLE in (vi, halted) else None

    def _index(self, key, row, at):
        value = p.decimal(row['value'])
        if not value or value < 0:
            return 'no price'
        stamp = p.moment(at.strftime('%Y%m%d'), row['time'])
        reason = self._advance((p.INDEX, key), stamp, at, p.number(row['volume']))
        if not reason:
            self.index[INDEXES[key]] = dict(value=value, changePct=p.rate(row['sign'], row['rate']),
                                            at=stamp.isoformat())
        return reason

    # -------------------------------------------------------------- contract

    def snapshot(self, at):
        symbols = {code: dict(row, vi=settle(self.vi[code]), halted=settle(self.halted[code]))
                   for code, row in self.symbols.items()}
        for code, row in symbols.items():
            for name, over in (('unknown', None not in (row['vi'], row['halted'])),
                               ('blocked', row['vi'] is row['halted'] is False)):
                if over or not self.connected:
                    self.unclear[code].pop(name, None)
                else:
                    self.unclear[code].setdefault(name, iso(at))
        unclear = {code: dict(since) for code, since in self.unclear.items() if since}
        return dict(version=1, at=iso(at), connected=self.connected, symbols=symbols,
                    **({"session": self.session} if self.session else {}),
                    **({"unclear": unclear} if unclear else {}),
                    index=dict(self.index), gaps=[dict(gap) for gap in self.gaps])
