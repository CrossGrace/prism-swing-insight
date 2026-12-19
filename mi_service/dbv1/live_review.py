"""Bind an approved same-session publisher receipt to a captured Search hit. No URL I/O."""
import hashlib
import os
import re
from pathlib import Path
from urllib.parse import urlsplit

from ..store import decode, digest, local_day, token
from .core import Fault, check, stamp


def capture_key(run, source):
    return digest(['live_search_v1',run,source,1])


def captured(store, req, source, spec):
    run = spec['run']
    with store.read() as db:
        page = db.execute("""SELECT p.sha,p.received,b.payload,r.request,r.finished
            FROM db1_pages p JOIN db1_responses b USING(sha) JOIN db1_runs r ON r.id=p.run
            WHERE p.run=? AND p.source=? AND p.page=1 AND p.lookup=?
            AND EXISTS (SELECT 1 FROM db1_attempts a WHERE a.id=p.run AND a.source=p.source
                        AND a.page=1 AND a.error='REVIEW_PENDING')""",
            (run,source,capture_key(run,source))).fetchone()
    check(page and page['finished'] and page['sha']==spec['response_sha'], 'REPLAY_MISSING')
    prior = decode(page['request'])
    check(digest(prior)==run and prior['mode']=='incremental' and
          all(prior[k]==req[k] for k in ('calendar','symbols','target_date','schema'))
          and source in prior['sources'] and local_day(page['received'])==req['target_date'],
          'REPLAY_SCOPE')
    data = decode(page['payload'])
    index = spec['index']
    check(digest(data)==page['sha'] and type(index) is int and 0<=index<len(data['results']),
          'REPLAY_MISMATCH')
    hit = data['results'][index]
    check(digest(hit)==spec['item_sha'],'REPLAY_MISMATCH')
    return hit,page['received']


def load(store, req, source, spec):
    try:
        check(set(spec)=={'run','response_sha','index','item_sha','receipt','receipt_sha256','proof'},
              'REPLAY_FIELDS')
        hit,search_at = captured(store,req,source,spec)
        path = Path(spec['receipt'])
        check(path.is_absolute() and not path.is_symlink() and path.is_file(), 'REPLAY_FILE')
        with path.open('rb') as stream:
            st = os.fstat(stream.fileno())
            check(st.st_uid==os.getuid() and not st.st_mode & 0o077, 'REPLAY_FILE')
            raw = stream.read(8193)
        check(len(raw)<=8192 and hashlib.sha256(raw).hexdigest()==spec['receipt_sha256'],'REPLAY_FILE')
        receipt = decode(raw)
        proof = spec['proof']
        doc = proof['document']
        check(set(proof)=={'document','document_sha','original_version','evidence_id','published_at'}
              and proof['original_version'] is True and digest(doc)==proof['document_sha'],
              'REPLAY_DOCUMENT')
        from . import bls_cpi
        extra = set()
        if receipt.get('producer')==bls_cpi.PRODUCER or hit['url']==bls_cpi.URL:
            check(source=='macro','REPLAY_SCOPE')
            bls_cpi.check_review(store,spec,receipt,search_at)
            extra = {'source_sha256','capture_sha256','period'}
            if 'normalization' in receipt:
                extra.add('normalization')
        check(set(receipt)==extra | {'producer','author','url','status','redirects','received_at','published_at',
                             'body_sha256','format','profile','run','index','item_sha','response_sha'}
              and receipt['profile']==source and receipt['status']==200
              and type(receipt['index']) is int and type(receipt['redirects']) is int and receipt['redirects']==0
              and all(receipt[k]==spec[k] for k in ('run','index','item_sha','response_sha'))
              and all(receipt[k]==doc[k] for k in ('url','format','published_at','body_sha256'))
              and hit['url']==receipt['url'] and proof['published_at']==receipt['published_at'],
              'REPLAY_RECEIPT')
        url = urlsplit(hit['url'])
        check(url.scheme=='https' and re.fullmatch(r'[a-z0-9.-]+',url.netloc)
              and not url.query and not url.fragment and hit['url'].startswith('https://'+url.netloc+'/')
              and not re.search(r'[\s\\\x00-\x1f]',hit['url']), 'REPLAY_URL')
        rule = dict(host=url.netloc,producer=token(receipt['producer']),author=token(receipt['author']),
                    scope=doc['scope'],market=doc['market'],subject=doc['facts'][0]['subject'])
        check(rule in store.config.get('live_publishers',{}).get(source,[])
              and all(f['subject']==rule['subject'] for f in doc['facts']), 'REPLAY_AUTHORITY')
        pub,seen = stamp(receipt['published_at']),stamp(receipt['received_at'])
        check(pub<=search_at<=seen<=store.clock() and local_day(seen)==req['target_date'],
              'REPLAY_TIME')
        item = dict(url=hit['url'],original=hit,revision=spec['item_sha'],search_index=spec['index'],
                    response_sha=spec['response_sha'],document=doc,document_sha=proof['document_sha'],
                    proof_id=token(proof['evidence_id']),published_at=pub,version_verified=True,
                    live_receipt=receipt,receipt_sha256=spec['receipt_sha256'],search_at=search_at)
        return [item],False,0,dict(receipt=receipt,proof=proof,receipt_sha256=spec['receipt_sha256']),None,seen
    except Fault as exc:
        if exc.code.startswith('REPLAY_'):
            raise
        raise Fault('REPLAY_DOCUMENT') from None
    except (KeyError,TypeError,ValueError,IndexError,AttributeError,OSError,RecursionError,OverflowError):
        raise Fault('REPLAY_DOCUMENT') from None


def eligible(row, detail, cutoff):
    """The original may have arrived before the server actually verified it."""
    if detail.get('evidence_type')!='reviewed_excerpt':
        return True
    return (detail.get('market_date')==local_day(cutoff) and row['checked'] is not None
            and row['checked']==detail.get('verified_at')
            and row['published']<=detail['search_received_at']<=row['seen']<=row['checked']<=cutoff)
