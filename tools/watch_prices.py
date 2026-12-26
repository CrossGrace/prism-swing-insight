"""Private price-only DB1 watch archive. No broker or model dispatch."""
import argparse
from datetime import date, datetime, timedelta
from decimal import Decimal
import fcntl
import os
from pathlib import Path
import re
import tempfile
import time
from urllib.parse import urlencode
from urllib.request import Request

from mi_service.locate import locate
from mi_service.store import KST, decode, digest, encode, instant, local_day, now
from mi_service.dbv1 import market, pattern
from mi_service.dbv1.core import Store, Fault, check, initialize, shift, stamp
from mi_service.dbv1.intake import FIELDS, candle
from mi_service.dbv1.kis_receipt import TRADED, WIRE
from swing_insight.kis_minutes import BASE_URL, KISHTTPError
from tools import watch_calendar
from tools.decision_model import WATCH_ROOT as HOME
from tools.pointb_local import ROOT, minute_client, save

DAILY = '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice'
ORIGIN = 'receipt'


def calendar(source, tickers):
    # KRX 2026-05-19 closure announcement. Keep the original calendar unchanged.
    sessions = [row for row in source['sessions'] if row['date'] != '2026-07-17']
    return dict(source=source['source'], revision='watch.' + digest(source), watch_prices=1,
                symbols=sorted(set(tickers)), coverage=source['coverage'],
                sessions=[dict(row, sequence=i) for i, row in enumerate(sessions)])


def open_store(root, tickers):
    path = locate(root/'market')
    if not path.exists():
        source = Store(ROOT/'archive').config
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            candidate = Path(tmp)/'market'
            initialize(candidate, calendar(source, tickers), 'archive')
            Store(candidate)
            candidate.rename(path)
    store = Store(path)
    check(store.config.get('watch_prices') == 1 and store.lane == 'archive', 'WRONG_ARCHIVE')
    if not set(tickers) <= set(store.config['symbols']):
        config = dict(store.config, symbols=sorted(set(tickers) | set(store.config['symbols'])))
        with store.write() as db:
            db.execute('CREATE TABLE IF NOT EXISTS watch_versions(revision TEXT PRIMARY KEY, config TEXT)')
            db.execute('INSERT OR IGNORE INTO watch_versions SELECT revision,calendar FROM db1_config')
            db.execute('UPDATE db1_config SET calendar=?,revision=?', (encode(config), digest(config)))
        store = Store(path)
    return store


def token(client):
    """Share the quote client across tickers. Only retry an explicit token cooldown."""
    try:
        return client.ensure_token()
    except (KISHTTPError, ValueError) as exc:
        if not (isinstance(exc, KISHTTPError) and exc.code == 'EGW00133'
                or str(exc) == 'KIS_TOKEN_REJECTED_EGW00133'):
            raise
        time.sleep(61)
        return client.ensure_token()


def daily_page(client, ticker, dates, name=None):
    params = dict(FID_COND_MRKT_DIV_CODE='J', FID_INPUT_ISCD=ticker,
                  FID_INPUT_DATE_1=dates[0].replace('-', ''), FID_INPUT_DATE_2=dates[-1].replace('-', ''),
                  FID_PERIOD_DIV_CODE='D', FID_ORG_ADJ_PRC='1')
    request = Request(BASE_URL + DAILY + '?' + urlencode(params),
                      headers={'authorization': 'Bearer ' + token(client),
                               'appkey': client.app_key, 'appsecret': client.app_secret,
                               'tr_id': 'FHKST03010100', 'custtype': 'P'})
    body = client._get_json(request)
    check(body['rt_cd'] == '0' and body['msg_cd'] == 'MCA00000' and
          body['output1']['stck_shrn_iscd'] == ticker and
          isinstance(body['output2'], list) and len(body['output2']) <= 100, 'KIS_DAILY_RESPONSE')
    if name is not None:
        check(name == body['output1'].get('hts_kor_isnm','').strip(), 'ISSUER_MISMATCH')
    result = {}
    for raw in body['output2']:
        day = datetime.strptime(raw['stck_bsop_date'], '%Y%m%d').date().isoformat()
        check(day in dates and day not in result, 'DATE_MISMATCH')
        result[day] = {k: raw[k] for k in (*WIRE, 'flng_cls_code', 'prtt_rate', 'mod_yn',
                                          'stck_bsop_date')}
        result[day]['revl_issu_reas'] = raw.get('revl_issu_reas', '')
    return result


