"""Reconstructed BLS page shapes. No publisher traffic or downloaded HTML."""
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


def setup_bls(tmp_path,monkeypatch,url=None,*,pub=PUB,issue='USDL-26-0001',period='2026-08'):
    monkeypatch.setattr('test_dbv1.calendar',lambda: dict(calendar(),live_publishers={'macro':[bls.RULE]}))
    lab = Lab(tmp_path/'db')
    lab.t = shift(pub,60)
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
                symbols=[A],release_at=pub,issue=issue,period=period)
    lab.t = shift(pub,120)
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


# Reconstructed layout, synthetic contacts and comparison figures. No captured HTML.
# Release identity and headline: https://www.bls.gov/news.release/archives/cpi_12102026.htm
WINTER = dict(release_at=clock('2026-12-10','22:30'),issue='USDL-26-1764',period='2026-11')
NOV = b"""<html><pre class="release">
Transmission of material in this release is embargoed until
8:30 a.m. (ET) Thursday, December 10, 2026 USDL-26-1764
Technical information: (202) 555-0101 | cpi_info@bls.gov | www.bls.gov/cpi
Media contact: (202) 555-0102 | PressOffice@bls.gov

CONSUMER PRICE INDEX - NOVEMBER 2026
The Consumer Price Index for All Urban Consumers (CPI-U) decreased 0.1 percent
on a seasonally adjusted basis in November, after increasing 0.8 percent in
October and 0.9 percent in September, the U.S. Bureau of Labor Statistics reported today.
</pre></html>"""


# The archive breaks the line before "after rising" without a comma.
NOV_BREAK = NOV.replace(b'in November, after increasing', b'in November\nafter rising')


@pytest.mark.parametrize('page',[NOV,NOV_BREAK],ids=['comma','line-break'])
def test_winter_signed_headline(tmp_path,monkeypatch,page):
    pub = WINTER['release_at']
    assert pub=='2026-12-10T13:30:00.000000+00:00'
    lab,run,conn,headers,args = setup_bls(tmp_path,monkeypatch,pub=pub,issue=WINTER['issue'],period='2026-11')
    conn.getresponse.return_value.read1.side_effect = [page,b'']
    headers.update({'Date':'Thu, 10 Dec 2026 13:32:00 GMT','Content-Length':str(len(page))})
    assert bls.main(args+['--network'])==0
    folder = lab.root/'bls-cpi-2026-12-10'
    confirmation = dict(original_version=True,source_sha256=bls.sha(page),published_at=pub,
                        issue=WINTER['issue'],period=WINTER['period'],value='-0.1')
    for change in [dict(value='0.1'),dict(original_version=False),dict(published_at=shift(pub,-3600))]:
        assert bls.main(args+['--confirm',save(tmp_path/'bad',confirmation | change)])==1
        assert not (folder/'receipt.json').exists()
    assert bls.main(args+['--confirm',save(tmp_path/'ok',confirmation)])==0
    review = decode((folder/'review.json').read_bytes())
    lab.t = shift(pub,130)
    assert 'REPROCESS_REQUIRED' in run('review',review,cutoff_at=shift(pub,90))['error']
    lab.t = shift(pub,140)
    assert 'macro.historical' in run('publish',mode='reprocess')['error']
    assert lab.get(as_of=shift(pub,139))[0]==404 and lab.get(origin='reconstructed')[0]==404
    raw, = lab.rows('raw')
    body = decode(raw['body'])
    assert (folder/'source.html').read_bytes()==page and body['receipt']['source_sha256']==bls.sha(page)
    assert 'decreased 0.1 percent' in body['document']['body']
    assert body['receipt']['normalization']['value']=='-0.1'
    block, = lab.read()['blocks']
    claim, = block['claims']
    detail, = claim['details']
    assert (detail['value'],detail['unit'],detail['comparison'])==('-0.1','percent','mom')
    assert detail['observation_period']=='2026-11' and detail['observation_date']=='2026-11-01'
    assert detail['published_at']==pub and detail['first_seen_at']==shift(pub,120)
    assert detail['verified_at']==shift(pub,130) and block['ready_at']==shift(pub,140)
    md = lab.get(format='markdown')[2].decode()
    assert 'decreased 0.1 percent' in md and '-0.1 percent' in md
    assert not any(x in md for x in ('September','October','0.8','0.9','decreased -','@bls.gov'))
    assert conn.request.call_count==len(lab.answers)==1
    # Even re-pinning the changed receipt cannot override the independently parsed direction.
    receipt = body['receipt']
    receipt['normalization']['value'] = '0.1'
    save(folder/'receipt.json',receipt)
    review['live_review']['receipt_sha256'] = digest(receipt)
    assert run('tamper',review)['status']=='FAILED'
    assert lab.rows('raw')==[raw] and len(lab.answers)==1


@pytest.mark.parametrize('old,new',[
    (b'Media contact:',b'Media contact: <script>bad</script>'),
    (b'Technical information:',b'<nav>Technical information:</nav>'),
    (b'CONSUMER PRICE INDEX',b'<table></table> CONSUMER PRICE INDEX'),
    (b'Media contact:',b'Unverified note. Media contact:'),
    (b'NOVEMBER 2026',b'OCTOBER 2026'),
    (b'in November',b'in October'),
    (b'decreased',b'unchanged'),
    (b'decreased',b'increased or decreased'),
    (b'after increasing',b'or increased'),
    (b'0.1 percent',b'-0.1 percent'),
    (b'0.1 percent',b'0.0 percent'),
    (b'USDL-26-1764',b'USDL-26-1764 USDL-26-1764'),
    (b'<html>',b'<html>Correction:'),
    (b'8:30',b'9:30'),
    (b'October',b'November'),
    (b'Thursday',b'Wednesday'),
    (b'after increasing',b'after increasing or decreasing'),
])
def test_ambiguous_headline(old,new):
    with pytest.raises(bls.Fault):
        bls.parse(NOV.replace(old,new),WINTER)


def test_cpi_identity_and_direction_controls():
    assert PUB=='2026-09-11T12:30:00.000000+00:00'
    old = dict(release_at=PUB,issue='USDL-26-0001',period='2026-08')
    assert bls.parse(HTML,old)[1:]==('0.7','2026-08-01')
    assert bls.parse(NOV,WINTER)[1:]==('-0.1','2026-11-01')
    with pytest.raises(bls.Fault):
        bls.parse(NOV,WINTER | dict(release_at=shift(WINTER['release_at'],-3600)))
    with pytest.raises(bls.Fault):
        bls.parse(NOV.replace(b'decreased 0.1 percent',b'was unchanged'),WINTER)


@pytest.mark.parametrize('old,new',[
    (b'November\nafter',b'Novemberafter'),
    (b'November\nafter',b'November; after'),
    (b'October',b'September'),
    (b'<html>',b'<html>Corrected:'),
])
def test_invalid_november_comparison(old,new):
    with pytest.raises(bls.Fault):
        bls.parse(NOV_BREAK.replace(old,new),WINTER)
