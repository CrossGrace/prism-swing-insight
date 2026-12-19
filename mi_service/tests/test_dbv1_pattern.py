"""Synthetic KIS minutes through the DB v1 writer and authenticated GET parser."""
from urllib.parse import urlencode

import pytest

from test_dbv1 import A, B, D, FRI, MON, PRICES, Lab, bar, clock, shift

PATH = '/api/pattern/search'
CUTOFF = clock(D, '10:40')
SHAPE = [100 + (7*i % 13) for i in range(20)]


def minutes(day, closes, **fields):
    return [bar(day, value, interval='1m', start=shift(clock(day,'09:00'), (5*i+j)*60), **fields)
            for i,value in enumerate(closes) for j in range(5)]


def load(lab, rows, key='one'):
    lab.pages = dict(kis=[rows])
    lab.run(key)


def search(lab, **kw):
    return lab.read(PATH, **(dict(interval='5m',threshold=0.01) | kw))


@pytest.fixture
def db(tmp_path):
    lab = Lab(tmp_path/'db')
    lab.t = CUTOFF
    return lab


def test_search_and_cutoff(db):
    history = minutes(FRI, SHAPE+[101]*3)
    load(db, history + history[:1] + minutes(MON, SHAPE+[105]*3) + minutes(D, SHAPE))
    counts = [len(db.rows(name)) for name in ('bars','sets','raw')]
    result = search(db)
    assert result['status']=='matched' and result['lane']=='fixture'
    assert result['coverage']['eligible']==2
    assert result['coverage']['incomplete']>0
    assert [m['start'] for m in result['matches']]==[clock(FRI,'09:00'),clock(MON,'09:00')]
    assert all(m['distance']==0 and m['horizon']['end']<=result['query']['start']
               for m in result['matches'])
    assert search(db,limit=1)['matches']==result['matches'][:1]
    assert [len(db.rows(name)) for name in ('bars','sets','raw')]==counts
    assert db.read(PRICES,interval='1m',bars=1)['points'][0]['end']==CUTOFF
    assert search(db,as_of=shift(CUTOFF,-1),code=404)['matches']==[]
    db.t = shift(CUTOFF,300)
    later = minutes(D, SHAPE+[300])[-5:]
    load(db, later + minutes(FRI,[999],revision='late')[:5], 'later')
    assert search(db,as_of=CUTOFF)==result
    assert search(db)['query']['end']==db.t


@pytest.mark.parametrize('history,reason', [
    (list(reversed(SHAPE))+[100]*3,'no_match'),
    ([100]*23,'insufficient'),
    (SHAPE+[100]*2,'insufficient'),
])
def test_do_not_force_nearest(db,history,reason):
    load(db,minutes(MON,history)+minutes(D,SHAPE))
    r=search(db)
    assert r['status']==reason and not r['matches']
    assert r['coverage']['constant']==int(len(set(history))==1)


def test_gap_duplicate_bad_volume_and_stale(db):
    rows=minutes(MON,SHAPE+[102]*3)
    rows.pop(12)
    rows+=minutes(FRI,SHAPE+[102]*3)
    rows[-1]['volume']=0
    rows+=minutes(D,SHAPE)+minutes(D,[321],revision='conflict')[:1]
    load(db,rows)
    result=search(db)
    assert result['coverage']['invalid']==2
    assert result['status']=='insufficient' and not result['matches']
    db.t=shift(CUTOFF,300)
    assert search(db)['status']=='stale'


def test_gap_and_overnight_are_not_history(db):
    rows=minutes(MON,SHAPE+[102]*3)
    rows.pop(101)
    load(db,minutes(FRI,SHAPE[:12])+rows+minutes(D,SHAPE))
    r=search(db)
    assert r['status']=='insufficient' and r['coverage']['eligible']==0


def test_identical_overlapping_matches(db):
    load(db,minutes(MON,[100,101]*24)+minutes(D,[100,101]*10))
    r=search(db)
    assert r['coverage']['within_threshold']==13
    assert len(r['matches'])==2
    assert r['matches'][0]['horizon']['end']<=r['matches'][1]['start']


def test_constant_query_and_route(db):
    load(db,minutes(D,[123]*20))
    assert search(db)['status']=='constant_query'
    for bad in [dict(symbol=B),dict(origin='reconstructed'),dict(interval='1h'),
                dict(threshold='nan'),dict(limit=101),dict(format='png'),dict(as_of=shift(CUTOFF,1))]:
        assert search(db,code=400,**bad)['error_code']=='BAD_REQUEST'
    assert search(db,as_of=clock('2026-12-12'),code=404)['error_code']=='NOT_SESSION'
    path=PATH+'?'+urlencode(dict(symbol=A,as_of=CUTOFF,interval='5m',threshold=.5))
    assert db.http(path,key='write')[0]==403
    assert db.http(path+'&threshold=.6')[0]==400
    assert db.http(path)[1]['X-Data-Status']=='constant_query'
    assert db.read(PRICES,interval='5m')['count']==20
    assert db.read(PRICES,interval='1h',code=400)['error_code']=='BAD_REQUEST'


