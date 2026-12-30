"""Collect KIS bars oldest first into an isolated, non-trading research archive."""
from contextlib import ExitStack, contextmanager
from datetime import date, timedelta
from decimal import Decimal, InvalidOperation
import json
import argparse
import fcntl
import os
from pathlib import Path

from mi_service.locate import left, locate, small
from tools import watch_prices as w
from research.swing.universe import PRIMARY as TICKERS, TARGETS, REGISTRY_HASH

ROOT = Path.home()/'.local/state/prism-minute-archive'
RESEARCH_ROOT = ROOT.with_name('prism-minute-archive-research')
EVENING_ROOT = ROOT.with_name('prism-swing-research')
RESEARCH_START = '2026-05-13'
START = '2025-12-22'
# End of the registered one-time test period, not of collection.
# Research symbols continue from the next day in tools/swing_research_bars.py.
FORWARD_BASE = '2026-12-22'


def open_archive(root, source, *, research=False):
    slots = TARGETS if research else TICKERS
    path = locate(root/'market')
    w.check(not root.is_symlink() and not path.is_symlink() and root.resolve() == root
            and root.stat().st_uid == os.getuid() and not root.stat().st_mode & 0o077, 'ARCHIVE_SCOPE')
    if not path.exists():
        cfg = dict(source.config, symbols=sorted(slots), minute_research=1)
        if research:
            cfg['research_only'] = 1
        w.initialize(path, cfg, 'archive')
    store = w.Store(path)
    w.check(store.config.get('minute_research') == 1 and store.lane == 'archive'
            and store.config.get('research_only', 0) == int(research)
            and store.config['symbols'] == sorted(slots), 'ARCHIVE_ID')
    return store


def roll_calendar(store, source):
    """Replay only the watch calendar pages extending or correcting this exact research prefix."""
    w.check(store.config.get('minute_research') == 1 and source.config.get('watch_prices') == 1
            and not source.config.get('minute_research') and set(TICKERS) <= set(source.config['symbols'])
            and store.lane == source.lane, 'CALENDAR_SOURCE')
    target = dict(source.config, minute_research=1, symbols=sorted(TICKERS))
    if store.config.get('research_only'):
        target.update(research_only=1, symbols=sorted(TARGETS))
    cfg = store.config
    if cfg == target:
        return store
    pages = []
    with source.read() as db:
        w.check(source.rev == db.execute('SELECT revision FROM db1_config').fetchone()[0]
                and db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='watch_calendar'").fetchone(),
                'CALENDAR_SOURCE')
        for received, page in db.execute('SELECT received,page FROM watch_calendar ORDER BY received'):
            page = w.decode(page)
            start = date.fromisoformat(cfg['coverage']['to']) - timedelta(days=3)
            if (page['after'] != cfg['revision'] if isinstance(page, dict)
                    else page[0]['bass_dt'] < start.strftime('%Y%m%d')):
                continue
            w.check(w.stamp(received) == received <= store.clock(), 'CALENDAR_TIME')
            cfg = w.watch_calendar.step(cfg, page)
            pages.append([received, page])
    w.check(pages and cfg == target, 'CALENDAR_PREFIX')
    with store.write() as db:
        w.check(store.rev == db.execute('SELECT revision FROM db1_config').fetchone()[0], 'CALENDAR_CHANGED')
        db.execute('CREATE TABLE IF NOT EXISTS research_calendars(revision TEXT PRIMARY KEY, config TEXT, pages TEXT)')
        db.execute('INSERT INTO research_calendars VALUES(?,?,?)', (store.rev, w.encode(store.config), w.encode(pages)))
        db.execute('UPDATE db1_config SET calendar=?,revision=?', (w.encode(cfg), w.digest(cfg)))
    return w.Store(store.root, store.clock)


