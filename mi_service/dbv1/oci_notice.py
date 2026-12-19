"""One reviewed fact pair, not a claim about historical HTML or KIND timing."""
from pathlib import Path

from ..store import digest
from .bls_cpi import private, sha
from .core import Fault, check, stamp

URL = 'https://www.oci-holdings.co.kr/ir/disclosure/79'
KIND = 'https://kind.krx.co.kr/external/2026/12/09/000746/20261209002242/91444.htm'
EVENT = 'oci-notice-79'
DAY = '2026-12-11'
BOUND = stamp('2026-12-11T00:00:00+09:00')
# Digest of the role -> SHA256 map, including all transport records.
PIN = 'ea4de7b338fbb5fffcae725779b0d018e5bf804e03d610bcbabacd8d2dea7606'
FILES = {'viewer','viewer_meta','kind','kind_meta','notice','notice_meta','locator','listing'}
FILES.update(k+'_'+s for k in ('listing','locator') for s in ('start','end','url','transport','exit'))


# Half-open byte offsets in the reviewed responses. No names or unrelated markup.
RANGES = {'notice': [(35122,35141),(34328,34400),(34800,34939)],
          'kind': [(3696,3706),(5792,5914)]}


def excerpts(data, key):
    out = []
    for start,end in RANGES[key]:
        check(0<=start<end<=len(data[key]),'REPLAY_OCI')
        out.append(dict(text=data[key][start:end].decode(),utf8=[start,end]))
    return out


def reviewed(store,req,spec):
    try:
        session = store.cal.session(DAY)
        check(req['mode']=='backfill' and req['target_date']==DAY and session
              and req['cutoff_at']==session.close_at>=BOUND and req['symbols']==['010060'],
              'REPLAY_SCOPE')
        check(set(spec)=={'reviewed','files'} and spec['reviewed'] is True
              and set(spec['files'])==FILES,'REPLAY_OCI')
        paths = {k:Path(v) for k,v in spec['files'].items()}
        check(all(p.is_absolute() for p in paths.values()),'REPLAY_FILE')
        data = {k:private(p,98304) for k,p in paths.items()}
        hashes = {k:sha(v) for k,v in data.items()}
        check(digest(hashes)==PIN,'REPLAY_FILE')
        # The two curl markers are not independently proven completion times.
        marker,address = data['notice_meta'].decode().splitlines()
        check(address=='200 '+URL and data['kind_meta'].decode().splitlines()[1]=='200 '+KIND,
              'REPLAY_RECEIPT')
        seen = store.clock()
        marker_floor = stamp(marker[:26]+'Z')
        check(BOUND < marker_floor < seen,'REPLAY_TIME')
        page = dict(hashes=hashes,notice=excerpts(data,'notice'),kind=excerpts(data,'kind'),
                    notice_marker=marker,kind_marker=data['kind_meta'].decode().splitlines()[0],
                    listing_received=data['listing_end'].decode().strip(),kind_url=KIND)
        raw = dict(url=URL,response_sha=digest(page),source_sha256=hashes['notice'],
                   corroboration_sha256=hashes['kind'],known_by=BOUND,time_basis='oci_notice_day_v1',
                   locator='/notice',marker_floor=marker_floor,seen_basis='adapter_verified_bundle')
        with store.read() as db:
            for row in db.execute("""SELECT hash,seen FROM db1_raw WHERE source='company'
                    AND natural_key=? AND origin='reconstructed'""",(URL,)):
                check(row['hash']==digest(raw) and marker_floor<row['seen']<=seen,'REPLAY_CONFLICT')
                seen = row['seen']
        return [dict(oci_archive=raw,url=URL,revision=PIN,proof_id=EVENT,
                     fact_version_verified=True)],False,0,page,None,seen
    except (Fault,KeyError,TypeError,ValueError,OSError,AttributeError,OverflowError) as exc:
        if isinstance(exc,Fault) and exc.code.startswith('REPLAY_'):
            raise
        raise Fault('REPLAY_OCI') from None


def fact(raw):
    detail = dict(subject='010060',kind='fact',value=None,unit=None,market='KR',
                  comparison='level',publisher='OCI Holdings',evidence_type='oci_record_notice',
                  time_basis=raw['time_basis'],known_by=BOUND,notice_date='2026-12-10',
                  record_date='2026-12-31',seen_basis=raw['seen_basis'],historical_bytes_verified=False,
                  text='OCI홀딩스가 배당 권리주주 기준일을 2026년 12월 31일로 정했습니다. '
                       '공고 당시 배당 실시 여부와 금액은 미정이었습니다.')
    return '010060',EVENT,None,None,'company',detail,raw['locator']
