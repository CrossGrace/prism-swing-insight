"""One reviewed Federal Register notice, offline reconstructed sector history only."""
from pathlib import Path

from ..store import decode, digest
from .bls_cpi import private, sha
from .core import Fault, check, stamp

URL = 'https://www.govinfo.gov/content/pkg/FR-2026-12-08/html/2026-24863.htm'
PIN = '8b811ee400a9a7d8c224fefa0ea4b01302056e935b724350b004df940ef993ef'
DAY = '2026-12-09'
# First instant after the Eastern publication date. Filing is not publication.
BOUND = stamp('2026-12-09T00:00:00-05:00')
EVENT = 'fr-2026-24863'


def reviewed(store,req,spec):
    try:
        session = store.cal.session(DAY)
        check(req['mode']=='backfill' and req['target_date']==DAY and session
              and req['cutoff_at']==session.close_at>=BOUND and req['symbols']==['010060'],
              'REPLAY_SCOPE')
        check(set(spec)=={'artifact','receipt','receipt_sha256','reviewed'}
              and spec['reviewed'] is True,'REPLAY_GPO')
        html,receipt = Path(spec['artifact']),Path(spec['receipt'])
        check(html.is_absolute() and receipt.is_absolute(),'REPLAY_FILE')
        data = private(html,65536)
        record = private(receipt,2048)
        check(sha(record)==spec['receipt_sha256'] and sha(data)==PIN,'REPLAY_FILE')
        meta = decode(record)
        check(set(meta)=={'url','request_at','received_at','http','size','sha256'}
              and meta['url']==URL and meta['http']==200 and meta['size']==len(data)
              and meta['sha256']==PIN,'REPLAY_RECEIPT')
        seen = stamp(meta['received_at'])
        check(BOUND<=stamp(meta['request_at'])<=seen<=store.clock(),'REPLAY_TIME')
        # The reviewed translation below applies only to the exact pinned bytes.
        start = data.index(b'SUMMARY:')
        end = data.index(b'DATES:',start)
        check(b'[FR Doc No: 2026-24863]' in data[:start] and b'Polysilicon' in data[start:end]
              and b'solar-grade' in data[end:],'REPLAY_GPO')
        # Keep the immutable HTML offline. Exclude contact details and scripts.
        solar = data.index(b'Although all applications',end)
        stop = data.index(b'priority review.',solar)+len(b'priority review.')
        page = dict(receipt=meta,summary=data[start:end].decode(),solar=data[solar:stop].decode(),
                    summary_bytes=[start,end],solar_bytes=[solar,stop])
        raw = dict(response_sha=digest(page),receipt_sha256=sha(record),url=URL,
                   source_sha256=PIN,known_by=BOUND,time_basis='gpo_eastern_date_v1',
                   locator=f'/summary#original-utf8={start}:{end}')
        with store.read() as db:
            prior = db.execute("""SELECT hash FROM db1_raw WHERE source='industry'
                AND natural_key=? AND origin='reconstructed'""",(URL,))
            check(all(row['hash']==digest(raw) for row in prior),'REPLAY_CONFLICT')
        item = dict(gpo_archive=raw,url=URL,revision=PIN,version_verified=True,proof_id=EVENT)
        return [item],False,0,page,None,seen
    except (Fault,KeyError,TypeError,ValueError,OSError,AttributeError,OverflowError) as exc:
        if isinstance(exc,Fault) and exc.code.startswith('REPLAY_'):
            raise
        raise Fault('REPLAY_GPO') from None


def fact(raw):
    detail = dict(subject='polysilicon',kind='fact',value=None,unit=None,market='US',
                  comparison='level',publisher='GovInfo',evidence_type='policy_notice',
                  time_basis=raw['time_basis'],known_by=BOUND,publication_date='2026-12-08',
                  text='미국 상무부가 폴리실리콘 및 파생제품의 미국 내 생산 협약 신청 절차를 공고했습니다. '
                       '승인된 협약이 있어야 관세 조정 대상이 될 수 있습니다.')
    return 'SECTOR.SOLAR',EVENT,None,None,'industry',detail,raw['locator']
