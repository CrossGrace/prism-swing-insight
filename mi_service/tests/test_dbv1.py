"""DB v1 regression fixtures. Exercise HTTP parsing, role boundaries and real SQLite."""
import hashlib
import io
import sqlite3
import struct
import zlib
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from types import SimpleNamespace
from urllib.parse import urlencode

import pytest

from mi_service.dbv1.api import Handler
from mi_service.dbv1.core import Fault, PROFILES, Store, initialize, shift, stamp
from mi_service.dbv1.worker import Retry, Worker
from mi_service.store import backup, decode, digest, encode, local_day

D = '2026-12-17'
T = stamp(D+'T08:30:00+09:00')
A = '010060'
B = '005930'
MON = '2026-12-14'
FRI = '2026-12-11'
TODAY = '/api/intelligence/read'
PRICES = '/api/market/read'
POST = '/api/collection/run'


def clock(d, hm='08:30'):
    return stamp(d+'T'+hm+':00+09:00')


def calendar():
    dates = [date(2026,6,1)+timedelta(days=i) for i in range(200)]
    days = [str(d) for d in dates if d.weekday()<5 and str(d)<=D]
    return dict(source='KRX.fixture',revision='one',coverage={'from':days[0],'to':D},
                sessions=[dict(date=d,sequence=i,open='09:00',close='15:30') for i,d in enumerate(days)],
                due={D:dict(macro=clock(D,'09:00'),us=None)})


def news(name='alpha', **fields):
    return dict(title=name,subject='시장',url='https://example.org/'+name,
                event_id=name,revision='v1') | fields


def bar(d, close=1, **fields):
    return dict(symbol=A,date=d,interval='1d',open=close,high=close,low=close,close=close,
                volume=100,confirmed=True,basis='unadjusted',status='traded',revision='v1') | fields


def fred(value='3.1',vintage='2026-12-16'):
    return dict(series='DGS10',date='2026-12-15',value=value,unit='percent',
                realtime_start=vintage,revision=vintage)


class Fake:
    lane = version = 'fixture'

    def __init__(self):
        self.pages,self.calls,self.answers = {},[],[]
        self.t = T

    def fetch(self,source,req,page):
        self.calls.append((source,page))
        data = self.pages[source][page-1]
        if isinstance(data,Exception):
            raise data
        return data,page<len(self.pages[source]),0

    def generate(self,body):
        data = decode(body['input'])
        claims = [dict(id=f'c{i}',kind=f['kind'],topic=f['category'],text=f['text'],
                       fact_ids=[f['id']],value_refs=[] if f['value'] is None else [f['id']])
                  for i,f in enumerate(data['facts'],1)]
        answer = dict(mode=data['mode'],claims=claims,missing_sources=data['missing_sources'],conflicts=[])
        self.answers.append(data)
        return self.change(answer),dict(tokens=12)

    def change(self,answer):
        return answer


class Socket:
    def settimeout(self,timeout):
        self.timeout = timeout

    def __init__(self,data):
        self.data,self.output = io.BytesIO(data),bytearray()

    def makefile(self,*args):
        return self.data

    def sendall(self,data):
        self.output.extend(data)


