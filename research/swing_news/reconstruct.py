"""R1 historical KIS references. No decision input, summary, outcome lookup or holdout override."""
import argparse
from contextlib import closing, contextmanager, nullcontext
from datetime import date, timedelta
import fcntl
import math
import os
from pathlib import Path
import sqlite3
import stat

from research.swing.universe import PRIMARY, TARGETS, symbols
from tools import kis_titles as titles, swing_minute_archive as archive, watch_prices as w
from tools.display_fred_history import CODES, INDICES, MONTHLY
from tools.swing_feed_protocol import decimal, number

from . import store
from .history import valid_date

FIRST, LAST = '2026-08-11', '2026-12-22'
CAPS = {'titles': 1500, 'market': 150}
# Includes the three headline calls reserved before the collector was installed.
INITIAL = {'titles': 3, 'market': 0}


def require(ok):
    if not ok:
        raise ValueError('RECONSTRUCTION_GUARD')


def init(db):
    db.execute('PRAGMA recursive_triggers=ON')
    titles.init_packets(db)
    db.executescript("""
        CREATE TABLE IF NOT EXISTS attempts(
          id INTEGER PRIMARY KEY, kind TEXT NOT NULL, reserved TEXT NOT NULL, request_hash TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS market_pages(
          key TEXT PRIMARY KEY, payload TEXT NOT NULL, hash TEXT NOT NULL, received TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS index_repairs(
          ticker TEXT NOT NULL, day TEXT NOT NULL, observed_day TEXT NOT NULL,
          original_hash TEXT NOT NULL, repaired_hash TEXT NOT NULL,
          value REAL NOT NULL CHECK(value>0), recorded TEXT NOT NULL,
          origin TEXT NOT NULL DEFAULT 'reconstructed' CHECK(origin='reconstructed'),
          decision_eligible INTEGER NOT NULL DEFAULT 0 CHECK(decision_eligible=0),
          PRIMARY KEY(ticker,day), FOREIGN KEY(ticker,day) REFERENCES packets(ticker,day));
        CREATE TABLE IF NOT EXISTS daily_bars(
          ticker TEXT NOT NULL, day TEXT NOT NULL, payload TEXT NOT NULL,
          origin TEXT NOT NULL DEFAULT 'reconstructed' CHECK(origin='reconstructed'),
          decision_eligible INTEGER NOT NULL DEFAULT 0 CHECK(decision_eligible=0),
          PRIMARY KEY(ticker,day));
    """)
    for table in ('packets','attempts','market_pages','daily_bars','index_repairs'):
        for action in ('UPDATE','DELETE'):
            db.execute(f"""CREATE TRIGGER IF NOT EXISTS frozen_{table}_{action}
                       BEFORE {action} ON {table} BEGIN SELECT RAISE(ABORT,'IMMUTABLE'); END""")


def usage(db):
    counts = dict(db.execute('SELECT kind,count(*) FROM attempts GROUP BY kind'))
    return {k: INITIAL[k] + counts.get(k, 0) for k in CAPS}


def reserve(db, kind, key, maximum=None):
    with db:
        db.execute('BEGIN IMMEDIATE')
        require(usage(db)[kind] < min(CAPS[kind], maximum or CAPS[kind]))
        db.execute('INSERT INTO attempts(kind,reserved,request_hash) VALUES(?,?,?)',
                   (kind, store.utc(), store.digest(key)))


def plan(code, days, first, last):
    require(code in PRIMARY or code in TARGETS and code in archive.research_codes())
    require(FIRST <= valid_date(first) <= valid_date(last) <= LAST and days == sorted(set(days)))
    result = {}
    for prior, day in zip(days, days[1:]):
        if not first <= day <= last:
            continue
        if code in ('010060','005850') and prior <= '2026-09-10':
            continue
        titles.window(code, day, prior)
        result[day] = prior
    require(result)
    return result


