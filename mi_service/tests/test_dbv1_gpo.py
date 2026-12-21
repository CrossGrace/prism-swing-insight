"""Synthetic policy history through the collection and intelligence handlers."""
import hashlib

import pytest

from mi_service.dbv1.adapters import Approved
from mi_service.store import encode
from test_dbv1 import Lab, Worker, clock, decode

DAY = '2026-12-09'
BOUND = clock(DAY,'14:00')
URL = 'https://www.govinfo.gov/content/pkg/FR-2026-12-08/html/2026-24863.htm'


class Offline(Approved):
    lane = 'fixture'

    def send(self,*args):
        pytest.fail('unexpected external dispatch')


def submit(lab,spec,day=DAY,mode='backfill',hm='15:30',key='history'):
    lab.pages = {'industry':[]}
    req = lab.body(mode=mode,target_date=day,cutoff_at=clock(day,hm))
    req.pop('idempotency_key')
    plan = dict(request=req,pages={'industry':[dict(gpo_solar=spec)]},max_requests=0,max_units=0)
    adapter = Offline(plan,{})
    adapter.generate = lab.generate
    lab.server.worker = Worker(lab.store,adapter,inline=True)
    return lab.run(key,**req)


def pinned(path,receipt):
    return dict(artifact=str(path),receipt=str(receipt),reviewed=True,
                receipt_sha256=hashlib.sha256(receipt.read_bytes()).hexdigest())


def test_unverified(tmp_path):
    lab = Lab(tmp_path/'db')
    row = submit(lab,dict(reviewed=False))
    assert 'REPLAY_GPO' in row['error']
    assert not lab.rows('raw') and not lab.answers


@pytest.fixture
def policy(tmp_path,monkeypatch):
    from mi_service.dbv1 import gpo_solar
    lab = Lab(tmp_path/'db')
    path = tmp_path/'notice'
    path.write_bytes(b'[FR Doc No: 2026-24863]\nSUMMARY: Polysilicon procedures.\nDATES: example. '
                     b'Although all applications are considered, solar-grade examples get priority review.')
    receipt = tmp_path/'receipt'
    pin = hashlib.sha256(path.read_bytes()).hexdigest()
    monkeypatch.setattr(gpo_solar,'PIN',pin)
    receipt.write_text(encode(dict(url=URL,http=200,sha256=pin,size=path.stat().st_size,
                                   request_at=clock('2026-12-17','07:00'),
                                   received_at=clock('2026-12-17','07:01'))))
    for file in path,receipt:
        file.chmod(0o600)
    return lab,path,receipt


def test_policy_only(policy):
    from mi_service.dbv1.core import shift
    from mi_service.dbv1.luna import inputs

    lab,path,receipt = policy
    spec = pinned(path,receipt)
    result = submit(lab,spec)
    assert result['status']=='SUCCEEDED' and result['id']==submit(lab,spec)['id']
    assert len(lab.answers)==1 and lab.answers[0]['mode']=='historical'
    raw, = lab.rows('raw')
    assert raw['published'] is None and raw['origin']=='reconstructed'
    assert raw['seen']==raw['available']==clock('2026-12-17','07:01')
    page, = lab.rows('responses')
    assert decode(raw['body'])['response_sha']==page['sha']
    with lab.store.read() as db:
        def facts(t,d=None):
            return inputs(db,'SECTOR.SOLAR',clock('2026-12-08','15:30'),t,'reconstructed',d)
        assert not facts(shift(BOUND,-0.000001),DAY) and len(facts(BOUND,DAY))==1
        assert not facts(BOUND) and not facts(clock('2026-12-10'),'2026-12-10')
    q = dict(origin='reconstructed',as_of=clock('2026-12-16'),track='historical',**{'from':DAY})
    report = lab.read(**q)
    block, = report['blocks']
    assert block['market_date']==DAY and block['scope']=='SECTOR.SOLAR'
    assert block['ready_at']==lab.t and report['status']=='partial'
    code,_,body = lab.get(**q,format='markdown')
    assert code==200 and '승인된 협약' in body.decode() and BOUND.encode() in body
    assert b'OCI' not in body and b'http' not in body
    for changes in (dict(origin='live'),dict(track='daily_detailed'),dict(symbol='005930'),
                    {'from':'2026-12-10'},dict(as_of=clock(DAY,'15:30'))):
        assert lab.get(**(q|changes))[0]==404
    assert lab.get(origin='reconstructed',as_of=clock('2026-12-16'))[0]==404


@pytest.mark.parametrize('case',['prior','later','intraday','live','artifact','receipt','future','wrong_url'])
def test_rejected_policy(policy,case):
    lab,path,receipt = policy
    spec = pinned(path,receipt)
    if case=='artifact':
        path.write_bytes(path.read_bytes()+b' ')
    if case=='receipt':
        spec['receipt_sha256']='0'*64
    if case in ('future','wrong_url'):
        meta = decode(receipt.read_bytes())
        meta.update(dict(received_at=clock('2026-12-17','09:00')) if case=='future' else dict(url=URL+'x'))
        receipt.write_text(encode(meta))
        spec = pinned(path,receipt)
    changes = dict(prior=dict(day='2026-12-08'),later=dict(day='2026-12-16'),
                   intraday=dict(hm='14:00'),live=dict(mode='incremental'))
    assert submit(lab,spec,**changes.get(case,{}))['status']=='FAILED'
    assert not lab.rows('raw') and not lab.answers