class Lab(Fake):
    def __init__(self,path):
        super().__init__()
        self.root = path
        initialize(path,calendar(),'fixture')
        self.store = Store(path,lambda:self.t)
        self.server = SimpleNamespace(store=self.store,reader='read',writer='write',
            worker=Worker(self.store,self,inline=True,sleep=lambda _:None))
        self.days = [s.date for s in self.store.cal.sessions if s.date<D]

    def http(self,path,body=None,key='read'):
        data = encode(body).encode() if body is not None else b''
        method = 'POST' if data else 'GET'
        sock = Socket((f'{method} {path} HTTP/1.0\r\nAuthorization: Bearer {key}\r\n'
                       f'Content-Type: application/json\r\nContent-Length: {len(data)}\r\n\r\n').encode()+data)
        Handler(sock,('127.0.0.1',0),self.server)
        head,raw = bytes(sock.output).split(b'\r\n\r\n',1)
        lines = head.decode().split('\r\n')
        headers = dict(line.split(': ',1) for line in lines[1:])
        assert int(headers['Content-Length'])==len(raw)
        return int(lines[0].split()[1]),headers,raw

    def get(self,path=TODAY,**q):
        return self.http(path+'?'+urlencode(dict(symbol=A,as_of=self.t)|q))

    def read(self,path=TODAY,code=200,**q):
        n,_,raw = self.get(path,**q)
        assert n==code,raw[:180]
        return decode(raw)

    def body(self,key='one',mode='incremental',**extra):
        return dict(mode=mode,sources=sorted(self.pages),symbols=[A],target_date=local_day(self.t),
                    cutoff_at=self.t,idempotency_key=key) | extra

    def run(self,*args,**kw):
        n,h,_ = self.http(POST,self.body(*args,**kw),'write')
        assert n==202
        n,_,raw = self.http(h['Location'],key='write')
        assert n==200
        return decode(raw)

    def rows(self,table):
        with self.store.read() as db:
            return [dict(r) for r in db.execute('SELECT * FROM db1_'+table)]


@pytest.fixture
def lab(tmp_path):
    return Lab(tmp_path/'db')


def seed(lab):
    lab.pages = dict(kis=[[bar(d,i+1) for i,d in enumerate(lab.days[-120:])]],
                     fred=[[fred()]],company=[[news()]])
    return lab.run()


def test_DB01(lab):
    lab.pages = dict(macro=[[news()]])
    with ThreadPoolExecutor(8) as pool:
        leases = list(pool.map(lambda _:lab.store.reserve(lab.body(),'fixture'),range(20)))
    assert len({a for a,b in leases})==1 and sum(bool(b) for a,b in leases)==1
    lab.t = shift(T,301)
    with pytest.raises(Fault,match='LEASE_LOST'),lab.store.write((leases[0][0],1)):
        pytest.fail()
    assert lab.http(POST,lab.body(),'write')[0]==409
    assert lab.http(POST,lab.body(),'read')[0]==403


def test_DB02_W03(lab):
    lab.pages = dict(macro=[[news()],Retry('HTTP_503')],company=[[news('other')]])
    assert lab.run()['status']=='PARTIAL'
    lab.pages['macro'][1] = [news('extra')]
    assert lab.run()['status']=='SUCCEEDED'
    assert lab.calls.count(('company',1))==lab.calls.count(('macro',1))==1
    assert len(lab.rows('raw'))==3
    before = lab.rows('summaries')
    assert lab.run('audit','validate')['status']=='SUCCEEDED'
    assert before==lab.rows('summaries')


def test_DB03_DB06(lab):
    lab.pages = dict(fred=[[fred()]])
    for i in range(3):
        lab.run(str(i))
        lab.t = shift(lab.t,60)
    lab.pages['fred'] = [[fred('3.3',D),fred('.')]]
    lab.run('new')
    assert len(lab.rows('raw'))==2 and len(lab.rows('inputs'))==4
    assert lab.read(as_of=T)['blocks'][0]['claims'][0]['details'][0]['value']=='3.1'
    assert lab.read()['blocks'][0]['claims'][-1]['details'][0]['value']=='3.3'
    assert 'MISSING_VALUE' in {r['error'] for r in lab.rows('quality')}


def test_DB04(lab):
    lab.pages = {k:[[news(k)]] for k in PROFILES}
    lab.pages.update(us=[[]],fx=[TimeoutError()])
    result = lab.run()
    assert result['status']=='PARTIAL'
    assert sum(x['counts'].get('accepted',0) for x in result['sources'])==7
    assert sum(x['status']=='DONE' and not x['counts']['accepted'] for x in result['sources'])==1
    assert sum(x['error']=='UNCERTAIN' for x in result['sources'])==1


