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
        if 'corroboration' in proof:
            spec['report'] = str(path.with_name('report'))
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


@pytest.fixture
def pinned(archive,monkeypatch):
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
    return archive


def test_pinned_multi_block_archive(pinned):
    from mi_service.dbv1 import bls_ppi
    lab,proof,path,run = pinned
    html = path.read_bytes()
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


@pytest.fixture
def bounded(pinned):
    lab,proof,path,run = pinned
    report = path.with_name('report')
    report.write_bytes(b'2026-12-15T14:27Z November final demand PPI fell 0.1 percent.')
    report.chmod(0o600)
    proof.update(published_at=None,corroboration=dict(
        kind='independent_report_v1',original_verified=True,evidence_id='other',
        url='https://example.org/ppi',reported_at='2026-12-15T14:27Z',
        received_at=SEEN,issue=proof['issue'],value=proof['value'],period=proof['period'],
        source_sha256=hashlib.sha256(report.read_bytes()).hexdigest()))
    return pinned


def test_report_bound(bounded):
    from mi_service.dbv1.luna import inputs
    from mi_service.dbv1.core import shift
    lab,proof,path,run = bounded
    assert run()['status']=='SUCCEEDED'
    assert run()['status']=='SUCCEEDED' and len(lab.answers)==1
    raw, = lab.rows('raw')
    assert raw['published'] is None and lab.rows('proofs')[0]['published_at'] is None
    assert raw['seen']==raw['available']==SEEN
    assert decode(lab.rows('responses')[0]['payload'])['proof']==proof
    bound = clock('2026-12-15','23:28')
    with lab.store.read() as db:
        def at(t):
            return inputs(db,'GLOBAL',clock('2026-12-15','15:30'),t,'reconstructed')
        assert not at(shift(bound,-0.000001)) and len(at(bound))==1
    query = dict(as_of=clock('2026-12-16'),origin='reconstructed')
    report = lab.read(**query)
    assert report['status']=='partial' and report['retrospective']
    fact, = report['blocks'][0]['claims'][0]['details']
    assert fact['published_at'] is None and fact['event_at'] is None
    assert fact['known_by']==bound and fact['time_basis']=='independent_report_v1'
    text = lab.get(**query,format='markdown')[2].decode()
    assert bound in text and '공개 시각 미상' in text and 'None' not in text
    assert lab.get(as_of=query['as_of'])[0]==lab.get(as_of=lab.t)[0]==404


@pytest.mark.parametrize('case',['early','stale','live','embargo','timestamp','sign','issue','unreviewed',
                                 'primary','hash','future','exact','wrong_text','missing'])
def test_bad_bound(bounded,case):
    lab,proof,path,run = bounded
    witness = proof['corroboration']
    witness.update(dict(embargo=dict(reported_at='2026-12-15T13:30Z'),
                        timestamp=dict(reported_at='2026-12-15T14:26Z'),sign=dict(value='0.1'),
                        issue=dict(issue='USDL 26-1859'),unreviewed=dict(original_verified=False),
                        primary=dict(url='https://www.dol.gov/newsroom/economicdata/ppi_12152026.pdf'),
                        hash=dict(source_sha256='0'*64),future=dict(received_at=clock('2026-12-17','09:00'))).get(case,{}))
    if case=='wrong_text':
        report = path.with_name('report')
        report.write_bytes(report.read_bytes().replace(b'fell',b'rose'))
        witness['source_sha256'] = hashlib.sha256(report.read_bytes()).hexdigest()
    if case=='missing':
        del proof['corroboration']
    if case=='exact':
        proof['published_at']=PUB
    day = dict(early='2026-12-15',stale='2026-12-17',live='2026-12-17').get(case,'2026-12-16')
    result = run(day,'incremental' if case=='live' else 'backfill')
    assert result['status']=='FAILED' and not lab.answers and not lab.rows('raw')


def test_exact_report_second_does_not_become_release_time(bounded):
    lab,proof,path,run = bounded
    report = path.with_name('report')
    report.write_bytes(report.read_bytes().replace(b'14:27Z',b'14:27:31Z'))
    proof['corroboration'].update(reported_at='2026-12-15T14:27:31Z',
                                  source_sha256=hashlib.sha256(report.read_bytes()).hexdigest())
    assert run()['status']=='SUCCEEDED'
    fact, = lab.answers[0]['facts']
    assert fact['known_by']=='2026-12-15T14:27:31.000000+00:00'
    assert fact['published_at'] is None and fact['event_at'] is None
