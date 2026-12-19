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
