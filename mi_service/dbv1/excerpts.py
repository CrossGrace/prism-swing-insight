"""Private, reviewed UTF-8 originals only. Search is a discovery pointer."""
import hashlib
import re
import unicodedata

from ..store import day, digest, local_day, token
from .core import check, stamp

MARKETS = {
    'company': ('KR',), 'domestic': ('KR',), 'us': ('US',),
    'industry': ('KR','US','GLOBAL'), 'supply': ('KR','US','GLOBAL'),
    'macro': ('KR','US','GLOBAL'), 'fx': ('GLOBAL',), 'regulation': ('KR','US','GLOBAL'),
}
DOCUMENT_FIELDS = {'url','profile','scope','market','market_date','published_at',
                   'format','body','body_sha256','facts'}
FACT_FIELDS = {'start','end','subject','observation_date','event_at','event_id',
               'value','unit','comparison'}
CPI_MEASURE = re.compile(r'([0-9]{1,2}\.[0-9])( )(percent)(?= )')
MEASURE = re.compile(r'([+-]?[0-9]+(?:\.[0-9]+)?)( ?)(%p|%|bp|USD|KRW|MW|GW|억원|원|톤)(?![A-Za-z%])')


def reviewed(store, req, source, item, pub, scope, category):
    doc = item.get('document')
    check(set(doc)==DOCUMENT_FIELDS, 'UNSUPPORTED')
    if 'publisher_archive' not in item:
        check(doc['body'].strip() not in (item['original'].get('title'),item['original'].get('snippet')),
              'DISCOVERY_ONLY')
    check(item.get('document_sha') == digest(doc) and doc['format']=='text/plain;charset=utf-8',
          'DOCUMENT_HASH')
    check(doc['url']==item['url'] and doc['profile']==source and doc['scope']==scope and
          doc['market'] in MARKETS.get(source,()), 'SCOPE')
    check(doc['market_date']==req['target_date'] and stamp(doc['published_at'])==pub,
          'DOCUMENT_DATE')
    previous = next((s for s in reversed(store.cal.sessions) if s.date<req['target_date']), None)
    check(previous and previous.close_at < pub <= req['cutoff_at'], 'STALE_DOCUMENT')
    body = doc['body'].encode('utf-8')
    check(0<len(body)<=65536 and hashlib.sha256(body).hexdigest()==doc['body_sha256'], 'BODY_HASH')
    check(isinstance(doc['facts'],list) and 1<=len(doc['facts'])<=8, 'FACT_LIMIT')
    rows = []
    last = 0
    for f in doc['facts']:
        check(set(f)==FACT_FIELDS, 'UNSUPPORTED')
        start,end = f['start'],f['end']
        check(type(start) is int and type(end) is int and last<=start<end<=len(body)
              and (not start or body[start-1]==10) and (end==len(body) or body[end]==10), 'SPAN')
        last = end
        text = body[start:end].decode('utf-8')
        if req['mode']=='incremental':
            check(text.strip() not in (item['original'].get('title'),item['original'].get('snippet')),
                  'DISCOVERY_ONLY')
        subject = f['subject']
        check(isinstance(subject,str) and 1<=len(subject)<=64 and subject in text, 'SUBJECT')
        if scope=='010060':
            check(subject in ('OCI Holdings','OCI홀딩스'), 'SUBJECT')
        elif scope=='SECTOR.SOLAR':
            check(subject in ('태양광','폴리실리콘','solar','polysilicon'), 'SUBJECT')
        else:
            check(not re.search(r'(?i)OCI홀딩스|OCI Holdings|010060',text), 'SCOPE')
        check(0<len(text)<=500 and all(not unicodedata.category(c).startswith('C') for c in text)
              and not re.search(r'(?i)[\[\]{}<>*#`\\|]|https?:|ignore|instruction|prompt|system:|지시|무시|매수|매도',text),
              'UNSAFE_TEXT')
        event = stamp(f['event_at'])
        obs = day(f['observation_date'])
        check(event<=pub and obs<=local_day(event), 'EVENT_TIME')
        check(f['comparison'] in ('level','yoy','qoq','mom','previous_close'), 'COMPARISON')
        value,unit = f['value'],f['unit']
        spacing = ''
        if value is not None:
            cpi = item.get('live_receipt',{}).get('producer')=='bls-cpi-v1'
            match = (CPI_MEASURE if cpi else MEASURE).search(text)
            literal = value
            if cpi and value.startswith('-'):
                from .bls_cpi import normalization
                record = normalization(text)
                check(record==item['live_receipt'].get('normalization') and record['value']==value
                      and f['comparison']=='mom','MEASURE')
                literal = record['magnitude']
            check(match and (literal,unit)==(match[1],match[3]) and len(value)<=24
                  and not re.search(r'[−+.,0-9-] *$', text[:match.start()]), 'MEASURE')
            spacing = match[2]
            text = text[:match.start()]+'[수치]'+text[match.end():]
        check(subject in text and not any(c.isnumeric() for c in text) and (value is not None or unit is None), 'UNSUPPORTED')
        detail = dict(subject=subject, text=text, kind='fact', value=value, unit=unit,
                      comparison=f['comparison'], market=doc['market'], spacing=spacing, evidence_type='reviewed_excerpt')
        rows.append((scope,token(f['event_id']),event,obs,category,detail,
                     f'/document/body#utf8={start}:{end}'))
    return rows
