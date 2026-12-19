"""Actual entry point, isolated loopback, no provider or inherited runtime settings."""
import os
import secrets
import subprocess
import sys
import time
from http.client import HTTPConnection
from urllib.parse import urlencode

from mi_service.store import decode, encode, instant


def test_db1_cli_loopback(tmp_path):
    env = dict(PATH=os.defpath,PRISM_DB_WRITER=secrets.token_hex(24),PRISM_DB_READER=secrets.token_hex(24))
    root = tmp_path/'archive'
    cli = [sys.executable,'-B','-m','mi_service.dbv1','--root',str(root)]
    date = '2025-01-07'
    calendar = tmp_path/'sessions'
    calendar.write_text(encode(dict(source='KRX.fixture',revision='example',
        coverage={'from':'2025-01-06','to':date},
        sessions=[dict(date=d,sequence=i,open='09:00',close='15:30')
                  for i,d in enumerate(['2025-01-06',date])])))
    subprocess.run(cli+['init','--calendar',str(calendar)],env=env,check=True,timeout=10)
    # An unverified bar is never sent to the archive. Exercise validate-only.
    body = dict(mode='validate',target_date=date,sources=['kis'],symbols=['010060'],
                cutoff_at=instant(date+'T08:30:00+09:00'))
    plan = tmp_path/'plan'
    plan.write_text(encode(dict(request=body,max_requests=0,max_units=0,pages={})))
    plan.chmod(0o600)
    proc = subprocess.Popen(cli+['serve','--plan',str(plan)],stdout=subprocess.PIPE,env=env)
    try:
        port = decode(proc.stdout.readline())['port']

        def call(route,writer=False,data=None):
            conn = HTTPConnection('127.0.0.1',port,timeout=3)
            try:
                token = env['PRISM_DB_WRITER' if writer else 'PRISM_DB_READER']
                conn.request('POST' if data else 'GET',route,data,
                             {'Authorization':'Bearer '+token,'Content-Type':'application/json'})
                reply = conn.getresponse()
                return reply.status,decode(reply.read())
            finally:
                conn.close()

        data = encode(body | dict(idempotency_key='smoke'))
        assert call('/api/collection/run',data=data)[0]==403
        code,result = call('/api/collection/run',True,data)
        assert code==202
        for _ in range(20):
            code,row = call(result['location'],True)
            if row['status']!='RUNNING':
                break
            time.sleep(.02)
        assert code==200 and row['status']=='SUCCEEDED'
        args = urlencode(dict(symbol='010060',as_of=body['cutoff_at']))
        assert call('/api/market/read?'+args)[0]==404
    finally:
        proc.terminate()
        proc.wait(timeout=5)


def test_db_agent_to_reader_checkpoint(tmp_path):
    """Role simulation only. A published, closed fixture file is reopened query-only."""
    import hashlib
    import threading

    from mi_service.api import Server
    from mi_service.dbv1.api import Handler
    from mi_service.dbv1.core import Store
    from mi_service.store import backup
    from tools.dbv1_get import fetch
    from test_dbv1 import A, Lab, T, bar, fred, news

    lab = Lab(tmp_path/'fixture')
    lab.pages = dict(kis=[[bar(d,i+1) for i,d in enumerate(lab.days[-120:])]],
                     fred=[[fred()]],company=[[news()]])
    reader,writer = secrets.token_hex(24),secrets.token_hex(24)
    ready = tmp_path/'checkpoint'
    with Server(lab.root,0) as srv:
        srv.RequestHandlerClass = Handler
        srv.store,srv.worker,srv.reader,srv.writer = lab.store,lab.server.worker,reader,writer
        thread = threading.Thread(target=srv.serve_forever,args=(.02,),daemon=True)
        thread.start()
        try:
            conn = HTTPConnection('127.0.0.1',srv.server_port,timeout=5)
            conn.request('POST','/api/collection/run',encode(lab.body()),
                         {'Authorization':'Bearer '+writer,'Content-Type':'application/json'})
            res = conn.getresponse()
            assert res.status==202
            location = decode(res.read())['location']
            conn.close()
            conn = HTTPConnection('127.0.0.1',srv.server_port,timeout=5)
            conn.request('GET',location,headers={'Authorization':'Bearer '+writer})
            assert decode(conn.getresponse().read())['status']=='SUCCEEDED'
            conn.close()
            backup(lab.root,ready)
        finally:
            srv.shutdown()
            thread.join(2)
    file = ready/'mi.sqlite3'
    before = hashlib.sha256(file.read_bytes()).digest()
    with Server(ready,0) as srv:
        srv.RequestHandlerClass = Handler
        srv.store = Store(ready,lambda:T)
        srv.worker,srv.reader,srv.writer = None,reader,None
        thread = threading.Thread(target=srv.serve_forever,args=(.02,),daemon=True)
        thread.start()
        try:
            records = [fetch(srv.server_port,reader,path,symbol=A,as_of=T,format=fmt)
                       for path in ('intelligence','market')
                       for fmt in ('json','markdown' if path=='intelligence' else 'png')]
        finally:
            srv.shutdown()
            thread.join(2)
    assert [r['code'] for r in records]==[200]*4
    assert len({r['headers']['X-Data-Version'] for r in records})==2
    assert hashlib.sha256(file.read_bytes()).digest()==before