def append(store, ticker, interval, records, seen):
    """Append a received batch atomically. An exclusion supersedes any older valid bar."""
    count = 0
    with store.write() as db:
        written = store.clock()
        check(seen <= written and ticker in store.config['symbols'], 'SCOPE')
        for day, raw in records:
            session = store.cal.session(day)
            check(session and interval in ('1m', '1d'), 'CLOSED')
            if interval == '1d':
                check(raw['stck_bsop_date'] == day.replace('-', ''), 'DATE_MISMATCH')
                start, end = session.open_at, session.close_at
                values = [raw[k] for k in WIRE]
                valid = (raw['flng_cls_code'] in TRADED and
                         (raw['prtt_rate'], raw['mod_yn'], raw['revl_issu_reas']) == ('0.00', 'N', ''))
            else:
                label, *values = raw
                check(re.fullmatch('[0-9]{4}00', label) and len(values) == 5, 'MINUTE_LABEL')
                start = instant(day + 'T' + label[:2] + ':' + label[2:4] + ':00+09:00')
                end = shift(start, 60)
                check(session.open_at <= start and end <= shift(session.close_at, -600), 'MINUTE_PHASE')
                valid = True
            check(end <= seen, 'FUTURE')
            valid = valid and all(v not in ('', None) and Decimal(str(v)) > 0 for v in values)
            if valid:
                check(all(Decimal(str(v)) == int(v) for v in values), 'NON_INTEGER_KRW')
                values = [str(int(v)) for v in values]
            natural = encode([ticker, interval, start, end, 'unadjusted'])
            if valid:
                item = dict(symbol=ticker, interval=interval, basis='unadjusted', date=day, start=start,
                            revision='validated', confirmed=True, status='traded',
                            **dict(zip(FIELDS, values, strict=True)))
                price = candle(store, item, {'symbols': [ticker]}, seen)[6]
            else:
                price = None
            prior = db.execute("""SELECT id,ohlcv,available FROM db1_bars WHERE symbol=? AND interval=?
                                  AND end=? AND origin='receipt' ORDER BY available DESC LIMIT 1""",
                               (ticker, interval, end)).fetchone()
            if prior and prior['ohlcv'] == price:
                continue
            check(not prior or seen > prior['available'], 'CONFLICT')
            rev = digest([natural, raw, seen])
            key = digest(['kis', rev])
            db.execute("INSERT INTO db1_raw VALUES(?,'kis',?,?,?,?,NULL,?,?,'receipt')",
                       (key, natural, rev, digest(raw), encode(raw), seen, seen))
            db.execute("INSERT INTO db1_bars VALUES(?,?,?,?,?,'unadjusted',?,?,?,?,'receipt',?)",
                       (key, ticker, interval, start, end, rev, price, int(valid), seen, written))
            count += 1
    return count


def prices(store, ticker, interval, at):
    with store.read() as db:
        return market.prices(db, ticker, interval, at, ORIGIN)


def sync_daily(store, client, ticker, sessions, at, refresh=False):
    present = {local_day(r['end']) for r in prices(store, ticker, '1d', at)}
    dates = [s.date for s in sessions]
    gaps = set(dates) - present
    if refresh:
        gaps.add(dates[-1])
    if not gaps:
        return
    for i in range(0, len(dates), 95):
        group = dates[i:i+95]
        idx = [j for j, d in enumerate(group) if d in gaps]
        if idx:
            raw = daily_page(client, ticker, group[max(0, idx[0]-3):idx[-1]+1])
            append(store, ticker, '1d', raw.items(), now())


