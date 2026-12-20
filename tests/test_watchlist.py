import json
import sqlite3
import pytest

from tools import watchlist as w


def test_registry_rejects_partial_and_mismatch(monkeypatch,tmp_path):
    monkeypatch.setattr(w,'HOME',tmp_path)
    monkeypatch.setattr(w,'REGISTRY',tmp_path/'symbols.json')
    monkeypatch.setattr(w,'diagnose',lambda t: None)
    calls=[]
    monkeypatch.setattr(w,'sync',lambda tickers,issuer: calls.append((tickers,issuer)))
    w.add('005850','SL')
    with pytest.raises(ValueError):
        w.add('005850','OCI')
    with pytest.raises(ValueError):
        w.add('..','bad')
    assert w.active()=={'005850':'SL'} and calls==[(['005850'],'SL')]


def test_restore_includes_wal(tmp_path):
    db=sqlite3.connect(tmp_path/'source')
    db.execute('pragma journal_mode=wal')
    db.execute('create table t(x)')
    db.execute('insert into t values (1)')
    db.commit()
    w.verify_copy(tmp_path/'source',tmp_path/'copy')
    with sqlite3.connect(tmp_path/'copy') as cp:
        assert cp.execute('select x from t').fetchall()==[(1,)]
    db.close()
    assert not (tmp_path/'copy-shm').exists()
    assert not (tmp_path/'copy-wal').exists()


def test_regular_close_mismatch_is_not_ready(tmp_path,monkeypatch):
    monkeypatch.setattr(w,'HOME',tmp_path)
    monkeypatch.setattr(w,'ROOT',tmp_path)
    (tmp_path/'market').mkdir()
    with sqlite3.connect(tmp_path/'market/mi.sqlite3') as db:
        db.execute('create table db1_config(calendar)')
        db.execute('insert into db1_config values(?)',(json.dumps(dict(sessions=[
            dict(date='2026-12-18'),dict(date='2026-12-21')])),))
    w.save(tmp_path/'010060/prices.json',dict(daily=dict(closeVerified=False)))
    at=w.datetime(2026,12,21,8,55,tzinfo=w.KST)
    result=w.preopen(at)
    assert result['status']=='HOLD' and not result['checks']['regular_close']


def test_enroll_checks_local_and_private_dashboard(monkeypatch,tmp_path,capsys):
    ticker='123456'
    name='신규'
    monkeypatch.setattr(w,'HOME',tmp_path)
    monkeypatch.setattr(w,'active',lambda:{ticker:name})
    monkeypatch.setattr(w.sys,'argv',['prism-watch','add',ticker,name])
    added=[]
    monkeypatch.setattr(w,'add',lambda *args:added.append(args))
    folder=tmp_path/ticker
    folder.mkdir()
    bars={'through':'2026-12-18','count':1}
    prices=dict(as_of='a',daily=bars,minute=bars,patterns={i:{'status':'no_match'} for i in ['1m','5m','1d','1w']})
    diagnostic=dict(status='INSUFFICIENT',dates=[])
    (folder/'prices.json').write_text(json.dumps(prices))
    (folder/'diagnostic.json').write_text(json.dumps(diagnostic))
    item=dict(ticker=ticker,name=name)
    watch=dict(**item,decisionEligible=False,diagnostic=diagnostic,prices=dict(**prices,asOf='a',status='PARTIAL'),
               charts={i:[dict(day=bars['through'])] for i in ['1m','1d']})
    (folder/'daily-replay.json').write_text(json.dumps(dict(status='COMPLETE',days=32,as_of='a',trades=[],position=None)))
    run=dict(id='daily',prices=[dict(date=d) for d in ('2026-12-17','2026-12-18')],count=0,fills=[],
             curve=[dict(date=d,net=0) for d in ('2026-12-17','2026-12-18')],net=0,held=0,observed=32,
             winRate=None,wins=0,losses=0,payoff=None,avgWin=None,avgLoss=None,drawdown=0)
    watch.update(asOf='a',dailyStatus='COMPLETE',runs=[run])
    monkeypatch.setattr(w,'verify_render',lambda _:True)
    private_ok=False
    def get(host,path):
        if path=='watchlist':
            return dict(items=[item])
        if host==w.DASHBOARDS['private'] and not private_ok and path=='/gui/watch-view.mjs':
            raise ConnectionError()
        if path in w.ASSETS:
            return
        return dict(view=path.split('=')[1].split('&')[0],ticker=ticker,watch=watch)
    monkeypatch.setattr(w,'dashboard_get',get)
    assert w.main()==1
    report=json.loads(capsys.readouterr().out)
    assert report['status']=='DASHBOARD_PENDING' and report['checks']['private']=='/gui/watch-view.mjs'
    private_ok=True
    w.sys.argv[1:]=['verify',ticker]
    assert w.main()==0 and 'VISIBLE' in capsys.readouterr().out
    monkeypatch.setattr(w,'verify_render',lambda _:False)
    assert w.main()==1 and 'CHARTS' in capsys.readouterr().out
    monkeypatch.setattr(w,'verify_render',lambda _:True)
    watch['dailyStatus']='GAP'
    assert w.main()==1 and 'PAPER_PENDING' in capsys.readouterr().out
    watch['dailyStatus']='COMPLETE'
    curve=run.pop('curve')
    assert w.main()==1
    run['curve']=curve
    watch['name']='타사'
    assert w.main()==1
    watch['name']=name
    (folder/'company.json').write_text('{}')
    assert w.main()==1
    assert added==[(ticker,name)]


def test_daily_paper_uses_only_observed_history():
    from tools.watch_paper import daily_replay
    from datetime import date,timedelta
    dates=[str(date(2026,1,1)+timedelta(days=i)) for i in range(40)]
    rows={day:dict(open=100,high=101,low=99,close=100,volume=1) for day in dates}
    assert daily_replay('123456',dates,rows)['trades']==[]
    assert daily_replay('123456',dates,dict(list(rows.items())[:18]))['status']=='INSUFFICIENT'
    assert daily_replay('123456',dates,dict(list(rows.items())[13:]))['status']=='INSUFFICIENT'
    for i,price in enumerate([92,90,91],28):
        rows[dates[i]]=dict(open=price,high=price,low=price,close=price,volume=100)
    rows[dates[31]]=dict(open=90,high=100,low=84,close=91,volume=100)
    report=daily_replay('123456',dates,rows)
    trade=report['trades'][0]
    assert trade['signal_date']==dates[30] and trade['entry_date']==dates[31]
    assert trade['exit_date']==dates[31] and trade['net_return_pct']<0
    assert report['decisionEligible'] is False
    del rows[dates[29]]
    assert daily_replay('123456',dates,rows)['status']=='GAP'
