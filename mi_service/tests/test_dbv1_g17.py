"""Private archive contract exercised with synthetic files only."""
import pytest

from mi_service.dbv1 import fed_g17 as g
from mi_service.dbv1.adapters import Approved
from test_dbv1 import Lab, Worker, clock, digest, shift


class Offline(Approved):
    lane = 'fixture'

    def send(self,*args):
        pytest.fail('unexpected external dispatch')


def submit(lab,root,day=g.DAY,at=None,mode='backfill',key='ip'):
    req = lab.body(mode=mode,target_date=day,cutoff_at=at or clock(day),sources=['macro'])
    req.pop('idempotency_key')
    pages = {'macro':[dict(fed_g17=dict(directory=str(root),reviewed=True))]}
    client = Offline(dict(request=req,pages=pages,max_requests=0,max_units=0),{})
    client.generate = lab.generate
    lab.server.worker = Worker(lab.store,client,inline=True)
    return lab.run(key,**req)


@pytest.fixture
def archive(tmp_path,monkeypatch):
    lab = Lab(tmp_path/'db')
    lab.t = clock('2026-12-18','15:00')
    clause = 'Industrial production (IP) edged down 0.1 percent in November'
    data = {
        'release.raw':clause+' after a prior change.<td headers=" hdr2 hdr4 hdr18 hdr21">-.1</td>',
        'feed.raw':'<item rdf:about="http://www.federalreserve.gov/feeds/G17.html#3993">'
                   '<title>G.17 Data for November 2026 are now available</title>'
                   f'<a href="{g.URL}">November 2026</a> are now available.'+clause+
                   f'<dc:publisher>FRB</dc:publisher><dc:date>{g.DATED}</dc:date>'
                   f'<cb:occurrenceDate>{g.DATED}</cb:occurrenceDate></item>'}
    for name,url,second in [('release',g.URL,1),('feed',g.FEED,2)]:
        data[name+'.meta'] = (f'2026-12-18T00:00:0{second}.000000000Z\n200 {url}\n'
                              f'2026-12-18T00:00:0{second}.100000001Z\n')
    for k,v in data.items():
        (tmp_path/k).write_text(v)
        (tmp_path/k).chmod(0o600)
    monkeypatch.setattr(g,'PIN',digest({k:g.sha(v.encode()) for k,v in data.items()}))
    return lab,tmp_path


def test_morning(archive):
    lab,root = archive
    row = submit(lab,root)
    assert row['status']=='SUCCEEDED' and row['id']==submit(lab,root)['id']
    assert len(lab.answers)==1
    raw, = lab.rows('raw')
    assert raw['published'] is None and raw['origin']=='reconstructed'
    assert raw['seen']=='2026-12-18T00:00:01.100001+00:00'
    assert raw['available']=='2026-12-18T00:00:02.100001+00:00'
    q = dict(origin='reconstructed',track='daily_detailed',as_of=clock(g.DAY))
    result = lab.read(**q)
    block, = result['blocks']
    assert block['scope']=='GLOBAL' and result['status']=='partial'
    fact, = block['claims'][0]['details']
    assert fact['value']=='-0.1' and fact['preliminary'] and fact['known_by']==g.BOUND
    code,_,body = lab.get(**q,format='markdown')
    assert code==200 and b'-0.1%' in body and b'October' not in body
    for delta in (dict(origin='live'),dict(as_of=clock('2026-12-16')),
                  dict(as_of=shift(clock(g.DAY),-0.000001)),dict(track='historical')):
        assert lab.get(**(q|delta))[0]==404


@pytest.mark.parametrize('case',['schedule','hash','receipt','date','feed','prior','live','early'])
def test_denied(archive,case,monkeypatch):
    lab,root = archive
    if case in ('schedule','date','feed','hash','receipt'):
        path = root/('feed.meta' if case=='receipt' else 'feed.raw')
        old,new = {'receipt':(g.FEED,g.URL),'schedule':('are now available','are scheduled'),
                   'date':(g.DATED,'2026-12-17T09:15:00-05:00'),
                   'feed':('0.1 percent','0.2 percent'),'hash':('November','October')}[case]
        path.write_text(path.read_text().replace(old,new))
        if case!='hash':
            monkeypatch.setattr(g,'PIN',digest({p.name:g.sha(p.read_bytes()) for p in root.glob('*.*')
                                               if p.suffix in ('.meta','.raw')}))
    if case=='early':
        lab.t = clock('2026-12-17','12:00')
    changes = dict(prior=dict(day='2026-12-16'),live=dict(mode='incremental'))
    assert submit(lab,root,**changes.get(case,{}))['status']=='FAILED'
    assert not lab.rows('raw') and not lab.answers


def test_combined_reviewed_fred(archive):
    lab,root = archive
    page = dict(series='DGS2',unit='pct',observation='2026-12-15',vintage='2026-12-16')
    obs = dict(date=page['observation'],value='3.21',realtime_start=page['vintage'],realtime_end=page['vintage'])
    payload = dict(observations=[obs],realtime_start=page['vintage'],realtime_end=page['vintage'])
    proof = dict(original_version=True,evidence_id='fixture-proof',published_at=clock(g.DAY,'06:00'))
    reviewed = dict(page,proofs={digest(obs):proof},response_sha=digest(payload))
    macro = [dict(fed_g17=dict(directory=str(root),reviewed=True))]

    def run(key,fred,combined=True,capture=False):
        pages = {'fred':[fred]}
        if combined:
            pages['macro'] = macro
        req = lab.body(mode='backfill',sources=sorted(pages),target_date=g.DAY,cutoff_at=clock(g.DAY))
        req.pop('idempotency_key')
        client = Offline(dict(request=req,pages=pages,max_requests=0,max_units=0,capture_only=capture),{})
        if capture:
            client.send = lambda *args:(payload,0)
        client.generate = lab.generate
        lab.server.worker = Worker(lab.store,client,inline=True)
        return lab.run(key,**req)

    assert 'REVIEW_PENDING' in run('capture',page,False,True)['error']
    assert run('review',reviewed,False)['status']=='SUCCEEDED'
    old, = lab.rows('summaries')
    for key,bad in [('pin',dict(reviewed,response_sha='0'*64)),
                    ('proof',dict(reviewed,proofs={digest(obs):dict(proof,evidence_id='changed')})),
                    ('unpinned',page)]:
        assert run(key,bad)['status']=='FAILED'
    assert len(lab.answers)==1 and len(lab.rows('raw'))==1
    lab.t = shift(lab.t,1)
    result = run('pair',reviewed)
    assert result['status']=='SUCCEEDED' and result['id']==run('pair',reviewed)['id']
    assert old in lab.rows('summaries') and len(lab.rows('summaries'))==2
    assert len(lab.answers)==2 and len(lab.rows('facts'))==2
    q = dict(origin='reconstructed',track='daily_detailed',as_of=clock(g.DAY))
    data = lab.read(**q)
    block, = data['blocks']
    assert block['scope']=='GLOBAL' and block['snapshot_id']!=old['id'] and data['status']=='partial'
    assert {d['source'] for c in block['claims'] for d in c['details']}=={'fred','macro'}
    code,_,body = lab.get(format='markdown',**q)
    assert code==200 and b'3.21' in body and b'-0.1%' in body
    assert lab.get(**(q|dict(origin='live')))[0]==404
