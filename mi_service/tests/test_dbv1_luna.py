"""Numeric references remain model output, independently checked on every attempt."""
from unittest.mock import Mock

import pytest

from mi_service.dbv1 import adapters, luna
from mi_service.dbv1.core import Fault
from test_dbv1 import Lab, Worker, decode, encode, fred


def test_numeric_contract():
    fid = 'fixture_rate'
    fact = dict(id=fid, value='2.75', unit='percent', comparison='level', event='rate',
                subject='rate', category='macro', text='rate', kind='fact')
    data = dict(mode='daily_detailed', facts=[fact], required_fact_ids=[fid],
                missing_sources=['company','industry'])
    claim = dict(id='c1', omission_reason='none', kind='fact', topic='macro', text='rate', fact_ids=[fid], value_refs=[fid])
    answer = dict(mode=data['mode'], claims=[claim], conflicts=[], missing_sources=data['missing_sources'])
    luna.validate(data,answer)
    for refs in ([], ['wrong'], ['2.75'], [fid,fid]):
        with pytest.raises(Fault, match='NUMBER'):
            luna.validate(data,answer | dict(claims=[claim | dict(value_refs=refs)]))
    mixed = data | dict(facts=[fact | dict(value='0'),fact | dict(id='note',value=None)],
                        required_fact_ids=[fid,'note'])
    combined = claim | dict(fact_ids=[fid,'note'])
    luna.validate(mixed,answer | dict(claims=[combined]))
    with pytest.raises(Fault, match='NUMBER'):
        luna.validate(mixed,answer | dict(claims=[combined | dict(value_refs=[])]))
    with pytest.raises(Fault, match='NUMBER'):
        luna.validate(mixed,answer | dict(claims=[combined | dict(value_refs=[fid,'note'])]))
    request = luna.request(data,None)
    fields = request['text']['format']['schema']['properties']['claims']['items']['properties']
    assert 'fact_ids' in fields['value_refs']['description']
    assert 'value' in request['instructions'] and 'null' in request['instructions']


@pytest.mark.parametrize('second,budget,expected,calls', [
    ('valid',3,'SUCCEEDED',2), ('numeric',3,'PARTIAL',2),
    ('empty',3,'PARTIAL',3), ('valid',1,'PARTIAL',1)])
def test_numeric_repair(tmp_path,monkeypatch,second,budget,expected,calls):
    lab = Lab(tmp_path/'db')
    lab.pages = dict(fred=[[fred('2.75')]])
    req = lab.body()
    req.pop('idempotency_key')
    plan = dict(request=req,model=luna.MODEL,units=dict(luna=1),max_units=budget,max_requests=3)
    client = adapters.Approved(plan,dict(luna='fixture'),network=True)
    client.lane, client.fetch = 'fixture',lab.fetch
    lab.server.worker = Worker(lab.store,client,inline=True)
    transport = Mock()
    monkeypatch.setattr(adapters,'HTTPSConnection',transport)
    conn = transport.return_value
    reply = conn.getresponse.return_value
    reply.status = 200

    def respond(limit):
        method,path,raw,_ = conn.request.call_args.args
        assert (method,path)==('POST','/v1/responses')
        body = decode(raw)
        assert body['store'] is False and body['reasoning']=={'effort':'max'}
        answer,_ = lab.generate(body)
        data = lab.answers[-1]
        if len(lab.answers)==1:
            assert data['repair'] is None
            answer['claims'][0]['value_refs'] = []
        else:
            assert data['repair']==dict(error='NUMBER',path='claims[0].value_refs',
                                        allowed=data['required_fact_ids'])
            if second!='valid':
                answer['claims'][0]['value_refs'] = [] if second=='empty' else ['2.75']
        return encode(dict(model=luna.MODEL,status='completed',reasoning=dict(effort='max'),
            usage=dict(total_tokens=10),output=[dict(type='message',content=[
                dict(type='output_text',text=encode(answer))])])).encode()

    reply.read.side_effect = respond
    row = lab.run()
    assert row['status']==expected and row['reserved_units']==calls
    assert lab.calls==[('fred',1)] and conn.request.call_count==calls
    assert 'NUMBER' in {q['error'] for q in row['quality']}
    if expected=='SUCCEEDED':
        assert lab.rows('validated')[0]['attempt']==2
        detail = lab.read()['blocks'][0]['claims'][0]['details'][0]
        assert (detail['value'],detail['unit'])==('2.75','percent')
    else:
        assert not lab.rows('validated') and lab.get()[0]==404
        assert ('BUDGET' if budget==1 else 'NUMBER') in row['error']
    lab.run()
    assert conn.request.call_count==calls
