"""Reviewed pages must be pinned before reuse, even with an eligible older fact."""
import pytest

from mi_service.dbv1.adapters import Approved
from mi_service.store import encode
from mi_service.dbv1.core import Fault, VERSION
from mi_service.dbv1.luna import MODEL
from test_dbv1 import FRI, MON, T, Lab, Worker, clock, digest, shift


class Offline(Approved):
    lane = 'fixture'

    def send(self, service, *args):
        self.calls.append(service)
        assert self.capture and service == self.expected
        return self.reply, 0


@pytest.mark.parametrize('source', ['fred', 'macro'])
def test_review_pin(tmp_path, source):
    lab = Lab(tmp_path/'db')
    lab.pages = {source: []}
    request = lab.body(mode='backfill', target_date=MON, cutoff_at=clock(MON))
    request.pop('idempotency_key')
    req = dict(request, schema=VERSION)
    if source == 'fred':
        spec = dict(series='DGS10', unit='percent', observation=FRI, vintage=MON)
        item = dict(date=FRI, value='3.1', realtime_start=MON, realtime_end=MON)
        payload = dict(observations=[item], realtime_start=MON, realtime_end=MON)
    else:
        spec = {}
        item = dict(url='https://example.invalid/original', title='검색')
        payload = dict(results=[item])
    proof = {digest(item): dict(original_version=True, evidence_id='ref', published_at=clock(MON,'08:00'))}
    calls = []

    def adapter(page, capture=False):
        plan = dict(request=request, pages={source:[page]}, capture_only=capture,
                    max_requests=0, max_units=0, model=MODEL)
        client = Offline(plan, {})
        client.calls, client.reply = calls, payload
        client.expected = 'fred' if source=='fred' else 'perplexity'
        client.store = lab.store
        return client

    reviewed = dict(spec, proofs=proof)
    pinned = dict(reviewed, response_sha=digest(payload))
    with pytest.raises(Fault, match='REPLAY_MISSING'):
        adapter(pinned).fetch(source, req, 1)
    assert not calls

    capture = adapter(spec, capture=True)
    lab.server.worker = Worker(lab.store, capture, inline=True)
    first = lab.run('capture', **request)
    assert 'REVIEW_PENDING' in first['error'] and first['pages'][0]['sha']==digest(payload)
    assert calls == [capture.expected] and not lab.rows('facts')
    calls.clear()
    lab.t = shift(T, 60)
    assert capture.fetch(source, req, 1)[-1] == T
    records, _, units, raw, _, seen = adapter(pinned).fetch(source, req, 1)
    assert records[0]['original']==item and units==0 and raw==payload and seen==T
    for page, reason in [(reviewed, 'REPLAY_PIN_REQUIRED'),
                         (dict(reviewed, response_sha='xyz'), 'REPLAY_PIN_REQUIRED'),
                         (dict(reviewed, response_sha='0'*64), 'REPLAY_MISMATCH')]:
        client = adapter(page)
        with pytest.raises(Fault, match=reason):
            client.replay(source, req, page, 1)
        with pytest.raises(Fault, match=reason):
            client.fetch(source, req, 1)
    assert not calls

    # A damaged cached payload must not turn into a fresh dispatch.
    with lab.store.write() as db:
        db.execute("UPDATE db1_responses SET payload='null'")
    with pytest.raises(Fault, match='REPLAY_MISMATCH'):
        adapter(pinned).fetch(source, req, 1)
    with lab.store.write() as db:
        db.execute('UPDATE db1_responses SET payload=?', (encode(payload),))
    assert not calls

    if source == 'fred':
        client = adapter(pinned)
        client.generate = lab.generate
        lab.server.worker = Worker(lab.store, client, inline=True)
        assert lab.run('approved', **request)['status']=='SUCCEEDED'
        assert lab.rows('raw')[0]['seen']==T
        lab.server.worker = Worker(lab.store, adapter(dict(reviewed, response_sha='0'*64)), inline=True)
        bad = lab.run('bad', **request)
        assert bad['sources'][0]['error']=='REPLAY_MISMATCH'
        assert bad['status']=='FAILED' and not bad['pages']
        assert not calls and len(lab.rows('summaries'))==1


def test_no_fresh_fred_on_unpinned_review(tmp_path):
    lab = Lab(tmp_path/'db')
    lab.pages = {'fred': []}
    req = lab.body(mode='backfill', target_date=MON, cutoff_at=clock(MON))
    req.pop('idempotency_key')
    page = dict(series='DGS10', unit='percent', observation=FRI, vintage=MON, proofs={'unknown':{}})
    client = Offline(dict(request=req, pages=dict(fred=[page]), max_requests=0, max_units=0), {})
    client.calls = []
    lab.server.worker = Worker(lab.store, client, inline=True)
    row = lab.run(**req)
    assert not client.calls
    assert row['sources'][0]['error']=='REPLAY_PIN_REQUIRED'
    assert row['status']=='FAILED' and not row['pages']
