"""One row per watchlist symbol and trading day: what is known about that day, collected from the other DB1 stores.

    python -B -m tools.symbol_days sync      add new days and changed values (repeatable, no network)
    python -B -m tools.symbol_days status    what is stored

Reference material for the dashboard and later research. No trading rule reads it, and it reads no account or order.
Every other store and file is opened read-only. A changed value becomes a new revision and the older one stays.
A part that is not known is null and named in `missing`. It is never 0. Days in a sealed period have no row.
"""
import argparse
from collections import Counter
from contextlib import closing
from datetime import date, datetime, timedelta
import fcntl
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys

from mi_service.locate import DB1
from mi_service.store import encode, instant, local_day, now, require
from tools import db1, paper_supplement, selected_paper as paper, swing_live_r5
from tools.db1_gather import Files, Stopped, store
from tools.pointb_quotes import OCI_INPUTS, morning
from tools.swing_events import no_buy_days

STATE = Path.home()/'.local/state'
FILE = DB1+'/'+db1.SUMMARY
APP = 0x50534459
PARTS = ('price', 'flow', 'kospi', 'us', 'filings', 'news', 'plan', 'paper')
# A source of these may be missing in a later run. A value once stored is then kept, not turned into unknown.
KEPT = ('flow', 'kospi', 'us', 'news', 'plan', 'paper')
# name: (series, days until a value is public). The delays are those of tools/r5_packet.py.
US = {'sp500': ('SP500', 1), 'nasdaq': ('NASDAQCOM', 1), 'vix': ('VIXCLS', 1), 'usdkrw': ('DEXKOUS', 8)}
OWNERSHIP = ('소유상황보고서', '대량보유상황보고서', '소유주식변동신고서')     # the dashboard leaves them out as well
TITLES = 3
LIMIT = 30.5        # percent. A larger move than the daily price limit means a split: the prices are not comparable.
# (first dip, gap) in percent of tools/oci_r4.mjs. The morning answer only scales the first dip.
LADDERS = {'r4': (10, .75), 's1': (7, .75)}
WEIGHTS = [10, 10, 10, 20, 20, 30]
SCHEMA = f"""
BEGIN IMMEDIATE;
CREATE TABLE days(symbol TEXT NOT NULL, day TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL,
  sources TEXT NOT NULL, changed TEXT NOT NULL, as_of TEXT NOT NULL, PRIMARY KEY(symbol,day,revision));
CREATE VIEW latest AS SELECT * FROM days d WHERE revision=
  (SELECT max(revision) FROM days WHERE symbol=d.symbol AND day=d.day);
CREATE TABLE runs(at TEXT NOT NULL, result TEXT NOT NULL, added INTEGER NOT NULL, revised INTEGER NOT NULL);
PRAGMA application_id={APP};
COMMIT;"""


def percent(new, old):
    return round(100*(new/old-1), 2)


# ------------------------------------------------------------------ parts from the DB1 stores

def price_days(db, symbol, sessions, at):
    """{day: (price, source)}. The close is the regular-session close wherever it was collected."""
    closes = {}
    if db.execute("SELECT 1 FROM watch.sqlite_schema WHERE name='watch_closes'").fetchone():
        closes = {day: int(json.loads(raw)['stck_prpr']) for day, raw in db.execute(
            'SELECT day,raw FROM watch.watch_closes WHERE symbol=? AND received<=? ORDER BY received', (symbol, at))}
    known = {}
    for bar in db1.bars(db, symbol, '1d', at):
        day, value = local_day(bar['end']), json.loads(bar['ohlcv'])
        o, h, l, c, volume = (int(float(value[k])) for k in ('open', 'high', 'low', 'close', 'volume'))
        c = closes.get(day, c)
        if 0 < l <= min(o, c) <= max(o, c) <= h and volume >= 0:
            known[day] = dict(open=o, high=h, low=l, close=c, volume=volume), bar['store']
    result, run = {}, []        # run: volumes of the comparable sessions without a gap up to yesterday
    for before, day in zip([None, *sessions], sessions):
        if day not in known:
            run = []
            continue
        row, source = known[day]
        change = percent(row['close'], known[before][0]['close']) if before in known else None
        if change is None or abs(change) > LIMIT:
            change, run = None, []
        average = sum(run[-20:])/20 if len(run) >= 20 else 0
        result[day] = dict(row, change=change, volumeRatio=round(row['volume']/average, 2) if average else None), source
        run.append(row['volume'])
    return result


