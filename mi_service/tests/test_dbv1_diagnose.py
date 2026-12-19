from mi_service.dbv1.diagnose import binding, probe
from mi_service.store import connect
from test_dbv1 import A, B, Lab, T, news, shift


def test_routes_and_gaps(tmp_path):
    lab = Lab(tmp_path/'db')
    legacy = tmp_path/'old'
    with connect(legacy,write=True,init='fixture'):
        pass
    old = probe(legacy,8000,A,T,legacy=True)
    assert old['routes']==['/v1/asof','/v1/indicators']
    assert lab.get()[0]==404
    assert probe(lab.root,8001,A,T)['live_detail'][A]['stage']=='collection'
    lab.pages = dict(company=[[news()]])
    lab.t = shift(T,60)
    fetch = lab.fetch
    lab.fetch = lambda *args: (*fetch(*args)[:-1], shift(T,-600))
    lab.run(cutoff_at=shift(T,-600))
    assert lab.get(as_of=T)[0]==404
    assert probe(lab.root,8001,A,T)['live_detail'][A]['reason']=='NOT_READY'
    diag = probe(lab.root,8001,A,lab.t)
    with lab.store.read() as db:
        runtime = binding(db,8001)
    assert runtime['db_id']==diag['db_id'] and runtime['address']==diag['configured_address']
    assert diag['db_id']!=old['db_id'] and diag['calendar']==lab.store.rev
    assert diag['last_receipt']==shift(T,-600) and diag['last_ready']==lab.t
    trace = diag['live_detail'][A]
    assert trace['snapshot']==lab.read()['snapshot_ids'][0]
    assert trace['evidence']==[dict(fact=lab.rows('facts')[0]['id'],raw=lab.rows('raw')[0]['id'])]
    assert lab.get(symbol=B)[0]==404
    lab.store.root = tmp_path/'missing'
    assert lab.get()[0]==probe(lab.store.root,8001,A,T)['code']==503
    assert not lab.store.root.exists()


def test_collection_failure_and_empty_receipt(tmp_path):
    lab = Lab(tmp_path/'db')
    lab.pages = dict(company=[TimeoutError()],macro=[[]])
    lab.run()
    scopes = probe(lab.root,8001,A,T)['live_detail']
    assert scopes[A]['stage']=='collection' and scopes[A]['reason']=='UNCERTAIN'
    assert scopes['GLOBAL']['page_sha'] and scopes['GLOBAL']['reason']=='NO_AVAILABLE_FACT'