def history():
    root = os.environ.get('PRISM_DISPLAY_FRED_ROOT')
    require(root and Path(root).is_absolute() and Path(root) != Path('/'))
    path = Path(root)/'history.json'
    require(path.resolve() == path and path.is_file() and 0 < path.stat().st_size <= 524288)
    data = w.decode(path.read_bytes())
    require(data['version'] == 1 and isinstance(data['series'], dict))
    # A valid feed may lack the particular observation; an empty cache is not a feed.
    require(any(data['series'].get('FRED.' + code, {}).get('rows') for code in CODES if code not in MONTHLY))
    return data['series']


def numbers(series, us_day, prior):
    # Chart observations are closing proxies only. Never infer a release vintage from a chart date.
    result = [dict(id='KIS.SECTOR', value=None, observedDay=prior, basis='market_close')]
    for code in CODES:
        key = 'FRED.'+code
        if code in MONTHLY:
            result.append(dict(id=key, value=None, observedDay=None, basis='release'))
            continue
        rows = [r['value'] for r in series.get(key, {}).get('rows', []) if r['date'] == us_day]
        value = rows[0] if len(rows) == 1 else None
        if type(value) not in (int,float) or not math.isfinite(value) or (code in INDICES and value <= 0):
            value = None
        result.append(dict(id=key, value=value, observedDay=us_day, basis='market_close'))
    return result


def cached(db, key, loader=None):
    identity = store.digest(key)
    row = db.execute('SELECT payload,hash FROM market_pages WHERE key=?', (identity,)).fetchone()
    if row:
        data = w.decode(row[0])
        require(store.digest(data) == row[1])
        return data
    if loader is None:
        return None
    data = loader()
    with db:
        db.execute('INSERT INTO market_pages VALUES(?,?,?,?)',
                   (identity, store.canonical(data), store.digest(data), store.utc()))
    return data


def market(db, fetch, dates, code=None):
    size = 30 if code else 50
    result = {}
    # Older KOSPI pages requested 90 sessions but KIS returned only the most recent 50.
    if not code and len(dates) > size:
        for i in range(0, len(dates), 90):
            days = dates[i:i+90]
            previous = cached(db, ['market', None, days]) or {}
            result.update({day: previous[day] for day in days if previous.get(day) is not None})
        dates = [d for d in dates if d not in result]
    for i in range(0, len(dates), size):
        days = dates[i:i+size]
        keys = {day.replace('-', ''):day for day in days}
        last = days[-1].replace('-', '')
        def load():
            if code:
                rows = fetch('investor-trade-by-stock-daily', 'FHPTJ04160001',
                             dict(FID_COND_MRKT_DIV_CODE='J', FID_INPUT_ISCD=code, FID_INPUT_DATE_1=last,
                                  FID_ORG_ADJ_PRC='0', FID_ETC_CLS_CODE=''))
            else:
                rows = fetch('inquire-daily-indexchartprice', 'FHKUP03500100',
                             dict(FID_COND_MRKT_DIV_CODE='U', FID_INPUT_ISCD='0001',
                                  FID_INPUT_DATE_1=days[0].replace('-', ''), FID_INPUT_DATE_2=last,
                                  FID_PERIOD_DIV_CODE='D'))
            require(isinstance(rows,list) and len(rows) <= 100)
            values = {}
            for row in rows:
                day = keys.get(row['stck_bsop_date'])
                if not day:
                    continue
                require(day not in values)
                if code:
                    values[day] = [number(row.get('frgn_ntby_qty')), number(row.get('orgn_ntby_qty'))]
                else:
                    index = decimal(row.get('bstp_nmix_prpr'))
                    values[day] = index if index and index > 0 else None
            require(values)
            return values
        page = cached(db, ['market', code, days], load if fetch is not None else None)
        require(page is not None)
        result.update(page)
    return result