def test_other_stock_and_day_are_not_merged(db):
    db.pages=dict(kis=[minutes(MON,SHAPE+[110]*3,symbol=B)+minutes(D,SHAPE)+[bar(FRI)]])
    db.run(symbols=[A,B])
    assert search(db)['coverage']['minutes']==100
    assert search(db)['status']=='insufficient'
    assert db.read(PRICES,symbol=B,interval='1m',as_of=CUTOFF,code=404)['error_code']=='NO_DATA'


def test_revision_time_and_closed_bar_boundary(db):
    load(db,minutes(MON,SHAPE+[101]*3)+minutes(D,SHAPE))
    first=search(db)
    db.t=shift(CUTOFF,61)
    load(db,minutes(MON,[250],revision='v2')[-1:]+minutes(D,SHAPE+[250])[100:101],'v2')
    assert search(db,as_of=CUTOFF)==first
    latest=search(db)
    assert latest['query']==first['query']
    assert latest['status']=='no_match'


def test_no_overlap_with_current_query(db):
    db.t=clock(D,'12:30')
    load(db,minutes(D,SHAPE+[100]*2+SHAPE))
    assert search(db)['status']=='insufficient'


def test_threshold_boundary(db):
    history=SHAPE.copy()
    history[1]+=4
    load(db,minutes(MON,history+[100]*3)+minutes(D,SHAPE))
    result=search(db,threshold=2)
    distance=result['matches'][0]['distance']
    assert search(db,threshold=distance)['status']=='matched'
    assert search(db,threshold=distance-1e-6)['status']=='no_match'


def test_no_data_and_missing_threshold(db):
    assert search(db,code=404)['status']=='no_data'
    assert db.read(PATH,code=400,interval='5m')['error_code']=='BAD_REQUEST'


def test_instrument_basis_and_confirmation(db):
    rows=minutes(MON,SHAPE+[102]*3)
    rows[0]['basis']='adjusted'
    rows[1]['confirmed']=False
    rows[2]['high']=0
    load(db,rows+minutes(D,SHAPE))
    assert len(db.rows('bars'))==212
    assert search(db)['status']=='insufficient'


def test_calendar_delayed_open_and_short_session(tmp_path,monkeypatch):
    import test_dbv1
    config=test_dbv1.calendar()
    for day in config['sessions']:
        if day['date']==MON:
            day.update(close='13:00')
        if day['date']==D:
            day.update(open='10:00',close='16:30')
    monkeypatch.setattr(test_dbv1,'calendar',lambda:config)
    lab=Lab(tmp_path/'db')
    lab.t=clock(D,'11:40')
    later=minutes(D,SHAPE)
    for r in later:
        r['start']=shift(r['start'],3600)
    load(lab,minutes(MON,SHAPE+[105]*3)+later)
    result=search(lab)
    assert result['status']=='insufficient'
    assert result['query']['start']==clock(D,'10:00')
    assert result['coverage']['unsupported_sessions']==[MON]


def test_stumpy_reference(db):
    stumpy=pytest.importorskip('stumpy', reason='Optional scientific reference, see PATTERN.md')
    import numpy as np
    history=SHAPE.copy()
    history[1]+=4
    load(db,minutes(MON,history+[100]*3)+minutes(D,SHAPE))
    distance=search(db,threshold=2)['matches'][0]['distance']
    reference=stumpy.mass(np.array(SHAPE,dtype=float),np.array(history,dtype=float))[0]/np.sqrt(20)
    assert distance==pytest.approx(reference,abs=1e-8)


@pytest.mark.parametrize('arrival', ['on_time', 'missing', 'late'])
def test_final_continuous_boundary(db, arrival):
    complete = arrival == 'on_time'
    final = clock(D, '15:20')
    db.t = clock(D, '15:15')
    # Keep a valid earlier query and a prior date's final bar to catch fallback.
    today = minutes(D, [100]*56 + SHAPE)
    load(db, minutes(MON, SHAPE+[101]*3) + minutes(MON, [101]*76)[-5:] + today[-105:-5])
    previous = search(db)
    assert previous['query']['end'] == db.t

    db.t = final
    if complete:
        load(db, today[-5:], 'final')
    reference = search(db)
    assert search(db, as_of=shift(final, -1))['query'] == previous['query']
    if complete:
        assert reference['status'] == 'matched'
        assert reference['query']['end'] == final
    else:
        assert reference['status'] == 'stale' and reference['expected_end'] == final

    db.t = clock(D, '15:25')
    late = minutes(D, [999]*77, revision='late')
    load(db, late[-10:] if arrival == 'late' else late[-5:], 'auction')
    assert db.read(PRICES, interval='1m', bars=1)['points'][0]['end'] == db.t
    db.t = clock(D, '18:00')
    for at in ('15:24', '15:25', '15:30', '18:00'):
        result = search(db, as_of=clock(D, at))
        assert result['as_of'] == clock(D, at)
        assert result['cutoff'] == result['expected_end'] == final
        if arrival == 'late' and at >= '15:25':
            assert result['query']['end'] == final
            assert result['query']['written_through'] == clock(D,'15:25')
            assert result['coverage']['minutes'] == reference['coverage']['minutes'] + 5
        else:
            for field in ('status', 'query', 'matches', 'coverage'):
                assert result[field] == reference[field]
