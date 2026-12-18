"""Offline fixture for the reviewed company notice. No publisher documents."""
import pytest

from mi_service.dbv1 import oci_notice as notice
from mi_service.dbv1.adapters import Approved
from mi_service.dbv1.luna import inputs
from mi_service.store import digest
from test_dbv1 import Lab, Worker, clock, shift, POST


class Offline(Approved):
    lane = 'fixture'

    def send(self,*args):
        pytest.fail('unexpected dispatch')


@pytest.fixture
def replay(tmp_path,monkeypatch):
    lab = Lab(tmp_path/'db')
    lab.t = clock('2026-12-18','14:00')
    files = {}
    for key in notice.FILES:
        path = tmp_path/key
        if key in ('notice_meta','kind_meta'):
            url = notice.URL if key=='notice_meta' else notice.KIND
            path.write_text('2026-12-18T04:00:00.000000001Z\n200 '+url+'\n')
        else:
            path.write_text(key)
        path.chmod(0o600)
        files[key] = str(path)
    hashes = {k:notice.sha((tmp_path/k).read_bytes()) for k in files}
    monkeypatch.setattr(notice,'PIN',digest(hashes))
    monkeypatch.setattr(notice,'RANGES',{'notice':[(0,6)],'kind':[(0,4)]})

    def submit(mode='backfill',day=notice.DAY,hm='15:30',key='company-notice'):
        req = lab.body(mode=mode,target_date=day,cutoff_at=clock(day,hm),sources=['company'])
        req.pop('idempotency_key')
        pages = {'company':[dict(oci_notice=dict(files=files,reviewed=True))]}
        adapter = Offline(dict(request=req,pages=pages,max_requests=0,max_units=0),{})
        adapter.generate = lab.generate
        lab.server.worker = Worker(lab.store,adapter,inline=True)
        return lab.run(key,**req)

    return lab,submit


def test_history_only(replay):
    lab,submit = replay
    first = lab.t
    row = submit()
    assert row['status']=='SUCCEEDED' and submit()['id']==row['id']
    lab.t = shift(first,60)
    assert submit()['id']==row['id']
    other = lab.body('repeat-notice',mode='backfill',sources=['company'],target_date=notice.DAY,
                     cutoff_at=clock(notice.DAY,'15:30'))
    assert lab.http(POST,other,'write')[0]==409
    raw, = lab.rows('raw')
    assert raw['seen']==raw['available']==first and raw['published'] is None
    assert len(lab.answers)==1 and lab.answers[0]['mode']=='historical'
    with lab.store.read() as db:
        def facts(t,day=notice.DAY):
            return inputs(db,'010060',clock('2026-12-10','15:30'),t,'reconstructed',day)
        assert not facts(shift(notice.BOUND,-.000001)) and len(facts(notice.BOUND))==1
        assert not facts(notice.BOUND,None) and not facts(clock('2026-12-14'),'2026-12-14')
    q = dict(origin='reconstructed',track='historical',as_of=clock('2026-12-16'),**{'from':notice.DAY})
    report = lab.read(**q)
    block, = report['blocks']
    assert block['scope']=='010060' and block['market_date']==notice.DAY and report['status']=='partial'
    detail, = block['claims'][0]['details']
    assert detail['known_by']==notice.BOUND and not detail['historical_bytes_verified']
    assert detail['record_date']=='2026-12-31' and detail['published_at'] is None
    status,_,body = lab.get(**q,format='markdown')
    assert status==200 and '미정'.encode() in body and notice.BOUND.encode() in body
    for changes in (dict(origin='live'),dict(track='daily_detailed'),dict(symbol='005930'),
                    {'from':'2026-12-14'},dict(as_of=clock(notice.DAY,'15:30'))):
        assert lab.get(**(q|changes))[0]==404


@pytest.mark.parametrize('case',['prior','later','intraday','live','notice','kind','listing','notice_meta','early'])
def test_rejected(replay,tmp_path,case):
    lab,submit = replay
    if case in notice.FILES:
        (tmp_path/case).write_bytes(b'changed')
    if case=='early':
        lab.t = clock('2026-12-17')
    changes = dict(prior=dict(day='2026-12-10'),later=dict(day='2026-12-16'),
                   intraday=dict(hm='08:30'),live=dict(mode='incremental'))
    assert submit(**changes.get(case,{}))['status']=='FAILED'
    assert not lab.rows('raw') and not lab.answers
