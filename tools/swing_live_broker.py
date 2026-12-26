"""Practice broker. It has no network code: orders are matched against the local quote file only.

Interface shared with tools/swing_live_kis.py:
  submit(side, limit, qty) -> [organisation, number]; cancel(ref, side, qty); orders(day); holdings(); funds()
BrokerRejected is a definite refusal. Any other exception leaves the outcome unknown.
"""
from tools.pointb_local import save
from tools.swing_health import BrokerRejected
from tools.swing_live_ledger import BUY, SELL, control


VALUE_REASONS = ('KIS_TRANSPORT_FAILED', 'KIS_INVALID_JSON_RESPONSE', 'KIS_INVALID_RESPONSE_SHAPE', 'pagination')
# What the checks before an order call themselves, in tools/swing_live_kis.py, swing_equity.py and swing_health.py.
HELD_BACK = (*VALUE_REASONS, 'limit_order', 'not_authorized', 'account_changed', 'day_changed', 'settlement', 'debt',
             'insufficient_cash', 'quantity', 'loans', 'balance', 'position', 'sellable', 'limit', 'ticker', 'configuration',
             'overseas', 'quote', 'price', 'number')


class NotSubmitted(ValueError):
    """The adapter stopped before dispatching any order request. Its text is the word of held_back()."""


def held_back(exc):
    """The fixed word of the check that stopped an order, or the type of the error. Never any other text of it."""
    word = exc.args[0] if len(exc.args) == 1 else None
    return word if type(word) is str and word in HELD_BACK else type(exc).__name__


class PracticeBroker:
    def __init__(self, path, clock, quote, costs):
        self.close = None
        self.path, self.clock, self.quote, self.costs = path, clock, quote, costs

    def _load(self):
        if not self.path.exists():
            return dict(cash=0, qty=0, orders=[])
        data = control(self.path, 8_000_000)
        if data is None:
            raise ValueError('practice')
        return data

    def begin(self, cash):
        save(self.path, dict(self._load(), cash=cash))

    def _match(self, book):
        """Only displayed liquidity counts, once per observation across all stages."""
        now = self.clock()
        if self.close and now.hour*60+now.minute >= self.close:
            for o in book['orders']:
                o['remaining'] = 0
            return book
        q, day = self.quote(), now.date().isoformat()
        if q and q['receivedAt'] != book.get('last'):
            book.update(last=q['receivedAt'], buy=q['askQty1'], sell=q['bidQty1'])
        for o in book['orders']:
            if o['day'] != day or not o['remaining'] or q is None:
                continue
            buy = o['side'] == BUY
            touch, size = q['ask1'] if buy else q['bid1'], book[o['side']]
            crossed = touch and (touch <= o['limit'] if buy else touch >= o['limit'])
            qty = min(o['remaining'], size or 0) if crossed else 0
            if not qty:
                continue
            book[o['side']] = max(0, (size or 0)-qty)
            price = touch
            o['remaining'] -= qty
            o['filled'] += qty
            o['amount'] += qty*price
            sign = 1 if buy else -1
            book['qty'] += sign*qty
            book['cash'] -= sign*qty*price*(1+sign*self.costs['fee']+(0 if buy else -self.costs['tax']))
        return book

    def _sync(self):
        book = self._match(self._load())
        save(self.path, book)
        return book

    def submit(self, side, limit, qty):
        book = self._sync()
        if side == SELL and qty > self._sellable(book):
            raise BrokerRejected('practice')
        number = str(len(book['orders'])+1)
        book['orders'].append(dict(ref=['practice', number], side=side, limit=limit, qty=qty, filled=0, amount=0,
                                   remaining=qty, day=self.clock().date().isoformat(),
                                   time=self.clock().strftime('%H%M%S')))
        save(self.path, book)
        return ['practice', number]

    def cancel(self, ref, side, qty):
        book = self._sync()
        order = next(o for o in book['orders'] if o['ref'] == ref)
        if not order['remaining']:
            raise BrokerRejected('practice')
        order['remaining'] = 0
        save(self.path, book)

    def orders(self, day):
        return [dict(o, remaining=0) if day < self.clock().date().isoformat() else o
                for o in self._sync()['orders'] if o['day'] == day]

    def _sellable(self, book):
        today = self.clock().date().isoformat()
        return book['qty']-sum(o['remaining'] for o in book['orders'] if o['side'] == SELL and o['day'] == today)

    def holdings(self):
        book = self._sync()
        return book['qty'], self._sellable(book)

    def funds(self, limit=None):
        """The fields of tools/swing_equity.py, so practice runs the same capital check."""
        book, q, today = self._sync(), self.quote(), self.clock().date().isoformat()
        price = q['price']
        cash, stock = int(book['cash']), book['qty']*price
        spent = sum(o['remaining']*o['limit'] for o in book['orders'] if o['side'] == BUY and o['day'] == today)
        free = max(0, int(cash-spent*(1+self.costs['fee'])))
        return dict(equity=cash+stock, net=cash+stock, total=cash+stock, cash=cash, nextCash=cash, settlement=cash,
                    settlementProof=dict(cash=cash, nextCash=cash, settlement=cash, stock=stock),
                    stock=stock, loans=0, unpaid=0, credit=0, cmaLoan=0, price=price, available=free, noMargin=free,
                    maxQty=int(free//(price if limit is None else limit)))