def collect(store, client, sessions, at, *, source=None, limit=None, codes=TICKERS, observe=None):
    present = {code: w.inventory(store, code, at) for code in codes}
    # An old minute gap or repeated provider failure must not starve the forward anchor.
    failures = collect_daily(store, source, client, sessions, at, codes) if limit is None else 0
    streak = count = 0
    first = max(START, (date.fromisoformat(w.local_day(at))-timedelta(days=365)).isoformat())
    for session in sessions:
        day = session.date
        if day < first:
            continue
        wanted = w.labels(session, at)
        for code in codes:
            if not observe and set(wanted) <= present[code].get(day, set()):
                continue
            if limit is not None and count >= limit:
                return failures
            count += 1
            closing = session.close.replace(':', '')+'00' if observe else wanted[-1]
            try:
                w.token(client)
                rows = client.fetch_session_minute_bars(code, day, opening=wanted[0], closing=closing)
            except (ValueError, OSError) as exc:
                if observe:
                    observe(code,day,set(wanted),closing,None)
                else:
                    print(day, code, 'MISSING', type(exc).__name__, flush=True)
                streak += 1
                failures += 1
                if streak >= 6:
                    return failures
                continue
            streak = 0
            allowed = set(wanted)
            batch = [(day, [b.time, b.open, b.high, b.low, b.close, b.volume]) for b in rows
                     if not observe or b.time in allowed]
            n = w.append(store, code, '1m', batch, w.now())
            if observe:
                observe(code, day, allowed, closing, rows)
            else:
                print(day, code, 'appended', n, flush=True)
    return failures


def _regular(source, code, session, at):
    """Use the scheduled post-close snapshot, or its later historical revision."""
    day = session.date
    w.check(source and source.config.get('watch_prices') == 1 and not source.config.get('minute_research')
            and code in source.config['symbols'] and source.cal.session(day) == session, 'SOURCE')
    with source.read() as db:
        w.check(db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='watch_closes'").fetchone(),
                'NO_AUCTION')
        auction = db.execute("""SELECT received,raw FROM watch_closes WHERE symbol=? AND day=?
            AND received<=? ORDER BY received DESC LIMIT 1""", (code, day, at)).fetchone()
        w.check(auction and session.close_at <= w.stamp(auction['received']) == auction['received'], 'NO_AUCTION')
        trade = w.decode(auction['raw'])
        w.check(trade['stck_bsop_date'] == day.replace('-', '') and int(trade['cntg_vol']) > 0
                and trade['stck_cntg_hour'] == session.close.replace(':', '')+'00', 'AUCTION_DATE')
        # The first 10 minutes after the close are provisional. A later same-day
        # KIS bar can already reflect after-hours trades. Keep a verified
        # regular print over conflicting later quotes, but honor exclusions.
        price = int(trade['stck_prpr'])
        row = db.execute("""SELECT b.*,r.body,r.hash,r.seen,r.natural_key FROM db1_bars b
            JOIN db1_raw r USING(id) WHERE b.symbol=? AND b.interval='1d' AND b.basis='unadjusted'
              AND b.start=? AND b.end=? AND b.origin='receipt' AND r.source='kis' AND r.origin='receipt'
              AND r.revision=b.revision AND r.available=r.seen
              AND b.written<=? AND b.available<=? AND b.available>=?
              AND (b.available<? OR (b.available>=? AND
                   (b.confirmed=0 OR json_extract(b.ohlcv,'$.close')=?)))
              ORDER BY b.available DESC LIMIT 1""",
            (code, session.open_at, session.close_at, at, at, w.shift(session.close_at, 600),
             w.shift(session.close_at, 1800), w.shift(w.instant(day+'T00:00:00+09:00'), 86400), str(price))).fetchone()
    w.check(row and row['confirmed'] and w.stamp(row['seen']) == row['seen']
            == row['available'] <= row['written'], 'NO_REGULAR_BAR')
    raw = w.decode(row['body'])
    key = w.encode([code, '1d', session.open_at, session.close_at, 'unadjusted'])
    rev = w.digest([key, raw, row['seen']])
    w.check(row['natural_key'] == key and row['hash'] == w.digest(raw) and row['revision'] == rev
            and row['id'] == w.digest(['kis', rev]) and raw['stck_bsop_date'] == day.replace('-', ''),
            'RAW_MISMATCH')
    values = {name: str(int(raw[k])) for name, k in zip(w.FIELDS, w.WIRE, strict=True)}
    w.check(w.decode(row['ohlcv']) == values and int(values['close']) == price > 0
            and int(values['volume']) >= int(trade['cntg_vol']), 'REGULAR_MISMATCH')
    return raw, row['id'], row['seen'], auction['received'], price


def _forward(store, source, code, session, at):
    raw, key, seen, received, price = _regular(source, code, session, at)
    # Keep import time separate from original receipt and auction verification.
    w.append(store, code, '1d', [(session.date, raw)], w.now())
    with store.write() as db:
        bar = db.execute("""SELECT id,ohlcv,confirmed FROM db1_bars WHERE symbol=? AND end=?
            AND interval='1d' AND origin='receipt' ORDER BY available DESC LIMIT 1""",
            (code, session.close_at)).fetchone()
        w.check(bar['confirmed'] and int(w.decode(bar['ohlcv'])['close']) == price, 'IMPORT_MISMATCH')
        db.execute("""INSERT OR IGNORE INTO research_closes VALUES(?,?,?,?,?,?,?,?)""",
                   (bar['id'], code, session.date, price, key, seen, received, w.now()))


