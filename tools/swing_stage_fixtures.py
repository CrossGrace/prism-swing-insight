"""Create isolated, synthetic Swing dashboard fixtures. Never reads or creates approval data."""
import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import sys
from zoneinfo import ZoneInfo

KST = ZoneInfo('Asia/Seoul')
SCENARIOS = ('before', 'holding', 'halted', 'closed')
CHECKS = ('session', 'events', 'stock', 'daily_bar', 'preopen_data', 'broker_login', 'broker_balance',
          'broker_cash', 'broker_debt', 'broker_orders', 'reconcile', 'ai_decision', 'loss_limit',
          'kill_switch', 'alert', 'sleep', 'disk', 'clock', 'approval', 'system_ready')
CAP = 1_000_000
PRICE = 10_000
MARK = 10_200
QTY = 2
FEE, TAX, SLIP = .001, .002, .002


def parse_at(value):
    try:
        at = datetime.fromisoformat(value)
    except ValueError:
        raise ValueError('시각은 시간대가 있는 ISO 8601 형식이어야 합니다.') from None
    if at.tzinfo is None:
        raise ValueError('시각에는 시간대가 필요합니다.')
    return at.astimezone(KST)


def fixture(scenario, at):
    """Return only invented display data and ledger events for the supplied clock."""
    if scenario not in SCENARIOS or at.tzinfo is None:
        raise ValueError('시나리오와 시간대를 확인하십시오.')
    at = at.astimezone(KST)
    day = at.date().isoformat()
    def clock(hm):
        return datetime.fromisoformat(day+'T'+hm+':00+09:00')
    def stamp(t):
        return t.isoformat(timespec='seconds')
    if scenario in ('holding', 'halted') and at < clock('09:00'):
        raise ValueError('보유와 정지 예시는 09:00 이후의 시험 시각이 필요합니다.')
    if scenario == 'closed' and at < clock('15:32'):
        raise ValueError('마감 예시는 15:32 이후의 시험 시각이 필요합니다.')

    events = []
    def log(kind, when, **data):
        events.append(dict(seq=len(events)+1, at=stamp(when), book='LIVE/r4', type=kind,
                           synthetic=True, **data))

    pre_at = min(at, clock('08:45'))
    session_at = min(at, clock('08:55'))
    log('session', session_at, date=day, policy='r4', capitalSource='USER_CONFIRMED', capitalCap=CAP,
        baseCap=CAP, cash=CAP, realized=0, position=None, priorClose=PRICE, openingTotal=0, totalFrom=0,
        opened=540, last=919, beforeOpen=True, age=0, fee=FEE, tax=TAX, slip=SLIP)
    has_buy = scenario != 'before'
    if has_buy:
        buy_at = min(at, clock('09:01'))
        log('plan', buy_at, signal=None, anchor=PRICE, weights=[10, 10, 10, 20, 20, 30],
            buys=[dict(stage=1, limit=PRICE, qty=QTY)])
        log('intent', buy_at, id='synthetic-buy', side='buy', stage=1, limit=PRICE, qty=QTY, reason=None, plan=1)
        log('accepted', buy_at, id='synthetic-buy')
        log('fill', buy_at, id='synthetic-buy', filled=QTY, amount=PRICE*QTY)
    if scenario == 'halted':
        halt_at = min(at, clock('09:02'))
        log('halt', halt_at, reason='KILL_SWITCH')
        pre_at = halt_at
    if scenario == 'closed':
        sell_at = clock('15:30')
        log('intent', sell_at, id='synthetic-sell', side='sell', stage=1, limit=MARK, qty=QTY,
            reason='TARGET', plan=1)
        log('accepted', sell_at, id='synthetic-sell')
        log('fill', sell_at, id='synthetic-sell', filled=QTY, amount=MARK*QTY)
        check_at = clock('15:32')
    else:
        check_at = at
    log('reconcile', check_at, ok=True, problems=[])
    if scenario == 'closed':
        log('session_end', check_at)

    halted = scenario == 'halted'
    held = has_buy and scenario != 'closed'
    profit = round(QTY*(MARK*(1-FEE-TAX)-PRICE*(1+FEE)), 2) if has_buy else 0
    status = dict(version=1, synthetic=True, date=day, at=stamp(check_at if scenario == 'closed' else at),
        mode='HALTED' if halted else 'LIVE',
        armed=not halted, policy='r4', ticker='010060', capitalCap=CAP,
        buyBlocks=['NOT_ARMED'] if halted else ['HOURS'] if at >= clock('15:30') else [],
        position=dict(qty=QTY, avg=PRICE, stage=1, stopPrice=None, day=1) if held else None,
        openOrders=[], pnl=dict(realized=profit if scenario == 'closed' else 0,
            unrealized=profit if held else 0, day=profit, total=profit),
        limits=dict(dayLoss=CAP*.05, totalLoss=CAP*.10, hit=None),
        halt=dict(reason='비상 정지 파일이 있습니다.', at=stamp(halt_at)) if halted else None,
        lastReconcile=dict(at=stamp(check_at), ok=True))
    checks = [dict(id=k, ok=not (halted and k == 'kill_switch'),
                   reason='합성 화면 시험 · 정지' if halted and k == 'kill_switch' else '합성 화면 시험')
              for k in CHECKS]
    preflight = dict(version=1, synthetic=True, date=day, at=stamp(pre_at),
                     decision='NO_GO' if halted else 'GO', checks=checks)
    if at < clock('09:00'):
        trade_at = None
    else:
        trade_at = clock('15:30') if at >= clock('15:30') else at
    price = MARK if has_buy else PRICE
    quote = dict(price=price if trade_at else None, changePct=2 if has_buy else 0,
                 volume=1000 if trade_at else None, tradeAt=stamp(trade_at) if trade_at else None,
                 receivedAt=stamp(trade_at) if trade_at and scenario != 'closed' else None,
                 bid1=price-10 if trade_at else None,
                 ask1=price+10 if trade_at else None, bidQty1=10 if trade_at else None,
                 askQty1=10 if trade_at else None, vi=False if trade_at else None,
                 halted=False if trade_at else None)
    if scenario == 'closed':
        quote.update(dict.fromkeys(('bid1', 'ask1', 'bidQty1', 'askQty1', 'vi', 'halted')))
    feed = dict(version=1, synthetic=True, at=stamp(at), connected=clock('09:00') <= at < clock('15:30'),
                session=dict(date=day, open='09:00', continuousEnd='15:20', close='15:30'),
                symbols={'010060': quote})
    return day, status, preflight, events, feed