def daily(db, client, code, days):
    require(code in TARGETS and code in archive.research_codes())
    require(days and days == sorted(set(days)) and
            all(archive.RESEARCH_START <= valid_date(d) <= LAST for d in days))
    name = next(item['name'] for item in symbols if item['ticker'] == code)
    for i in range(0, len(days), 90):
        dates = days[i:i+90]
        def load():
            result = w.daily_page(client, code, dates, name)
            require(result)
            return result
        data = cached(db, ['daily', code, dates], load)
        with db:
            for day, raw in data.items():
                require(day in dates and day.replace('-', '') == raw['stck_bsop_date'])
                valid = (raw['flng_cls_code'] in ('00', '05') and
                         (raw['prtt_rate'], raw['mod_yn'], raw['revl_issu_reas']) == ('0.00', 'N', ''))
                values = [number(raw.get(k)) for k in w.WIRE]
                if not valid or not all(v and v > 0 for v in values):
                    continue
                op, high, low, close, volume = values
                require(low <= min(op,close) <= max(op,close) <= high)
                payload = store.canonical(dict(open=op, high=high, low=low, close=close, volume=volume))
                db.execute('INSERT OR IGNORE INTO daily_bars(ticker,day,payload) VALUES(?,?,?)',
                           (code, day, payload))
                require(db.execute('SELECT payload FROM daily_bars WHERE ticker=? AND day=?',
                                   (code,day)).fetchone()[0] == payload)


def read_packet(db, code, day, previous):
    """Return the sole effective packet after verifying the original and any index-only correction."""
    require(code in PRIMARY or code in TARGETS and code in archive.research_codes())
    require(FIRST <= valid_date(day) <= LAST and '2026-08-10' <= valid_date(previous) < day)
    titles.window(code, day, previous)
    row = db.execute('SELECT payload FROM packets WHERE ticker=? AND day=?', (code, day)).fetchone()
    if not row:
        return None
    data = w.decode(row[0])
    flow = data['flows'][0]
    base = titles.packet(code, day, previous, data['titles'], data['numbers'][0]['value'],
                         (flow['foreign'], flow['institution']))
    require(store.canonical(titles.extend_numbers(base, data['numbers'][1:])) == row[0])
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='index_repairs'").fetchone():
        return data
    change = db.execute("""SELECT observed_day,original_hash,repaired_hash,value FROM index_repairs
                           WHERE ticker=? AND day=?""", (code,day)).fetchone()
    if change:
        observed, old, new, value = change
        require(observed == previous and old == data['inputHash'])
        data = corrected(data, observed, value)
        require(new == data['inputHash'])
    return data


def corrected(data, previous, value):
    item = data['numbers'][0]
    require(item == dict(id='KIS.0001', observedDay=previous, value=None, basis='market_close'))
    require(type(value) in (int,float) and math.isfinite(value) and value > 0)
    body = dict(data, numbers=[dict(item, value=float(value)), *data['numbers'][1:]])
    body.pop('inputHash')
    return dict(body, inputHash=store.digest(body))


def inventory(db, code, schedule):
    missing, repairable = [], {}
    for day, prior in schedule.items():
        data = read_packet(db, code, day, prior)
        if data is None:
            missing.append(day)
        elif data['numbers'][0]['value'] is None:
            repairable[day] = data
    return missing, repairable


def pending(db, code, schedule):
    return inventory(db, code, schedule)[0]


def cached_indices(db, dates, requested):
    # Legacy pages stored a digest of the query, not the query itself. Match only KOSPI
    # keys for calendar slices, including old truncated 90-session requests. Never
    # interpret a scalar from an unrelated provider as index evidence.
    keys = {row[0] for row in db.execute('SELECT key FROM market_pages')}
    values = {}
    wanted = set(requested)
    for i in range(len(dates)):
        for j in range(i+1, min(i+90, len(dates))+1):
            days = dates[i:j]
            if wanted.isdisjoint(days):
                continue
            key = ['market', None, days]
            if store.digest(key) not in keys:
                continue
            page = cached(db, key)
            require(isinstance(page,dict) and set(page).issubset(days))
            for day in wanted.intersection(page):
                value = page[day]
                if value is None:
                    continue
                require(type(value) in (int,float) and math.isfinite(value) and value > 0)
                require(day not in values or values[day] == value)
                values[day] = value
    return values


