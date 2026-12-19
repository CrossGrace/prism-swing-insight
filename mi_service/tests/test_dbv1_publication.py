"""Frozen HTTP handler + Approved parsing, no external transports."""
import pytest

from mi_service.dbv1.adapters import Approved
from test_dbv1 import D, FRI, T, Lab, Worker, bar, clock, decode, fred, news, shift


def approved(lab, source, payload):
    class Offline(Approved):
        lane = 'fixture'

        def send(self, service, *args):
            lab.calls.append(service)
            assert service == ('fred' if source == 'fred' else 'perplexity')
            return payload, 0

    lab.pages = {source: []}
    request = lab.body()
    request.pop('idempotency_key')
    spec = dict(series='DGS10', unit='percent', observation=FRI, vintage=D) if source=='fred' else {}
    client = Offline(dict(request=request, pages={source:[spec]}, max_requests=0, max_units=0), {})
    client.generate = lab.generate
    lab.server.worker = Worker(lab.store, client, inline=True)
    return request


def test_empty_due_page(tmp_path):
    lab = Lab(tmp_path/'db')
    lab.t = clock(D, '09:00')
    request = approved(lab, 'macro', dict(results=[]))
    row = lab.run(**request)
    assert row['sources'][0]['status']=='DONE' and len(row['pages'])==1
    assert lab.read(code=404)['error_code']=='NO_DATA'
    assert row['status']=='PARTIAL'
    assert decode(row['error'])['macro.daily_detailed']=='NO_ELIGIBLE_FACTS'
    assert lab.run(**request)['status']=='PARTIAL'
    assert lab.calls==['perplexity'] and not lab.answers


@pytest.mark.parametrize('source', ['company','macro'])
def test_incremental_search_is_discovery_only(tmp_path, source):
    lab = Lab(tmp_path/'db')
    item = dict(title='Discovery', url='https://example.invalid/story', snippet='Unverified', date=FRI)
    row = lab.run(**approved(lab, source, dict(results=[item])))
    assert row['status']=='PARTIAL' and row['sources'][0]['error']=='QUARANTINED'
    assert 'DISCOVERY_ONLY' in {r['error'] for r in row['quality']}
    assert lab.calls==['perplexity'] and len(row['pages'])==1 and not lab.answers
    assert not lab.rows('facts') and lab.get()[0]==404


def test_received_after_cutoff_and_reprocess(tmp_path):
    lab = Lab(tmp_path/'db')
    data = dict(observations=[dict(date=FRI, value='3.1', realtime_start=D, realtime_end=D)],
                realtime_start=D, realtime_end=D)
    request = approved(lab, 'fred', data)
    lab.t = shift(T,1)
    row = lab.run(**request)
    assert row['sources'][0]['counts']['accepted']==1 and not lab.answers
    assert row['status']=='PARTIAL' and lab.get()[0]==404
    lab.server.worker = Worker(lab.store, lab, inline=True)
    assert lab.run('later','reprocess')['status']=='SUCCEEDED'
    assert lab.run('again','reprocess',cutoff_at=T)['status']=='FAILED'
    assert lab.get(as_of=T)[0]==404 and lab.read()['count']==1
    assert lab.calls==['fred'] and len(lab.answers)==1


def test_exemptions_and_scopes(tmp_path):
    lab = Lab(tmp_path/'db')
    lab.pages = dict(us=[[]],macro=[[]])
    row = lab.run()
    assert row['status']=='SUCCEEDED'
    assert row['no_publication_expected']=={'us.daily_detailed':'CLOSED','macro.daily_detailed':'NOT_DUE'}
    lab.pages = dict(kis=[[bar(FRI)]])
    assert lab.run('chart')['status']=='SUCCEEDED' and not lab.answers
    lab.pages = dict(fred=[[fred()]],company=[[]],industry=[[]],fx=[[]])
    row = lab.run('mixed')
    assert row['status']=='PARTIAL' and lab.read()['count']==1
    assert set(decode(row['error']))=={'company.daily_detailed','industry.daily_detailed','fx.daily_detailed'}
    assert lab.run('check','validate')['status']=='SUCCEEDED'


def test_earlier_key_is_no_longer_selected(tmp_path):
    lab = Lab(tmp_path/'db')
    lab.pages = dict(company=[[news()]])
    assert lab.run()['status']=='SUCCEEDED'
    lab.t = shift(T,60)
    lab.pages = dict(company=[[news('revision')]])
    assert lab.run('updated')['status']=='SUCCEEDED'
    lab.t = shift(T,120)
    # The earlier key still exists but the reader now selects the revision.
    row = lab.run('old','reprocess',cutoff_at=T)
    assert row['status']=='FAILED' and decode(row['error'])=={'010060.daily_detailed':'NOT_VISIBLE'}
    assert len(lab.answers)==2 and lab.read(as_of=T)['count']==1


def test_missing_release_and_close_boundary(tmp_path):
    lab = Lab(tmp_path/'db')
    request = approved(lab, 'fred', dict(observations=[], realtime_start=D, realtime_end=D))
    row = lab.run(**request)
    assert row['status']=='PARTIAL' and row['sources'][0]['error']=='NO_RELEASE'
    assert lab.calls==['fred'] and not lab.answers and lab.get()[0]==404
    lab.server.worker = Worker(lab.store, lab, inline=True)
    lab.pages = dict(company=[[news()]])
    lab.t = clock(D,'15:31')
    row = lab.run('late')
    assert row['status']=='PARTIAL' and lab.read()['count']==1
    assert decode(row['error'])=={'company.historical':'NO_ELIGIBLE_FACTS'}
    assert [a['mode'] for a in lab.answers]==['daily_detailed']
