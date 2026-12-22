"""Replay archived OCI R4 decisions against the actual practice executor in a fresh book."""
import argparse
from datetime import datetime, timedelta
from hashlib import sha256
import json
from pathlib import Path
import tempfile

from mi_service.store import KST
from tools import swing_live_executor as live

PIN = '0e4a219a6e48e09173cd03bc9ff62803955a089a2c7226795e9968b67cf90b3c'


def clock_label(minute):
    return f'{minute // 60:02}:{minute % 60:02}'


def visible(row, minute):
    signals = [s for s in row['signals'] if s['at'] < minute]
    through = signals[-1]['at'] if signals else 0
    return dict(row, signals=signals, bars=[b for b in row['bars'] if b['minute'] < through])


def replay(rows, *, trace=False):
    days = {}
    for row in rows:
        days[row['date']] = dict(date=row['date'], open=clock_label(row['sessionStartMinute']),
                                 close=clock_label(row['continuousLast']+11))
    dates = list(days)

    def calendar(at):
        day = at.date().isoformat()
        i = dates.index(day)
        return dates[i-1] if i else None, days[day], None

    def observe(bar):
        price = int(bar['close'])
        bid = price-live.h.tick(price-1)
        ask = price+live.h.tick(price)
        stamp = now.isoformat()
        qty = int(bar['volume'])
        q = dict(price=price, bid1=bid, ask1=ask, bidQty1=qty, askQty1=qty,
                 receivedAt=stamp, tradeAt=stamp, halted=False, vi=False)
        live.save(cfg.feed, dict(version=1, at=stamp, connected=True, symbols={cfg.ticker: q}))
        ex.tick()

    out = []
    with tempfile.TemporaryDirectory(prefix='swing-replay-') as tmp:
        cfg = live.Config(root=Path(tmp), feed=Path(tmp)/'feed.json')
        for row in rows:
            start = datetime.fromisoformat(row['date']).replace(tzinfo=KST)
            now = start+timedelta(minutes=row['sessionStartMinute'])

            def decide(cfg, at, session, row=row):
                return visible(row, at.hour*60+at.minute)

            ex = live.practice_executor(cfg, 10_000_000, lambda: now, calendar=calendar, decide=decide)
            if ex.mode != live.PRACTICE:
                raise ValueError('REQUIRE_PRACTICE')
            opening = None
            for b in row['bars']:
                now = start+timedelta(minutes=b['minute'], seconds=58)
                observe(b)
                if b['minute'] == row['continuousLast']:
                    now += timedelta(seconds=1)
                    ex.tick()  # Reconcile the time exit against the same displayed liquidity.
                if b['minute'] == row['sessionStartMinute']:
                    opening = ex.s.plan
            now = start+timedelta(minutes=row['continuousLast']+11)
            ex.tick()
            if not ex.s.ended or not ex.ok or ex.s.unresolved or ex.s.halt:
                raise ValueError('PRACTICE_INCOMPLETE '+row['date'])
            out.append(dict(date=row['date'], bars=len(row['bars']), opening=opening,
                            orders=len(ex.s.orders), shares=ex.s.qty, pnl=ex.pnl(row['bars'][-1]['close']),
                            buys=sum(o.filled for o in ex.s.orders.values() if o.side == live.BUY),
                            sells=sum(o.filled for o in ex.s.orders.values() if o.side == live.SELL)))
            if trace:
                fills = []
                seen = {}
                for e in ex.ledger.events:
                    if e['type'] != 'fill':
                        continue
                    o = ex.s.orders[e['id']]
                    qty, amount = seen.get(e['id'], (0, 0))
                    seen[e['id']] = e['filled'], e['amount']
                    tick = datetime.fromisoformat(e['at'])
                    fills.append(dict(minute=tick.hour*60+tick.minute, side=o.side, stage=o.stage,
                                      limit=o.limit, qty=e['filled']-qty, amount=e['amount']-amount,
                                      reason=o.reason))
                out[-1]['fills'] = fills
    return out


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('directory', type=Path)
    parser.add_argument('--full', action='store_true')
    parser.add_argument('--trace', action='store_true')
    args = parser.parse_args()
    raw = (args.directory/'010060.json').read_bytes()
    if sha256(raw).hexdigest() != PIN:
        raise ValueError('REFERENCE_MISMATCH')
    data = json.loads(raw)
    if not args.full:
        data = [r for r in data if '2026-09-21' <= r['date'] <= '2026-09-23']
    print(json.dumps(replay(data, trace=args.trace)))