def flow_days(db, symbol):
    """{day: (net shares, source)} of the published daily figures. The last observation of a day counts."""
    result = {}
    for day, raw in db.execute("""SELECT business_date,figures FROM feed.observations WHERE symbol=?
                                  AND series='investor_daily' ORDER BY observed_at,id""", (symbol,)):
        value = json.loads(raw)
        row = dict(foreign=value.get('foreignQty'), institution=value.get('institutionQty'))
        if all(type(v) is int for v in row.values()):
            result[day] = row, 'feed'
    return result


def filing_days(db, symbol):
    """({day: filings}, last complete run). A day without a row had no filing if a run came after its last filing."""
    if not attached(db, 'company'):
        return {}, ''
    rows = {}
    for day, receipt, title in db.execute(
            'SELECT filed,receipt,title FROM company.filings WHERE symbol=? ORDER BY filed,receipt', (symbol,)):
        rows.setdefault(day, []).append((receipt, title))
    result = {}
    for day, items in rows.items():
        other = [dict(receipt=r, title=t[:120]) for r, t in items if not any(word in t for word in OWNERSHIP)]
        result[day] = dict(count=len(items), ownership=len(items)-len(other), titles=other[:TITLES])
    last = db.execute("SELECT max(at) FROM company.runs WHERE symbol=? AND result='OK'", (symbol,)).fetchone()[0]
    return result, last or ''


def attached(db, name):
    return name in {row[1] for row in db.execute('PRAGMA database_list')}


def packets(db):
    """The 08:33 packets: (news, flows, index closes). The live packet of a day goes before the rebuilt one."""
    news, flows, index = {}, {}, {}
    if attached(db, 'gathered'):
        for symbol, day, titles, answered, flow_day, *flow in db.execute(
                """SELECT symbol,day,titles,answered,flow_day,foreign_qty,institution_qty FROM gathered.packets
                   ORDER BY origin='live',revision"""):
            # Without an answer an empty list can also be a failed request. It is no evidence of a day without news.
            if answered:
                news[symbol, day] = dict(count=titles), 'gathered'
            if None not in flow:
                flows[symbol, flow_day] = dict(zip(('foreign', 'institution'), flow)), 'gathered'
        index = {day: (value, 'gathered') for day, value in db.execute(
            "SELECT day,value FROM gathered.series WHERE series='KOSPI' ORDER BY day,revision")}
    return news, flows, index


def us_days(db, sessions):
    """{day: (US closes, source)}: the newest values this computer had received before 09:00 of the day (KNOWN).
    For the days before the collection the value that was public by its usual delay, received later (LATER)."""
    if not attached(db, 'gathered'):
        return {}
    saved = {}
    for name, (series, _) in US.items():        # The checked index closes go before FRED, a newer revision before an older one.
        rows = saved[name] = {}
        for day, value, received in db.execute("""SELECT day,value,received FROM gathered.series WHERE series=?
                                                  ORDER BY day,source!='FRED',source='CBOE',revision""", (series,)):
            rows.setdefault(day, []).append((value, received))

    def newest(name, today, back, until):
        """[(day, value)] of the newest observation at least `back` days old and the one before it. Empty if too old."""
        found = []
        for age in range(back, back+24):
            day = (today-timedelta(age)).isoformat()
            if known := [value for value, received in saved[name].get(day, []) if received <= until]:
                found.append((day, known[-1]))
        oldest = (today-timedelta(US[name][1]+8)).isoformat()
        return found[:2] if found and found[0][0] >= oldest else []

    result = {}
    for day in sessions:
        body, today, opening = {}, date.fromisoformat(day), instant(day+'T09:00:00+09:00')
        for name, (_, delay) in US.items():
            known = newest(name, today, 1, opening)
            found = known or newest(name, today, delay, '9999')
            body[name] = dict(day=found[0][0], value=found[0][1], basis='KNOWN' if known else 'LATER',
                              change=percent(found[0][1], found[1][1]) if found[1:] else None) if found else None
        if any(body.values()):
            result[day] = body, 'gathered'
    return result


# ------------------------------------------------------------------ parts from files

def policy(symbol, day):
    """The policy that represents the symbol on that day. A new policy needs its first day here."""
    return 'r5' if symbol == paper.OCI and day >= paper.R5_FIRST else paper.REPRESENTATIVES.get(symbol)


def answer(state, symbol, day, at):
    """The checked opinion of that morning and its file, or None. An opinion written later is not one."""
    home, at = state/'prism-watchlist', datetime.fromisoformat(at)
    if symbol == paper.OCI:
        root = state/DB1/'paper'
        file = root/'sessions'/day/'plan.json'
        item = morning(root, day) if file.exists() else None
        require(not item or item['ids'] in OCI_INPUTS)
    else:
        file = home/symbol/'forward/morning'/day/'plan.json'
        item = paper.opinion(home, symbol, day, at)
    if not item:
        file = home/symbol/'forward/supplements'/day/'plan.json'
        item = paper_supplement.load(home, symbol, day, at)
        if item and item['kind'] != 'PRICE_ONLY':
            item = None
    return (item['answer'], file) if item else None


