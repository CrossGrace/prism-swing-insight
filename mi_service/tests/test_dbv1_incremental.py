"""Approved Search capture, independently supplied publisher receipt and live reprocess."""
import hashlib
from pathlib import Path

import pytest

from mi_service.dbv1.worker import Worker
from test_dbv1 import MON, T, Lab, clock, digest, encode, shift
from test_dbv1_excerpt import Recorded, original, proof_for


def setup_review(tmp_path,monkeypatch,source='company'):
    doc = original()
    if source!='company':
        scope,subject = ('GLOBAL','기준금리') if source=='macro' else ('SECTOR.SOLAR','태양광')
        text = subject+' 공지가 게시됐습니다.'
        payload = text.encode()
        doc.update(scope=scope,profile=source,body=text,body_sha256=hashlib.sha256(payload).hexdigest(),
                   facts=[dict(doc['facts'][1],start=0,end=len(payload),subject=subject)])
    rule = dict(producer='publisher-feed',author='test-author',host='example.org',
                market='KR',scope=doc['scope'],subject=doc['facts'][0]['subject'])
    from test_dbv1 import calendar
    monkeypatch.setattr('test_dbv1.calendar',lambda: dict(calendar(),live_publishers={source:[rule]}))
    lab = Lab(tmp_path/'db')
    lab.t = clock(MON)
    lab.pages = {source:[]}
    hit = dict(title='검색 제목',snippet='미검증 99%',url=doc['url'])
    page = dict(results=[hit])
    calls = []

    def run(key, spec=None, capture=False, mode='incremental', **extra):
        req = lab.body(mode=mode,**extra)
        req.pop('idempotency_key')
        plan = dict(request=req,capture_only=capture,max_requests=0,max_units=0,
                    pages={} if mode=='reprocess' else {source:[spec or {}]})
        class Adapter(Recorded):
            def send(self,service,*args):
                calls.append(service)
                assert capture and len(calls)==1
                return super().send(service,*args)
        adapter = Adapter(plan,{})
        adapter.page,adapter.generate = page,lab.generate
        lab.server.worker = Worker(lab.store,adapter,inline=True)
        return lab.run(key,**req)

    held = run('search',capture=True)
    assert held['sources'][0]['error']=='REVIEW_PENDING' and not lab.rows('raw')
    assert run('search',capture=True)['id']==held['id'] and calls==['perplexity']
    receipt = dict(producer=rule['producer'],author=rule['author'],url=doc['url'],status=200,
                   redirects=0,format=doc['format'],received_at=shift(lab.t,10),
                   published_at=doc['published_at'],body_sha256=doc['body_sha256'])
    review = dict(run=held['id'],index=0,item_sha=digest(hit),response_sha=digest(page),
                  proof=proof_for(doc),receipt=str(tmp_path/'receipt'))
    receipt.update(profile=source,run=held['id'],index=0,item_sha=digest(hit),response_sha=digest(page))
    lab.t = shift(lab.t,20)

    def approve(key='review',mode='incremental',pin=None,**extra):
        file = Path(review['receipt'])
        file.write_bytes(encode(receipt).encode())
        file.chmod(0o600)
        review['receipt_sha256'] = pin or hashlib.sha256(file.read_bytes()).hexdigest()
        return run(key,dict(live_review=review),mode=mode,**extra)
    return lab,run,approve,review,receipt


@pytest.mark.parametrize('source',['company','macro','industry'])
def test_live_original(tmp_path,monkeypatch,source):
    lab,run,approve,review,receipt = setup_review(tmp_path,monkeypatch,source)
    verify = lab.t
    row = approve(cutoff_at=shift(verify,-11))
    assert row['status']=='PARTIAL' and 'REPROCESS_REQUIRED' in row['error']
    assert not lab.answers and lab.get()[0]==404
    assert run('early',mode='reprocess',cutoff_at=shift(verify,-1))['status']!='SUCCEEDED'
    assert not lab.answers
    lab.t = shift(verify,1)
    assert run('later',mode='reprocess')['status']=='SUCCEEDED'
    assert lab.get(as_of=verify)[0]==404 and lab.get(origin='reconstructed')[0]==404
    data = lab.read()
    block, = data['blocks']
    d = block['claims'][0]['details'][0]
    assert not data['retrospective'] and data['as_of']==block['ready_at']==lab.t
    assert d['search_received_at']==clock(MON) and d['verified_at']==verify
    assert d['first_seen_at']==d['available_at']==receipt['received_at']
    assert d['published_at']==receipt['published_at']
    md = lab.get(format='markdown')[2].decode()
    assert all(t in md for t in review['proof']['document']['body'].splitlines())
    assert all(t not in md for t in ('검색 제목','99%','example.org','test-author'))
    assert approve('repeat')['status']=='SUCCEEDED'
    assert len(lab.rows('raw'))==len(lab.rows('proofs'))==len(lab.answers)==1
    assert lab.rows('proofs')[0]['checked']==verify


