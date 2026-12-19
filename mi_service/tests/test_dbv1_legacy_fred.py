"""Synthetic sealed ledger and independent release review, through the HTTP handler."""
import hashlib
import sqlite3

import pytest

from mi_service.dbv1.adapters import Approved
from mi_service.store import digest, encode
from test_dbv1 import D, T, Lab, Worker, clock, shift


class Offline(Approved):
    lane = 'fixture'

    def send(self, *args):
        pytest.fail('unexpected dispatch')


@pytest.fixture
def reviewed(tmp_path):
    lab = Lab(tmp_path/'db')
    lab.t = clock(D,'17:00')
    lab.pages = dict(fred=[])
    request = lab.body(mode='backfill', cutoff_at=T)
    request.pop('idempotency_key')
    captured = clock(D,'14:00')
    series,obs,vintage = 'DGS2','2026-12-15','2026-12-16'
    job = digest(['daily.v1',D,series])
    point = dict(id=series, observationDate=obs, realtime_start=vintage, value=2.75,
                 source='FRED', url='https://fred.stlouisfed.org/series/'+series,
                 capturedAt=captured, publishedAt=None, status='current')
    path = tmp_path/'sealed.sqlite3'
    db = sqlite3.connect(path)
    db.executescript('''CREATE TABLE receipts(seq,job,source,target,day,vintage,at,status,reason,units);
        CREATE TABLE daily_attempt_v1(seq,due_state,due_at,received_at,http_status,response_sha256,
                                     session_sha256,payload);''')
    for i in (1,2):
        db.execute('INSERT INTO receipts VALUES(?,?,?,?,?,?,?,?,?,?)',
                   (i,job,'daily.v1',series,D,'initial',shift(captured,i-1.5),
                    'claimed' if i==1 else 'complete','reserved' if i==1 else 'accepted',2-i))
        db.execute('INSERT INTO daily_attempt_v1 VALUES(?,?,?,?,?,?,?,?)',
                   (i,'due',T,None if i==1 else captured,None if i==1 else 200,
                    None if i==1 else 'a'*64,'b'*64,None if i==1 else encode(point)))
    db.commit()
    db.close()
    path.chmod(0o600)
    artifact = tmp_path/'evidence'
    artifact.write_bytes(b'fixture release, 2.75 percent')
    artifact.chmod(0o600)
    proof = dict(kind='reviewed_fred_release_v1', evidence_id='test-release',
                 published_at=clock(D,'06:00'), series=series, observation=obs, vintage=vintage,
                 unit='percent', value='2.75', url=point['url'], original_version=True,
                 artifact_sha256=hashlib.sha256(artifact.read_bytes()).hexdigest())
    spec = dict(archive=str(path),artifact=str(artifact),archive_sha256=hashlib.sha256(path.read_bytes()).hexdigest(),
                seq=2,payload_sha256=digest(point),session_sha256='b'*64,response_sha256='a'*64,
                trusted_export=True,proof=proof,proof_sha256=digest(proof))

    def run(mode="backfill",capture=False):
        request["mode"] = mode
        plan = dict(request=request,capture_only=capture,pages=dict(fred=[dict(legacy_fred=spec)]),max_requests=0,max_units=0)
        client = Offline(plan,{})
        client.generate = lab.generate
        lab.server.worker = Worker(lab.store,client,inline=True)
        return lab.run(**request)
    return lab,spec,run


def test_reviewed_export(reviewed):
    lab,spec,run = reviewed
    row = run()
    assert row['status']=='SUCCEEDED',row
    assert run()['id']==row['id'] and len(lab.answers)==1
    assert row['reserved_units']==0 and len(lab.rows('raw'))==1
    assert lab.get(as_of=T)[0]==404
    assert lab.get(origin='reconstructed',as_of=shift(T,-1))[0]==404
    report = lab.read(origin='reconstructed',as_of=T)
    assert report['retrospective'] and report['status']=='partial'
    block, = report['blocks']
    d = block['claims'][0]['details'][0]
    assert d['first_seen_at']==clock(D,'14:00') and d['published_at']==clock(D,'06:00')
    assert d['imported_at']==block['ready_at']==lab.t
    assert d['evidence_type']=='legacy_normalized' and d['value']=='2.75' and d['unit']=='percent'
    assert lab.rows('pages')[0]['sha'] != spec['response_sha256']
    assert lab.rows('pages')[0]['lookup'] is None
    code,_,body = lab.get(origin='reconstructed',as_of=T,format='markdown')
    assert code==200 and '복원 전용' in body.decode()
    assert spec['archive'] not in encode(report) and spec['artifact'] not in encode(report)


@pytest.mark.parametrize('field,value', [
    ('archive_sha256','0'*64), ('response_sha256','0'*64), ('payload_sha256','0'*64),
    ('session_sha256','0'*64), ('trusted_export',False), ('seq',1), ('proof_sha256','0'*64),
    ('artifact_sha256','0'*64), ('value','2.76'), ('unit','points'), ('observation',D), ('vintage',D), ('series','DGS10'),
    ('published_at',shift(T,1)), ('published_at',D), ('kind','graph_update'), ('original_version',False)])
def test_reject_export(reviewed,field,value):
    lab,spec,run = reviewed
    if field in spec:
        spec[field] = value
    else:
        spec['proof'][field] = value
        spec['proof_sha256'] = digest(spec['proof'])
    row = run()
    assert row['status']=='FAILED' and row['sources'][0]['error'].startswith('REPLAY_')
    assert not row['pages'] and not lab.answers and not lab.rows('raw')


@pytest.mark.parametrize('mode,capture', [('incremental',False), ('backfill',True)])
def test_legacy_only_reviewed_backfill(reviewed,mode,capture):
    lab,_,run = reviewed
    row = run(mode,capture)
    assert row['status']=='FAILED' and 'REPLAY_EXPORT' in row['error']
    assert not row['sources'] and not lab.answers


def test_ambiguous_later_dispatch(reviewed):
    lab,spec,run = reviewed
    db = sqlite3.connect(spec['archive'])
    db.execute("""INSERT INTO receipts SELECT 3,job,source,target,day,vintage,at,status,reason,units
                  FROM receipts WHERE seq=1""")
    db.commit()
    db.close()
    with open(spec['archive'],'rb') as f:
        spec['archive_sha256'] = hashlib.sha256(f.read()).hexdigest()
    row = run()
    assert row['sources'][0]['error']=='REPLAY_SUPERSEDED'
    assert not row['pages'] and not lab.answers
