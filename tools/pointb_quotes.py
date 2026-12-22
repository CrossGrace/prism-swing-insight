"""Same-user Unix HTTP API for the OCI comparison book. No broker or external listener."""
from datetime import datetime
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler
import os
from functools import lru_cache
import socket
from socketserver import UnixStreamServer
import subprocess

from mi_service.store import KST, decode, digest, encode, instant, local_day, require
from tools.pointb_local import NODE, STATE, save, minute_client
from tools.pointb_patterns import minute

SOCKET = STATE/'quotes.sock'
ROUTE = '/api/paper/quotes'


def read(path):
    return decode(path.read_bytes())


def schedule(at):
    return bounds_for(at.date())


@lru_cache(maxsize=3)
def bounds_for(day):
    from swing_insight.__main__ import _krx_minute_sessions
    sessions = _krx_minute_sessions(day, day)
    if not sessions:
        return None
    _, opening, closing = sessions[0]
    return minute(opening), minute(closing)-10


def clock(n):
    return f'{n//60:02}{n%60:02}00'


OCI_INPUTS = (['PRICE'], ['PRICE','FRED'], ['PRICE','INDEX_CLOSE'], ['PRICE','FRED','INDEX_CLOSE'])


def morning(root, day):
    status = read(root/'status'/day/'decision.json')
    plan = read(root/'sessions'/day/'plan.json')
    require(status['date']==plan['date']==day and status['status'] in ('PAPER_READY','ALREADY_SAVED'))
    require(plan['mode']=='PAPER_ONLY' and plan['decisionEligible'] is False)
    require(local_day(plan['completed'])==day and instant(plan['completed'])<instant(day+'T08:50:00+09:00'))
    return plan


def project(original, state):
    data = dict(original=original, **{k:state[k] for k in ('edits','bars','opening')})
    proc = subprocess.run([NODE,'--no-warnings','tools/pointb_book.mjs'], env={'PATH':os.defpath},
                          input=encode(data).encode(), capture_output=True, timeout=12)
    require(proc.returncode==0)
    return decode(proc.stdout)


def refresh(client, day, opening, until):
    rows = client.fetch_session_minute_bars('010060',day,opening=clock(opening),closing=clock(until-1))
    bars = [dict(minute=minute(b.time),open=b.open,high=b.high,low=b.low,close=b.close,volume=b.volume)
            for b in rows]
    require(bars and bars[-1]['minute']==until-1 and bars[0]['minute']==opening)
    return bars


def handle(root, at, method, body, provider):
    day = at.date().isoformat()
    bounds = schedule(at)
    if not bounds:
        return 409, dict(date=day,status='CLOSED')
    opening, end = bounds
    current = at.hour*60+at.minute
    original = morning(root,day)
    path = root/'intraday'/day/'book.json'
    key = digest(original)
    state = read(path) if path.exists() else dict(opening=opening,edits=[],bars=[],source=key)
    require(state['source']==key and opening==state['opening'])
    if method=='POST':
        require(not body and opening<current<=end+5)
        bars = refresh(provider(),day,opening,min(current,end))
        require(bars[:len(state['bars'])]==state['bars'])
        state.update(bars=bars,observed=at.isoformat())
    if method=='PATCH':
        require(set(body)=={'date','version','level','targetFactors','rationale'})
        if body['date']!=day or body['version']!=digest(state):
            return 409, dict(status='CONFLICT')
        require(current+1<end and (body['level'] is None or type(body['level']) is int and 1<=body['level']<=7))
        require(isinstance(body['rationale'],str) and 0<len(body['rationale'].strip())<=1000)
        book = project(original,state)
        require(not book['exited'])
        ceiling = original['priorClose']
        if current>=opening:
            require(state['bars'] and 0<current-state['bars'][-1]['minute']<=2)
            ceiling = state['bars'][-1]['close']
        effective = max(current+1,opening)
        require(len(state['edits'])<420 and (not state['edits'] or effective>=state['edits'][-1]['minute']))
        state['edits'].append(dict(minute=effective,ceiling=ceiling,changed=at.isoformat(),
                                   **{k:body[k] for k in ('level','targetFactors','rationale')}))
    book = project(original,state)
    if method in ('PATCH','POST'):
        state["projection"] = book
        save(path,state)
    return 200, dict(date=day,mode='PAPER_ONLY',decisionEligible=False,version=digest(state),
                     observed=state.get('observed'),opening=opening,end=end,book=book,
                     original={k:original[k] for k in ('buys','sells','priorClose')},
                     edits=state['edits'],bars=state['bars'])


class Handler(BaseHTTPRequestHandler):
    timeout = 10

    def log_message(self,*args):
        pass

    def route(self):
        try:
            require(self.path==ROUTE and not self.headers.get('Transfer-Encoding'))
            require(len(self.headers.get_all('Content-Length',[]))<=1)
            length = int(self.headers.get('Content-Length','0'))
            require(0<=length<=4096 and (not length or self.headers.get_content_type()=='application/json'))
            body = decode(self.rfile.read(length)) if length else {}
            require(isinstance(body,dict) and (self.command=='PATCH' or not body))
            code,data = handle(self.server.root,datetime.now(KST),self.command,body,self.server.provider)
        except FileNotFoundError:
            code,data = 404,dict(status='MISSING')
        except (ValueError,TypeError,KeyError,IndexError,RecursionError):
            code,data = 400,dict(status='INVALID_OR_STALE')
        except Exception:
            code,data = 503,dict(status='UNAVAILABLE')
        raw = encode(data).encode()
        self.send_response(code)
        self.send_header('Content-Type','application/json')
        self.send_header('Cache-Control','no-store')
        self.send_header('Content-Length',str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    do_GET = do_POST = do_PATCH = route


def request(method='GET', body=None, path=SOCKET):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(45)
        sock.connect(str(path))
        conn = HTTPConnection('localhost')
        conn.sock = sock
        conn.request(method,ROUTE,encode(body).encode() if body else None,{'Content-Type':'application/json'})
        response = conn.getresponse()
        data = decode(response.read())
        require(response.status==200 and data['decisionEligible'] is False and data['mode']=='PAPER_ONLY')
        return data


if __name__=='__main__':
    import fcntl
    import time
    os.umask(0o077)
    require(STATE.is_dir() and not STATE.is_symlink() and not STATE.stat().st_mode & 0o077)
    lock = (STATE/'quotes.lock').open('a')
    fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    if SOCKET.is_socket():
        SOCKET.unlink()
    cache = {}

    def provider():
        if not cache or time.monotonic()-cache['start']>3600:
            cache.update(client=minute_client(),start=time.monotonic())
        return cache['client']

    with UnixStreamServer(str(SOCKET),Handler) as server:
        server.root,server.provider = STATE,provider
        server.serve_forever()
