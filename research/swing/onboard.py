"""Enroll only registered research targets. No model calls, orders, approvals or promotion."""
import argparse
from collections import Counter
from contextlib import closing, contextmanager
import math
import os
from pathlib import Path
import sqlite3
import subprocess

from research.swing.universe import PRIMARY, TARGETS, REGISTRY_HASH, symbols
from research.swing_news import reconstruct as r, store
from tools import swing_health as health, swing_minute_archive as archive, watch_prices as w

NAMES = {row['ticker']: row['name'] for row in symbols}
WATCH = Path.home()/'.local/bin/prism-watch'
WARMUP = 61


class OnboardError(ValueError):
    pass


def check(ok, reason):
    if not ok:
        raise OnboardError(reason)


def authorize(code, name, role):
    check(code in NAMES and name == NAMES[code], 'ISSUER')
    roles = next(row['roles'] for row in symbols if row['ticker'] == code)
    check(role in ('research','paper') and role in roles, 'ROLE')
    if role == 'paper':
        check(code in PRIMARY and code in r.titles.DAILY, 'PAPER_OR_C4_UNSUPPORTED')
    else:
        check(code in TARGETS, 'PRIMARY_ALREADY_MANAGED')


def period(calendar, first, last):
    check(r.FIRST <= r.valid_date(first) <= r.valid_date(last) <= r.LAST, 'RANGE')
    check(calendar == sorted(set(calendar)) and first in calendar and last in calendar,'CALENDAR')
    i = calendar.index(first)
    check(i >= WARMUP and calendar[i-WARMUP] >= archive.RESEARCH_START,'WARMUP')
    return calendar[i-WARMUP:calendar.index(last)+1]


def identity(client, code, name):
    check(code in NAMES and NAMES[code] == name, 'ISSUER')
    item = health.kis(client,'quotations/search-stock-info','CTPF1002R',
                      dict(PRDT_TYPE_CD='300',PDNO=code))['output']
    if isinstance(item,list) and len(item)==1:
        item = item[0]
    check(isinstance(item,dict) and str(item.get('pdno','')).strip() in (code,'00000A'+code),'KIS_CODE')
    issuer = next((v.strip() for k in ('prdt_abrv_name','prdt_name','prdt_name120')
                   if isinstance(v:=item.get(k),str) and v.strip()),None)
    check(issuer == name,'KIS_NAME')
    quote = health.kis(client,'quotations/inquire-price','FHKST01010100',
                       dict(FID_COND_MRKT_DIV_CODE='J',FID_INPUT_ISCD=code))['output']
    check(str(quote.get('stck_shrn_iscd','')).strip()==code,'QUOTE_CODE')
    market = ''.join(quote.get('rprs_mrkt_kor_name','').upper().split())
    check(market in ('KOSPI','KOSPI200','거래소','코스피','코스피200','유가증권'),'KIS_MARKET')
    return dict(ticker=code,name=name,market='KOSPI')