def verify_close(store, client, ticker, session, refresh=False):
    # Never treat the current quote in output1 as the regular-session close.
    with store.write() as db:
        db.execute("""CREATE TABLE IF NOT EXISTS watch_closes(
          symbol TEXT,day TEXT,received TEXT,raw TEXT,PRIMARY KEY(symbol,day,received))""")
        previous = db.execute("""SELECT raw FROM watch_closes WHERE symbol=? AND day=?
                                 ORDER BY received DESC LIMIT 1""", (ticker, session.date)).fetchone()
    if not client:
        return
    if session.date >= '2026-09-14' and now() >= instant(session.date+'T20:00:00+09:00'):
        verify_after(store, client, ticker, session, refresh)
    if previous and not refresh:
        return
    label = session.close.replace(':', '') + '00'
    d = session.date.replace('-', '')
    token(client)
    payload = client._minute_page(ticker, d, label)
    seen = now()
    rows = [r for r in payload['output2'] if r['stck_bsop_date'] == d and r['stck_cntg_hour'] == label]
    if not rows:
        return
    check(len(rows) == 1 and seen >= session.close_at, 'AUCTION_CLOCK')
    raw = {key: rows[0][key] for key in ('stck_bsop_date', 'stck_cntg_hour', 'stck_prpr', 'cntg_vol')}
    check(int(raw['stck_prpr']) > 0 and int(raw['cntg_vol']) > 0, 'AUCTION_TRADE')
    if not previous or previous[0] != encode(raw):
        with store.write() as db:
            db.execute('INSERT INTO watch_closes VALUES(?,?,?,?)', (ticker, session.date, seen, encode(raw)))


def verify_after(store, client, ticker, session, refresh):
    with store.write() as db:
        db.execute("""CREATE TABLE IF NOT EXISTS watch_after(
          symbol TEXT,day TEXT,received TEXT,raw TEXT,PRIMARY KEY(symbol,day,received))""")
        previous = db.execute("""SELECT raw FROM watch_after WHERE symbol=? AND day=?
                                 ORDER BY received DESC LIMIT 1""", (ticker, session.date)).fetchone()
    if previous and not refresh:
        return
    token(client)
    d = session.date.replace('-', '')
    payload = client._minute_page(ticker, d, '200000')
    seen = now()
    # A sparse book must not turn an earlier trade into a closing print.
    rows = [r for r in payload['output2'] if r['stck_bsop_date'] == d and r['stck_cntg_hour'] == '195900']
    if not rows:
        return
    check(len(rows) == 1 and seen >= instant(session.date+'T20:00:00+09:00'), 'AFTER_CLOCK')
    raw = {k: rows[0][k] for k in ('stck_bsop_date','stck_cntg_hour','stck_prpr','cntg_vol')}
    check(int(raw['stck_prpr']) > 0 and int(raw['cntg_vol']) > 0, 'AFTER_TRADE')
    if not previous or previous[0] != encode(raw):
        with store.write() as db:
            db.execute('INSERT INTO watch_after VALUES(?,?,?,?)', (ticker, session.date, seen, encode(raw)))


def close_info(store, ticker, day, at, price):
    with store.read() as db:
        row = db.execute("""SELECT raw,received FROM watch_closes WHERE symbol=? AND day=?
                            AND received<=? ORDER BY received DESC LIMIT 1""", (ticker, day, at)).fetchone()
        after = None
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='watch_after'").fetchone():
            after = db.execute("""SELECT raw,received FROM watch_after WHERE symbol=? AND day=?
                            AND received<=? ORDER BY received DESC LIMIT 1""", (ticker, day, at)).fetchone()
    late = int(decode(after[0])['stck_prpr']) if after else None
    regular = int(decode(row[0])['stck_prpr']) if row else None
    status = 'MISSING' if regular is None or price is None else 'MATCH' if regular == int(price) else 'MISMATCH'
    if status == 'MISMATCH' and late == int(price):
        status = 'AFTER_MATCH'
    return dict(closeSource='KIS.FHKST03010100', closeStatus=status, closeVerified=status in ('MATCH','AFTER_MATCH'),
                afterClose=late, afterReceived=after[1] if after else None,
                afterMinute='195900' if after else None,
                regularClose=regular, regularSource='KIS.FHKST03010230',
                regularReceived=row[1] if row else None)


