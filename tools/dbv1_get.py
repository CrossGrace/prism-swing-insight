"""GET only. No SQLite, model, policy or writer imports. No response text in audit."""
import argparse
import hashlib
import json
import os
import time
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import urlencode

MEDIA_TYPES = {'json':'application/json', 'markdown':'text/markdown', 'png':'image/png'}


def fetch(port, key, path, **query):
    route = 'pattern/search' if path=='pattern' else path+'/read'
    url = '/api/'+route+'?'+urlencode(query)
    conn = HTTPConnection('127.0.0.1',port,timeout=5)
    start = time.monotonic()
    try:
        conn.request('GET',url,headers={'Authorization':'Bearer '+key})
        response = conn.getresponse()
        if response.status == 200:
            expected = MEDIA_TYPES[query.get('format','json')]
            actual = response.getheader('Content-Type') or ''
            if actual.partition(';')[0].strip().lower() != expected:
                raise ValueError('unexpected response media type')
        body = response.read(4194305)
        if len(body)>4194304:
            raise ValueError('size')
        return dict(request=url,code=response.status,
                    headers={h:response.getheader(h) for h in ('Content-Type','X-Data-Version',
                        'X-Data-Origin','X-Data-Lane','X-Data-Status','X-Request-ID',
                        'X-Data-Inputs','X-Data-Symbol','X-Data-As-Of')},
                    length=len(body),sha256=hashlib.sha256(body).hexdigest(),
                    ms=round((time.monotonic()-start)*1000,2))
    finally:
        conn.close()


def checkpoint_requests(port,key,symbol,as_of):
    for path,fmt in [('intelligence','json'),('intelligence','markdown'),('market','json'),
                     ('market','png'),('pattern','json')]:
        params = dict(interval='1d') if path!='intelligence' else {}
        if path=='market':
            params['bars'] = 20
        yield fetch(port,key,path,symbol=symbol,as_of=as_of,format=fmt,**params)
    yield fetch(port,key,'intelligence',symbol=symbol,as_of=as_of[:19],format='json')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('manifest',type=Path)
    parser.add_argument('sha')
    parser.add_argument('port',type=int)
    parser.add_argument('output',type=Path)
    parser.add_argument('--origin',choices=('live','reconstructed'),default='live')
    args = parser.parse_args()
    raw = args.manifest.read_bytes()
    if hashlib.sha256(raw).hexdigest()!=args.sha:
        raise SystemExit(2)
    data = json.loads(raw)
    checkpoint = data.get('profile')=='db-fixhigh-v1.3'
    if data['symbol']!='010060' or (not checkpoint and
            (len(set(data['as_of']))!=22 or len(data['as_of'])!=22)) or (checkpoint and
            (args.origin!='live' or data['as_of']!='2026-12-16T23:30:00.000000+00:00')):
        raise SystemExit(2)
    with open(args.output,'x',opener=lambda path, flags: os.open(path,flags,0o600)) as output:
        if checkpoint:
            for row in checkpoint_requests(args.port,os.environ['PRISM_DB_READER'],data['symbol'],data['as_of']):
                print(json.dumps(row),file=output,flush=True)
            return
        for t in data['as_of']:
            for path,params in [('intelligence',{'from':'2026-09-11','track':'both','format':'markdown'}),
                                ('market',{'interval':'1d','bars':120,'format':'json'})]:
                row = fetch(args.port,os.environ['PRISM_DB_READER'],path,symbol=data['symbol'],
                            as_of=t,origin=args.origin,**params)
                print(json.dumps(row),file=output,flush=True)


if __name__=='__main__':
    main()