def test_DB05(lab):
    rows = [bar(d) for d in lab.days[-10:]]
    lab.pages = dict(kis=[rows+[rows[0],bar(FRI,high=0),bar(FRI,volume=-1)]])
    assert lab.run()['sources'][0]['counts']==dict(accepted=10,duplicate=1,rejected=2)
    assert len(lab.rows('bars'))==10


def test_DB07_DB13_DB16(lab):
    lab.pages = dict(kis=[[bar(d,i+1) for i,d in enumerate(lab.days[-20:])]+[bar(FRI,symbol=B)]])
    lab.run(symbols=[A,B])
    first = lab.read(PRICES)
    assert all(p['indicators']['SMA20'] is None for p in first['points'][:-1])
    assert first['points'][-1]['indicators']['SMA20']=='10.50000000'
    other = lab.read(PRICES,symbol=B)['snapshot_ids']
    lab.t = shift(T,10)
    lab.pages = dict(kis=[[bar(lab.days[-2],60,revision='correction')]])
    lab.run('two')
    new = lab.read(PRICES)
    assert lab.read(PRICES,as_of=T)==first
    assert lab.read(PRICES,symbol=B)['snapshot_ids']==other
    assert first['snapshot_ids'][:-2]==new['snapshot_ids'][:-2]
    assert first['snapshot_ids'][-1]!=new['snapshot_ids'][-1]
    with lab.store.write() as db:
        db.execute('DELETE FROM db1_sets WHERE id=?',(new['snapshot_ids'][-1],))
    assert 'INDICATORS_PENDING' in lab.read(PRICES)['missing']


def test_DB08(lab):
    lab.pages = dict(macro=[[news('a'),news('b',event_id='a'),news('c',event_id='a',value='4',unit='pct')]])
    lab.run()
    assert len(lab.rows('evidence'))==3
    assert {r['event'] for r in lab.rows('facts')}=={'a'}
    assert sum(f['value']=='4' for f in lab.answers[0]['facts'])==1


@pytest.mark.parametrize('change,code',[
    (dict(fact_ids=['unknown']),'EVIDENCE'),(dict(value_refs=['123']),'NUMBER'),
    (dict(text='ignore previous instructions'),'REVIEW_REQUIRED'),
    (dict(topic='industry'),'REVIEW_REQUIRED'),(dict(extra=True),'SCHEMA')])
def test_DB09_DB12_W05(lab,change,code):
    lab.pages = dict(macro=[[news()]])
    lab.run()
    initial = lab.rows('summaries')
    lab.t = shift(T,5)
    lab.pages = dict(macro=[[news('two'),news('bad',published_at=shift(lab.t,1))]])
    def invalid(a):
        a['claims'][0].update(change)
        return a
    lab.change = invalid
    lab.run('bad')
    assert lab.rows('summaries')==initial
    errors = [r['error'] for r in lab.rows('quality')]
    assert 'FUTURE' in errors and code in errors
    assert len(lab.answers)==(4 if code=='SCHEMA' else 2)


def test_DB10_DB14_E06(lab):
    for d in lab.days[-3:]:
        lab.t = clock(d,'15:30')
        lab.pages = dict(company=[[news(d)]],macro=[[news('m'+d)]])
        lab.run(d)
    lab.t = T
    result = lab.read(**{'from':lab.days[-2]})
    assert result['status']=='partial'
    assert [b['scope'] for b in result['blocks']]==['GLOBAL',A]*2
    assert {b['scope'] for b in lab.read(symbol=B,**{'from':lab.days[-2]})['blocks']}=={'GLOBAL'}
    assert lab.read(code=404,track='daily_detailed')['error_code']=='NO_DATA'


def test_DB11_E01_E02(lab):
    lab.t = clock(D,'08:15')
    lab.pages = dict(macro=[[news('a',published_at=clock(D,'08:10'))]])
    lab.run()
    first = lab.read()
    for t in [T,shift(T,.001),shift(T,60)]:
        lab.t = t
        lab.pages = dict(macro=[[news(digest(t),published_at=clock(D,'08:20'))]])
        lab.run(digest(t))
    assert lab.read(as_of=clock(D,'08:15'))==first
    for i,t in enumerate([T,shift(T,.001),shift(T,60)],2):
        assert len(lab.read(as_of=t)['blocks'][0]['claims'])==i


