"""Fixed official-page shape from tests/test_us_official_macro_sources.py, synthetic values."""
import hashlib
from unittest.mock import Mock

import pytest

from mi_service.dbv1 import bls_cpi as bls
from mi_service.dbv1.worker import Worker
from test_dbv1 import A, Lab, calendar, clock, decode, digest, encode, shift
from test_dbv1_excerpt import Recorded

DAY = '2026-09-11'
PUB = clock(DAY,'21:30')
HTML = b'''<html><pre>Transmission of material in this release is embargoed until
8:30 a.m. (ET) Friday, September 11, 2026 USDL-26-0001
CONSUMER PRICE INDEX - AUGUST 2026
The Consumer Price Index for All Urban Consumers (CPI-U) increased 0.7 percent
on a seasonally adjusted basis in August.
Over the last 12 months, the all items index increased 3.4 percent before seasonal adjustment.</pre></html>'''


def save(path,obj):
    path.write_bytes(encode(obj).encode())
    path.chmod(0o600)
    return str(path)


def setup_bls(tmp_path,monkeypatch,url=None):
    monkeypatch.setattr('test_dbv1.calendar',lambda: dict(calendar(),live_publishers={'macro':[bls.RULE]}))
    lab = Lab(tmp_path/'db')
    lab.t = shift(PUB,60)
    lab.pages = dict(macro=[])
    hit = dict(title='Discovery',url=url or bls.URL,snippet='Unconfirmed 99%')
    page = dict(results=[hit])

    def run(key,review=None,mode='incremental',**extra):
        req = lab.body(mode=mode,**extra)
        req.pop('idempotency_key')
        plan = dict(request=req,capture_only=key=='search',max_requests=0,max_units=0,
                    pages={} if mode=='reprocess' else dict(macro=[review or {}]))
        adapter = Recorded(plan,{})
        adapter.page,adapter.generate = page,lab.generate
        lab.server.worker = Worker(lab.store,adapter,inline=True)
        return lab.run(key,**req)
    held = run('search')
    plan = dict(run=held['id'],index=0,item_sha=digest(hit),response_sha=digest(page),
                symbols=[A],release_at=PUB,issue='USDL-26-0001',period='2026-08')
    lab.t = shift(PUB,120)
    conn = Mock()
    response = conn.getresponse.return_value
    response.status = 200
    headers = {'Date':'Fri, 11 Sep 2026 12:32:00 GMT','Content-Type':'text/html; charset=utf-8',
               'Content-Length':str(len(HTML))}
    response.getheader.side_effect = headers.get
    response.read1.side_effect = [HTML,b'']
    monkeypatch.setattr(bls,'connection',lambda store:conn)
    monkeypatch.setattr(bls,'Store',lambda root:lab.store)
    args = ['--root',str(lab.root),'--plan',save(tmp_path/'plan',plan)]
    return lab,run,conn,headers,args


def test_receiver_to_http(tmp_path,monkeypatch):
    lab,run,conn,headers,args = setup_bls(tmp_path,monkeypatch)
    assert bls.main(args)==0 and not conn.request.called
    assert bls.main(args+['--network'])==0
    folder = lab.root/('bls-cpi-'+DAY)
    assert (folder/'source.html').read_bytes()==HTML and not (folder/'receipt.json').exists()
    assert bls.main(args+['--network'])==0 and conn.request.call_count==1
    assert conn.request.call_args.args==('GET','/news.release/cpi.nr0.htm')
    assert not lab.rows('raw') and not lab.answers
    confirmation = dict(original_version=True,source_sha256=hashlib.sha256(HTML).hexdigest(),
                        published_at=PUB,issue='USDL-26-0001',period='2026-08',value='0.7')
    lab.t = shift(lab.t,10)
    assert bls.main(args+['--confirm',save(tmp_path/'bad',confirmation | dict(value='9'))])==1
    assert not (folder/'receipt.json').exists()
    confirm = args+['--confirm',save(tmp_path/'ok',confirmation)]
    assert bls.main(confirm)==bls.main(confirm)==0
    review = decode((folder/'review.json').read_bytes())
    assert conn.request.call_count==1 and not lab.answers
    assert 'REPROCESS_REQUIRED' in run('review',review,cutoff_at=shift(PUB,90))['error']
    assert lab.get()[0]==404 and not lab.answers
    lab.t = shift(lab.t,10)
    result = run('publish',mode='reprocess')
    assert 'macro.historical' in result['error']
    data = lab.read()
    block, = data['blocks']
    detail = block['claims'][0]['details'][0]
    assert detail['first_seen_at']==shift(PUB,120) and detail['verified_at']==shift(PUB,130)
    assert detail['published_at']==PUB and block['ready_at']==lab.t
    assert detail['value']=='0.7' and detail['unit']=='percent' and detail['comparison']=='mom'
    assert lab.get(as_of=shift(PUB,130))[0]==404 and lab.get(origin='reconstructed')[0]==404
    md = lab.get(format='markdown')[2].decode()
    assert 'BLS 관측월 2026-08' in md and '0.7 percent' in md and '99%' not in md
    assert len(lab.answers)==1
    (folder/'source.html').write_bytes(HTML+b'!')
    assert run('tampered',review,cutoff_at=lab.t)['status']=='FAILED'
    assert len(lab.answers)==1


@pytest.mark.parametrize('bad',['link','redirect','stale','size','identity','time','revision','layout','timeout'])
def test_no_follow_no_retry(tmp_path,monkeypatch,bad):
    lab,run,conn,headers,args = setup_bls(tmp_path,monkeypatch,'https://other.invalid/x' if bad=='link' else None)
    response = conn.getresponse.return_value
    if bad=='redirect':
        response.status = 302
    if bad=='stale':
        headers['Date'] = 'Fri, 11 Sep 2026 12:20:00 GMT'
    if bad=='size':
        headers['Content-Length'] = '9000000'
    if bad=='timeout':
        response.read1.side_effect = TimeoutError()
    for case,a,b in [('identity',b'0001',b'0002'),('time',b'8:30',b'9:30'),
                     ('revision',b'<html>',b'<html>Corrected'),('layout',b'percent',b'points')]:
        if bad==case:
            response.read1.side_effect = [HTML.replace(a,b),b'']
            headers['Content-Length'] = str(len(HTML.replace(a,b)))
    assert bls.main(args+['--network'])==bls.main(args+['--network'])==1
    assert conn.request.call_count==(0 if bad=='link' else 1)
    assert not list(lab.root.rglob('receipt.json')) and not lab.rows('raw')
