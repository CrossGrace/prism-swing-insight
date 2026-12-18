"""Synthetic primary release. Neither an actual BLS receipt nor a measured value."""
import hashlib

import pytest

from mi_service.dbv1.adapters import Approved
from test_dbv1 import Lab, Worker, clock, decode, digest

PUB = clock('2026-12-15','22:30')
SEEN = clock('2026-12-17','07:00')
HTML = b"""<pre>Transmission of material in this release is embargoed until
8:30 a.m. (ET) Tuesday, December 15, 2026 USDL-26-0000
PRODUCER PRICE INDEXES - NOVEMBER 2026
The Producer Price Index for final demand declined 7.8 percent in November, seasonally
adjusted, the U.S. Bureau of Labor Statistics reported today. October increased 9.9 percent.</pre>"""


class Offline(Approved):
    lane = 'fixture'

    def send(self,*args):
        pytest.fail('unexpected provider dispatch')


@pytest.fixture
def archive(tmp_path):
    lab = Lab(tmp_path/'db')
    lab.pages = {'macro': []}
    path = tmp_path/'release.htm'
    path.write_bytes(HTML)
    path.chmod(0o600)
    proof = dict(url='https://www.bls.gov/news.release/archives/ppi_12152026.htm',
                 original_version=True,issue='USDL-26-0000',period='2026-11',
                 evidence_id='test-ppi',published_at=PUB,received_at=SEEN,
                 source_sha256=hashlib.sha256(HTML).hexdigest(),value='-7.8')

    def run(day='2026-12-16', mode='backfill', key='one'):
        req = lab.body(mode=mode,target_date=day,cutoff_at=clock(day))
        req.pop('idempotency_key')
        spec = dict(artifact=str(path),proof=proof,proof_sha256=digest(proof))
        client = Offline(dict(request=req,pages={'macro':[dict(bls_ppi=spec)]},
                              max_requests=0,max_units=0),{})
        client.generate = lab.generate
        lab.server.worker = Worker(lab.store,client,inline=True)
        return lab.run(key,**req)
    return lab,proof,path,run


def test_overnight_release(archive):
    lab,proof,path,run = archive
    result = run()
    assert result['status']=='SUCCEEDED',result
    assert result['id']==run()['id'] and len(lab.answers)==1
    raw, = lab.rows('raw')
    page, = lab.rows('responses')
    assert decode(raw['body'])['response_sha']==page['sha']
    assert decode(page['payload'])==dict(html=HTML.decode(),proof=proof,proof_sha256=digest(proof))
    assert raw['origin']=='reconstructed' and raw['published']==PUB
    assert raw['seen']==raw['available']==SEEN and lab.rows('proofs')[0]['checked']==lab.t
    cutoff = clock('2026-12-16')
    report = lab.read(as_of=cutoff,origin='reconstructed')
    assert report['retrospective'] and report['status']=='partial'
    block, = report['blocks']
    fact, = block['claims'][0]['details']
    assert block['ready_at']==lab.t and fact['event_at']==PUB
    assert fact['observation_period']=='2026-11' and fact['value']=='-7.8'
    code,_,text = lab.get(as_of=cutoff,origin='reconstructed',format='markdown')
    assert code==200 and b'-7.8 percent' in text and b'9.9' not in text
    assert lab.get(as_of=cutoff)[0]==lab.get(as_of=lab.t)[0]==404
    assert lab.get(as_of=clock('2026-12-15'),origin='reconstructed')[0]==404


@pytest.mark.parametrize('case',['early','stale','live','hash','sign','revision','time','period','future'])
def test_reject(archive,case):
    lab,proof,path,run = archive
    if case=='hash':
        path.write_bytes(HTML+b' ')
    if case=='revision':
        path.write_bytes(HTML.replace(b'<pre>',b'<pre>Corrected '))
        proof['source_sha256'] = hashlib.sha256(path.read_bytes()).hexdigest()
    proof.update(dict(sign=dict(value='7.8'),time=dict(published_at=clock('2026-12-15','08:00')),
                      period=dict(period='2026-10'),future=dict(received_at=clock('2026-12-17','09:00'))).get(case,{}))
    day = dict(early='2026-12-15',stale='2026-12-17',live='2026-12-17').get(case,'2026-12-16')
    result = run(day,'incremental' if case=='live' else 'backfill')
    assert result['status']=='FAILED' and not lab.answers and not lab.rows('raw')


def test_changed_receipt_cannot_replace_original(archive):
    lab,proof,path,run = archive
    assert run()['status']=='SUCCEEDED'
    before = lab.rows('raw')
    proof['received_at'] = clock('2026-12-17','07:30')
    result = run(key='changed')
    assert 'REPLAY_CONFLICT' in result['error']
    assert lab.rows('raw')==before and len(lab.answers)==1


def test_pinned_multi_block_archive(archive,monkeypatch):
    """Synthetic layout only. The real byte pin is checked separately offline."""
    from mi_service.dbv1 import bls_ppi

    lab,proof,path,run = archive
    html = HTML.replace(b'until\n',b'until USDL 26-1858\n').replace(b' USDL-26-0000',b'')
    html = html.replace(b'PRODUCER PRICE',b'Technical information: (202) 555-0100 * ppi-info@bls.gov * www.bls.gov/ppi\n'
                        b'Media contact: (202) 555-0101 * PressOffice@bls.gov\nPRODUCER PRICE')
    html = html.replace(b'declined 7.8',b'fell 0.1').replace(
        b'October increased 9.9 percent.',b'Final demand prices advanced 8.9 percent in October and 7.6 percent in September.')
    html = html.replace(b'<pre>',b'<PRE>').replace(b'</pre>',b'</PRE>')
    html += b'<table><tr><td>late reports and corrections by respondents.</td></tr></table>'
    html += b'<PRE>Other section</PRE>'*4 + b'<pre>Technical Note: late reports and\ncorrections by survey respondents.</pre>'
    path.write_bytes(html)
    proof.update(issue='USDL 26-1858',value='-0.1',source_sha256=hashlib.sha256(html).hexdigest())
    monkeypatch.setattr(bls_ppi,'ARCHIVE_SHA256',proof['source_sha256'])
    from mi_service.dbv1.core import Fault
    with pytest.raises(Fault, match='REPLAY_IDENTITY'):
        bls_ppi.parse(html,'USDL 26-1859')
    result = run()
    assert result['status']=='SUCCEEDED',result
    page, = lab.rows('responses')
    assert decode(page['payload'])['html'].encode()==html
    fact, = lab.rows('facts')
    assert decode(fact['detail'])['value']=='-0.1'
    code,_,text = lab.get(as_of=clock('2026-12-16'),origin='reconstructed',format='markdown')
    assert code==200 and b'-0.1 percent' in text and b'8.9' not in text and b'7.6' not in text
    for i,extra in enumerate((b' ',b'<PRE>Corrected release</PRE>')):
        path.write_bytes(html+extra)
        proof['source_sha256'] = hashlib.sha256(path.read_bytes()).hexdigest()
        rejected = run(key='edited'+str(i))
        assert rejected['status']=='FAILED' and 'REPLAY_DOCUMENT' in rejected['error']
    assert len(lab.answers)==1
