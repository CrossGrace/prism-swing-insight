"""Synthetic private files only. Use the actual HTTP handler and SQLite storage."""
import pytest

import test_dbv1
from test_dbv1 import A, D, FRI, Lab, PRICES, T, TODAY, clock, shift
from test_dbv1_pattern import PATH
from mi_service.dbv1.bls_cpi import sha
from mi_service.dbv1.core import Fault
from mi_service.dbv1.kis_receipt import import_page
from mi_service.dbv1.pattern import refresh
from mi_service.store import encode

SEEN = shift(T,-60)


def capture(path, price=20, seen=SEEN, *, symbol=A, basis='unadjusted', date=FRI, flag='N', week=False):
    path.mkdir()

    def put(name, payload):
        data = encode(payload).encode()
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
    assert read(SEEN)['status']=='no_data'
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
        assert lab.read(PATH,interval='1w',origin=origin,**opts)['status']=='no_data'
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
    from mi_service.store import decode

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
