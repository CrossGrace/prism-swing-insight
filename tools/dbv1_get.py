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
    url = '/api/'+path+'/read?'+urlencode(query)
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
                        'X-Data-Origin','X-Data-Lane','X-Data-Status','X-Request-ID')},
                    length=len(body),sha256=hashlib.sha256(body).hexdigest(),
                    ms=round((time.monotonic()-start)*1000,2))
    finally:
        conn.close()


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
    if len(set(data['as_of']))!=22 or len(data['as_of'])!=22 or data['symbol']!='010060':
        raise SystemExit(2)
    with open(args.output,'x',opener=lambda path, flags: os.open(path,flags,0o600)) as output:
        for t in data['as_of']:
            for path,params in [('intelligence',{'from':'2026-09-11','track':'both','format':'markdown'}),
                                ('market',{'interval':'1d','bars':120,'format':'json'})]:
                row = fetch(args.port,os.environ['PRISM_DB_READER'],path,symbol=data['symbol'],
                            as_of=t,origin=args.origin,**params)
                print(json.dumps(row),file=output,flush=True)


if __name__=='__main__':
    main()