def local_time(value):
    return datetime.fromisoformat(value).astimezone(KST)


def labels(session, at):
    start, end = session.open_at, min(at, shift(session.close_at, -600))
    count = int((local_time(end) - local_time(start)).total_seconds() // 60)
    return [local_time(shift(start, i * 60)).strftime('%H%M%S') for i in range(count)]


def seed_minutes(store, ticker, folder):
    path = ROOT/'paper/seed.json' if ticker == '010060' else folder/'minutes.json'
    if not path.exists():
        return
    check(not path.is_symlink() and path.stat().st_size < 5_000_000, 'SEED_PATH')
    data = decode(path.read_bytes())
    check(data.get('version') == 1 and data['ticker'] == ticker and not data.get('synthetic'), 'SEED_ID')
    if ticker != '010060':
        index = decode((folder/'minutes-index.json').read_bytes())
        check(index['ticker'] == ticker and index['sha256'] == digest(data), 'SEED_INDEX')
        receipts = dict(index['receipts'])
    dates = [d for d, _ in data['sessions']]
    check(dates and dates == sorted(set(dates)), 'SEED_DATES')
    for day, rows in data['sessions']:
        times = [row[0] for row in rows]
        check(times and times == sorted(set(times)), 'SEED_MINUTES')
        if ticker != '010060':
            rec = decode((folder/'receipts'/f'{day}.json').read_bytes())['data']
            check(rec['source'] == 'KIS' and rec['ticker'] == ticker and rec['date'] == day and
                  digest(rec) == receipts[day] and rec['rows'] == rows, 'RECEIPT')
            seen = instant(rec['received'])
        else:
            # OCI's archived seed does not attest a historic receipt time.
            seen = now()
        existing = set()
        with store.read() as db:
            session = store.cal.session(day)
            check(session, 'CLOSED')
            for row in db.execute("SELECT start FROM db1_bars WHERE symbol=? AND interval='1m' AND end>? AND end<=?",
                                  (ticker, session.open_at, session.close_at)):
                existing.add(local_time(row['start']).strftime('%H%M%S'))
        append(store, ticker, '1m', ((day, row) for row in rows if row[0] not in existing), seen)
    save(folder/'seed.loaded', dict(ticker=ticker, source=digest(data), through=dates[-1], at=now()))


def inventory(store, ticker, at, rows=None):
    result = {}
    for row in prices(store, ticker, '1m', at) if rows is None else rows:
        ts = local_time(row['start'])
        result.setdefault(ts.date().isoformat(), set()).add(ts.strftime('%H%M%S'))
    return result


def missing(sessions, at, have):
    return {s.date: gaps for s in sessions
            if (gaps := sorted(set(labels(s, at)) - have.get(s.date, set())))}


def sync_minutes(store, client, ticker, sessions, at, attempts, repair=False):
    have = inventory(store, ticker, at)
    gaps = missing(sessions, at, have)
    # Bound repeated checks of historical holes. Prioritize new sessions.
    rechecks = 0
    # Rotate unresolved historical holes instead of starving older dates.
    ordered = sorted(reversed(sessions), key=lambda s: (
        s.date != local_day(at), s.date in have, attempts.get(s.date, [''])[0]))
    for session in ordered:
        day = session.date
        if day not in gaps or date.fromisoformat(day) < date.fromisoformat(local_day(at)) - timedelta(days=365):
            continue
        wanted = labels(session, at)
        if attempts.get(day) == [local_day(at), wanted[-1], digest(gaps[day])]:
            continue
        if day in have and day != local_day(at) and not repair:
            if rechecks >= 2:
                continue
            rechecks += 1
        token(client)
        rows = client.fetch_session_minute_bars(ticker, day, opening=wanted[0], closing=wanted[-1])
        batch = [(day, [b.time, b.open, b.high, b.low, b.close, b.volume]) for b in rows]
        append(store, ticker, '1m', batch, now())
        if day in have:
            have[day].update(b.time for b in rows if b.volume > 0)
        else:
            have[day] = {b.time for b in rows if b.volume > 0}
        left = sorted(set(wanted) - have[day])
        if left:
            attempts[day] = [local_day(at), wanted[-1], digest(left)]
        else:
            attempts.pop(day, None)


def search(store, ticker, interval, at):
    query = dict(interval=interval)
    if interval == '5m':
        query['threshold'] = '0.70'
    with store.read() as db:
        return pattern.read(store, db, ticker, at, ORIGIN, query)


def daily_due(store, at):
    # The official day bar is separate from the final continuous-session minute.
    return [s for s in store.cal.sessions if shift(s.close_at, 600) <= at]


def latest_close(store, ticker, at):
    day = next((s for s in reversed(store.cal.sessions) if s.close_at <= at), None)
    if not day:
        return dict(closeStatus='MISSING',closeVerified=False)
    rows = prices(store, ticker, '1d', at)
    value = int(decode(rows[-1]['ohlcv'])['close']) if rows and rows[-1]['end']==day.close_at else None
    return dict(date=day.date, dailyClose=value, **close_info(store,ticker,day.date,at,value))


def phase(store, at):
    current = store.cal.session(local_day(at))
    if not current:
        return 'CLOSED'
    if at < current.open_at:
        return 'PREOPEN'
    if at < shift(current.close_at, -600):
        return 'CONTINUOUS'
    if at < shift(current.close_at, 600):
        return 'AWAITING_CLOSE'
    return 'CLOSED'


def report(store, ticker, daily, sessions):
    with store.write() as db:
        for interval in pattern.PROFILES:
            market.materialize(store, db, ticker, interval, now(), ORIGIN)
    pattern.refresh(store, now(), ORIGIN, ticker=ticker)
    at = now()
    daily = daily_due(store, at)[-len(daily):]
    days = [local_day(r['end']) for r in prices(store, ticker, '1d', at)]
    gaps = sorted({s.date for s in daily} - set(days))
    minutes = prices(store, ticker, '1m', at)
    have = inventory(store, ticker, at, minutes)
    holes = missing(sessions, at, have)
    through = max(have, default=None)
    last_price = None
    if through:
        last = minutes[-1]
        if local_day(last['start']) == through and local_time(last['start']).strftime('%H%M%S') == max(have[through]):
            last_price = int(Decimal(decode(last['ohlcv'])['close']))
    sma, close = None, None
    if days:
        with store.read() as db:
            point = market.read(store, db, ticker, at, ORIGIN,
                                dict(interval='1d', bars='1', indicators='SMA121'))['points'][0]
            sma, close = point['indicators']['SMA121'], point['close']
    summary = {}
    for interval in pattern.PROFILES:
        view = search(store, ticker, interval, at)
        summary[interval] = dict(status=view['status'], matches=len(view['matches']),
                                 eligible=view['coverage']['eligible'], end=view['expected_end'],
                                 indicator=view.get('indicators', {}).get('status'))
    end = store.cal.last
    days_left = (date.fromisoformat(end) - date.fromisoformat(local_day(at))).days
    expected = daily[-1].date
    auction = close_info(store, ticker, expected, at, close if days[-1:] == [expected] else None)
    return dict(symbol=ticker, as_of=at, decisionEligible=False, calendarThrough=end,
                phase=phase(store, at),
                calendarWarning=days_left < 30,
                status='PARTIAL' if gaps or holes or not have or sma is None or not auction['closeVerified'] or
                days[-1:] != [expected] or phase(store, at) == 'AWAITING_CLOSE' else 'READY',
                daily=dict(expected=expected, through=days[-1] if days else None, count=len(days), sma121=float(sma) if sma else None,
                           close=int(close) if close else None, gaps=gaps, **auction),
                minute=dict(through=through, count=sum(map(len, have.values())), days=len(have),
                            last=max(have[through]) if through else None, lastPrice=last_price,
                            gaps=sum(map(len, holes.values())), gapDays={day: len(values) for day, values in holes.items()}),
                patterns=summary)


def synchronize(store, client, ticker, folder, offline, repair):
    at = now()
    check(store.cal.covers(local_day(at)), 'CALENDAR_EXPIRED')
    closed = daily_due(store, at)
    check(len(closed) >= 121, 'SHORT_CALENDAR')
    with store.read() as db:
        first = {r[0]: local_day(r[1]) for r in db.execute(
            'SELECT interval,min(start) FROM db1_bars WHERE symbol=? GROUP BY interval', (ticker,))}
    daily = [s for s in closed if s.date >= min(first.get('1d', closed[-121].date), closed[-121].date)]
    verify = False
    if not offline:
        # Reconcile the most recent three sessions once before the next open.
        date_key = local_day(at)
        after = date_key == closed[-1].date and local_time(at).hour >= 20
        stamp_path = folder/('after-check.json' if after else 'daily-check.json')
        verify = (after or phase(store, at) == 'PREOPEN') and (
            not stamp_path.exists() or decode(stamp_path.read_bytes())['day'] != date_key)
        sync_daily(store, client, ticker, daily, at, refresh=verify or repair)
    verify_close(store, client, ticker, daily[-1], refresh=verify or repair)
    if verify:
        save(stamp_path, dict(day=date_key, checked_at=now()))
    # A crashed seed import may have committed a prefix. Resume without replacing revisions.
    seed = (folder/'minutes.json').exists() or ticker == '010060'
    if '1m' not in first or (seed and not (folder/'seed.loaded').exists()):
        seed_minutes(store, ticker, folder)
        have = inventory(store, ticker, now())
        if have:
            first['1m'] = min(have)
    start = min(first.get('1m', closed[-2].date), closed[-2].date)
    sessions = [s for s in store.cal.sessions if start <= s.date and s.open_at < at]
    if not offline:
        file = folder/'minute-attempts.json'
        attempts = decode(file.read_bytes()) if file.exists() and not repair else {}
        try:
            sync_minutes(store, client, ticker, sessions, now(), attempts, repair)
        finally:
            save(file, attempts)
    return report(store, ticker, daily, sessions)


def failed(path, ticker, exc):
    error = dict(status='ERROR', as_of=now(),
                 reason=exc.code if isinstance(exc, (Fault, KISHTTPError)) else type(exc).__name__)
    if path.is_file() and not path.is_symlink():
        try:
            row = decode(path.read_bytes())
            if (isinstance(row, dict) and row.get('symbol') == ticker and row.get('decisionEligible') is False
                    and row.get('status') in ('READY', 'PARTIAL')):
                return dict(row, lastAttempt=error)
        except (ValueError, OSError):
            pass
    return dict(symbol=ticker, decisionEligible=False, **error)


def lock_prices(lock, wait):
    """Take the lock at once, or try once a second for `wait` seconds."""
    until = time.monotonic()+wait
    while True:
        try:
            return fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if time.monotonic() >= until:
                raise
        time.sleep(1)


def main():
    os.umask(0o077)
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('operation', choices=('sync', 'pattern', 'quote', 'status'))
    p.add_argument('tickers', nargs='+')
    p.add_argument('--issuer',help='Require matching KIS issuer name for enrollment')
    p.add_argument('--offline', action='store_true', help='Skip provider calls, process local seeds')
    p.add_argument('--repair', action='store_true', help='Recheck known intraday holes today')
    p.add_argument('--wait', type=int, default=0, metavar='SECONDS', help='Wait for another job, such as the backup')
    p.add_argument('--as-of', help='Explicit receipt cutoff for pattern or quote queries')
    p.add_argument('--interval', choices=tuple(pattern.PROFILES), default='1d')
    args = p.parse_args()
    check(all(re.fullmatch('[0-9]{6}', s) for s in args.tickers), 'SYMBOL')
    tickers = list(dict.fromkeys(args.tickers))
    check(not args.as_of or args.operation in ('pattern', 'quote'), 'READ_ONLY_CUTOFF')
    check(args.issuer is None or (len(tickers)==1 and args.operation=='sync' and not args.offline
                                  and args.issuer.strip()), 'ISSUER_SCOPE')
    if args.operation != 'sync':
        for ticker in tickers:
            if args.operation == 'status':
                print(encode(decode((HOME/ticker/'prices.json').read_bytes())))
            else:
                at = stamp(args.as_of) if args.as_of else now()
                store = Store(HOME/'market')
                check(at <= now() and ticker in store.config['symbols'], 'SYMBOL_OR_CLOCK')
                if args.operation == 'pattern':
                    view = search(store, ticker, args.interval, at)
                else:
                    with store.read() as db:
                        view = market.read(store, db, ticker, at, ORIGIN,
                                           dict(interval=args.interval, bars='1',
                                                indicators='SMA5,SMA20,SMA61,SMA121'))
                if args.interval=='1d':
                    view['closeCheck'] = latest_close(store, ticker, at)
                print(encode(dict(symbol=ticker, as_of=at, decisionEligible=False, **view)))
        return
    HOME.mkdir(parents=True, exist_ok=True, mode=0o700)
    check(not HOME.is_symlink() and HOME.stat().st_uid == os.getuid()
          and not HOME.stat().st_mode & 0o077, 'PERMISSIONS')
    with (HOME/'watch-prices.lock').open('a') as lock:
        lock_prices(lock, args.wait)
        store = open_store(HOME, tickers)
        client = None
        errors = []
        if not args.offline:
            try:
                client = minute_client()
                store = watch_calendar.maintain(store, client, token, HOME/'calendar-check.json')
            except Exception as exc:
                # Still collect inside certified coverage. Surface the failed extension separately.
                errors.append('calendar')
                print(encode(dict(calendar='ERROR',reason=exc.code if isinstance(exc,Fault)
                                  else type(exc).__name__)), flush=True)
        for ticker in tickers:
            folder = HOME/ticker
            folder.mkdir(exist_ok=True, mode=0o700)
            check(not folder.is_symlink() and not folder.stat().st_mode & 0o077, 'FOLDER')
            try:
                if not args.offline and client is None:
                    client = minute_client()
                if args.issuer:
                    previous=daily_due(store,now())[-1].date
                    daily_page(client,ticker,[previous],args.issuer)
                row = synchronize(store, client, ticker, folder, args.offline, args.repair)
                if args.issuer:
                    check(row['daily']['count']>0,'EMPTY_ISSUER')
            except Exception as exc:
                errors.append(ticker)
                row = failed(folder/'prices.json', ticker, exc)
            else:
                if not args.offline:
                    row['lastAttempt'] = dict(status='OK',as_of=now())
                else:
                    row['lastAttempt'] = dict(status='OFFLINE',as_of=now())
            if not args.offline:
                when = row.get('lastAttempt',row)['as_of']
                save(folder/'history'/local_day(when)/(when.replace(':','-')+'.json'),row)
            save(folder/'prices.json', row)
            if (ticker!='010060' and row.get('lastAttempt',{}).get('status')=='OK'
                    and not (folder/'forward/selection.json').exists()):
                try:
                    from tools.watch_paper import publish
                    publish(store,folder,ticker,row)
                except Exception as exc:
                    errors.append(ticker+'-paper')
                    print(encode(dict(symbol=ticker,paper='ERROR',reason=type(exc).__name__)),flush=True)
            print(encode(row), flush=True)
        if errors:
            raise SystemExit('FAILED: ' + ','.join(errors))


if __name__ == '__main__':
    main()