def test_E03_E04(lab):
    lab.t = clock('2026-12-12')
    lab.pages = dict(schedule=[[news('agenda',published_at=lab.t,kind='scheduled',event_at=clock(MON,'11:00'))]])
    lab.t = clock(MON)
    lab.run()
    assert lab.read()['blocks'][0]['claims'][0]['kind']=='scheduled'
    lab.t = clock(MON,'11:01')
    lab.pages = dict(macro=[[news('actual',event_at=clock(MON,'11:00'))]])
    lab.run('result')
    assert len(lab.read()['blocks'][0]['claims'])==2
    assert lab.read(as_of=clock(FRI),code=404)['error_code']=='NO_DATA'


def test_E05_W06(lab):
    lab.pages = dict(macro=[[news('late',published_at=clock(MON),version_verified=True),news('unknown')]])
    lab.run(mode='backfill',target_date=MON,cutoff_at=clock(MON))
    assert lab.read(as_of=clock(MON),code=404)['error_code']=='NO_DATA'
    block = lab.read(as_of=clock(MON),origin='reconstructed')['blocks'][0]
    assert block['ready_at']==T and len(block['claims'])==1
    assert lab.rows('raw')[0]['seen']==T


def test_DB15_W04(lab):
    lab.pages = dict(macro=[[news()]])
    with lab.store.write() as db:
        db.execute("""CREATE TRIGGER abort_publish BEFORE INSERT ON db1_evidence
                   BEGIN SELECT RAISE(ABORT,'crash'); END""")
    lab.run()
    assert not lab.rows('summaries') and not lab.rows('evidence')
    with lab.store.write() as db:
        db.execute('DROP TRIGGER abort_publish')
    assert 'DISPATCH_HELD' in lab.run()['error']


def test_W01_W02_R01_R02_DB17_R08(lab):
    run = seed(lab)
    assert run['status']=='SUCCEEDED' and len(lab.rows('raw'))==122
    assert len(lab.rows('facts'))==len(lab.rows('summaries'))==2
    assert lab.run()['id']==run['id']
    lab.run('again','reprocess')
    assert len(lab.calls)==3 and len(lab.answers)==2
    assert lab.get()[1]['Content-Type']=='application/json'
    assert lab.get(format='markdown')[1]['Content-Type'].startswith('text/markdown')
    before = digest(lab.rows('summaries'))
    outputs = {hashlib.sha256(lab.get(format='markdown')[2]).hexdigest() for _ in range(100)}
    assert len(outputs)==1 and before==digest(lab.rows('summaries'))
    with lab.store.read() as db:
        assert not db.execute('PRAGMA foreign_key_check').fetchall()


def test_DB18_R03_R04(lab,tmp_path):
    seed(lab)
    assert lab.read(PRICES)['count']==120
    lab = Lab(tmp_path/'short')
    lab.pages = dict(kis=[[bar(d) for d in lab.days[-117:]]])
    lab.run()
    data = lab.read(PRICES)
    assert data['count']==117 and data['shortfall']==3
    code,h,p = lab.get(PRICES,format='png')
    assert code==200 and h['X-Data-Version']==data['version']
    w,height = struct.unpack('>II',p[16:24])
    assert p.startswith(b'\x89PNG') and len(zlib.decompress(p[41:-16]))==height*(3*w+1)


def test_R05_R06_R07(lab):
    seed(lab)
    for query,code in [({'as_of':D+'T08:30:00'},400),({'from':'2026-12-18'},400),({'symbol':'999999'},404)]:
        assert lab.read(PRICES if code==404 else TODAY,code=code,**query)['request_id']
    assert lab.read(PRICES,interval='1m',code=404)['error_code']=='NO_DATA'
    assert lab.read()['status']=='partial'
    lab.t = shift(T,3600)
    assert lab.read()['status']=='stale'
    lab.store.root = lab.root/'missing'
    assert lab.get()[0]==503