def blocks(opinion):
    return opinion['action'] == 'AVOID' or opinion['risk'] == 'HIGH'


def plan(state, symbol, day, at, files):
    """(plan, source). `levels` are percent below the previous close, `allow` is whether the policy may buy anew."""
    name = policy(symbol, day)
    if name == 'r5':
        file = state/'prism-r5'/symbol/day/'plan.json'
        if not file.exists():
            return None
        saved = paper.read(file)
        require(saved['policy'] == 'r5' and saved['ticker'] == symbol and saved['date'] == day == local_day(saved['completed'])
                and saved['status'] in ('ALLOW', 'WAIT'))
        swing_live_r5.check_terms(saved)
        # The second morning session can only stop new buys. The live program goes on without it.
        found = files('confirmation '+day+' '+symbol, answer, state, symbol, day, at)
        confirm = dict(stance=found[0]['action'], risk=found[0]['risk'], blocked=blocks(found[0])) if found else None
        allow = saved['status'] == 'ALLOW' and not (confirm and saved['veto'] and confirm['blocked']) \
            and day not in no_buy_days(symbol)
        levels, weights = saved['levels'], saved['weights']
        body = dict(policy=name, stance=saved['status'], risk=None, allow=allow, confirm=confirm)
    else:
        found = answer(state, symbol, day, at) if name in LADDERS else None
        if not found:
            return None
        opinion, file = found
        dip, gap = LADDERS[name]
        first = dip*opinion['entryFactor']
        levels, weights = [100*(1-(1-first/100)*(1-gap/100)**i) for i in range(6)], WEIGHTS
        body = dict(policy=name, stance=opinion['action'], risk=opinion['risk'], allow=not blocks(opinion))
    return (dict(body, levels=[round(x, 2) for x in levels], weights=weights),
            file.relative_to(state).as_posix()+' '+hashlib.sha256(file.read_bytes()).hexdigest())


def paper_days(state, symbol, name):
    """{day: result} of one practice book. Only percentages and counts leave the book, no amount."""
    file = state/'prism-watchlist'/symbol/'forward'/(name+'.json')
    if not file.exists():
        return {}
    book = paper.read(file)
    require(book['ticker'] == symbol and book['policy'] == name and book['mode'] == 'PAPER_ONLY')
    fills, before, result = Counter(f['date'] for f in book['fills']), 0, {}
    for row in book['days']:
        if row['status'] == 'MARKED':
            replay = row['date'] <= book.get('historyThrough', '') or row.get('decisionStatus') == 'RECONSTRUCTED'
            result[row['date']] = dict(policy=name, basis='REPLAY' if replay else 'FORWARD', fills=fills[row['date']],
                                       change=percent(100+row['net'], 100+before))
        before = row['net']
    return result


# ------------------------------------------------------------------ rows

def missing(body):
    names = [part for part in PARTS if body[part] is None]
    for part, field in (('price', 'change'), ('price', 'volumeRatio'), ('kospi', 'change'), *(('us', name) for name in US),
                        ('plan', 'confirm')):
        if body[part] and field in body[part] and body[part][field] is None:
            names.append(part+'.'+field)
    return names


def keep_known(body, sources, old, old_sources):
    for part in KEPT:
        lost = body[part] is None or part == 'plan' and body[part].get('confirm', 1) is None and (old[part] or {}).get('confirm')
        if lost and old.get(part):
            body[part], sources[part] = old[part], old_sources[part]


def rows(db, state, symbol, sessions, at, packed, us, files):
    """(day, body, sources) of every closed session since the first stored price."""
    news, flows, index = packed
    prices, published = price_days(db, symbol, sessions, at), flow_days(db, symbol)
    filed, checked = filing_days(db, symbol)
    books = {name: files('practice book '+symbol+' '+name, paper_days, state, symbol, name) or {}
             for name in sorted({policy(symbol, day) for day in sessions}-{None})}
    sealed = db.execute('SELECT first,last FROM temp.sealed WHERE symbol=?', (symbol,)).fetchall()
    first = min(prices, default='9999')
    for before, day in zip([None, *sessions], sessions):
        if day < first or any(low <= day <= high for low, high in sealed):
            continue
        found = dict(price=prices.get(day), flow=published.get(day) or flows.get((symbol, day)), us=us.get(day),
                     news=news.get((symbol, day)),
                     plan=files('plan '+day+' '+symbol, plan, state, symbol, day, at, files))
        if day in index:
            value, source = index[day]
            change = percent(value, index[before][0]) if before in index else None
            found['kospi'] = dict(close=value, change=change), source
        if checked >= instant(day+'T19:00:00+09:00'):
            found['filings'] = filed.get(day, dict(count=0, ownership=0, titles=[])), 'company'
        if result := books.get(policy(symbol, day), {}).get(day):
            found['paper'] = result, f"prism-watchlist/{symbol}/forward/{result['policy']}.json"
        known = {part: value for part, value in found.items() if value}
        yield (day, {part: known[part][0] if part in known else None for part in PARTS},
               {part: value[1] for part, value in known.items()})


