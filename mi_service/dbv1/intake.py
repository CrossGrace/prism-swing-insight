"""Trusted adapter envelope. HTTP clients cannot submit facts, clocks or prices."""
import re
from decimal import Decimal, InvalidOperation
from urllib.parse import urlsplit

from ..imports import FRED, reconstructed
from ..store import day, decode, digest, encode, local_day, token
from .core import Fault, check, quality, shift, stamp, symbol

SECRET = re.compile(r'(?i)bearer\s|sk-[\w-]{10}|api[_-]?key|authorization|password|access_token|secret')
FIELDS = ('open','high','low','close','volume')


def number(value):
    try:
        n = Decimal(str(value))
        check(n.is_finite() and -12 <= n.as_tuple().exponent <= 16 and abs(n) < 10**20, 'NUMBER')
        return format(n, 'f')
    except InvalidOperation:
        raise Fault('NUMBER') from None


def safe_text(value):
    check(isinstance(value, str) and 0 < len(value) <= 500 and not re.search(
        r'(?i)[\x00-\x1f<>\x60#*]|ignore .*instructions|system prompt|지시.*무시|매수 추천|매도 추천', value),
        'UNSAFE_TEXT')
    return value


def fact(source, item, req, limit):
    if source == 'fred':
        key = item['series']
        check(key in FRED, 'SERIES')
        obs = day(item['date'])
        check(obs <= local_day(limit) and obs <= day(item['realtime_start']), 'FUTURE')
        check(item['value'] not in (None, '.'), 'MISSING_VALUE')
        return ('GLOBAL', key + ':' + obs, None, obs, 'macro',
                dict(subject=key, text=key, value=number(item['value']), unit=token(item['unit']),
                     comparison='level', kind='fact'), '/value')
    scope = {'company':'010060','industry':'SECTOR.SOLAR','supply':'SECTOR.SOLAR'}.get(source,'GLOBAL')
    check(scope == 'GLOBAL' or '010060' in req['symbols'], 'SCOPE')
    url = urlsplit(item['url'])
    check(url.scheme == 'https' and url.hostname and not url.username and not url.query, 'CITATION')
    event = stamp(item['event_at']) if item.get('event_at') else None
    kind = item.get('kind','fact')
    check(kind == 'fact' or kind == 'scheduled' and source == 'schedule' and event, 'KIND')
    check(not event or event <= limit or kind == 'scheduled', 'FUTURE')
    category = {'GLOBAL':'market','010060':'company','SECTOR.SOLAR':'industry'}[scope]
    value = item.get('value')
    return (scope, token(item['event_id']), event, None, 'macro' if source == 'macro' else category,
            dict(subject=safe_text(item['subject']), text=safe_text(item['title']), kind=kind,
                 value=number(value) if value is not None else None,
                 unit=token(item['unit']) if value is not None else None,
                 comparison=token(item.get('comparison','level'))), '/title')


def candle(store, item, req, limit):
    s = symbol(item['symbol'])
    check(s in req['symbols'], 'SCOPE')
    session = store.cal.session(day(item['date']))
    check(session, 'CLOSED')
    check(item['basis'] == ('index_reported' if s.startswith('INDEX.') else 'unadjusted'), 'BASIS')
    check(item['confirmed'] is True and item['status'] == 'traded', 'UNCONFIRMED')
    if item['interval'] == '1d':
        start, end = session.open_at, session.close_at
    else:
        check(item['interval'] == '1m', 'INTERVAL')
        start = stamp(item['start'])
        end = shift(start, 60)
        check(start[17:26] == '00.000000' and session.open_at <= start < end <= session.close_at, 'CLOCK')
    check(end <= limit, 'FUTURE')
    values = {k:number(item[k]) for k in FIELDS}
    o,h,l,c,v = (Decimal(values[k]) for k in FIELDS)
    check(0 < l <= min(o,c) <= max(o,c) <= h, 'OHLC')
    check(v >= 0 and v == int(v), 'VOLUME')
    return s,item['interval'],start,end,item['basis'],item['revision'],encode(values),1


