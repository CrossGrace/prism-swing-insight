"""Trusted adapter envelope. HTTP clients cannot submit facts, clocks or prices."""
import re
from decimal import Decimal, InvalidOperation
from urllib.parse import urlsplit

from ..imports import FRED, reconstructed
from ..store import day, decode, digest, encode, local_day, token
from .excerpts import reviewed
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


def report_scope(source):
    return {'company':'010060','industry':'SECTOR.SOLAR','supply':'SECTOR.SOLAR'}.get(source,'GLOBAL')


def scope_for(source,req,citation):
    scope = report_scope(source)
    check(scope == 'GLOBAL' or '010060' in req['symbols'], 'SCOPE')
    url = urlsplit(citation)
    check(url.scheme == 'https' and url.hostname and not url.username and not url.query, 'CITATION')
    return scope


def category_for(source,scope):
    if source=='macro':
        return 'macro'
    return {'GLOBAL':'market','010060':'company','SECTOR.SOLAR':'industry'}[scope]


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
    scope = scope_for(source,req,item['url'])
    event = stamp(item['event_at']) if item.get('event_at') else None
    kind = item.get('kind','fact')
    check(kind == 'fact' or kind == 'scheduled' and source == 'schedule' and event, 'KIND')
    check(not event or event <= limit or kind == 'scheduled', 'FUTURE')
    value = item.get('value')
    return (scope, token(item['event_id']), event, None, category_for(source,scope),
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
    search = 'original' in item and source not in ('kis','fred')
    live = search and req['mode']=='incremental' and 'live_receipt' in item
    if search:
        check(item.get('document') and item.get('response_sha') and (live or req['mode']=='backfill'),
              'DISCOVERY_ONLY')
    pub = stamp(item['published_at']) if item.get('published_at') else None
    check(not pub or pub <= received, 'FUTURE')
    historical = req['mode'] == 'backfill'
    if source not in ('kis','fred'):
        limit_time = req['cutoff_at'] if historical else received
        if live:
            limit_time = item['search_at']
        for field in ('date','last_updated','published'):
            raw_time = item.get('original',{}).get(field)
            if raw_time:
                if len(raw_time)==10:
                    check(day(raw_time)<=limit_time[:10],'FUTURE')
                    if (historical or live) and field=='last_updated':
                        check(raw_time<limit_time[:10],'UPDATE_AMBIGUOUS')
                else:
                    check(stamp(raw_time)<=limit_time,'FUTURE')
                    if search and field=='last_updated':
                        check(pub and stamp(raw_time)<=pub,'STALE_DOCUMENT')
    origin = 'reconstructed' if historical else 'live'
    first_seen = None
    if 'g17_archive' in item:
        from . import fed_g17
        archive = item['g17_archive']
        check(historical and not search and source=='macro' and pub is None
              and req['target_date']==fed_g17.DAY and item['revision']==fed_g17.PIN
              and item['url']==fed_g17.URL and item['proof_id']==fed_g17.EVENT
              and item.get('version_verified') is True and archive['known_by']==fed_g17.BOUND
              and fed_g17.BOUND<=req['cutoff_at']<archive['release_seen']
              and archive['release_seen']<=received==archive['feed_seen']<=store.clock(),'REPLAY_SCOPE')
        first_seen = archive['release_seen']
    elif 'oci_archive' in item:
        from . import oci_notice
        check(historical and not search and source=='company' and pub is None
              and item['revision']==oci_notice.PIN and item['proof_id']==oci_notice.EVENT
              and item['url']==oci_notice.URL and item.get('fact_version_verified') is True
              and req['target_date']==oci_notice.DAY and req['symbols']==['010060']
              and req['cutoff_at']==store.cal.session(oci_notice.DAY).close_at
              and oci_notice.BOUND<=req['cutoff_at']<received<=store.clock(),'REPLAY_SCOPE')
    elif historical:
        effective = pub
        if 'gpo_archive' in item:
            from . import gpo_solar
            check(source=='industry' and not search and pub is None and item['revision']==gpo_solar.PIN
                  and item['url']==gpo_solar.URL and item['proof_id']==gpo_solar.EVENT
                  and req['target_date']==gpo_solar.DAY and received>=gpo_solar.BOUND,'REPLAY_SCOPE')
            effective = gpo_solar.BOUND
        if source=='macro' and 'ppi_archive' in item and pub is None and not search:
            from .bls_ppi import ARCHIVE_SHA256, RELEASE
            archive = item['ppi_archive']
            effective = stamp(archive['known_by'])
            check(archive['time_basis']=='independent_report_v1' and item['revision']==ARCHIVE_SHA256
                  and RELEASE < effective <= received and item.get('proof_id'),'REPLAY_TIME')
        check(effective and item.get('version_verified') is True
              and effective <= req['cutoff_at'], 'UNKNOWN_VINTAGE')
    limit = req['cutoff_at'] if historical else received
    rev = token(item['revision'])
    raw = item.get('original',item)
    if source == 'kis':
        row = candle(store, item, req, limit)
        check(not pub or pub>=row[3],'BAR_PUBLICATION')
        natural = encode(row[:5])
    else:
        publisher = item.get('publisher_archive')
        if search or publisher:
            scope = scope_for(source,req,item['url'])
            category = category_for(source,scope)
            rows = reviewed(store,req,source,item,pub,scope,category)
            for entry in rows:
                safe_text(entry[5]['text'])
                if entry[5]['value'] is not None:
                    number(entry[5]['value'])
            if publisher:
                check(historical and not search and source=='macro' and
                      store.config['publisher_archives'][item['proof_id']]['pin']==rev==digest(publisher['hashes'])
                      and pub<=publisher['known_by']<=req['cutoff_at']<received,'REPLAY_SCOPE')
                raw = dict(document=item['document'],publisher_archive=publisher)
                rows[0][5].update(known_by=publisher['known_by'],time_basis='publisher_archive_v1')
            else:
                raw = dict(document=item['document'], response_sha=item['response_sha'],
                           search_field='/results/'+str(item['search_index']), search_hash=rev,
                           search_received_at=received)
                rev = item['document_sha']
            if live:
                verified = store.clock()
                check(received<=verified and local_day(verified)==req['target_date'],'REPLAY_TIME')
                raw.update(search_received_at=item['search_at'],receipt=item['live_receipt'],proof_id=item['proof_id'],
                           receipt_sha256=item['receipt_sha256'])
                for entry in rows:
                    entry[5].update(search_received_at=item['search_at'],verified_at=verified,
                                    market_date=req['target_date'])
                    if item['live_receipt']['producer']=='bls-cpi-v1':
                        entry[5].update(publisher='BLS',observation_period=item['live_receipt']['period'])
            elif not publisher:
                # The cached Search page was observed before this independent evidence.
                received = store.clock()
        elif 'g17_archive' in item:
            raw = item['g17_archive']
            rows = [fed_g17.fact(raw)]
        elif 'oci_archive' in item:
            raw = item['oci_archive']
            rows = [oci_notice.fact(raw)]
        elif 'gpo_archive' in item:
            check(historical,'REPLAY_SCOPE')
            raw = item['gpo_archive']
            rows = [gpo_solar.fact(raw)]
        elif 'ppi_archive' in item:
            from . import bls_ppi
            check(historical and source=='macro' and item['url']==bls_ppi.URL,'REPLAY_SCOPE')
            raw = item['ppi_archive']
            rows = [bls_ppi.fact(raw,pub,item['value'])]
        else:
            rows = [fact(source,item,req,limit)]
            if source=='fred' and item.get('legacy_normalized'):
                check(historical and item.get('proof_id'), 'LEGACY_SCOPE')
                rows[0][5].update(evidence_type='legacy_normalized',imported_at=store.clock())
        natural = item.get('url') or rows[0][1]
    body = encode(raw)
    check(len(body.encode()) <= 131072 and not SECRET.search(encode(item)), 'UNSAFE_RAW')
    sha = digest(raw)
    raw_id = digest([source,natural,rev,sha,origin])
    if live:
        prior = db.execute('''SELECT id FROM db1_raw WHERE source=? AND natural_key=? AND origin='live'
            AND json_extract(body,'$.document.body_sha256')=? LIMIT 1''',
            (source,natural,item['document']['body_sha256'])).fetchone()
        check(not prior or prior[0]==raw_id,'REPLAY_CONFLICT')
    added = db.execute('INSERT OR IGNORE INTO db1_raw VALUES(?,?,?,?,?,?,?,?,?,?)',
                       (raw_id,source,natural,rev,sha,body,pub,first_seen or received,max(received,pub or ''),origin)).rowcount
    db.execute('INSERT OR IGNORE INTO db1_inputs VALUES(?,?)', (run,raw_id))
    if not added:
        previous = db.execute('SELECT published FROM db1_raw WHERE id=?',(raw_id,)).fetchone()
        check(previous[0]==pub,'PROOF_CONFLICT')
        return 'duplicate'
    if item.get('proof_id'):
        db.execute('INSERT INTO db1_proofs VALUES(?,?,?,?)',
                   (raw_id,item['proof_id'],pub,verified if live else store.clock()))
    if source == 'kis':
        db.execute('INSERT INTO db1_bars VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
                   (raw_id,*row,received,origin,store.clock()))
    else:
        for scope,event,occurred,obs,category,detail,locator in rows:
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
