"""Reviewed original against a frozen Search page, without external requests."""
import hashlib

from test_dbv1 import A, MON, T, Lab, Worker, clock, decode, digest, shift
from mi_service.dbv1.adapters import Approved


class Recorded(Approved):
    lane = 'fixture'

    def send(self, service, *args):
        assert service == 'perplexity' and self.capture
        return self.page, 0


def replay(lab, proof):
    hit = dict(title='검색 제목', snippet='미검증 99%', url='https://example.org/report')
    lab.pages = {'company': []}
    req = lab.body(mode='backfill', target_date=MON, cutoff_at=clock(MON))
    req.pop('idempotency_key')
    spec = {}
    plan = dict(request=req, max_requests=0, max_units=0, pages={'company': [spec]})
    capture = Recorded(dict(plan, capture_only=True), {})
    capture.page = {'results': [hit]}
    lab.server.worker = Worker(lab.store, capture, inline=True)
    held = lab.run('capture', **req)
    spec.update(response_sha=held['pages'][0]['sha'], proofs={digest(hit): proof})
    lab.t = shift(T, 60)
    adapter = Recorded(plan, {})
    adapter.generate = lab.generate
    lab.server.worker = Worker(lab.store, adapter, inline=True)
    return lab.run('review', **req)


def test_discovery_only(tmp_path):
    lab = Lab(tmp_path/'db')
    replay(lab, dict(original_version=True, evidence_id='e1', published_at=clock(MON,'08:00')))
    assert not lab.rows('facts') and not lab.answers


def proof_for(doc):
    return dict(original_version=True, evidence_id='test-source', published_at=doc['published_at'],
                document=doc, document_sha=digest(doc))


def original():
    a = 'OCI홀딩스 매출이 전년 대비 -3.20% 변동했습니다.'
    b = 'OCI홀딩스 공장 정비가 종료됐습니다.'
    body = a+'\n'+b
    n = len(a.encode())
    info = dict(subject='OCI홀딩스', observation_date=MON, event_at=clock(MON,'07:55'))
    return dict(format='text/plain;charset=utf-8', profile='company', scope=A, market='KR',
                market_date=MON, published_at=clock(MON,'08:00'), url='https://example.org/report',
                body=body, body_sha256=hashlib.sha256(body.encode()).hexdigest(),
                facts=[dict(**info,start=0,end=n,value='-3.20',unit='%',comparison='yoy',event_id='sales'),
                       dict(**info,start=n+1,end=len(body.encode()),value=None,unit=None,
                            comparison='level',event_id='maintenance')])


def test_extra_facts(tmp_path):
    lab = Lab(tmp_path/'db')
    doc = original()
    assert replay(lab,proof_for(doc))['status']=='SUCCEEDED'
    raw, = lab.rows('raw')
    body = decode(raw['body'])
    assert body['document']==doc and body['search_received_at']==T
    assert raw['seen']==raw['available']==shift(T,60) and raw['published']==doc['published_at']
    page, = lab.rows('responses')
    assert page['sha']==body['response_sha']==digest(decode(page['payload']))
    assert body['search_field']=='/results/0'
    assert body['search_hash']==digest(decode(page['payload'])['results'][0])
    facts = lab.rows('facts')
    assert len(facts)==len(lab.rows('evidence'))==2
    assert {r['locator'] for r in facts}=={
        f"/document/body#utf8={f['start']}:{f['end']}" for f in doc['facts']}
    assert all(r['raw']==raw['id'] and r['scope']==A for r in facts)
    assert len(lab.answers)==1 and len(lab.answers[0]['required_fact_ids'])==2
    query = dict(as_of=clock(MON), origin='reconstructed')
    result = lab.read(**query)
    assert result['retrospective'] and result['blocks'][0]['ready_at']==lab.t
    code,_,text = lab.get(**query,format='markdown')
    assert code==200 and all(line in text.decode() for line in doc['body'].splitlines())
    assert doc['published_at'] in text.decode() and b'yoy' in text
    assert all(x not in text.decode() for x in ['99%', '검색 제목','example.org','/document/','test-source'])
    assert lab.read(as_of=clock(MON),code=404)['error_code']=='NO_DATA'
    assert lab.read(**(query | dict(as_of=clock(MON,'07:59'))),code=404)['error_code']=='NO_DATA'