def _daily_dates(store, code, at):
    with store.read() as db:
        proven = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='research_closes'").fetchone()
        checked = set()
        if proven:
            checked.update(r[0] for r in db.execute(
                'SELECT bar_id FROM research_closes WHERE symbol=? AND verified<=?', (code, at)))
        rows = db.execute("""SELECT id,end,confirmed,body FROM (
            SELECT b.id,b.end,b.confirmed,CASE WHEN b.confirmed=0 THEN r.body END body,row_number() OVER (
            PARTITION BY b.end ORDER BY b.available DESC) n FROM db1_bars b JOIN db1_raw r USING(id)
            WHERE b.symbol=? AND b.interval='1d' AND b.origin='receipt' AND b.available<=? AND b.written<=?)
            WHERE n=1""", (code, at, at))
        present, excluded = set(), set()
        for row in rows:
            day = w.local_day(row['end'])
            if row['confirmed']:
                if day < FORWARD_BASE or row['id'] in checked:
                    present.add(day)
            elif w.decode(row['body']).get('flng_cls_code') not in w.TRADED:
                excluded.add(day)
    return present, excluded


def collect_daily(store, source, client, sessions, at, codes=TICKERS):
    w.check(store.config.get('minute_research') == 1, 'ARCHIVE_ID')
    with store.write() as db:
        link = '' if small(db) else 'REFERENCES db1_bars(id)'          # A view cannot be the target.
        db.execute(f"""CREATE TABLE IF NOT EXISTS research_closes(
            bar_id TEXT PRIMARY KEY {link}, symbol TEXT, day TEXT, price INTEGER,
            source_id TEXT, received TEXT, auction_received TEXT, verified TEXT)""")
    failures = 0
    for code in codes:
        have, excluded = _daily_dates(store, code, at)
        dates = [s.date for s in sessions if '2024-02-01' <= s.date < FORWARD_BASE]
        for i in range(0, len(dates), 90):
            page = dates[i:i+90]
            needed = set(page) - have - excluded
            if not needed:
                continue
            try:
                data = w.daily_page(client, code, page)
                w.append(store, code, '1d', ((d, r) for d, r in data.items() if d in needed), w.now())
                w.check(needed <= data.keys(), 'INCOMPLETE_DAILY')
            except (ValueError, OSError, w.Fault) as exc:
                failures += 1
                print(code, page[0], 'DAILY_MISSING', type(exc).__name__, flush=True)
        for session in sessions:
            if session.date < FORWARD_BASE:
                continue
            try:
                _forward(store, source, code, session, at)
            except (w.Fault, ValueError, KeyError, TypeError) as exc:
                failures += 1
                print(code, session.date, 'UNVERIFIED_CLOSE', str(exc) if isinstance(exc, w.Fault)
                      else type(exc).__name__, flush=True)
    return failures


def same_bar(left, right):
    def unique(items):
        w.check(len(dict(items)) == len(items), 'BAR_DUPLICATE')
        return dict(items)

    def fields(raw):
        bar = json.loads(raw, parse_float=Decimal, object_pairs_hook=unique)
        w.check(isinstance(bar, dict) and set(bar) == set(w.FIELDS), 'BAR_FIELDS')
        try:
            values = [Decimal(str(bar[k])) for k in w.FIELDS]
        except InvalidOperation:
            raise w.Fault('BAR_VALUE') from None
        w.check(all(v.is_finite() and v > 0 for v in values), 'BAR_VALUE')
        return values
    return fields(left) == fields(right)


def forward_rows(store, code, at):
    # Use exactly the revision eligible for the JS study. Later repairs must never
    # conceal a mismatch in the frozen, before-midnight version.
    with store.read() as db:
        rows = db.execute(f"""SELECT id,start,end,available,written,confirmed,ohlcv FROM (
            SELECT *,row_number() OVER (PARTITION BY start ORDER BY {w.market.newest(db)}) rn
            FROM db1_bars WHERE symbol=? AND interval='1m' AND origin='receipt' AND basis='unadjusted'
            AND start>='2026-12-23' AND end<=available AND available<=written AND written<=?
            AND written<substr(start,1,10)||'T15:00:00.000000+00:00')
            WHERE rn=1 ORDER BY start""", (code,at)).fetchall()
    return rows