def repair_index(db, code, schedule, fetch, limit=None, *, sessions=None):
    _, missing = inventory(db, code, schedule)
    selected = sorted(missing)[:limit]
    if not selected:
        return 0
    requested = [schedule[d] for d in selected]
    dates = sorted(set(schedule.values())) if sessions is None else sessions
    values = cached_indices(db, dates, requested)
    absent = [day for day in requested if day not in values]
    if absent:
        require(fetch is not None)
        values.update(market(db, fetch, absent))
    count = 0
    with db:
        for day in selected:
            prior = schedule[day]
            if values.get(prior) is None:
                continue
            original = missing[day]
            repaired = corrected(original, prior, values[prior])
            db.execute("""INSERT INTO index_repairs
                          (ticker,day,observed_day,original_hash,repaired_hash,value,recorded)
                          VALUES(?,?,?,?,?,?,?)""",
                       (code, day, prior, original['inputHash'], repaired['inputHash'], values[prior], store.utc()))
            count += 1
    return count


def collect(db, code, schedule, us, series, fetch, limit=None):
    require(code in PRIMARY or code in TARGETS and code in archive.research_codes())
    for day, prior in schedule.items():
        require(FIRST <= valid_date(day) <= LAST and '2026-08-10' <= valid_date(prior) < day)
        require(valid_date(us[day]) < day)
        titles.window(code, day, prior)
    todo = pending(db, code, schedule)[:limit]
    if not todo:
        return
    dates = list(schedule.values())
    index, flows = market(db, fetch, dates), market(db, fetch, dates, code)
    for day in todo:
        prior = schedule[day]
        extra = numbers(series, us[day], prior)
        items = titles.headlines(fetch, code, day, prior)
        packet = titles.packet(code, day, prior, items, index.get(prior), flows.get(prior, [None,None]))
        titles.persist(db, titles.extend_numbers(packet, extra), prior, extra=extra)


def calendar():
    # The existing local KRX calendar is authoritative; do not query any price tables.
    source = w.Store(w.HOME/'market')
    require(source.config.get('watch_prices') == 1 and not source.config.get('minute_research'))
    require(source.cal.covers(archive.RESEARCH_START) and source.cal.covers(LAST))
    return [s.date for s in source.cal.sessions if s.date <= LAST]


def us_sessions(days):
    import pandas_market_calendars as mcal
    start = date.fromisoformat(min(days)) - timedelta(days=15)
    sessions = mcal.get_calendar('NYSE').schedule(start, date.fromisoformat(max(days)))
    return {day: sessions.index[sessions.market_close < titles.cutoff(day)][-1].date().isoformat()
            for day in days}


def transport(db, *, minutes=False):
    from tools.swing_health import kis

    client = w.minute_client()
    opener = client._opener
    # KISMinuteClient throttles every attempt by 1.1s before invoking the opener.
    def bounded(request, **kwargs):
        kind = 'titles' if request.full_url.split('?')[0].endswith('/news-title') else 'market'
        with archive.shared_locks():
            archive.research_window(w.now())
            if request.full_url.split('?')[0].endswith('/inquire-time-dailychartprice'):
                require(minutes)
                archive.reserve(archive.RESEARCH_ROOT, w.now())
            else:
                reserve(db, kind, request.full_url)
            return opener(request, **kwargs)

    client._opener = bounded

    def fetch(api, tr, params):
        body = kis(client, 'quotations/'+api, tr, params)
        return body['output' if tr == titles.PROVIDER else 'output2']

    return client, fetch


