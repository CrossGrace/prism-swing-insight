"""Synthetic private files only. Use the actual HTTP handler and SQLite storage."""
import pytest

import test_dbv1
from test_dbv1 import A, D, FRI, Lab, PRICES, T, TODAY, clock, shift
from test_dbv1_pattern import PATH
from mi_service.dbv1.bls_cpi import sha
from mi_service.dbv1.core import Fault
from mi_service.dbv1.kis_receipt import import_page
from mi_service.dbv1.pattern import refresh
from mi_service.store import decode, digest, encode

SEEN = shift(T,-60)


def capture(path, price=20, seen=SEEN, *, symbol=A, basis='unadjusted', date=FRI, flag='N', week=False, edits=None):
    path.mkdir()

    def put(name, payload):
        data = encode(payload).encode()
        if name=='page-01.json':
            data += b'\n'  # Distinguish the wire hash from the canonical hash.
        file = path/name
        file.write_bytes(data)
        file.chmod(0o600)
        return sha(data)

    row = dict(stck_bsop_date=date.replace('-',''),stck_oprc='15',stck_hgpr='30',
               stck_lwpr='10',stck_clpr=str(price),acml_vol='100',
               flng_cls_code='00',prtt_rate='0.00',mod_yn=flag)
    rows = [row]
    if week:
        rows.extend(dict(row,stck_bsop_date=f'202612{i:02}') for i in range(10,6,-1))
    for index, changes in (edits or {}).items():
        rows[index].update(changes)
    body = dict(rt_cd='0',msg_cd='MCA00000',output1=dict(stck_shrn_iscd=symbol),output2=rows)
    rec = dict(id=1,phase='daily_market_data',http=200,provider_code='MCA00000',
               requested_at=shift(seen,-1),received_at=seen,start='2026-12-07' if week else date,end=date,
               rows=len(rows),sha256=put('page-01.json',body))
    result = dict(status='capture_complete_calendar_validation_pending',pages=1,
                  symbol=A,basis=basis,cutoff_close_day=date)
    return dict(page=1,collector=put('collect.py','synthetic'),journal=put('receipts.jsonl',rec),
                result=put('result.json',result),symbol=A,FID_ORG_ADJ_PRC='1')


def setup_db(tmp_path, monkeypatch, pins):
    cfg = test_dbv1.calendar()
    cfg.update(kis_receipts=pins)
    cfg['coverage']['to']='2026-12-18'
    cfg['sessions'].append(dict(date='2026-12-18',sequence=len(cfg['sessions']),open='09:00',close='15:30'))
    monkeypatch.setattr(test_dbv1,'calendar',lambda:cfg)
    return Lab(tmp_path/'db')


def test_prospective_revision(tmp_path, monkeypatch):
    a,b,c = [tmp_path/name for name in ('a','b','c')]
    lab = setup_db(tmp_path,monkeypatch,[capture(a,week=True),capture(b,21,shift(T,5)),capture(c,22)])
    def read(at):
        return lab.read(PATH,origin='receipt',interval='1w',as_of=at)

    assert import_page(lab.store,a,1)['inserted']==5
    assert import_page(lab.store,a,1)['duplicates']==5
    assert lab.read(PATH,origin='receipt',interval='1w',as_of=SEEN,code=404)['status']=='no_data'
    old = read(T)
    assert old['latest']['end']==clock(FRI,'15:30') and old['indicators']['status']=='pending'
    lab.t = shift(T,1)
    refresh(lab.store,lab.t,'receipt')
    ready = read(lab.t)
    assert ready['indicators']['status']=='warmup'
    assert read(T)==old
    with pytest.raises(Fault,match='RECEIPT_CONFLICT'):
        import_page(lab.store,c,1)
    with pytest.raises(Fault,match='RECEIPT_CLOCK'):
        import_page(lab.store,b,1)
    lab.t = shift(T,6)
    assert import_page(lab.store,b,1)['inserted']==1
    assert read(shift(T,5))['latest']==old['latest']
    new = read(lab.t)
    assert new['latest']!=old['latest'] and new['indicators']['status']=='pending'
    lab.t = shift(T,7)
    refresh(lab.store,lab.t,'receipt')
    assert read(lab.t)['indicators']['snapshot_id']!=ready['indicators']['snapshot_id']
    assert read(shift(T,1))==ready
    assert len(lab.rows('raw'))==len(lab.rows('bars'))==6
    assert len(lab.rows('runs'))==2
    assert all(r['published'] is None and r['origin']=='receipt' for r in lab.rows('raw'))
    for origin,opts in [('live',{}),('reconstructed',dict(availability='published'))]:
        assert lab.read(PATH,interval='1w',origin=origin,code=404,**opts)['status']=='no_data'
    for path in (TODAY,PRICES):
        assert lab.get(path,origin='receipt')[0]==400
    for q in [dict(interval='1m'),dict(context='5m'),dict(availability='published'),
              dict(symbol='005930'),dict(receipt_verified='true')]:
        assert lab.get(PATH,**(dict(interval='1d',origin='receipt')|q))[0]==400