def comparison(store, source, code, rows, at, sessions):
    def selected(original, forward):
        result = {r['end']:r['ohlcv'] for r in original if '2026-09-11' <= r['end'][:10] <= FORWARD_BASE}
        for row in forward:
            if row['confirmed']:
                w.check(row['end'] not in result and row['end'] == w.shift(row['start'],60), 'BAR_INTERVAL')
                result[row['end']] = row['ohlcv']
        return result

    future = forward_rows(store,code,at)
    seen = selected(rows,future)
    other = selected(w.prices(source,code,'1m',at),forward_rows(source,code,at))
    overlap = {}
    allowed = {s.date for s in sessions}
    for end in sorted(seen.keys() & other.keys()):
        day = w.local_day(end)
        w.check(day in allowed and day >= '2026-09-11', 'UNKNOWN_OVERLAP')
        counts = overlap.setdefault(day,dict(compared=0,mismatches=0,formatOnly=0))
        counts['compared'] += 1
        if not same_bar(seen[end],other[end]):
            counts['mismatches'] += 1
        elif seen[end] != other[end]:
            counts['formatOnly'] += 1
    summary = {k:sum(v[k] for v in overlap.values()) for k in ('compared','mismatches','formatOnly')}
    return dict(summary, overlap=overlap, forwardHash=w.digest([list(row) for row in future]))


def audit_code(report, failures):
    partial = bool(failures)
    if 'auditHash' in report:
        body = {k:v for k,v in report.items() if k != 'auditHash'}
        if w.digest(body) != report['auditHash'] or set(report['symbols']) != set(TICKERS):
            return 1
    for row in report['symbols'].values():
        if not row['mismatches'] and 'overlap' not in row:
            continue
        if 'overlap' not in row or row['mismatches'] != sum(v['mismatches'] for v in row['overlap'].values()):
            return 1
        for day, counts in row['overlap'].items():
            if (day not in row['days'] or day < '2026-09-11'
                    or not 0 <= counts['mismatches'] <= counts['compared']):
                return 1
            if day > FORWARD_BASE and counts['mismatches']:
                partial = True
    return 10 if partial else 0


def audit(store, source, sessions, at):
    result = {}
    for code in TICKERS:
        rows = w.prices(store, code, '1m', at)
        inventory = w.inventory(store, code, at, rows)
        # Restrict comparisons to already-seen dates. No outcomes or prices in this report.
        summary = comparison(store, source, code, rows, at, sessions)
        days = {}
        for session in sessions:
            if session.date < START:
                continue
            expected = set(w.labels(session, at))
            missing = expected-inventory.get(session.date, set())
            days[session.date] = dict(expected=len(expected), received=len(expected)-len(missing),
                                      missing=sorted(missing))
        daily, excluded = _daily_dates(store, code, at)
        result[code] = dict(days=days, complete=sum(not v['missing'] for v in days.values()),
                            **summary,
                            daily=len(daily), dailyExcluded=sorted(excluded),
                            dailyMissing=[s.date for s in sessions if s.date not in daily | excluded])
    report = dict(as_of=at, decisionEligible=False, symbols=result, calendarHash=store.rev)
    return dict(report, auditHash=w.digest(report))


def research_codes(root=None):
    enrolled = (root or RESEARCH_ROOT)/'enrolled'
    result = []
    for code in TARGETS:
        record = enrolled/(code+'.json')
        if not record.exists():
            continue
        w.check(record.resolve() == record and record.is_file() and record.stat().st_uid == os.getuid()
                and not record.stat().st_mode & 0o077 and record.stat().st_size < 2048, 'RESEARCH_RECORD')
        expected = dict(version=1, ticker=code, role='research', decisionEligible=False, registryHash=REGISTRY_HASH)
        w.check(w.encode(w.decode(record.read_bytes())) == w.encode(expected), 'RESEARCH_ENROLLMENT')
        result.append(code)
    return tuple(result)


def research_window(at):
    hm = w.local_time(at).strftime('%H:%M')
    w.check((hm >= '16:30' or hm < '07:00') and not '19:15' <= hm < '21:00'
            and not '21:15' <= hm < '21:45' and not '22:45' <= hm < '23:15', 'RESEARCH_WINDOW')


def reserve(root, at, *, maximum=2200):
    # Called after throttling and before every HTTP attempt, including auth and retries.
    research_window(at)
    ledger = root/'minute-calls'
    with os.fdopen(os.open(ledger, os.O_APPEND | os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600), 'ab') as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        w.check(os.fstat(f.fileno()).st_size < maximum, 'MINUTE_BUDGET')
        f.write(b'1')
        f.flush()
        os.fsync(f.fileno())


