"""Pinned November IP release plus the Board's matching availability item."""
import re
from pathlib import Path

from ..store import digest
from .bls_cpi import private, sha
from .core import Fault, check, shift, stamp

URL = 'https://www.federalreserve.gov/releases/g17/20261216/default.htm'
FEED = 'https://www.federalreserve.gov/feeds/g17.xml'
EVENT = 'fed-g17-3993'
DAY = '2026-12-17'
DATED = '2026-12-16T09:15:00-05:00'
BOUND = stamp(DATED)
# Digest of filename -> exact response/receipt SHA256. Never parse an unpinned feed.
PIN = '80a4593b80523f21853b4efda9fb1463573d6519eb9910c0b6264260913d7e27'


def receipt(data,url):
    start,address,end = data.decode('ascii').splitlines()
    check(address=='200 '+url and start<=end and all(
        re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{9}Z',s)
        for s in (start,end)),'REPLAY_RECEIPT')
    # Keep nanoseconds verbatim and round completion UP for the microsecond DB.
    check(BOUND<=stamp(start[:26]+'Z'),'REPLAY_TIME')
    ceiling = shift(stamp(end[:26]+'Z'),.000001 if end[26:29]!='000' else 0)
    return dict(url=url,request_at=start,received_at=end),ceiling


def reviewed(store,req,spec):
    try:
        check(req['mode']=='backfill' and req['target_date']==DAY and BOUND<=req['cutoff_at'],
              'REPLAY_TIME')
        check(set(spec)=={'directory','reviewed'} and spec['reviewed'] is True,'REPLAY_SCOPE')
        root = Path(spec['directory'])
        check(root.is_absolute() and not root.is_symlink(),'REPLAY_FILE')
        files = {name:private(root/name,limit) for name,limit in (
            ('feed.raw',700000),('release.raw',150000),('feed.meta',512),('release.meta',512))}
        hashes = {name:sha(data) for name,data in files.items()}
        check(digest(hashes)==PIN,'REPLAY_FILE')
        release,seen = receipt(files['release.meta'],URL)
        feed,complete = receipt(files['feed.meta'],FEED)
        check(seen<=complete<=store.clock(),'REPLAY_TIME')
        html,xml = files['release.raw'],files['feed.raw']
        tag = b'<item rdf:about="http://www.federalreserve.gov/feeds/G17.html#3993">'
        check(xml.count(tag)==1,'REPLAY_ITEM')
        start = xml.index(tag)
        item = xml[start:xml.index(b'</item>',start)]
        clause = b'Industrial production (IP) edged down 0.1 percent in November'
        check(b'<title>G.17 Data for November 2026 are now available</title>' in item
              and f'href="{URL}">November 2026</a> are now available.'.encode() in item
              and b'<dc:publisher>FRB</dc:publisher>' in item
              and all(f'<{k}>{DATED}</{k}>'.encode() in item for k in ('dc:date','cb:occurrenceDate'))
              and item.count(clause)==html.count(clause)==1
              and b'<td headers=" hdr2 hdr4 hdr18 hdr21">-.1</td>' in html,'REPLAY_ITEM')

        def span(data):
            i = data.index(clause)
            return [i,i+len(clause)]

        page = dict(hashes=hashes,release=release,feed=feed,feed_item=3993,feed_date=DATED,
                    clause=clause.decode(),release_bytes=span(html),feed_bytes=span(xml))
        raw = dict(url=URL,response_sha=digest(page),source_sha256=hashes['release.raw'],
                   feed_sha256=hashes['feed.raw'],release_seen=seen,feed_seen=complete,
                   known_by=BOUND,time_basis='fed_g17_available_v1')
        with store.read() as db:
            prior = db.execute("""SELECT hash FROM db1_raw WHERE source='macro'
                AND natural_key=? AND origin='reconstructed'""",(URL,))
            check(all(row['hash']==digest(raw) for row in prior),'REPLAY_CONFLICT')
        return [dict(url=URL,revision=PIN,proof_id=EVENT,version_verified=True,
                     g17_archive=raw)],False,0,page,None,complete
    except (Fault,KeyError,TypeError,ValueError,OSError,AttributeError,OverflowError) as exc:
        if isinstance(exc,Fault) and exc.code.startswith('REPLAY_'):
            raise
        raise Fault('REPLAY_G17') from None


def fact(raw):
    detail = dict(subject='US industrial production',kind='fact',market='US',publisher='FRB',
                  observation_period='2026-11',preliminary=True,comparison='mom',spacing='',
                  value='-0.1',unit='%',evidence_type='reviewed_excerpt',known_by=BOUND,
                  time_basis=raw['time_basis'],feed_item=3993,
                  text='미국 11월 산업생산 잠정치의 전월 대비 변동률은 [수치]입니다.')
    return 'GLOBAL',EVENT,None,None,'macro',detail,'/clause'


def check_companion(adapter,req,pages):
    # Same checkpoint only. Neither a fresh FRED request nor a second review.
    check(req['sources']==['fred','macro'] and req['target_date']==DAY
          and req['cutoff_at']==stamp('2026-12-17T08:30:00+09:00')
          and req['symbols']==['010060'] and 'fed_g17' in pages['macro'][0]
          and len(pages['fred'])==1,'REPLAY_SCOPE')
    spec = pages['fred'][0]
    check(isinstance(spec,dict) and set(spec)=={'series','unit','observation','vintage','proofs','response_sha'}
          and (spec['series'],spec['unit'],spec['observation'],spec['vintage'])
          ==('DGS2','pct','2026-12-15','2026-12-16'),'REPLAY_SCOPE')
    previous = adapter.store.cal.session('2026-12-16')
    check(previous and previous.close_at<BOUND,'REPLAY_TIME')
    _,seen,data = adapter.replay('fred',req,spec,1)
    rows = data.get('observations')
    check(isinstance(rows,list) and len(rows)==1,'REPLAY_MISSING')
    key = digest(rows[0])
    with adapter.store.read() as db:
        prior = db.execute('''SELECT p.proof_id,r.published FROM db1_raw r JOIN db1_proofs p ON p.raw=r.id
            WHERE r.source='fred' AND r.origin='reconstructed' AND r.natural_key='DGS2:2026-12-15'
            AND r.revision=? AND r.hash=? AND r.seen=? AND r.published=p.published_at
            AND r.published>? AND r.published<=?''',
            (spec['vintage'],key,seen,previous.close_at,req['cutoff_at'])).fetchone()
    check(prior and spec['proofs']=={key:dict(original_version=True,evidence_id=prior['proof_id'],
                                              published_at=prior['published'])},'REPLAY_MISMATCH')
