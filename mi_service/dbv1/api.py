"""Role-separated loopback handler, never mounted on the legacy service."""
import hmac
import uuid
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qsl, urlsplit

from ..store import decode, digest, encode, local_day
from . import market, pattern, read, reference_job
from .core import Fault, Store, check, stamp, status, symbol


def current(server, db):
    """The store of this request. tools/db1_close.py may have corrected the calendar since the server opened it."""
    store = server.store
    try:
        if db.execute('SELECT revision FROM db1_config').fetchone()[0] != store.rev:
            store = server.store = Store(store.root,store.clock)
    except Exception:       # never go on with the old calendar
        raise Fault('STORAGE',503) from None
    return store


class Handler(BaseHTTPRequestHandler):
    timeout = 5
    server_version = 'DB1'
    sys_version = ''

    def log_message(self, *args):
        pass

    def route(self):
        server = self.server
        check(len(self.path)<=2048 and self.path.startswith('/') and not self.path.startswith('//'))
        url = urlsplit(self.path)
        check(not url.fragment)
        params = parse_qsl(url.query,keep_blank_values=True,strict_parsing=True,max_num_fields=10)
        q = dict(params)
        check(len(params)==len(q))
        auth = self.headers.get_all('Authorization',[])
        check(len(auth)==1 and auth[0].isascii(), 'DENIED',403)
        writer = url.path.startswith('/api/collection/')
        key = server.writer if writer else server.reader
        check(key and hmac.compare_digest(auth[0],'Bearer '+key),'DENIED',403)
        watch = getattr(server,'watch',None)
        if watch:
            check(self.command=='GET' and url.path in ('/api/market/read','/api/pattern/search')
                  and q.get('origin')=='receipt' and q.get('format','json')=='json','DENIED',403)
            server.store = watch(q.get('symbol'))
        is_reference = url.path==reference_job.ROUTE
        if is_reference:
            check(writer and getattr(server,'reference_refresh',False) and server.reference_root,'DENIED',403)
            if self.command=='GET':
                from ..store import day
                check(set(q)=={'target_date'})
                target = day(q['target_date'])
                check(target<=local_day(server.store.clock()))
                return 200,reference_job.inspect_job(server.reference_root,target)
        if self.command=='POST':
            check(writer and server.worker and (is_reference or url.path=='/api/collection/run') and not q,'DENIED',403)
            check(self.headers.get_content_type()=='application/json' and
                  not self.headers.get('Transfer-Encoding') and len(self.headers.get_all('Content-Length',[]))==1)
            n = int(self.headers['Content-Length'])
            check(0<n<=8192)
            body = decode(self.rfile.read(n))
            check(isinstance(body,dict))
            with server.store.read() as db:
                store = current(server,db)
            if is_reference:
                return reference_job.refresh(server,body)
            rid = server.worker.submit(body,store)
            return 202,dict(run_id=rid,location='/api/collection/runs/'+rid)
        with server.store.read() as db:
            store = server.store if watch else current(server,db)
            if writer:
                check(url.path.startswith('/api/collection/runs/') and not q)
                return 200,status(db,url.path.rsplit('/',1)[1])
            market_path = url.path=='/api/market/read'
            pattern_path = url.path=='/api/pattern/search'
            check(pattern_path or market_path or url.path=='/api/intelligence/read','NO_ROUTE',404)
            s,t = symbol(q.pop('symbol')),stamp(q.pop('as_of'))
            origin,fmt = q.pop('origin','live'),q.pop('format','json')
            reference = getattr(server,'reference_root',None)
            check(origin in ('live','reconstructed') or
                  (origin=='receipt' and (pattern_path or (market_path and (reference or watch)))) or
                  (origin=='reference' and reference and not market_path and not pattern_path))
            check(t<=store.clock())
            # Archived text is dated by receipt and insertion, independent of KIS coverage.
            check(origin=='reference' or store.cal.session(local_day(t)) or
                  ((reference or watch) and origin=='receipt' and store.cal.covers(local_day(t))),'NOT_SESSION',404)
            if pattern_path:
                check(fmt=='json')
                fn = pattern.read
            elif market_path:
                check(set(q)<={'bars','indicators','interval'} and fmt in ('json','png'))
                if origin=='receipt' and not watch:
                    check(s=='010060' and q.get('interval','1d') in ('1d','1w') and
                          store.config.get('kis_receipts'))
                fn = market.read
            else:
                check(set(q)<={'from','track'} and fmt in ('json','markdown'))
                fn = read.intelligence
            if origin=='reference':
                data = read.reference(store,reference,s,t,q)
            else:
                data = fn(store,db,s,t,origin,q)
            if origin=='receipt':
                data['decisionEligible'] = False
        if watch and data.get('interval')=='1d':
            # The watch close helper scans all daily history. A v2 query must
            # never bypass the research window, even for optional metadata.
            if pattern_path and q.get('score') == 'v2':
                data['closeCheck'] = dict(closeStatus='MISSING', closeVerified=False)
            else:
                data['closeCheck'] = server.latest_close(store,s,t)
        data.update(symbol=s,as_of=t,origin=origin,retrospective=origin in ('reconstructed','reference'),
                    calendar=store.rev,lane=store.lane)
        data['version'] = digest([url.path,q,data])
        self.fmt = fmt
        if pattern_path and data['status']=='no_data':
            return 404,data | dict(error_code='NO_DATA')
        return 200,data

    def respond(self):
        request_id = uuid.uuid4().hex
        try:
            code,data = self.route()
            fmt = getattr(self,'fmt','json')
            if fmt=='png':
                mime,body = 'image/png',market.png(data['points'])
            elif fmt=='markdown':
                mime = 'text/markdown; charset=utf-8'
                body = read.reference_markdown(data) if data['origin']=='reference' else read.markdown(data)
            else:
                mime,body = 'application/json',encode(data).encode()
        except Exception as exc:
            if isinstance(exc,Fault):
                code,error = exc.status,exc.code
            elif isinstance(exc,(TypeError,ValueError,KeyError,OverflowError,RecursionError)):
                code,error = 400,'BAD_REQUEST'
            else:
                code,error = 503,'STORAGE'
            data = dict(error_code=error,request_id=request_id)
            mime,body = 'application/json',encode(data).encode()
        self.send_response(code)
        self.send_header('Content-Type',mime)
        self.send_header('Content-Length',str(len(body)))
        self.send_header('Cache-Control','no-store')
        self.send_header('X-Request-ID',request_id)
        if 'version' in data:
            self.send_header('X-Data-Version',data['version'])
            self.send_header('X-Data-Symbol',data['symbol'])
            self.send_header('X-Data-As-Of',data['as_of'])
            inputs = data.get('input_hash') or (data.get('query') or {}).get('input_hash')
            if inputs:
                self.send_header('X-Data-Inputs',inputs)
            self.send_header('X-Data-Status',data['status'])
            self.send_header('X-Data-Origin',data['origin'])
            self.send_header('X-Data-Lane',data['lane'])
        if code==202:
            self.send_header('Location',data['location'])
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = respond