@pytest.mark.parametrize('bad',['author','url','hash','pin','run','future','day','body','scope',
                                'index','snippet','backfill','redirect','producer','item'])
def test_reject_live_original(tmp_path,monkeypatch,bad):
    lab,run,approve,review,receipt = setup_review(tmp_path,monkeypatch)
    doc = review['proof']['document']
    if bad in ('author','producer'):
        receipt[bad] = 'unknown'
    elif bad=='url':
        receipt['url'] = 'https://other.invalid/report'
    elif bad=='hash':
        receipt['body_sha256'] = '0'*64
    elif bad in ('pin','item','run'):
        review[dict(pin='response_sha',item='item_sha',run='run')[bad]] = '0'*64
    elif bad=='future':
        receipt['received_at'] = shift(lab.t,1)
    elif bad=='day':
        lab.t = T
    elif bad=='body':
        doc['body'] += '!'
    elif bad=='scope':
        doc['scope'] = 'GLOBAL'
    elif bad=='index':
        review['index'] = 1
    elif bad=='redirect':
        receipt['redirects'] = 1
    elif bad=='snippet':
        doc['body'] = '미검증 99%'
        receipt['body_sha256'] = doc['body_sha256'] = hashlib.sha256(doc['body'].encode()).hexdigest()
    review['proof']['document_sha'] = digest(doc)
    row = approve(mode='backfill' if bad=='backfill' else 'incremental')
    assert row['status'] in ('PARTIAL','FAILED') and row['error']
    assert not lab.rows('facts') and not lab.rows('raw') and not lab.answers
    assert lab.get()[0]==404


def test_immediate_publication_and_read_guard(tmp_path,monkeypatch):
    lab,run,approve,review,receipt = setup_review(tmp_path,monkeypatch)
    assert approve()['status']=='SUCCEEDED'
    assert lab.read()['count']==1
    assert lab.get(as_of=receipt['received_at'])[0]==404
    assert lab.get(format='markdown')[2].decode().count('검증 ')==2
    with lab.store.write() as db:
        db.execute("UPDATE db1_proofs SET checked=?",(shift(lab.t,1),))
    assert lab.read(code=503)['error_code']=='INVALID_EVIDENCE'
    assert len(lab.answers)==1


def test_changed_receipt_cannot_reset_first_seen(tmp_path,monkeypatch):
    lab,run,approve,review,receipt = setup_review(tmp_path,monkeypatch)
    assert approve()['status']=='SUCCEEDED'
    before = lab.rows('raw')
    receipt['received_at'] = shift(receipt['received_at'],1)
    lab.t = shift(lab.t,1)
    rejected = approve('changed')
    assert rejected['status']=='PARTIAL' and 'REPLAY_CONFLICT' in {r['error'] for r in rejected['quality']}
    assert lab.rows('raw')==before and len(lab.answers)==1


def test_receipt_pin_and_missing_resource(tmp_path,monkeypatch):
    lab,run,approve,review,receipt = setup_review(tmp_path,monkeypatch)
    bad = approve(pin='0'*64)
    assert bad['sources'][0]['error']=='REPLAY_FILE'
    review['receipt_sha256'] = hashlib.sha256(Path(review['receipt']).read_bytes()).hexdigest()
    Path(review['receipt']).unlink()
    absent = run('absent',dict(live_review=review))
    assert absent['sources'][0]['error']=='REPLAY_FILE'
    assert not lab.answers and not lab.rows('raw')


def test_close_late_cannot_move_into_another_session(tmp_path,monkeypatch):
    lab,run,approve,review,receipt = setup_review(tmp_path,monkeypatch)
    lab.t = clock(MON,'15:31')
    receipt['received_at'] = clock(MON,'15:30')
    row = approve()
    assert 'company.historical' in row['error']
    assert [item['mode'] for item in lab.answers]==['daily_detailed']
    lab.t = clock('2026-12-15')
    assert run('tomorrow',mode='reprocess')['status']=='FAILED'
    assert lab.get()[0]==404 and len(lab.answers)==1