def report(db, code, schedule, daily_dates):
    remaining, gaps = inventory(db, code, schedule) if db else (schedule, {})
    recorded = {row[0] for row in db.execute('SELECT day FROM daily_bars WHERE ticker=?', (code,))} if db else set()
    missing = len(set(daily_dates) - recorded)
    return dict(ticker=code, eligible=len(schedule), pending=len(remaining), indexMissing=len(gaps), dailyMissing=missing,
                usage=usage(db) if db else INITIAL, decisionEligible=False)


@contextmanager
def collection_lock(offline=False):
    if not offline:
        archive.research_window(w.now())
    root = archive.RESEARCH_ROOT
    require(root.resolve() == root)
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = root/'run.lock'
    require(root.stat().st_uid == os.getuid() and not root.stat().st_mode & 0o077 and not path.is_symlink())
    flags = os.O_APPEND | os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(path, flags, 0o600), 'ab') as lock:
        info = os.fstat(lock.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1)
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def run(action, code, first=FIRST, last=LAST, limit=None, *, offline=False):
    require(not offline or action == 'repair-index')
    require(action in ('collect','status','repair-index') and (limit is None or limit > 0))
    require(valid_date(last) < w.local_day(w.now()) or
            (last == w.local_day(w.now()) and w.local_time(w.now()).hour >= 16))
    with collection_lock(offline) if action != 'status' else nullcontext():
        return _run(action, code, first, last, limit, {} if offline else history(), offline)


def _run(action, code, first, last, limit, series, offline):
    days = calendar()
    schedule = plan(code, days, first, last)
    daily_dates = [d for d in days if archive.RESEARCH_START <= d <= last] if code in TARGETS else []
    path = store.ROOT/'reconstructed.sqlite3'
    require(path.resolve() == path)
    if action == 'status':
        if not path.exists():
            return report(None, code, schedule, daily_dates)
        with closing(sqlite3.connect(path.as_uri()+'?mode=ro', uri=True)) as db:
            if not db.execute("SELECT 1 FROM sqlite_master WHERE name='attempts'").fetchone():
                return report(None, code, schedule, daily_dates)
            return report(db, code, schedule, daily_dates)

    if action == 'repair-index':
        require(path.is_file())
    with closing(store.store()) as db:
        init(db)
        current = report(db, code, schedule, daily_dates)
        if action == 'repair-index':
            if not current['indexMissing']:
                return dict(current, repaired=0)
            fetch = None if offline else transport(db)[1]
            sessions = [d for d in days if '2026-08-10' <= d < LAST]
            count = repair_index(db, code, schedule, fetch, limit, sessions=sessions)
            return dict(report(db, code, schedule, daily_dates), repaired=count)
        if not current['pending'] and not current['dailyMissing']:
            return current
        us = us_sessions(schedule)
        client, fetch = transport(db)
        if current['dailyMissing']:
            daily(db, client, code, daily_dates)
        collect(db, code, schedule, us, series, fetch, limit)
        return report(db, code, schedule, daily_dates)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('status','collect','repair-index'))
    parser.add_argument('ticker', choices=PRIMARY+TARGETS)
    parser.add_argument('--from', dest='first', default=FIRST)
    parser.add_argument('--to', dest='last', default=LAST)
    parser.add_argument('--limit', type=int, help='Maximum number of new or repaired days')
    parser.add_argument('--offline', action='store_true', help='repair-index only; require cached pages')
    args = parser.parse_args()
    os.umask(0o077)
    try:
        result = run(args.action, args.ticker, args.first, args.last, args.limit, offline=args.offline)
    except Exception as exc:
        print(store.canonical(dict(status='STOPPED', error=type(exc).__name__)))
        return 2
    print(store.canonical(result))
    if args.action == 'repair-index':
        return int(bool(result['indexMissing']))
    return int(bool(result['pending'] or result['dailyMissing'] or result['indexMissing']))


if __name__ == '__main__':
    raise SystemExit(main())
