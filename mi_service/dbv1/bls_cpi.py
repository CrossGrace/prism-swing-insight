"""One reviewed BLS CPI release. URL and page shape follow prism_core/us_official_macro_sources.py."""
import argparse
import hashlib
import os
import re
import stat
from datetime import datetime, timedelta
from email.utils import parsedate_to_datetime
from html.parser import HTMLParser
from http.client import HTTPException, HTTPSConnection
from pathlib import Path
from zoneinfo import ZoneInfo

from ..store import decode, digest, encode, instant, local_day
from .core import VERSION, Fault, Store, check, shift, stamp
from .live_review import captured

HOST = 'www.bls.gov'
PATH = '/news.release/cpi.nr0.htm'
URL = 'https://'+HOST+PATH
PRODUCER = 'bls-cpi-v1'
SUBJECT = 'Consumer Price Index for All Urban Consumers'
RULE = dict(host=HOST,producer=PRODUCER,author='BLS',market='US',scope='GLOBAL',subject=SUBJECT)
LIMIT = 3_000_000
PINS = ('run','index','item_sha','response_sha')
ET = ZoneInfo('America/New_York')


def sha(data):
    return hashlib.sha256(data).hexdigest()


def private(path, limit=16384):
    check(path.is_file() and not path.is_symlink(),'PRIVATE_FILE')
    with path.open('rb') as file:
        st = os.fstat(file.fileno())
        check(stat.S_ISREG(st.st_mode) and st.st_uid==os.getuid() and not st.st_mode & 0o077,'PRIVATE_FILE')
        data = file.read(limit+1)
    check(0<len(data)<=limit,'SIZE')
    return data


def save(path, obj):
    data = obj if isinstance(obj,bytes) else encode(obj).encode()
    if path.exists():
        check(private(path,LIMIT)==data,'IMMUTABLE')
        return
    with os.fdopen(os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),'wb') as out:
        out.write(data)
        out.flush()
        os.fsync(out.fileno())
    sync(path.parent)