@pytest.mark.parametrize('file',['collect.py','receipts.jsonl','result.json','page-01.json'])
def test_tamper_even_on_replay(tmp_path,monkeypatch,file):
    path = tmp_path/'capture'
    lab = setup_db(tmp_path,monkeypatch,[capture(path)])
    import_page(lab.store,path,1)
    with (path/file).open('ab') as out:
        out.write(b' ')
    with pytest.raises(Fault,match='WIRE_HASH|UNTRUSTED_CAPTURE'):
        import_page(lab.store,path,1)
    assert len(lab.rows('bars'))==1


@pytest.mark.parametrize('invalid',[dict(symbol='005930'),dict(basis='adjusted'),dict(flag='Y'),
                                  dict(date=D),dict(date='2026-12-12'),dict(price=31)])
def test_reject_even_if_pinned(tmp_path,monkeypatch,invalid):
    path = tmp_path/'capture'
    lab = setup_db(tmp_path,monkeypatch,[capture(path,**invalid)])
    with pytest.raises(Fault):
        import_page(lab.store,path,1)
    assert not lab.rows('runs') and not lab.rows('bars')


def test_no_self_attestation(tmp_path):
    lab = Lab(tmp_path/'db')
    path = tmp_path/'capture'
    lab.store.config['kis_receipts'] = [capture(path)]
    with pytest.raises(Fault,match='RECEIPT_DISABLED'):
        import_page(lab.store,path,1)
    assert not lab.rows('raw')


def test_page_specific_receipts(tmp_path,monkeypatch):
    path, other = tmp_path/'archive', tmp_path/'other'
    pin = capture(path)
    capture(other,seen=shift(SEEN,10),date='2026-12-10')
    journal = path/'receipts.jsonl'
    second = decode((other/'receipts.jsonl').read_bytes())
    second['id'] = 2
    with journal.open('a') as out:
        out.write('\n'+encode(second))
    (other/'page-01.json').rename(path/'page-02.json')
    result = path/'result.json'
    result.write_text(encode(decode(result.read_bytes()) | dict(pages=2)))
    pin.update(journal=sha(journal.read_bytes()),result=sha(result.read_bytes()))
    lab = setup_db(tmp_path,monkeypatch,[pin,pin | dict(page=2)])
    for page in (2,1):
        import_page(lab.store,path,page)
    assert {r['page']:r['received'] for r in lab.rows('pages')}=={1:SEEN,2:shift(SEEN,10)}
    assert {r['end'][:10]:r['available'] for r in lab.rows('bars')}=={FRI:SEEN,'2026-12-10':shift(SEEN,10)}


def test_receipt_quarantine_lineage_and_gap(tmp_path,monkeypatch):
    path = tmp_path/'mixed'
    pin = capture(path,week=True,edits={2:dict(flng_cls_code='02')})
    lab = setup_db(tmp_path,monkeypatch,[pin])
    result = import_page(lab.store,path,1)
    assert (result['inserted'],result['quarantined'],result['duplicates'])==(4,1,0)
    assert import_page(lab.store,path,1)==result | dict(inserted=0,duplicates=4)
    assert len(lab.rows('raw'))==len(lab.rows('inputs'))==5
    wire = (path/'page-01.json').read_bytes()
    responses = {r['sha']:r['payload'] for r in lab.rows('responses')}
    assert responses[sha(wire)].encode()==wire
    assert lab.rows('pages')[0]['sha']==digest(decode(wire))
    run, = lab.rows('runs')
    assert run['status']=='PARTIAL' and decode(run['request'])['receipt']['sha256']==sha(wire)
    mark, = [b for b in lab.rows('bars') if not b['confirmed']]
    assert mark['ohlcv'] is None and mark['end']==clock('2026-12-09','15:30')
    raw, = [r for r in lab.rows('raw') if r['id']==mark['id']]
    assert decode(raw['body'])==decode(wire)['output2'][2]
    q, = lab.rows('quality')
    assert (q['run'],q['target'],q['error'])==(run['id'],'2026-12-09','KIS_FLNG_02')
    assert decode(q['metrics'])==dict(raw_id=mark['id'],row_sha256=raw['hash'],page=1,wire_sha256=sha(wire))
    w = lab.read(PATH,origin='receipt',interval='1w')
    assert w['status']=='stale' and w['coverage']['complete']==0 and 'indicators' not in w
    assert w['coverage']['raw_rows']==4 and w['matches']==[]