def paper(code, name):
    authorize(code,name,'paper')
    subprocess.run([str(WATCH),'add',code,name],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    return dict(status='VERIFY_REQUIRED',ticker=code,role='paper',dailyTitles=True)


def enrolled(code):
    return code in archive.research_codes()


def register(code):
    check(code in TARGETS,'TARGET')
    folder = archive.RESEARCH_ROOT/'enrolled'
    check(folder.resolve()==folder,'ENROLLMENT_PATH')
    folder.mkdir(mode=0o700,exist_ok=True)
    check(folder.stat().st_uid==os.getuid() and not folder.stat().st_mode & 0o077,'ENROLLMENT_OWNER')
    path = folder/(code+'.json')
    if not enrolled(code):
        check(not path.is_symlink() and not path.exists(),'ENROLLMENT_EXISTS')
        w.save(path,dict(version=1,ticker=code,role='research',decisionEligible=False,registryHash=REGISTRY_HASH))
    check(enrolled(code),'ENROLLMENT')


def init(db):
    r.init(db)
    db.execute("""CREATE TABLE IF NOT EXISTS onboard_failures(
        ticker TEXT NOT NULL, day TEXT NOT NULL, expected INTEGER NOT NULL, PRIMARY KEY(ticker,day))""")
    db.execute("""CREATE TABLE IF NOT EXISTS onboard_minutes(
        ticker TEXT NOT NULL,day TEXT NOT NULL,expected INTEGER NOT NULL,received INTEGER NOT NULL,
        no_trade INTEGER NOT NULL,auction INTEGER,labels_hash TEXT NOT NULL,
        PRIMARY KEY(ticker,day))""")


def minute_archive():
    root = archive.RESEARCH_ROOT/'market'
    check(root.resolve()==root,'ARCHIVE_PATH')
    data = w.Store(root)
    check(data.config.get('research_only')==1 and data.config['symbols']==sorted(TARGETS),'ARCHIVE_ID')
    return data


def minute_receipt(data, code, day, auction, received=()):
    """Bind the complete committed day, including any valid rows from an interrupted attempt."""
    session = data.cal.session(day)
    labels = w.labels(session,w.now())
    allowed = set(labels)
    changed = 'MINUTE_RECEIPT_CHANGED'
    with data.read() as db:
        rows = db.execute("""WITH ranked AS (
            SELECT *, row_number() OVER (PARTITION BY end ORDER BY available DESC,rowid DESC) AS rank
            FROM db1_bars WHERE symbol=? AND interval='1m' AND origin='receipt' AND end>? AND end<=?)
            SELECT b.*,r.body,r.hash,r.natural_key,r.seen,r.source,r.revision AS raw_revision
            FROM ranked b LEFT JOIN db1_raw r ON r.id=b.id AND r.origin='receipt'
            WHERE rank=1 ORDER BY b.end""",(code,session.open_at,session.close_at)).fetchall()
    effective = {}
    zero = 0
    for row in rows:
        check(row['source']=='kis' and row['basis']=='unadjusted' and row['end']==w.shift(row['start'],60)
              and row['end']<=row['seen']==row['available']<=row['written'],changed)
        raw = w.decode(row['body'])
        natural = w.encode([code,'1m',row['start'],row['end'],'unadjusted'])
        revision = w.digest([natural,raw,row['seen']])
        check(row['natural_key']==natural and row['hash']==w.digest(raw)
              and row['revision']==row['raw_revision']==revision and row['id']==w.digest(['kis',revision]),changed)
        label = w.local_time(row['start']).strftime('%H%M%S')
        check(label in allowed and label not in effective and isinstance(raw,list) and len(raw)==6
              and raw[0]==label and all(type(v) in (float,int) and v==int(v) for v in raw[1:]),changed)
        op,hi,lo,close,volume = [int(v) for v in raw[1:]]
        check(0<lo<=min(op,close)<=max(op,close)<=hi and volume>=0,changed)
        values = [op,hi,lo,close,volume]
        if volume:
            check(row['confirmed']==1 and row['ohlcv'] and
                  w.decode(row['ohlcv'])==dict(zip(w.FIELDS,map(str,values),strict=True)),changed)
        else:
            check(row['confirmed']==0 and row['ohlcv'] is None,changed)
            zero += 1
        effective[label] = values
    for bar in received:
        if bar.time in allowed:
            check(effective.get(bar.time)==[bar.open,bar.high,bar.low,bar.close,bar.volume],changed)
    check(len(effective)>zero,changed)
    fingerprint = store.digest([code,day,auction,[[t,effective.get(t)] for t in labels]])
    return len(labels),len(effective)-zero,zero,auction,fingerprint


def observe(db,code,day,allowed,closing,rows,*,data=None):
    if rows is None:
        with db:
            db.execute('INSERT OR IGNORE INTO onboard_failures VALUES (?,?,?)',(code,day,len(allowed)))
        return
    auction = next((int(b.close) for b in rows if b.time==closing and b.volume>0
                    and b.close==int(b.close) and b.close>0),None)
    marker = minute_receipt(data or minute_archive(),code,day,auction,rows)
    with db:
        db.execute('INSERT INTO onboard_minutes VALUES (?,?,?,?,?,?,?)',(code,day,*marker))


def minute_rows(db,code,dates):
    if db is None or not db.execute("SELECT 1 FROM sqlite_master WHERE name='onboard_minutes'").fetchone():
        return {}
    markers = {d:(n,got,zero,auction,sha) for d,n,got,zero,auction,sha in db.execute(
        'SELECT day,expected,received,no_trade,auction,labels_hash FROM onboard_minutes WHERE ticker=? AND day BETWEEN ? AND ?',
        (code,dates[0],dates[-1])) if d in dates}
    if markers:
        data = minute_archive()
        for day,marker in markers.items():
            check(marker==minute_receipt(data,code,day,marker[3]),'MINUTE_RECEIPT_CHANGED')
    return markers


def schedule(dates):
    return dict(zip(dates[WARMUP:],dates[WARMUP-1:]))


def estimate(db,code,dates,role,verify_only=False):
    minute_file = archive.RESEARCH_ROOT/'minute-calls'
    check(not minute_file.is_symlink(),'MINUTE_BUDGET')
    spent = dict(r.usage(db) if db else r.INITIAL,minutes=minute_file.stat().st_size if minute_file.exists() else 0)
    caps = dict(r.CAPS,minutes=2200)
    todo = len(dates)-len(minute_rows(db,code,dates)) if role=='research' and not verify_only else 0
    packets = 0
    if role=='research' and not verify_only:
        planned = schedule(dates)
        packets = len(r.pending(db,code,planned)) if db and enrolled(code) else len(planned)
    calls = dict(minutes=4*todo,titles=3*packets,
                 market=3+(math.ceil(len(dates)/90)+math.ceil(packets/30)+math.ceil(packets/50)
                           if role=='research' and not verify_only else 0))
    return dict(ticker=code,role=role,first=dates[WARMUP],last=dates[-1],warmupStart=dates[0],
                expectedCalls=calls,estimatedSeconds=math.ceil(sum(calls.values())*1.1),spent=spent,caps=caps,
                withinBudget=all(spent[k]+calls[k]<=caps[k] for k in calls),dailyPaperUpdates=role=='paper')


def status(db,code,dates):
    result = dict(ticker=code,role='research',decisionEligible=False,replay='LOCKED_E2')
    if not enrolled(code):
        return dict(result,status='NOT_ENROLLED')
    if not db or not db.execute("SELECT 1 FROM sqlite_master WHERE name='onboard_minutes'").fetchone():
        return dict(result,status='NO_DATA')
    markers = minute_rows(db,code,dates)
    failed = sum(count for d,count in db.execute(
        'SELECT day,expected FROM onboard_failures WHERE ticker=?',(code,)) if d in dates and d not in markers)
    expected = 0
    if markers:
        data = minute_archive()
        expected = sum(len(w.labels(data.cal.session(d),w.now())) for d in dates)
    daily = {d:w.decode(raw)['close'] for d,raw in db.execute(
        'SELECT day,payload FROM daily_bars WHERE ticker=? AND day BETWEEN ? AND ?',(code,dates[0],dates[-1]))}
    closes,quality = Counter(),Counter()
    for day in dates:
        auction = markers[day][3] if day in markers else None
        closes['MISSING' if auction is None or day not in daily else
               'MATCH' if auction==daily[day] else 'MISMATCH'] += 1
    missing_packets = missing_flows = missing_index = 0
    for day,previous in schedule(dates).items():
        record = r.read_packet(db,code,day,previous)
        if not record:
            missing_packets += 1
            continue
        quality[record['quality']['status']] += 1
        missing_flows += any(record['flows'][0][k] is None for k in ('foreign','institution'))
        missing_index += record['numbers'][0]['value'] is None
    got = sum(row[1] for row in markers.values())
    zero = sum(row[2] for row in markers.values())
    unknown = sum(row[0]-row[1]-row[2] for row in markers.values())
    pending = len(dates)-len(markers)
    state = 'INCOMPLETE' if pending or missing_packets else 'COLLECTED'
    if state=='COLLECTED' and (closes['MISSING'] or closes['MISMATCH'] or unknown or missing_index or missing_flows):
        state = 'PARTIAL'
    return dict(result,status=state,sessions=len(dates),minuteSessionsPending=pending,
                minuteCoveragePct=round(got*100/expected,3) if expected else None,
                gaps=dict(NO_TRADE=zero,UNKNOWN=unknown,HALT=None,COLLECT_FAIL=failed),closes=dict(closes),
                dailyMissing=len(set(dates)-daily.keys()),news=dict(quality),packetsMissing=missing_packets,
                flowsMissing=missing_flows,indexMissing=missing_index)


def run_research(db,client,fetch,code,dates,source,series,us):
    check(code in TARGETS and dates == period([s.date for s in source.cal.sessions],dates[WARMUP],dates[-1]),
          'UNVERIFIED_SESSIONS')
    register(code)
    data = archive.open_archive(archive.RESEARCH_ROOT,source,research=True)
    check(all(data.cal.session(d)==source.cal.session(d) for d in dates),'ARCHIVE_CALENDAR')
    done = minute_rows(db,code,dates)
    sessions = [data.cal.session(day) for day in dates if day not in done]
    if sessions:
        failures = archive.collect(data,client,sessions,w.now(),limit=len(sessions),codes=(code,),
                                   observe=lambda *args:observe(db,*args,data=data))
        if failures:
            return status(db,code,dates)
    r.daily(db,client,code,dates)
    r.collect(db,code,schedule(dates),us,series,fetch)
    return status(db,code,dates)


@contextmanager
def readonly():
    path = store.ROOT/'reconstructed.sqlite3'
    check(path.resolve()==path,'STORE_PATH')
    if not path.exists():
        yield None
        return
    with closing(sqlite3.connect(path.as_uri()+'?mode=ro',uri=True)) as db:
        db.execute('BEGIN')
        yield db if db.execute("SELECT 1 FROM sqlite_master WHERE name='attempts'").fetchone() else None


def emit(data):
    print(store.canonical(data),flush=True)


def add(code,name,dates,role='research',plan=False,verify_identity=False):
    authorize(code,name,role)
    check(not verify_identity or plan,'VERIFY_REQUIRES_PLAN')
    check(dates[-1]<w.local_day(w.now()),'INCOMPLETE_SESSION')
    if plan and not verify_identity:
        with readonly() as db:
            return dict(estimate(db,code,dates,role),status='PLAN')
    with r.collection_lock(), closing(store.store()) as db:
        init(db)
        forecast = estimate(db,code,dates,role,verify_identity)
        emit(dict(forecast,status='PLAN'))
        check(forecast['withinBudget'],'BUDGET')
        if role=='research' and not plan:
            series = r.history()
            us = r.us_sessions(schedule(dates))
            source = w.Store(w.HOME/'market')
            check(source.config.get('watch_prices')==1 and not source.config.get('minute_research'),'CALENDAR')
        client,fetch = r.transport(db,minutes=True)
        verified = identity(client,code,name)
        if plan:
            return dict(verified,status='IDENTITY_VERIFIED',spent=r.usage(db))
        if role=='paper':
            return paper(code,name)
        return run_research(db,client,fetch,code,dates,source,series,us)


def replay(code,policies):
    names = policies.split(',')
    check(len(set(names))==len(names) and set(names)<={'R4','S1'},'POLICIES')
    if code in TARGETS:
        return dict(ticker=code,status='LOCKED_E2',decisionEligible=False)
    check(code in PRIMARY,'UNKNOWN_SYMBOL')
    module = Path(__file__).with_name('onboard_replay.mjs')
    output = subprocess.run(['node','--no-warnings',str(module),str(archive.ROOT/'market/mi.sqlite3'),
                             code,*names],capture_output=True,check=True,timeout=120)
    return w.decode(output.stdout)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__,allow_abbrev=False)
    actions = parser.add_subparsers(dest='action',required=True)
    for action in ('add','status','replay'):
        p = actions.add_parser(action,allow_abbrev=False)
        p.add_argument('ticker',choices=NAMES)
        if action=='replay':
            p.add_argument('--policies',default='R4,S1')
            continue
        if action=='add':
            p.add_argument('name')
            p.add_argument('--role',choices=('research','paper'),default='research')
            p.add_argument('--plan',action='store_true')
            p.add_argument('--verify-identity',action='store_true')
        p.add_argument('--from',dest='first',default=r.FIRST)
        p.add_argument('--to',dest='last',default=r.LAST)
    args = parser.parse_args(argv)
    try:
        if args.action=='replay':
            result = replay(args.ticker,args.policies)
        elif args.action=='status' and args.ticker in PRIMARY:
            result = dict(status='PRIMARY',ticker=args.ticker,decisionEligible=False)
        else:
            if args.action=='add':
                authorize(args.ticker,args.name,args.role)
            dates = period(r.calendar(),args.first,args.last)
            if args.action=='add':
                result = add(args.ticker,args.name,dates,args.role,args.plan,args.verify_identity)
            else:
                with readonly() as db:
                    result = status(db,args.ticker,dates)
        emit(result)
        return int(result['status'] in ('INCOMPLETE','PARTIAL','NO_DATA','NOT_ENROLLED','LOCKED_E2',
                                        'VERIFY_REQUIRED','INPUT_UNAVAILABLE') or not result.get('withinBudget',True))
    except Exception as exc:
        reason = str(exc) if isinstance(exc,OnboardError) else type(exc).__name__
        emit(dict(status='STOPPED',error=reason))
        return 2


if __name__=='__main__':
    os.umask(0o077)
    raise SystemExit(main())