@contextmanager
def shared_locks():
    # Do not hold production locks between HTTP requests, during backoff or while writing research data.
    archive = Path(os.environ.get('PRISM_CHART_ARCHIVE', ''))
    w.check(archive.is_absolute(), 'CHART_ARCHIVE_REQUIRED')
    archive = locate(archive)
    with ExitStack() as stack:
        for path in (EVENING_ROOT/'run.lock', ROOT/'run.lock', archive/'writer.lock'):
            w.check(path.resolve() == path and path.is_file(), 'SHARED_LOCK_REQUIRED')
            try:
                handle = stack.enter_context(path.open('rb'))
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                raise w.Fault('SHARED_LOCK_UNAVAILABLE') from None
        yield


def research(action, limit):
    root = RESEARCH_ROOT
    codes = research_codes(root)
    w.check(codes and root.resolve() == root and root.stat().st_uid == os.getuid()
            and not root.stat().st_mode & 0o077, 'RESEARCH_NOT_ENROLLED')
    w.check(not (root/'run.lock').is_symlink(), 'LOCK')
    with (root/'run.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        source = w.Store(w.HOME/'market')
        w.check(source.config.get('watch_prices') == 1 and not source.config.get('minute_research'),
                'RESEARCH_CALENDAR')
        store = open_archive(root, source, research=True)
        w.check(store.cal.covers(RESEARCH_START) and store.cal.covers(FORWARD_BASE), 'CALENDAR_EXPIRED')
        at = w.now()
        sessions = [s for s in w.daily_due(store, at) if RESEARCH_START <= s.date <= FORWARD_BASE]
        failures = 0
        if action == 'collect':
            client = w.minute_client()
            transport = client._opener

            def bounded(*args, **kwargs):
                with shared_locks():
                    reserve(root, w.now())
                    return transport(*args, **kwargs)

            client._opener = bounded
            failures = collect(store, client, sessions, at, limit=limit if limit is not None
                               else len(codes)*len(sessions), codes=codes)
        at = w.now()
        result = {}
        for code in codes:
            missing = w.missing(sessions, at, w.inventory(store, code, at))
            result[code] = dict(expected=len(sessions), missing=missing, complete=len(sessions)-len(missing))
        w.save(root/'coverage.json', dict(as_of=at, decisionEligible=False, symbols=result))
        return int(bool(failures or any(v['missing'] for v in result.values())))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['collect', 'audit'])
    parser.add_argument('--limit', type=int, help='Bound the number of symbol-days. Skip daily bars.')
    parser.add_argument('--universe', choices=['primary', 'research'], default='primary')
    args = parser.parse_args()
    os.umask(0o077)
    if args.universe == 'research':
        return research(args.action, args.limit)
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (ROOT/'run.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # Invalidate the previous run before attempting new work. A failed audit cannot be reused.
        w.save(ROOT/'audit-state.json', dict(started=w.now(), auditHash=None))
        source = w.Store(w.HOME/'market')
        store = open_archive(ROOT, source)
        if args.action == 'collect':
            store = roll_calendar(store, source)
        at = w.now()
        w.check(store.cal.covers(w.local_day(at)), 'CALENDAR_EXPIRED')
        sessions = w.daily_due(store, at)
        failures = 0
        if args.action == 'collect':
            # The store keeps its three symbols. One that left the watchlist gets no new bars, so none is asked for.
            gone = left(w.HOME/'symbols.json')
            failures = collect(store, w.minute_client(), sessions, at, source=source, limit=args.limit,
                               codes=[code for code in TICKERS if code not in gone])
        report = audit(store, source, sessions, w.now())
        status = audit_code(report, failures)
        w.save(ROOT/'coverage.json', report)
        if status != 1 and report.get('auditHash'):
            w.save(ROOT/'audit-state.json', dict(as_of=report['as_of'], auditHash=report['auditHash']))
        for code, data in report['symbols'].items():
            print(code, data['complete'], '/', len(data['days']), 'daily', data['daily'],
                  'overlap', data['compared'], 'mismatches', data['mismatches'],
                  'formatOnly', data.get('formatOnly'), 'quarantined',
                  [day for day,v in data.get('overlap',{}).items() if day > FORWARD_BASE and v['mismatches']])
        return status


if __name__ == '__main__':
    raise SystemExit(main())
