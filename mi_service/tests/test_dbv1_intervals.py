"""DB v1 vertical slices with synthetic calendar, real ingest and authenticated reads."""
import pytest

import test_dbv1
from test_dbv1 import D, FRI, MON, PRICES, Lab, bar, clock, shift
from test_dbv1_pattern import PATH, SHAPE, load, minutes, search
from mi_service.dbv1.pattern import refresh
from mi_service.store import decode, digest


@pytest.fixture
def lab(tmp_path, monkeypatch):
    config = test_dbv1.calendar()
    # Friday holiday makes Thursday the final session. The next week is still open.
    config['coverage']['to'] = '2026-12-18'
    config['sessions'] = [d for d in config['sessions'] if d['date'] != FRI]
    config['sessions'].append(dict(date='2026-12-18',open='09:00',close='15:30'))
    for i,d in enumerate(config['sessions']):
        d['sequence'] = i
    monkeypatch.setattr(test_dbv1,'calendar',lambda:config)
    db = Lab(tmp_path/'db')
    db.t = clock(D,'10:40')
    return db


def daily(lab):
    return [bar(d,100+i,SMA5=-1,MOM5=-1) for i,d in enumerate(lab.days)]


def test_all_intervals_refresh_replay_revision(lab):
    raw = daily(lab) + minutes(MON, SHAPE+[100]*3) + minutes(D, SHAPE)
    load(lab,raw)
    before = lab.rows('sets')
    prior = lab.read(PRICES,interval='1d',bars=1)
    profiles = {'1m':(30,15),'5m':(20,3),'1d':(20,5),'1w':(6,1)}
    assert lab.read(PATH,interval='1d')['indicators']['status']=='pending'
    assert lab.rows('sets')==before
    assert refresh(lab.store,lab.t)==dict.fromkeys(profiles,'created')
    assert lab.read(PRICES,interval='1d',bars=1)==prior
    counts = [len(lab.rows(k)) for k in ('bars','sets','raw')]
    assert counts[1]==len(before)+4
    load(lab,raw)
    assert refresh(lab.store,lab.t)==dict.fromkeys(profiles,'unchanged')
    assert counts==[len(lab.rows(k)) for k in ('bars','sets','raw')]
    old = {k:search(lab,interval=k,threshold=.1) for k in profiles}
    sets = {r['id']:r for r in lab.rows('sets')}
    for k,r in old.items():
        assert r['status']=='matched' and (r['window'],r['horizon'])==profiles[k]
        assert all(m['horizon']['end']<=r['query']['start'] for m in r['matches'])
        ind = r['indicators']
        assert ind['status']=='ready' and ind['source']=='computed'
        row = sets[ind['snapshot_id']]
        assert decode(row['inputs'])==ind['inputs'] and decode(row['indicators'])==ind['values']
        assert row['bar']==ind['inputs'][-1] and row['version']==ind['formula']
        assert ind['end']==r['query']['end'] and ind['ready_at']==lab.t
        inputs = sorted((b for b in lab.rows('bars') if r['query']['start']<=b['start']
                         and b['end']<=ind['end'] and b['interval']==r['coverage']['raw_interval']),
                        key=lambda b:b['end'])
        assert digest([b['id'] for b in inputs])==r['query']['input_hash']
        chart = lab.read(PRICES,interval=k,bars=r['window'])
        assert not chart['gaps'] and chart['input_hash']==r['query']['input_hash']
        assert [bid for p in chart['points'] for bid in p['input_ids']]==r['query']['input_ids']
        status,headers,png = lab.get(PRICES,interval=k,bars=r['window'],format='png')
        from png_check import decode_rgb
        assert status==200 and decode_rgb(png)[0]==320
        assert headers['X-Data-Version']==chart['version'] and headers['X-Data-Inputs']==chart['input_hash']
    assert old['1w']['query']['end']==clock('2026-12-10','15:30')
    assert old['1d']['indicators']['values']==dict(SMA5=f'{97+len(lab.days)}.00000000',MOM5='5.00000000')
    assert old['1w']['indicators']['values']['MOM5']=='24.00000000'
    assert old['1m']['indicators']['values']['SMA5']==f'{SHAPE[-1]}.00000000'
    assert old['5m']['indicators']['values']['MOM5']==f'{SHAPE[-1]-SHAPE[-6]}.00000000'
    mixed = search(lab,context='1m,1d,1w')
    assert mixed['matches']==old['5m']['matches']
    assert all(v['indicators']==old[k]['indicators'] for k,v in mixed['context'].items())

    at = lab.t
    lab.t = shift(at,10)
    load(lab,[bar('2026-12-10',999,revision='v2'),
              minutes(D, SHAPE[:-1]+[500], revision='v2')[-1]],'revision')
    for k in profiles:
        assert search(lab,interval=k,threshold=.1)['indicators']['status']=='pending'
    lab.t = shift(at,20)
    assert refresh(lab.store,lab.t)==dict.fromkeys(profiles,'created')
    for k,r in old.items():
        assert search(lab,interval=k,threshold=.1,as_of=at)==r
        assert search(lab,interval=k,threshold=.1,as_of=shift(at,10))['indicators']['status']=='pending'
        new = search(lab,interval=k,threshold=.1)
        assert new['query']['input_hash']!=r['query']['input_hash']
        assert new['indicators']['values']!=r['indicators']['values']
        assert new['indicators']['snapshot_id']!=r['indicators']['snapshot_id']


