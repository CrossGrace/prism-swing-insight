import pytest

from test_dbv1 import MON, T, Lab, clock, news, shift


def test_event_tracks(tmp_path):
    lab = Lab(tmp_path/'db')
    lab.t = clock(MON,'15:30')
    event = dict(event_id='production',subject='생산량',event_at=clock(MON,'13:00'))
    lab.pages = dict(macro=[[news('first',**event),news('duplicate',**event),
        news('unique',**event,value='3',unit='pct',comparison='yoy'),
        news('correction',**event,value='4',unit='pct',comparison='yoy',revision='corrected'),
        news('future',event_at=shift(lab.t,1))]])

    def group(answer):
        facts = lab.answers[-1]['facts']
        ids = [f['id'] for f in facts]
        values = [f['id'] for f in facts if f['value'] is not None]
        claim = answer['claims'][0] | dict(text='생산량',fact_ids=ids,value_refs=values,
                                          omission_reason='same_event')
        return answer | dict(claims=[claim],conflicts=[values])

    lab.change = group
    lab.run()
    assert 'FUTURE' in {q['error'] for q in lab.rows('quality')}
    assert len(lab.rows('raw'))==4 and len(lab.rows('evidence'))==8
    detail, = lab.read()['blocks']
    lab.t = T
    q = {'from':MON,'track':'historical'}
    history, = lab.read(**q)['blocks']
    for block in (detail,history):
        claim, = block['claims']
        assert claim['text']=='생산량' and block['conflict_count']==1
        assert {(d['value'],d['unit'],d['comparison'],d['revision'],d['event_at'])
                for d in claim['details'] if d['value'] is not None}=={
                    (str(i),'pct','yoy',rev,clock(MON,'13:00')) for i,rev in [(3,'v1'),(4,'corrected')]}
        assert len(claim['fact_ids'])==4 and 'future' not in str(block)
        assert len(claim['details'])==(3 if block is history else 4)
        assert 'duplicate' not in str(block)
    md = lab.get(format='markdown',**q)[2].decode()
    assert md.count('생산량')==1 and 'corrected' in md and 'future' not in md


@pytest.mark.parametrize('fault', ['fake','number','omitted'])
def test_refuse_bad_publication(tmp_path,fault):
    lab = Lab(tmp_path/'db')
    lab.pages = dict(company=[[news()]])
    lab.run()
    first = lab.read()['snapshot_ids']
    lab.t = shift(T,60)
    lab.pages = dict(company=[[news('new',value='4',unit='pct')]])
    def corrupt(answer):
        claim = answer['claims'][0]
        if fault=='fake':
            claim['fact_ids'] = ['unknown']
        elif fault=='number':
            claim['text'] = '99 pct'
        else:
            answer['claims'].pop()
        return answer
    lab.change = corrupt
    assert lab.run('bad')['status']=='PARTIAL'
    assert lab.read()['snapshot_ids']==first and len(lab.rows('summaries'))==1