def ingest(store, db, run, req, source, item, received):
    # Published time is never inferred from last_updated, vintage day or bar end.
    check(isinstance(item,dict), 'MALFORMED')
    check(store.lane=='fixture' or not re.search(
        r'(?i)"(?:fixture|mock|simulation|synthetic)"',encode(item)), 'LANE')
    check(req['mode']=='backfill' or not reconstructed(item),'LANE')
    pub = stamp(item['published_at']) if item.get('published_at') else None
    check(not pub or pub <= received, 'FUTURE')
    historical = req['mode'] == 'backfill'
    if source not in ('kis','fred'):
        for field in ('date','last_updated','published'):
            raw_time = item.get('original',{}).get(field)
            if raw_time:
                limit_time = req['cutoff_at'] if historical else received
                if len(raw_time)==10:
                    check(day(raw_time)<=limit_time[:10],'FUTURE')
                    if historical and field=='last_updated':
                        check(raw_time<limit_time[:10],'UPDATE_AMBIGUOUS')
                else:
                    check(stamp(raw_time)<=limit_time,'FUTURE')
    origin = 'reconstructed' if historical else 'live'
    if historical:
        check(pub and item.get('version_verified') is True and pub <= req['cutoff_at'], 'UNKNOWN_VINTAGE')
    limit = req['cutoff_at'] if historical else received
    rev = token(item['revision'])
    if source == 'kis':
        row = candle(store, item, req, limit)
        check(not pub or pub>=row[3],'BAR_PUBLICATION')
        natural = encode(row[:5])
    else:
        row = fact(source, item, req, limit)
        natural = item.get('url') or row[1]
    raw = item.get('original',item)
    body = encode(raw)
    check(len(body.encode()) <= 131072 and not SECRET.search(encode(item)), 'UNSAFE_RAW')
    sha = digest(raw)
    raw_id = digest([source,natural,rev,sha,origin])
    added = db.execute('INSERT OR IGNORE INTO db1_raw VALUES(?,?,?,?,?,?,?,?,?,?)',
                       (raw_id,source,natural,rev,sha,body,pub,received,max(received,pub or ''),origin)).rowcount
    db.execute('INSERT OR IGNORE INTO db1_inputs VALUES(?,?)', (run,raw_id))
    if not added:
        previous = db.execute('SELECT published FROM db1_raw WHERE id=?',(raw_id,)).fetchone()
        check(previous[0]==pub,'PROOF_CONFLICT')
        return 'duplicate'
    if item.get('proof_id'):
        db.execute('INSERT INTO db1_proofs VALUES(?,?,?,?)',
                   (raw_id,item['proof_id'],pub,store.clock()))
    if source == 'kis':
        db.execute('INSERT INTO db1_bars VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
                   (raw_id,*row,received,origin,store.clock()))
    else:
        scope,event,occurred,obs,category,detail,locator = row
        db.execute('INSERT INTO db1_facts VALUES(?,?,?,?,?,?,?,?,?)',
                   (digest([raw_id,locator]),raw_id,scope,event,occurred,obs,category,encode(detail),locator))
    return 'accepted'


def save_page(store, db, run, req, source, items, received):
    check(isinstance(items,list) and len(items) <= 3000, 'PAGE_LIMIT')
    counts = dict(accepted=0,duplicate=0,rejected=0)
    for i,item in enumerate(items):
        db.execute('SAVEPOINT normalize')
        try:
            counts[ingest(store,db,run,req,source,item,received)] += 1
        except (Fault,ValueError,TypeError,KeyError,AttributeError,OverflowError) as exc:
            db.execute('ROLLBACK TO normalize')
            code = exc.code if isinstance(exc,Fault) else 'MALFORMED'
            quality(db,run,source,received,code,index=i)
            counts['rejected'] += 1
        finally:
            db.execute('RELEASE normalize')
    return counts


def preserve(db,run,source,page,received,raw,lookup):
    body = encode(raw)
    check(len(body.encode())<=4194304 and not SECRET.search(body),'UNSAFE_RAW')
    sha = digest(raw)
    db.execute('INSERT OR IGNORE INTO db1_responses VALUES(?,?)',(sha,body))
    db.execute('INSERT INTO db1_pages VALUES(?,?,?,?,?,?)',(run,source,page,received,sha,lookup))