def test_week_close_gap_and_warmup(lab):
    rows = daily(lab)
    load(lab,[r for r in rows if r['date']!='2026-12-09'])
    assert search(lab,interval='1w')['status']=='stale'
    assert search(lab,interval='1d')['status']=='insufficient'
    refresh(lab.store,lab.t)
    ind = search(lab,interval='1d')['indicators']
    assert ind['status']=='warmup' and ind['values']==dict(SMA5=None,MOM5=None)
    lab.t = clock(D,'15:30')
    assert search(lab,interval='1d')['status']=='stale'
    load(lab,[bar(D,999),bar('2026-12-09',250)],'fill')
    week = search(lab,interval='1w')
    assert week['query']['end']==clock('2026-12-10','15:30')
    last = lab.read(PRICES,interval='1w',bars=1)['points'][0]
    assert last['end']==week['query']['end'] and len(last['input_ids'])==4
    assert search(lab,interval='1d')['query']['end']==lab.t
    lab.t = clock('2026-12-18','15:29')
    assert search(lab,interval='1w')['query']==week['query']
    lab.t = clock('2026-12-18','15:30')
    assert search(lab,interval='1w')['status']=='stale'
    load(lab,[bar('2026-12-18',550)],'final')
    assert search(lab,interval='1w')['query']['end']==lab.t
    assert search(lab,interval='1w',as_of=clock(D,'15:30'))==week


def test_minute_defaults_and_scope(lab):
    load(lab,minutes(D,SHAPE[:-1]+[555]))
    r = lab.read(PATH,interval='1m')
    assert r['threshold']==.6 and r['coverage']['complete']==100
    assert search(lab,interval='1m',threshold=0)['status']=='no_match'
    for k in ('1d','1w'):
        assert lab.read(PATH,interval=k,code=404)['status']=='no_data'
    assert search(lab,interval='1m',window=12,horizon=2)['window']==12
    for bad in [dict(window=2),dict(horizon=0),dict(context='1m,1m'),dict(context='5m'),
                dict(context='1h'),dict(SMA5=1)]:
        assert search(lab,code=400,**bad)['error_code']=='BAD_REQUEST'


def test_backfill_is_never_live(lab):
    lab.pages = dict(kis=[[bar(MON,123,published_at=clock(MON,'15:30'),version_verified=True)]])
    lab.run(mode='backfill')
    assert lab.rows('bars')[0]['origin']=='reconstructed'
    assert search(lab,interval='1d',code=404)['status']=='no_data'
    assert refresh(lab.store,lab.t)['1d']=='no_data'