def test_bad_review_is_atomic(tmp_path):
    for i,(fields,second,code) in enumerate([
        (dict(scope='005930'),{},'SCOPE'), (dict(market='US'),{},'SCOPE'),
        (dict(market_date='2026-12-11'),{},'DOCUMENT_DATE'),
        (dict(published_at=clock('2026-12-11','15:30')),{},'STALE_DOCUMENT'),
        (dict(published_at=clock(MON,'08:31')),{},'UNKNOWN_VINTAGE'),
        (dict(body_sha256='0'*64),{},'BODY_HASH'), (dict(format='text/html'),{},'DOCUMENT_HASH'),
        ({},dict(subject='다른 회사'),'SUBJECT'), ({},dict(event_at=clock(MON,'09:30')),'EVENT_TIME'),
        ({},dict(start=1),'SPAN'), ({},dict(value='100',unit='USD'),'MEASURE')]):
        lab = Lab(tmp_path/str(i))
        doc = original() | fields
        doc['facts'][1].update(second)
        replay(lab,proof_for(doc))
        assert code in {r['error'] for r in lab.rows('quality')}
        assert not lab.rows('facts') and not lab.rows('raw') and not lab.answers


def test_wrong_numeric_binding(tmp_path):
    for i,change in enumerate([dict(value='3.20'),dict(unit='bp'),dict(value=None,unit=None)]):
        lab = Lab(tmp_path/str(i))
        doc = original()
        doc['facts'][0].update(change)
        replay(lab,proof_for(doc))
        assert not lab.rows('facts') and not lab.answers


def test_tampering_or_instructions_do_not_publish(tmp_path):
    for i in range(3):
        lab = Lab(tmp_path/str(i))
        doc = original()
        if i == 0:
            doc['body'] = doc['body'].replace('정비','지시')
            doc['body_sha256'] = hashlib.sha256(doc['body'].encode()).hexdigest()
        elif i == 1:
            doc['facts'][0]['kind'] = 'interpretation'
        proof = proof_for(doc)
        if i == 2:
            proof['document_sha'] = '0'*64
        replay(lab,proof)
        assert not lab.rows('facts') and not lab.answers


def test_model_cannot_replace_verified_value(tmp_path):
    lab = Lab(tmp_path/'db')
    def altered(answer):
        answer['claims'][0]['text'] = '다른 수치 4.2%'
        return answer
    lab.change = altered
    replay(lab,proof_for(original()))
    assert len(lab.rows('facts'))==2 and not lab.rows('summaries')
    assert 'REVIEW_REQUIRED' in {r['error'] for r in lab.rows('quality')}


def test_old_title_report_remains_readable_without_reusing_title(tmp_path):
    from test_dbv1 import news
    lab = Lab(tmp_path/'db')
    lab.pages = dict(company=[[news('old-title')]])
    lab.run()
    old = lab.get(format='markdown')[2]
    with lab.store.write() as db:
        # Pre-change Search records used digest(result) for both fields.
        db.execute('UPDATE db1_raw SET revision=hash')
    lab.t = shift(T, 1)
    lab.pages = dict(company=[[news('next')]])
    lab.run('later')
    assert lab.get(as_of=T,format='markdown')[2]==old
    assert [f['text'] for f in lab.answers[-1]['facts']]==['next']


def test_select_reviewed_representative_preserves_numeric_binding(tmp_path):
    lab = Lab(tmp_path/'db')
    doc = original()
    first = doc['body'].splitlines()[0]
    second = first.replace('변동했습니다','감소했습니다')
    raw = (first+'\n'+second).encode()
    doc['body'],doc['body_sha256'] = raw.decode(),hashlib.sha256(raw).hexdigest()
    doc['facts'][1] = dict(doc['facts'][0],start=len(first.encode())+1,end=len(raw))

    def combine(answer):
        facts = lab.answers[-1]['facts']
        ids = [f['id'] for f in sorted(facts,key=lambda f:'감소' not in f['text'])]
        claim = dict(answer['claims'][0],text=second.replace('-3.20%','[수치]'),
                     fact_ids=ids,value_refs=ids,omission_reason='same_event')
        return dict(answer,claims=[claim])

    lab.change = combine
    assert replay(lab,proof_for(doc))['status']=='SUCCEEDED'
    q = dict(as_of=clock(MON),origin='reconstructed')
    text = lab.get(format='markdown',**q)[2].decode()
    assert text.count(second)==1 and first not in text
    claim, = lab.read(**q)['blocks'][0]['claims']
    assert len(claim['fact_ids'])==len(claim['details'])==len(lab.rows('evidence'))==2
    assert decode(lab.rows('raw')[0]['body'])['document']==doc