@pytest.mark.parametrize('invalid',[
    {2:dict(flng_cls_code='03')}, {2:dict(flng_cls_code='02',stck_clpr='31')},
    {2:dict(flng_cls_code='02',mod_yn='Y')}, {2:dict(flng_cls_code='02',prtt_rate='1.00')},
    {2:dict(flng_cls_code='02',stck_bsop_date='20261210')},
    {2:dict(flng_cls_code='02'),4:dict(acml_vol='0')},
    {2:dict(flng_cls_code='02'),4:dict(revl_issu_reas='unknown')},
])
def test_bad_mixed_page_is_atomic(tmp_path,monkeypatch,invalid):
    path = tmp_path/'bad'
    lab = setup_db(tmp_path,monkeypatch,[capture(path,week=True,edits=invalid)])
    with pytest.raises(Fault):
        import_page(lab.store,path,1)
    assert all(not lab.rows(k) for k in ('runs','raw','pages','quality','bars','inputs','responses'))


def test_quarantine_shadows_only_after_write(tmp_path,monkeypatch):
    a,b,c,d = [tmp_path/name for name in 'abcd']
    flagged = {0:dict(flng_cls_code='02')}
    lab = setup_db(tmp_path,monkeypatch,[
        capture(a,week=True),capture(b,seen=shift(T,1),edits=flagged),
        capture(c,seen=shift(T,3)),capture(d,edits=flagged)])
    def week(t):
        return lab.read(PATH,origin='receipt',interval='1w',as_of=t)

    import_page(lab.store,a,1)
    refresh(lab.store,T,'receipt')
    old = week(T)
    with pytest.raises(Fault,match='RECEIPT_CONFLICT'):
        import_page(lab.store,d,1)
    assert not lab.rows('quality')
    lab.t = shift(T,2)
    result = import_page(lab.store,b,1)
    assert result['quarantined']==1 and result['inserted']==0
    assert week(shift(T,1))['latest']==old['latest']
    gap = week(lab.t)
    assert gap['status']=='stale' and 'indicators' not in gap
    assert refresh(lab.store,lab.t,'receipt')['1w']=='stale'
    lab.t = shift(T,4)
    import_page(lab.store,c,1)
    assert week(lab.t)['indicators']['status']=='pending'
    assert week(lab.t)['latest']['input_hash']!=old['latest']['input_hash']
    assert week(shift(T,2))==gap and week(T)==old


def test_daily_query_and_indicators_restart_after_exclusion(tmp_path,monkeypatch):
    path = tmp_path/'mixed'
    edits = {1:dict(stck_bsop_date='20261215'),
             2:dict(stck_bsop_date='20261214',flng_cls_code='02'),
             3:dict(stck_bsop_date='20261211'),4:dict(stck_bsop_date='20261210')}
    pin = capture(path,date='2026-12-16',week=True,edits=edits)
    lab = setup_db(tmp_path,monkeypatch,[pin])
    import_page(lab.store,path,1)
    refresh(lab.store,T,'receipt')
    day = lab.read(PATH,origin='receipt',interval='1d',window=3)
    assert day['coverage']['complete']==4 and day['status']=='insufficient'
    assert day['query'] is None and day['matches']==[]
    assert day['indicators']['status']=='warmup'
    assert day['indicators']['inputs']==[r['id'] for r in sorted(lab.rows('bars'),key=lambda b:b['end'])
                                        if r['end'][:10] in ('2026-12-15','2026-12-16')]