def save(out, symbol, items, at):
    """(added, revised). Only a changed value makes a revision, never a changed source or a repeated run."""
    stored = {day: (revision, json.loads(body), json.loads(sources)) for day, revision, body, sources in
              out.execute('SELECT day,revision,body,sources FROM latest WHERE symbol=?', (symbol,))}
    added = revised = 0
    for day, body, sources in items:
        revision, old, old_sources = stored.get(day, (0, None, None))
        if old:
            keep_known(body, sources, old, old_sources)
        body['missing'] = missing(body)
        # A part that did not exist when the row was written counts as changed, so that `missing` names it.
        changed = [part for part in PARTS if old and (part not in old or old[part] != body[part])]
        if old and not changed:
            continue
        out.execute('INSERT INTO days VALUES(?,?,?,?,?,?,?)',
                    (symbol, day, revision+1, encode(body), encode(sources), encode(changed), at))
        added, revised = added+(not old), revised+bool(old)
    return added, revised


def closed_sessions(db, at):
    calendar = json.loads(db.execute('SELECT calendar FROM watch.db1_config').fetchone()[0])
    if not calendar['coverage']['from'] <= local_day(at) <= calendar['coverage']['to']:
        raise Stopped('CALENDAR_EXPIRED')
    return [s['date'] for s in calendar['sessions'] if instant(f"{s['date']}T{s['close']}:00+09:00") <= at]


def sync(state, at):
    files, total = Files(), [0, 0]
    try:
        with db1.connect(state) as db:
            sessions = closed_sessions(db, at)
            symbols = [r[0] for r in db.execute("SELECT symbol FROM temp.symbols WHERE role='watch' ORDER BY symbol")]
            packed, us = packets(db), us_days(db, sessions)
            found = {symbol: list(rows(db, state, symbol, sessions, at, packed, us, files)) for symbol in symbols}
    except db1.Refused as exc:
        raise Stopped(str(exc)) from None
    file = state/FILE
    with closing(store(file, APP, SCHEMA)) as out, open(file.with_name('sync.lock'), 'a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Stopped('ALREADY_RUNNING') from None
        with out:
            for symbol, items in found.items():
                added, revised = save(out, symbol, items, at)
                total = [total[0]+added, total[1]+revised]
                print(symbol, 'days', len(items), 'new', added, 'revised', revised)
            out.execute('INSERT INTO runs VALUES(?,?,?,?)', (at, 'DAMAGED_INPUT' if files.damaged else 'OK', *total))
    for name in files.damaged:
        print('UNREADABLE', name, file=sys.stderr)
    return int(bool(files.damaged))


def status(state):
    file = state/FILE
    if not file.is_file():
        print('NOT_STARTED')
        return 0
    with closing(sqlite3.connect(file.as_uri()+'?mode=ro', uri=True)) as db:
        for symbol, count, first, last, revisions in db.execute(
                'SELECT symbol,count(DISTINCT day),min(day),max(day),count(*) FROM days GROUP BY symbol ORDER BY symbol'):
            unknown = Counter(name for body, in db.execute('SELECT body FROM latest WHERE symbol=?', (symbol,))
                              for name in json.loads(body)['missing'])
            print(symbol, 'days', count, first, last, 'revisions', revisions-count,
                  'unknown', ' '.join(f'{name}={n}' for name, n in sorted(unknown.items())))
        print('last run', *(db.execute('SELECT * FROM runs ORDER BY rowid DESC LIMIT 1').fetchone() or ('none',)))
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('action', choices=('sync', 'status'))
    parser.add_argument('--state', type=Path, default=STATE)
    args = parser.parse_args(argv)
    os.umask(0o077)
    try:
        return status(args.state) if args.action == 'status' else sync(args.state, now())
    except Stopped as exc:
        print('STOPPED', exc, file=sys.stderr)
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
