"""Collection and publication through the same handler as the reader."""
import test_dbv1
from test_dbv1 import A, B, D, Lab, Retry, T, bar, clock, news, shift


def test_ticker_receipt_does_not_cross_symbols(tmp_path,monkeypatch):
    cfg = test_dbv1.calendar()
    cfg['due'][D] = dict(kis=T, macro=T)
    monkeypatch.setattr(test_dbv1,'calendar',lambda:cfg)
    lab = Lab(tmp_path/'db')
    prior = lab.days[-1]
    lab.t = clock(prior,'15:30')
    lab.pages = dict(macro=[[news('prior')]],kis=[[bar(prior,symbol=B)]])
    assert lab.run('prior',symbols=[B])['status']=='SUCCEEDED'
    lab.t = T
    lab.pages = dict(macro=[[news('common')]],kis=[[bar(prior)]])
    assert lab.run('only-a')['status']=='SUCCEEDED'
    assert 'OVERDUE/kis' not in lab.read()['missing']
    result = lab.read(symbol=B, **{'from':prior})
    assert result['status']=='stale' and 'OVERDUE/kis' in result['missing']
    assert 'OVERDUE/macro' not in result['missing']
    assert [b['claims'][0]['text'] for b in result['blocks']]==['prior','common']
    lab.t = shift(T,1)
    lab.pages = dict(kis=[[bar(prior,symbol=B)]])
    lab.run('b',symbols=[B])
    assert 'OVERDUE/kis' not in lab.read(symbol=B)['missing']
    assert lab.read(symbol=B,as_of=T,**{'from':prior})==result


def business(lab):
    return {name:lab.rows(name) for name in
            ('raw','facts','bars','sets','summaries','evidence','responses','pages','inputs')}


def test_retry_matches_control(tmp_path):
    control, retry = (Lab(tmp_path/name) for name in ('clean','retry'))
    for lab in (control,retry):
        lab.pages = dict(company=[[news()]],macro=[[news('first')],[news('second')]])
    assert control.run()['status']=='SUCCEEDED'
    retry.pages['macro'][1] = Retry('HTTP_503')
    assert retry.run()['status']=='PARTIAL'
    assert retry.get()[0]==404 and not retry.rows('summaries')
    retry.pages['macro'][1] = [news('second')]
    assert retry.run()['status']=='SUCCEEDED'
    assert retry.calls==[('company',1),('macro',1)]+[('macro',2)]*3
    assert business(control)==business(retry)
    assert retry.run()['status']=='SUCCEEDED' and business(control)==business(retry)


def test_checkpoint_input_sequence(tmp_path):
    from mi_service.store import backup,digest
    from tools.dbv1_evidence import writer_errors
    from test_dbv1 import fred

    control, retry = (Lab(tmp_path/name) for name in ('normal','recovery'))
    log = []
    for lab in (control,retry):
        lab.pages = dict(kis=[[bar(d,i+1) for i,d in enumerate(lab.days[-120:])]],
                         fred=[[fred()]],company=[[news()]])
        if lab is retry:
            lab.pages['fred'] = [Retry('HTTP_503')]
        for _ in range(2):
            start = len(lab.calls)
            run = lab.run()
            data = business(lab)
            # Source recovery changes insertion order only.
            log.append(dict(run_id=run['id'],status=run['status'],raw=len(data['raw']),
                            summaries=len(data['summaries']),sources_called=[s for s,_ in lab.calls[start:]],
                            business_sha=digest({k:sorted(map(digest,v)) for k,v in data.items()})))
            lab.pages['fred'] = [[fred()]]
    assert writer_errors(log)==[]
    backup(retry.root,tmp_path/'checkpoint')
    log[1]['raw'] += 1
    assert any('raw' in e for e in writer_errors(log))
