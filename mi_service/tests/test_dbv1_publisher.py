"""Synthetic publisher files, real collection/read handlers, no network."""
import pytest

import test_dbv1 as base
from mi_service.dbv1.adapters import Approved
from mi_service.dbv1.core import encode
from mi_service.dbv1.luna import inputs
from mi_service.dbv1.publisher import sha
from test_dbv1 import Lab, Worker, clock, digest, shift, MON

URL = 'https://publisher.example/reports/outlook'
CUT = clock(MON)
VERSION = shift(CUT,-60)
SEEN = clock('2026-12-17')


class Offline(Approved):
    lane = 'fixture'

    def send(self,*args):
        pytest.fail('unexpected transport')


def setup(tmp_path,monkeypatch,case='ok'):
    line = 'Output increased by 1.25%.'
    article = {'@context':'https://schema.org','@type':'NewsArticle','url':URL,
               'datePublished':shift(VERSION,-1),'dateModified':VERSION}
    receipt = dict(status=200,url=URL,received=SEEN)
    witness = dict(archive_id='proof',authority='archive.example',url=URL,archived_at=CUT)
    doc = dict(profile='macro',scope='GLOBAL',market='US',market_date=MON,published_at=VERSION,
               format='text/plain;charset=utf-8',url=URL,body=line,body_sha256=sha(line.encode()),
               facts=[dict(start=0,end=len(line),event_at=shift(VERSION,-2),observation_date=MON,
                           event_id='output',subject='Output',value='1.25',unit='%',comparison='level')])
    if case=='offset':
        article['datePublished'] = '2026-12-13T23:28:59'
    if case=='future':
        article['dateModified'] = shift(CUT,1)
    if case=='late':
        witness['archived_at'] = shift(CUT,.000001)
    if case=='subject':
        doc['facts'][0]['subject'] = 'Other'
    if case=='source':
        witness['authority'] = 'publisher.example'
    if case=='wrong_date':
        doc['market_date'] = '2026-12-15'
    script = '<script type="application/ld+json">'+encode(article)+'</script>'
    canonical = URL if case!='url' else URL+'/other'
    body = line if case!='span' else 'Output increased by 2.25%.'
    html = ('<html><head><link rel="canonical" href="'+canonical+'">'+script*(2 if case=='ambiguous' else 1)
            +'</head><body><p>'+body+'</p></body></html>')
    if case=='hidden':
        html = html.replace('<p>','<template><p>').replace('</p>','</p></template>')
    witness['sha256'] = receipt['sha256'] = sha(html.encode())
    if case=='version':
        witness['sha256'] = '0'*64
    files = {'source.html':html,'receipt.json':encode(receipt),'witness.json':encode(witness),
             'document.json':encode(doc)}
    pin = digest({name:sha(text.encode()) for name,text in files.items()})
    for name,text in files.items():
        if case=='missing' and name=='witness.json':
            continue
        path = tmp_path/name
        path.write_text(text)
        path.chmod(0o600)
    if case=='changed':
        (tmp_path/'source.html').write_text(html+' ')
    calendar = base.calendar()
    if case!='untrusted':
        calendar['publisher_archives'] = {'proof':dict(url=URL,authority='archive.example',pin=pin)}
    monkeypatch.setattr(base,'calendar',lambda:calendar)
    lab = Lab(tmp_path/'db')
    lab.t = shift(SEEN,60)
    req = lab.body(mode='incremental' if case=='live' else 'backfill',target_date=MON,
                   cutoff_at=CUT,sources=['macro'])
    req.pop('idempotency_key')
    spec = dict(directory=str(tmp_path),proof_id='proof',pin=pin)
    pages = dict(macro=[dict(publisher_archive=spec)])
    client = Offline(dict(request=req,pages=pages,max_requests=0,max_units=0),{})
    client.generate = lab.generate
    lab.server.worker = Worker(lab.store,client,inline=True)
    return lab,req


def test_replay(tmp_path,monkeypatch):
    lab,req = setup(tmp_path,monkeypatch)
    row = lab.run(**req)
    assert row['status']=='SUCCEEDED' and row['id']==lab.run(**req)['id']
    assert len(lab.answers)==1
    raw, = lab.rows('raw')
    assert raw['published']==VERSION and raw['seen']==raw['available']==SEEN
    assert raw['origin']=='reconstructed'
    with lab.store.read() as db:
        def at(t):
            return inputs(db,'GLOBAL',clock('2026-12-11','15:30'),t,'reconstructed')
        assert not at(shift(CUT,-.000001)) and len(at(CUT))==1
    q = dict(origin='reconstructed',track='daily_detailed',as_of=CUT)
    result = lab.read(**q)
    assert result['status']=='partial'
    fact, = result['blocks'][0]['claims'][0]['details']
    assert fact['value']=='1.25' and fact['known_by']==CUT
    assert fact['first_seen_at']==SEEN and fact['published_at']==VERSION
    assert b'1.25%' in lab.get(**q,format='markdown')[2]
    for change in (dict(origin='live'),dict(as_of=shift(CUT,-.000001)),dict(track='historical')):
        assert lab.get(**(q|change))[0]==404


@pytest.mark.parametrize('case',['url','missing','untrusted','version','source','changed','span',
                                 'ambiguous','hidden','offset','future','late','wrong_date','live','subject'])
def test_hold(tmp_path,monkeypatch,case):
    lab,req = setup(tmp_path,monkeypatch,case)
    row = lab.run(**req)
    if case in ('wrong_date','subject'):
        # The verified source page survives quarantine, never the rejected fact.
        assert row['status']=='PARTIAL' and 'QUARANTINED' in row['error']
        assert 'REPLAY_REJECTED' in row['error'] and not lab.rows('summaries')
    else:
        assert row['status']=='FAILED' and not lab.rows('pages')
    assert not lab.rows('raw') and not lab.answers
