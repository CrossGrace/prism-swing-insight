"""WSL Decision Agent inputs. Raw HTTP only, with a separate explicit writer role."""
import argparse
from datetime import datetime, timezone
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import re
import sys
import time
from zoneinfo import ZoneInfo
from urllib.parse import urlencode


def request(port, route, *, data=None, query=None):
    role = 'WRITER' if route.startswith('/api/collection/') else 'READER'
    token = os.environ['PRISM_DB_' + role]
    path = route + ('?' + urlencode(query) if query else '')
    timeout = 370 if route=='/api/collection/reference' and data is not None else 20
    conn = HTTPConnection('127.0.0.1', port, timeout=timeout)
    try:
        # systemd Type=exec can precede listen() on a cold WSL start.
        # Only retry a refused TCP handshake, never a transmitted request.
        if route=='/api/collection/reference':
            for delay in (.1,.2,.4,.8,1.6,None):
                try:
                    conn.connect()
                    break
                except ConnectionRefusedError:
                    if delay is None:
                        raise
                    time.sleep(delay)
        conn.request('GET' if data is None else 'POST', path, data,
                     {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
        result = conn.getresponse()
        body = result.read(16_777_217)
        if len(body) > 16_777_216 or result.getheader('Cache-Control') != 'no-store':
            raise ValueError('Unexpected response')
        return result.status, result.getheader('Content-Type','').split(';')[0], body
    finally:
        conn.close()


def inputs(port, directory, cutoff, start, reference):
    directory.mkdir(mode=0o700, exist_ok=False)
    common = dict(symbol='010060', as_of=cutoff)
    errors = 0
    for route, fmt in [('intelligence/read','json'), ('intelligence/read','markdown'),
                       ('market/read','json'), ('market/read','png'), ('pattern/search','json')]:
        name = route.split('/')[0]
        q = dict(common, format=fmt)
        if name == 'intelligence':
            q['from'] = start
            if reference:
                q['origin'] = 'reference'
        else:
            q['interval'] = '1d'
            if reference:
                q['origin'] = 'receipt'
            if name == 'market':
                q.update(bars=120,indicators='SMA5,SMA20,SMA61,SMA121')
        code, mime, raw = request(port,'/api/'+route,query=q)
        expected = {'markdown':'text/markdown','png':'image/png','json':'application/json'}[fmt]
        ok = code == 200 and mime == expected
        if not ok:
            errors += 1
        suffix = ('md' if fmt=='markdown' else fmt) if ok else fmt+'.error.json'
        (directory/(name+'.'+suffix)).write_bytes(raw)
        print(name,fmt,code,len(raw))
    return int(bool(errors))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port',type=int,default=18787)
    commands = parser.add_subparsers(dest='action',required=True)
    read = commands.add_parser('inputs')
    read.add_argument('directory',type=Path)
    read.add_argument('--as-of',default=datetime.now(timezone.utc).isoformat())
    read.add_argument('--from',dest='start',required=True)
    read.add_argument('--reference',action='store_true')
    commands.add_parser('update').add_argument('request',type=Path)
    commands.add_parser('status').add_argument('run_id')
    for action in ('refresh','refresh-status'):
        commands.add_parser(action).add_argument('date',nargs='?',
            default=datetime.now(ZoneInfo('Asia/Seoul')).date().isoformat())
    args = parser.parse_args()
    if args.action in ('refresh','refresh-status'):
        target = dict(target_date=args.date)
        options = (dict(data=json.dumps(dict(target,symbol='010060')).encode())
                   if args.action=='refresh' else dict(query=target))
        code,mime,raw = request(args.port,'/api/collection/reference',**options)
        sys.stdout.buffer.write(raw+b'\n')
        return int(code!=200 or mime!='application/json' or
                   json.loads(raw).get('status') not in ('COLLECTED','CLOSED'))
    if args.action=='inputs':
        return inputs(args.port,args.directory,args.as_of,args.start,args.reference)
    if args.action=='status':
        if not re.fullmatch('[a-f0-9]{64}',args.run_id):
            parser.error('Invalid run ID')
        code,_,raw = request(args.port,'/api/collection/runs/'+args.run_id)
    else:
        code,_,raw = request(args.port,'/api/collection/run',data=args.request.read_bytes())
    sys.stdout.buffer.write(raw+b'\n')
    return int(code not in (200,202) or json.loads(raw).get('status') in ('FAILED','PARTIAL'))


if __name__ == '__main__':
    raise SystemExit(main())