def write_fixture(root, scenario, at=None):
    """Write only to a new, private, empty directory under /tmp."""
    day, status, preflight, events, feed = fixture(scenario, at or datetime.now(KST))
    root = Path(os.path.abspath(root))
    resolved = root.resolve(strict=True)
    tmp = Path('/tmp').resolve()
    info = resolved.stat()
    if root != resolved or tmp not in resolved.parents or not resolved.is_dir() or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError('소유자가 만든 /tmp 아래의 비어 있는 비공개 폴더를 지정하십시오.')
    if any(resolved.iterdir()):
        raise ValueError('기존 파일이 있는 폴더는 사용할 수 없습니다.')
    practice, feed_dir = resolved/'practice', resolved/'feed'
    daily = practice/day
    practice.mkdir(mode=0o700)
    daily.mkdir(mode=0o700)
    feed_dir.mkdir(mode=0o700)
    def write(path, value):
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'w', encoding='utf8') as out:
            out.write(value)
    def encoded(value):
        return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':'))+'\n'
    write(daily/'status.json', encoded(status))
    write(daily/'preflight.json', encoded(preflight))
    write(daily/'events.jsonl', ''.join(encoded(e) for e in events))
    write(feed_dir/'latest.json', encoded(feed))
    return day


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--scenario', choices=SCENARIOS, required=True)
    parser.add_argument('--at', help='시험용 시각, 시간대가 있는 ISO 8601 형식')
    parser.add_argument('root', help='/tmp 아래의 비어 있는 비공개 임시 폴더')
    args = parser.parse_args(argv)
    try:
        at = parse_at(args.at) if args.at else datetime.now(KST)
        day = write_fixture(args.root, args.scenario, at)
    except (OSError, ValueError):
        parser.exit(2, '시험 폴더 또는 시각을 확인하십시오. 기존 파일은 덮어쓰지 않습니다.\n')
    print('합성 화면 자료 생성', args.scenario, day)
    return 0


if __name__ == '__main__':
    sys.exit(main())
