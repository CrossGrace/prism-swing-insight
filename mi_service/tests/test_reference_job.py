"""Run the HTTP client on a real private socket. The only stub is the local unit."""
from types import SimpleNamespace
from threading import Thread
import subprocess

from mi_service.api import Server
from mi_service.dbv1.api import Handler
from mi_service.dbv1 import reference_job as job
from mi_service.store import connect, decode, encode, put
from test_dbv1 import Lab, A, D, clock
from tools.agent_db import request


def test_fixed_refresh_endpoint(tmp_path, monkeypatch):
    lab = Lab(tmp_path/'db')
    lab.t = clock(D,'08:10')
    calls = []
    def start(args, **kwargs):
        assert args==['/usr/bin/systemctl','--user','start',job.UNIT]
        assert kwargs['timeout']==360
        calls.append(args)
        with connect(lab.root,write=True) as db, db:
            for entity in ('GLOBAL','KR.'+A):
                put(db,'summary',entity,D,'WSL','sample','fixture',lab.t,lab.t,dict(content=[]))
        return SimpleNamespace(returncode=0)
    monkeypatch.setattr(subprocess,'run',start)
    monkeypatch.setenv('PRISM_DB_WRITER','write')
    with Server(lab.root,0) as srv:
        srv.RequestHandlerClass = Handler
        srv.store,srv.worker,srv.reader,srv.writer = lab.store,lab.server.worker,'read','write'
        srv.reference_root = lab.root
        t = Thread(target=srv.serve_forever,args=(.02,),daemon=True)
        t.start()
        def call(body=None, **query):
            code,mime,raw = request(srv.server_port,job.ROUTE,query=query,
                                    data=encode(body).encode() if body is not None else None)
            assert mime=='application/json'
            return code,decode(raw)
        body = dict(symbol=A,target_date=D)
        try:
            assert call(body)[0]==403
            srv.reference_refresh=True
            monkeypatch.setenv('PRISM_DB_WRITER','read')
            assert call(body)[0]==403 and call(target_date=D)[0]==403
            monkeypatch.setenv('PRISM_DB_WRITER','write')
            assert call(target_date=D)[1]['status']=='MISSING'
            assert call(body|dict(directory='other'))[0]==400
            assert call(body|dict(symbol='005930'))[0]==400
            assert call(body|dict(target_date='2026-12-16'))[0]==409
            assert call(body, mode='force')[0]==403
            lab.t = clock(D,'08:30')
            assert call(body)[0]==409
            lab.t = clock(D,'08:10')
            with job._lock:
                assert call(body)[0]==409
            assert not calls
            code,data = call(body)
            assert code==200 and data['status']=='COLLECTED' and not data['decisionEligible']
            assert call(body)==call(target_date=D)==(code,data) and len(calls)==1
        finally:
            srv.shutdown()
            t.join(2)


def test_failure_and_holiday(tmp_path,monkeypatch):
    lab = Lab(tmp_path/'db')
    lab.server.reference_root = lab.root
    lab.server.reference_refresh = True
    def post(d):
        lab.t = clock(d,'08:10')
        return lab.http(job.ROUTE,dict(symbol=A,target_date=d),'write')
    def timeout(*args,**kw):
        raise subprocess.TimeoutExpired('sample',360)
    monkeypatch.setattr(subprocess,'run',timeout)
    assert decode(post('2026-12-12')[2])['status']=='CLOSED'
    code,_,raw = post(D)
    assert code==503 and decode(raw)['error_code']=='CHECK_STATUS'
    monkeypatch.setattr(subprocess,'run',lambda *a,**kw: SimpleNamespace(returncode=0))
    assert decode(post(D)[2])['status']=='MISSING'


def test_retry_only_before_sending(monkeypatch):
    import pytest
    from tools import agent_db
    attempts = []
    class Socket:
        def connect(self):
            attempts.append('connect')
            if len(attempts)==1:
                raise ConnectionRefusedError
        def request(self,*args):
            attempts.append('sent')
            raise TimeoutError
        def close(self):
            attempts.append('closed')
    monkeypatch.setenv('PRISM_DB_WRITER','write')
    monkeypatch.setattr(agent_db,'HTTPConnection',lambda *args,**kwargs:Socket())
    monkeypatch.setattr(agent_db.time,'sleep',lambda d:None)
    with pytest.raises(TimeoutError):
        request(18787,job.ROUTE,data=b'{}')
    assert attempts==['connect','connect','sent','closed']