def sync(folder):
    fd = os.open(folder,os.O_RDONLY|os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


class Release(HTMLParser):
    """One plain preformatted release. Never splice content from other elements."""
    def __init__(self):
        super().__init__()
        self.parts = []
        self.blocked = []
        self.inside = self.done = False

    def handle_starttag(self, tag, attrs):
        check(not self.inside,'LAYOUT')
        if tag in ('nav','table','script','style','template'):
            self.blocked.append(tag)
        if tag=='pre':
            check(not self.done and not self.blocked and len(attrs)==len(dict(attrs)) and
                  all(k in ('id','class') and re.fullmatch(r'[a-zA-Z0-9_ -]{1,80}',v or '')
                      for k,v in attrs),'LAYOUT')
            self.inside = True

    def handle_endtag(self, tag):
        if self.blocked and self.blocked[-1]==tag:
            self.blocked.pop()
        if self.inside:
            check(tag=='pre','LAYOUT')
            self.inside,self.done = False,True

    def handle_comment(self, data):
        check(not self.inside,'LAYOUT')

    def handle_data(self, text):
        if self.inside:
            self.parts.append(text)


# The publisher's contact block is optional, but must match both labels and endpoints.
CONTACTS = (
    r'Technical information: \(202\) [0-9]{3}-[0-9]{4} [|•*] cpi_info@bls\.gov '
    r'[|•*] www\.bls\.gov/cpi/? Media contact: \(202\) [0-9]{3}-[0-9]{4} '
    r'[|•*] (?i:pressOffice@bls\.gov) ')
HEADLINE = re.compile(
    r'The Consumer Price Index for All Urban Consumers \(CPI-U\) (increased|decreased) '
    r'((?:0|[1-9][0-9]?)\.[0-9]) percent on a seasonally adjusted basis in ([A-Za-z]+)')


def normalization(text):
    match = HEADLINE.fullmatch(text.removesuffix('.'))
    check(match and match[2]!='0.0','MEASURE')
    sign = '-' if match[1]=='decreased' else ''
    return dict(rule='cpi-u-mom-v1',direction=match[1],magnitude=match[2],value=sign+match[2])


def parse(raw, plan):
    html = raw.decode('utf-8')
    check(not re.search(r'(?i)\b(corrected|corrections?|reissued|erratum|revised release)\b',html),'REVISION')
    parser = Release()
    parser.feed(html)
    parser.close()
    check(parser.done,'LAYOUT')
    text = ' '.join(''.join(parser.parts).split())
    header = re.match(
        r'Transmission of material in this release is embargoed until '
        r'(?:(USDL-\d{2}-\d{4}) )?'
        r'(8:30 a\.m\. \(ET\) [A-Za-z]+, [A-Za-z]+ \d{1,2}, \d{4}) '
        r'(?:(USDL-\d{2}-\d{4}) )?'
        rf'(?:{CONTACTS})?CONSUMER PRICE INDEX [-–] ([A-Z]+ \d{{4}}) ',text)
    check(header and text.count('USDL-')==1 and text.count('embargoed until')==1
          and len(re.findall(r'CONSUMER PRICE INDEX [-–] ',text))==1,'LAYOUT')
    first,embargo,last,period = header.groups()
    issue = first or last
    match = HEADLINE.match(text,header.end())
    check(match and not HEADLINE.search(text,match.end()),'LAYOUT')
    sentence,month = match[0],match[3]
    dt = datetime.strptime(embargo,'8:30 a.m. (ET) %A, %B %d, %Y').replace(hour=8,minute=30,tzinfo=ET)
    observed = dt.date().replace(day=1)-timedelta(days=1)
    check(embargo.split()[3]==dt.strftime('%A,') and instant(dt.isoformat())==plan['release_at']
          and issue==plan['issue'] and issue.startswith(dt.strftime('USDL-%y-'))
          and period==observed.strftime('%B %Y').upper() and month==observed.strftime('%B')
          and plan['period']==observed.strftime('%Y-%m'),'IDENTITY')
    # Keep an exact leading clause; comparison figures never become current facts.
    tail = text[match.end():]
    if re.match(r'\.(?: |$)',tail):
        sentence += '.'
    else:
        previous = observed.replace(day=1)-timedelta(days=1)
        earlier = previous.replace(day=1)-timedelta(days=1)
        change = r'(?:rising|increasing|falling|decreasing) '
        amount = r'[0-9]{1,2}\.[0-9] percent in '
        attribution = r', the U\.S\. Bureau of Labor Statistics reported today'
        check(re.match(rf',? after {change}{amount}{previous:%B} and (?:{change})?'
                       rf'{amount}{earlier:%B}(?:{attribution})?\.(?: |$)',tail),'COMPARISON')
    return sentence,normalization(sentence)['value'],observed.replace(day=1).isoformat()


def connection(store):
    check(store.lane=='archive','LANE')
    return HTTPSConnection(HOST,timeout=8)


def capture(store, folder, plan):
    # The directory is the durable one-dispatch fence, even after a crash.
    folder.mkdir(mode=0o700)
    sync(folder.parent)
    save(folder/'plan.json',plan)
    start = store.clock()
    check(local_day(start)==local_day(plan['release_at']),'DAY_CHANGED')
    client = connection(store)
    try:
        client.request('GET',PATH,headers={'Accept':'text/html','Cache-Control':'no-cache'})
        res = client.getresponse()
        check(res.status==200 and res.getheader('Location') is None,'HTTP')
        check(res.getheader('Content-Encoding','identity')=='identity'
              and re.fullmatch(r'text/html(?:;\s*charset=utf-8)?',res.getheader('Content-Type',''),re.I)
              and res.getheader('Age','0')=='0','HEADERS')
        size = res.getheader('Content-Length')
        check(size is None or size.isdecimal() and 0<int(size)<=LIMIT,'SIZE')
        date = res.getheader('Date','')
        check(date.endswith(' GMT'),'HTTP_DATE')
        server_at = instant(parsedate_to_datetime(date).isoformat())
        raw = bytearray()
        while len(raw)<=LIMIT:
            chunk = res.read1(min(65536,LIMIT+1-len(raw)))
            if not chunk:
                break
            raw.extend(chunk)
            check(store.clock()<=shift(start,15),'TIMEOUT')
        raw = bytes(raw)
        seen = store.clock()
        check(0<len(raw)<=LIMIT and (size is None or len(raw)==int(size)),'SIZE')
        check(start<=seen<=shift(start,15) and shift(seen,-120)<=server_at<=seen
              and plan['release_at']<=server_at,'STALE')
        save(folder/'source.html',raw)
        save(folder/'capture.json',dict(url=URL,status=200,redirects=0,source_sha256=sha(raw),
             started_at=start,received_at=seen,http_date=server_at,plan_sha256=digest(plan)))
    finally:
        client.close()


def verify(store, folder, plan, search_at):
    check(not folder.is_symlink() and folder.is_dir() and not folder.stat().st_mode & 0o077,'ARCHIVE')
    check(decode(private(folder/'plan.json'))==plan,'IDENTITY')
    check((folder/'capture.json').exists(),'DISPATCH_HELD')
    meta = decode(private(folder/'capture.json'))
    raw = private(folder/'source.html',LIMIT)
    seen = stamp(meta['received_at'])
    check(set(meta)=={'url','status','redirects','source_sha256','started_at','received_at',
                      'http_date','plan_sha256'} and seen<=shift(stamp(meta['started_at']),15)
          and meta['url']==URL and meta['status']==200 and meta['redirects']==0
          and meta['source_sha256']==sha(raw) and meta['plan_sha256']==digest(plan)
          and plan['release_at']<=search_at<=stamp(meta['started_at'])<=seen<=store.clock()
          and local_day(seen)==local_day(plan['release_at'])
          and max(plan['release_at'],shift(seen,-120))<=stamp(meta['http_date'])<=seen,'ARCHIVE')
    return meta,parse(raw,plan)


def documents(folder, plan, meta, parsed, approval):
    sentence,value,observed = parsed
    pub = plan['release_at']
    check(approval==dict(original_version=True,source_sha256=meta['source_sha256'],
          published_at=pub,issue=plan['issue'],period=plan['period'],value=value)
          and approval['original_version'] is True,'UNCONFIRMED')
    pin = {k:plan[k] for k in PINS}
    body = sentence.encode()
    fact = dict(start=0,end=len(body),subject=SUBJECT,event_id=plan['issue'],observation_date=observed,
                event_at=pub,value=value,unit='percent',comparison='mom')
    doc = dict(url=URL,profile='macro',scope='GLOBAL',market='US',market_date=local_day(pub),
               published_at=pub,format='text/plain;charset=utf-8',body=sentence,body_sha256=sha(body),facts=[fact])
    proof = dict(original_version=True,evidence_id=plan['issue'],published_at=pub,
                 document=doc,document_sha=digest(doc))
    receipt = dict(**pin,producer=PRODUCER,author='BLS',profile='macro',url=URL,status=200,redirects=0,
                   received_at=meta['received_at'],published_at=pub,body_sha256=sha(body),format=doc['format'],
                   capture_sha256=digest(meta),source_sha256=meta['source_sha256'],period=plan['period'])
    if value.startswith('-'):
        receipt['normalization'] = normalization(sentence)
    review = dict(**pin,proof=proof,receipt=str(folder/'receipt.json'),receipt_sha256=digest(receipt))
    return receipt,review


def folder_for(store, release_at):
    return store.root/('bls-cpi-'+local_day(release_at))


def check_review(store, spec, receipt, search_at):
    folder = folder_for(store,receipt['published_at'])
    plan = decode(private(folder/'plan.json'))
    meta,parsed = verify(store,folder,plan,search_at)
    expected = documents(folder,plan,meta,parsed,decode(private(folder/'approval.json')))
    check(expected==(receipt,spec) and plan['lane']==store.lane
          and decode(private(folder/'review.json'))==dict(live_review=spec),'REPLAY_DOCUMENT')


def execute(args):
    store = Store(args.root)
    plan = decode(private(args.plan))
    check(set(plan)==set(PINS)|{'symbols','issue','period','release_at'},'PLAN')
    pub = stamp(plan['release_at'])
    day = local_day(pub)
    eastern = datetime.fromisoformat(pub).astimezone(ET)
    prior = eastern.date().replace(day=1)-timedelta(days=1)
    check(pub==plan['release_at'] and day==local_day(store.clock()) and pub<=store.clock()
          and re.fullmatch(r'USDL-\d{2}-\d{4}',plan['issue'])
          and eastern.strftime('%H:%M:%S.%f')=='08:30:00.000000'
          and plan['issue'].startswith(eastern.strftime('USDL-%y-'))
          and plan['period']==prior.strftime('%Y-%m')
          and RULE in store.config.get('live_publishers',{}).get('macro',[]),'PLAN')
    req = dict(symbols=plan['symbols'],target_date=day,schema=VERSION,calendar=store.rev)
    hit,search_at = captured(store,req,'macro',plan)
    check(hit['url']==URL and pub<=search_at<=store.clock(),'SEARCH')
    folder = folder_for(store,pub)
    plan['lane'] = store.lane
    if args.network and not folder.exists():
        capture(store,folder,plan)
    if not folder.exists() and not args.confirm:
        return 'PREFLIGHT'
    meta,parsed = verify(store,folder,plan,search_at)
    if not args.confirm:
        return 'REVIEW_PENDING'
    approval = decode(private(args.confirm))
    receipt,review = documents(folder,plan,meta,parsed,approval)
    save(folder/'approval.json',approval)
    save(folder/'receipt.json',receipt)
    save(folder/'review.json',dict(live_review=review))
    return 'REVIEW_READY'


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--root',type=Path,required=True)
    parser.add_argument('--plan',type=Path,required=True)
    action = parser.add_mutually_exclusive_group()
    action.add_argument('--network',action='store_true')
    action.add_argument('--confirm',type=Path)
    try:
        print(encode(dict(status=execute(parser.parse_args(argv)))))
        return 0
    except (Fault,HTTPException,OSError,ValueError,KeyError,TypeError,IndexError,OverflowError,RecursionError,AttributeError) as exc:
        print(encode(dict(status='UNRESOLVED',error=exc.code if isinstance(exc,Fault) else 'CAPTURE_FAILED')))
        return 1


if __name__=='__main__':
    raise SystemExit(main())
