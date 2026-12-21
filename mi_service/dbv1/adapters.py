"""Finite operator-approved manifests, independent of the HTTP request body."""
import re
from http.client import HTTPSConnection
from urllib.parse import urlencode

from ..imports import FRED
from ..providers import Job, request
from ..store import day, decode, digest, encode, local_day, token
from . import live_review
from .core import check, stamp
from .luna import MODEL
from .worker import Retry

QUERIES = dict(macro='macroeconomic releases',us='US markets close',domestic='KOSPI KOSDAQ',
               fx='USD KRW',industry='solar industry',company='OCI Holdings 010060',
               regulation='solar trade policy',supply='polysilicon supply chain',schedule='economic calendar')


def unpack(response):
    check(response['model']==MODEL and response['status']=='completed' and
          response['reasoning']['effort']=='max','LUNA_MODEL')
    msg, = [x for x in response['output'] if x['type']=='message']
    part, = msg['content']
    check(part['type']=='output_text' and len(part['text'].encode())<=32768,'LUNA_OUTPUT')
    return decode(part['text']),dict(tokens=int(response['usage']['total_tokens']),model=MODEL)


class Approved:
    """Fixed-host adapter. Secrets come exclusively from the supervising process."""

    lane = 'archive'

    def __init__(self, plan, secrets, *, network=False):
        self.store = self.lease = None
        self.live_review = any(isinstance(p,dict) and 'live_review' in p
                               for pages in plan.get('pages',{}).values() for p in pages)
        self.receipt_batch = plan.get('receipt_batch')
        if self.receipt_batch is not None:
            check(not network and not plan.get('pages') and not plan.get('capture_only'),'RECEIPT_SCOPE')
        self.capture = plan.get('capture_only') is True
        self.plan,self.secrets,self.network = plan,secrets,network
        self.version = digest(plan)
        self.remaining = plan['max_requests']
        check(type(self.remaining) is int and 0<=self.remaining<=128,'LIMIT')
        self.units = plan['max_units']
        check(type(self.units) is int and self.units>=0,'BUDGET')

    def send(self, service, host, path, body=None):
        check(self.network and self.secrets.get(service),'CONFIG')
        units = self.plan['units'][service]
        check(type(units) is int and units>=0 and self.units>=units and self.remaining>0,'BUDGET')
        with self.store.write(self.lease) as db:
            count,spent = db.execute('SELECT count(*),coalesce(sum(units),0) FROM db1_budget WHERE plan=?',
                                     (self.version,)).fetchone()
            check(count < self.remaining and spent+units<=self.units,'BUDGET')
            db.execute('INSERT INTO db1_budget VALUES(NULL,?,?,?,?,?)',
                       (self.version,self.lease[0],service,self.store.clock(),units))
        headers = {}
        if body is not None:
            headers = {'Content-Type':'application/json','Authorization':'Bearer '+self.secrets[service]}
            body = encode(body).encode()
        conn = HTTPSConnection(host,timeout=45 if service=='luna' else 12)
        try:
            conn.request('GET' if body is None else 'POST',path,body,headers)
            reply = conn.getresponse()
            if reply.status in (429,500,502,503,504):
                delay = reply.getheader('Retry-After','1')
                raise Retry('HTTP_'+str(reply.status),int(delay) if delay.isdecimal() else 999)
            check(reply.status==200,'HTTP_'+str(reply.status))
            raw = reply.read(524289)
            check(len(raw)<=524288,'SIZE')
            return decode(raw),units
        finally:
            conn.close()

    def authorize(self, req):
        check(self.plan['request']=={k:req[k] for k in self.plan['request']} and
              set(self.plan['request'])=={'mode','target_date','sources','symbols','cutoff_at'},'PLAN')

        pages = self.plan.get('pages',{})
        self.publisher_archive = any(isinstance(p,dict) and 'publisher_archive' in p
                                     for group in pages.values() for p in group)
        if self.publisher_archive:
            check(not self.capture and req['mode']=='backfill' and req['sources']==['macro']
                  and set(pages)=={'macro'} and len(pages['macro'])==1
                  and set(pages['macro'][0])=={'publisher_archive'},'REPLAY_SCOPE')
        if self.live_review or self.capture and req['mode']=='incremental':
            check(req['mode']=='incremental' and self.capture != self.live_review
                  and local_day(self.store.clock())==req['target_date']
                  and set(pages)==set(req['sources'])<=QUERIES.keys()
                  and all(self.store.config.get('live_publishers',{}).get(s) for s in pages)
                  and all(len(group)==1 and set(group[0])==({'live_review'} if self.live_review else set())
                          for group in pages.values()), 'REPLAY_SCOPE')
        elif req['mode']=='incremental':
            # A malformed review must not fall through to a fresh Search dispatch.
            check(all(p=={} for s in pages if s in QUERIES for p in pages[s]),'REPLAY_SCOPE')
        self.history_only = any(isinstance(p,dict) and ('gpo_solar' in p or 'oci_notice' in p)
                                for group in pages.values() for p in group)
        if self.history_only:
            source,key = ('company','oci_notice') if 'company' in pages else ('industry','gpo_solar')
            check(not self.capture and req['mode']=='backfill' and req['sources']==[source]
                  and set(pages)=={source} and len(pages[source])==1
                  and set(pages[source][0])=={key},'REPLAY_SCOPE')
        if any(isinstance(p,dict) and ('bls_ppi' in p or 'fed_g17' in p)
               for group in pages.values() for p in group):
            check(not self.capture and req['mode']=='backfill' and set(pages)==set(req['sources'])
                  and 'macro' in pages and len(pages['macro'])==1
                  and set(pages['macro'][0]) in ({'bls_ppi'},{'fed_g17'}),'REPLAY_SCOPE')
            if req['sources']!=['macro']:
                from .fed_g17 import check_companion
                check_companion(self,req,pages)
        if any(isinstance(p,dict) and 'legacy_fred' in p for p in pages.get('fred',[])):
            check(not self.capture and req['mode']=='backfill' and req['sources']==['fred']
                  and set(pages)=={'fred'} and all(set(p)=={'legacy_fred'} for p in pages['fred']),
                  'REPLAY_EXPORT')

    def replay(self, source, req, spec, page):
        if req['mode']!='backfill' or source=='kis':
            return None,None,None
        pin = spec.get('response_sha')
        if not self.capture or 'response_sha' in spec:
            check(isinstance(pin, str) and re.fullmatch(r'[0-9a-f]{64}', pin), 'REPLAY_PIN_REQUIRED')
        # Include the whole economic query but exclude reviewed proof material.
        fields = {k:v for k,v in spec.items() if k not in ('proofs','response_sha')}
        lookup = digest([req['schema'],source,req['symbols'],req['target_date'],req['cutoff_at'],page,fields])
        with self.store.read() as db:
            cached = db.execute("""SELECT p.sha,p.received,r.payload FROM db1_pages p
                LEFT JOIN db1_responses r USING(sha) WHERE lookup=? ORDER BY received,p.rowid LIMIT 1""",
                (lookup,)).fetchone()
        if cached:
            check(pin is None or cached['sha']==pin,'REPLAY_MISMATCH')
            try:
                data = decode(cached['payload'])
                check(isinstance(data, dict) and digest(data)==cached['sha'], 'REPLAY_MISMATCH')
            except (TypeError, ValueError, RecursionError):
                check(False, 'REPLAY_MISMATCH')
            return lookup,cached['received'],data
        check(self.capture and pin is None,'REPLAY_MISSING')
        return lookup,None,None

    def fetch(self, source, req, page):
        self.authorize(req)
        pages = self.plan['pages'][source]
        spec = pages[page-1]
        check(1<=len(pages)<=16,'PAGE_LIMIT')
        if self.live_review:
            return live_review.load(self.store,req,source,spec['live_review'])
        check(not self.capture or source!='kis' and req['mode'] in ('backfill','incremental'),'CAPTURE_SCOPE')
        if self.history_only:
            if source=='company':
                from .oci_notice import reviewed
                return reviewed(self.store,req,spec['oci_notice'])
            from .gpo_solar import reviewed
            return reviewed(self.store,req,spec['gpo_solar'])
        if 'publisher_archive' in spec:
            from .publisher import load
            return load(self.store,req,spec['publisher_archive'])
        if 'fed_g17' in spec:
            from .fed_g17 import reviewed
            return reviewed(self.store,req,spec['fed_g17'])
        if 'bls_ppi' in spec:
            from .bls_ppi import reviewed
            return reviewed(self.store,req,spec['bls_ppi'])
        if 'legacy_fred' in spec:
            from .legacy_fred import reviewed
            check(source=='fred','REPLAY_EXPORT')
            item,export,seen = reviewed(spec['legacy_fred'],req,self.store.clock())
            return [item],page<len(pages),0,export,None,seen
        lookup,received,data = self.replay(source,req,spec,page)
        if self.capture and req['mode']=='incremental':
            lookup = live_review.capture_key(self.lease[0],source)
        cost = 0
        if 'records' in spec:
            check(req['mode']=='backfill' and digest(spec['records'])==spec['sha256'],'ARCHIVE')
            records = [dict(r) for r in spec['records']]
            check(source=='kis' and spec['provider']=='KIS' and spec['receipt_verified'] is True,
                  'UNVERIFIED_ARCHIVE')
        elif req['mode']=='backfill' and not self.capture and not spec.get('proofs'):
            check(False,'PROOF_REQUIRED')
        elif source=='fred':
            name = spec['series']
            check(name in FRED,'SERIES')
            vintage = day(spec['vintage'])
            check(vintage<=req['target_date'],'VINTAGE')
            fields = dict(series_id=name,api_key=self.secrets.get('fred'),file_type='json',
                          realtime_start=vintage,realtime_end=vintage,
                          observation_start=day(spec['observation']),observation_end=spec['observation'])
            if data is None:
                data,cost = self.send('fred','api.stlouisfed.org','/fred/series/observations?'+urlencode(fields))
            check(len(data['observations'])<=1,'VINTAGE')
            check(data['realtime_start']==data['realtime_end']==vintage,'VINTAGE')
            records = []
            for r in data['observations']:
                check(r['date']==spec['observation'],'OBSERVATION')
                records.append(dict(**r,series=name,revision=vintage,unit=spec['unit'],original=r))
        else:
            check(source in QUERIES,'KIS_ARCHIVE_ONLY')
            check(source not in ('industry','company','supply') or '010060' in req['symbols'],'SCOPE')
            _,_,_,fields = request(Job('perplexity','GLOBAL',req['target_date']),'unused')
            fields['query'] = QUERIES[source]+' '+req['target_date']
            if data is None:
                data,cost = self.send('perplexity','api.perplexity.ai','/search',fields)
            records = []
            check(len(data['results'])<=10,'RESULT_LIMIT')
            for index,r in enumerate(data['results']):
                records.append(dict(url=r['url'],title=r['title'],event_id=digest(r['url']),
                    subject=QUERIES[source],revision=digest(r),original=r,
                    search_index=index,response_sha=spec.get('response_sha')))
        for record in records:
            record.pop('version_verified',None)
            proof = spec.get('proofs',{}).get(digest(record.get('original',record)))
            if proof:
                check(proof.get('original_version') is True and proof.get('evidence_id'),'UNVERIFIED')
                record.update(proof_id=token(proof['evidence_id']),published_at=stamp(proof['published_at']),version_verified=True)
                if source in QUERIES:
                    record.update(document=proof.get('document'),document_sha=proof.get('document_sha'))
        raw = spec['records'] if 'records' in spec else data
        return records,page<len(pages),cost,raw,lookup,received

    def generate(self, body):
        check(self.plan.get('model')==MODEL,'MODEL_CONFIG')
        data,cost = self.send('luna','api.openai.com','/v1/responses',body)
        answer,metrics = unpack(data)
        return answer,metrics | dict(reserved_units=cost)