@pytest.mark.parametrize('mismatch', [None, 'close', 'basis', 'symbol', 'date'])
def test_approved_archive_publication_cutoff(lab, mismatch):
    from mi_service.dbv1.adapters import Approved

    records = daily(lab)
    late = bar(MON,777,revision='correction')
    records.append(late)
    proofs = {digest(r):dict(original_version=True,evidence_id=f'p{i}',
                            published_at=lab.t if r is late else clock(r['date'],'15:30'))
              for i,r in enumerate(records)}
    if mismatch:
        # A proof for the original must not authorize different normalized fields.
        edits = dict(close=dict(high=999,close=999), basis=dict(basis='adjusted'),
                     symbol=dict(symbol='005930'), date=dict(date=MON))
        original = records[-2]
        if mismatch == 'close':
            records[-2] = dict(original, original=original, **edits[mismatch])
        else:
            changed = dict(original, **edits[mismatch])
            proofs[digest(changed)] = proofs.pop(digest(original))
            records[-2] = dict(original, original=changed)
    page = dict(records=records,sha256=digest(records),provider='KIS',receipt_verified=True,proofs=proofs)
    lab.pages = dict(kis=[])
    req = lab.body(mode='backfill')
    req.pop('idempotency_key')
    adapter = Approved(dict(request=req,pages=dict(kis=[page]),max_requests=0,max_units=0),{})
    lab.pages['kis'].append(adapter.fetch('kis',req,1)[0])
    lab.run(mode='backfill')
    q = dict(interval='1d',origin='reconstructed',availability='published')
    past = shift(lab.t,-60)
    previous = search(lab,as_of=past,**q)
    if mismatch:
        assert previous['status']=='stale' and previous['coverage']['invalid']==1
        assert not previous['matches'] and 'indicators' not in previous
        assert refresh(lab.store,lab.t,'reconstructed')['1d']=='stale'
        return
    assert previous['retrospective'] and previous['status']=='matched'
    assert previous['query']['written_through']>past
    assert search(lab,interval='1d',code=404)['status']=='no_data'
    assert refresh(lab.store,lab.t,'reconstructed')['1d']=='created'
    assert search(lab,as_of=past,**q)==previous
    current = search(lab,**q)
    assert current['indicators']['status']=='ready'
    assert previous['query']['input_hash']!=current['query']['input_hash']
    assert search(lab,availability='published',code=400)['error_code']=='BAD_REQUEST'


@pytest.mark.parametrize('intraday', [True, False])
def test_final_receipt_revision_and_indicator_readiness(lab, intraday):
    if intraday:
        intervals = ('1m','5m')
        final = clock(D,'15:20')
        rows = minutes(D,[100]*56+SHAPE)
        correction = minutes(D,[100]*56+SHAPE[:-1]+[350],revision='v2')[-1]
    else:
        intervals = ('1d','1w')
        friday = '2026-12-18'
        final = clock(friday,'15:30')
        rows = daily(lab)+[bar(D,250),bar(friday,255)]
        correction = bar(friday,350,revision='v2')

    lab.t = shift(final,-60)
    load(lab,rows[:-1])
    lab.t = shift(final,2)
    load(lab,rows[-1:],'arrived')
    for k in intervals:
        assert search(lab,interval=k,as_of=final)['status']=='stale'
        assert search(lab,interval=k)['indicators']['status']=='pending'
    lab.t = shift(final,3)
    refresh(lab.store,lab.t)
    before = shift(final,300)
    lab.t = before
    if intraday:
        load(lab,minutes(D,[999]*77,revision='auction')[-5:],'auction')
    original = {k:search(lab,interval=k) for k in intervals}
    for r in original.values():
        assert r['query']['end']==final and r['query']['written_through']==shift(final,2)
        assert r['indicators']['ready_at']==shift(final,3)
        assert r['indicators']['status']=='ready'

    lab.t = shift(final,360)
    load(lab,[correction],'revision')
    pending = {k:search(lab,interval=k) for k in intervals}
    lab.t = shift(final,361)
    refresh(lab.store,lab.t)
    for k,old in original.items():
        assert search(lab,interval=k,as_of=before)==old
        assert search(lab,interval=k,as_of=shift(final,359))['query']==old['query']
        assert search(lab,interval=k,as_of=shift(final,360))==pending[k]
        assert pending[k]['indicators']['status']=='pending'
        current = search(lab,interval=k)
        assert current['query']==pending[k]['query']
        assert current['query']['input_hash']!=old['query']['input_hash']
        assert current['indicators']['ready_at']==lab.t
        assert current['indicators']['snapshot_id']!=old['indicators']['snapshot_id']
        assert current['indicators']['values']!=old['indicators']['values']
