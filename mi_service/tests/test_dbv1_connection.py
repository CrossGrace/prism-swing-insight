"""Opt-in WSL archive reader and pinned receipt update, with no external traffic."""
from test_dbv1 import POST, PRICES, T, TODAY, A, shift
from test_dbv1_receipt import capture, setup_db, PATH
from mi_service.store import connect, put


def test_update_and_read(tmp_path, monkeypatch):
    path = tmp_path/'capture'
    lab = setup_db(tmp_path, monkeypatch, [capture(path, week=True)])
    lab.server.reference_root = lab.root
    lab.receipt_batch = dict(directory=str(path), pages=[1])
    lab.pages = {'kis': []}
    assert lab.http(POST, lab.body(mode='backfill'))[0] == 403
    result = lab.run(mode='backfill')
    assert result['status'] == 'SUCCEEDED' and result['receipts']['inserted']==5
    assert lab.run(mode='backfill')['owner'] == 1
    assert not lab.calls and not lab.answers
    assert lab.get(PRICES)[0] == 404
    assert lab.get(PRICES, origin='receipt', as_of=shift(T,-1))[0] == 404
    data = lab.read(PRICES, origin='receipt', indicators='SMA5')
    assert data['count'] == 5 and data['points'][-1]['indicators']['SMA5'] == '20.00000000'
    assert lab.get(PRICES, origin='receipt', format='png')[2].startswith(b'\x89PNG')
    assert lab.read(PATH, origin='receipt', interval='1d')['coverage']['complete'] == 5
    assert lab.get(TODAY, origin='receipt')[0] == 400


def test_reference_only(tmp_path, monkeypatch):
    lab = setup_db(tmp_path, monkeypatch, [])
    monkeypatch.setattr('mi_service.store.now',lambda:T)
    with connect(lab.root, write=True) as db, db:
        for entity,content in [('KR.'+A,[dict(id='company',summary='Company text')]),
                               ('GLOBAL',dict(items=[dict(id='macro',text='Macro text')]))]:
            put(db,'summary',entity,'2026-12-11','DAILY','v1','fixture',T,T,dict(content=content))
    assert lab.get(origin='reference')[0] == 400
    lab.server.reference_root = lab.root
    q = {'from':'2026-12-11','origin':'reference'}
    assert lab.get(as_of=shift(T,-1),**q)[0] == 404
    assert lab.get()[0] == 404
    data = lab.read(**q)
    assert data['decisionEligible'] is False and data['retrospective']
    assert data['status']=='partial' and len(data['blocks'])==2
    code,_,md = lab.get(format='markdown',**q)
    assert code==200 and b'Company text' in md and b'Macro text' in md
    assert lab.get(PRICES,**q)[0]==400
    lab.t = shift(T,86400*30)
    assert lab.read(**q)['blocks']==data['blocks']
    assert lab.get(PRICES,origin='receipt')[0]!=200
    assert lab.get()[0]!=200


def test_update_rejects_wrong_pin(tmp_path, monkeypatch):
    lab = setup_db(tmp_path,monkeypatch,[capture(tmp_path/'approved')])
    capture(tmp_path/'other',price=21)
    lab.receipt_batch = dict(directory=str(tmp_path/'other'),pages=[1])
    lab.pages = {'kis': []}
    assert lab.run(mode='backfill')['status']=='FAILED'
    assert not lab.rows('bars')


def test_batch_rolls_back_and_rejects_future_bars(tmp_path, monkeypatch):
    path = tmp_path/'capture'
    lab = setup_db(tmp_path,monkeypatch,[capture(path)])
    lab.receipt_batch = dict(directory=str(path),pages=[1,2])
    lab.pages = {'kis': []}
    assert lab.run(mode='backfill')['status']=='FAILED'
    assert not lab.rows('bars')
    lab.receipt_batch['pages'] = [1]
    row = lab.run('early',mode='backfill',target_date='2026-12-11',cutoff_at='2026-12-11T01:00:00Z')
    assert 'RECEIPT_CUTOFF' in row['error']
    assert not lab.rows('bars')
