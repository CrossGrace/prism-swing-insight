"""Offline review of one original final-demand PPI archive. No Search or HTTP fallback."""
import re
from pathlib import Path

from ..store import digest, token
from .bls_cpi import LIMIT, Release, private, sha
from .core import Fault, check, shift, stamp

URL = 'https://www.bls.gov/news.release/archives/ppi_12152026.htm'
RELEASE = stamp('2026-12-15T08:30:00-05:00')
SUBJECT = 'Producer Price Index for final demand'
HEADER = re.compile(
    r'Transmission of material in this release is embargoed until '
    r'(?:(USDL-26-[0-9]{4}) )?8:30 a\.m\. \(ET\) Tuesday, December 15, 2026 '
    r'(?:(USDL-26-[0-9]{4}) )?')
HEADING = r'PRODUCER PRICE INDEXES [-–] NOVEMBER 2026 '
CLAUSE = re.compile(
    rf'The {SUBJECT} (increased|rose|advanced|declined|decreased|fell) '
    r'((?:0|[1-9][0-9]?)\.[0-9]) percent in November, seasonally adjusted'
    r'(?=(?:, the U\.S\. Bureau of Labor Statistics reported today)?\.(?: |$))')


ARCHIVE_SHA256 = '62e44333c56f694cf38adca80298dae0ff7ed68fba327b652d4b5655263f43fc'


def parse(data,issue):
    """Parse content only. Publication and receipt require independent review."""
    html = data.decode('utf-8')
    release = screen = html
    if sha(data)==ARCHIVE_SHA256:
        # Only these immutable bytes were inspected. All other documents retain
        # the single-block and whole-document correction checks.
        check(issue=='USDL 26-1858' and html.count('<PRE>')==html.count('</PRE>')==5
              and html.count('<pre>')==html.count('</pre>')==1,
              'REPLAY_IDENTITY')
        release = html[html.index('<PRE>'):html.index('</PRE>')+6]
        issue = issue.replace(' ', '-')
        release = release.replace('USDL 26-1858',issue,1)
        screen = re.sub(r'late reports and\s+corrections by (?:survey )?respondents\.', '',html)
    parser = Release()
    parser.feed(release)
    parser.close()
    text = ' '.join(''.join(parser.parts).split())
    check(parser.done and not re.search(
        r'(?i)\b(corrected|corrections?|reissued|erratum|revised release)\b',screen+' '+text),
        'REPLAY_VERSION')
    header = HEADER.match(text)
    heading = re.search(HEADING,text)
    check(header and heading and text.count('USDL-')==text.count('embargoed until')==1
          and text.count('PRODUCER PRICE INDEXES ')==1
          and (header[1] or header[2])==issue,'REPLAY_IDENTITY')
    # Allow only a bounded publisher contact block ahead of the heading.
    contact = text[header.end():heading.start()]
    check(not contact or re.fullmatch(
        r'Technical information: \(202\) [0-9]{3}-[0-9]{4} [|•*] ppi-info@bls\.gov '
        r'[|•*] www\.bls\.gov/ppi/? Media contact: \(202\) [0-9]{3}-[0-9]{4} '
        r'[|•*] (?i:pressOffice@bls\.gov) ',contact),'REPLAY_LAYOUT')
    match = CLAUSE.match(text,heading.end())
    check(match and match[2]!='0.0' and not CLAUSE.search(text,match.end()),'REPLAY_LAYOUT')
    value = ('-' if match[1] in ('declined','decreased','fell') else '')+match[2]
    return match[0],value


def reported_bound(proof,path,now):
    """Operator verifies independence, original timestamp and meaning, never an embargo."""
    report = proof['corroboration']
    check(proof['published_at'] is None and proof['source_sha256']==ARCHIVE_SHA256
          and set(report)=={'kind','original_verified','url','evidence_id','reported_at',
                            'received_at','issue','period','value','source_sha256'}
          and report['kind']=='independent_report_v1' and report['original_verified'] is True
          and token(report['evidence_id'])!=proof['evidence_id']
          and all(report[k]==proof[k] for k in ('issue','period','value'))
          and report['source_sha256']!=ARCHIVE_SHA256,'REPLAY_REPORT')
    url = re.fullmatch(r'https://([a-z0-9.-]+\.[a-z]{2,})/[A-Za-z0-9_./%-]{1,512}',report['url'])
    check(url and not url[1].endswith('.gov') and path.is_absolute(),'REPLAY_REPORT')
    data = private(path,512000)
    check(sha(data)==report['source_sha256'],'REPLAY_FILE')
    text = data.decode('utf-8')
    literal = report['reported_at']
    # Only a narrow plain-text match. Human review must still bind this to the
    # original article version, not a forecast, a later edit or page metadata.
    statement = re.compile(
        r'(?i)\b(?:final demand PPI|PPI for final demand|Producer Price Index for final demand) '
        r'(?:fell|decreased|declined|dropped) 0\.1(?: percent\b|%(?![a-z]))')
    check(re.fullmatch(r'2026-12-15T\d\d:\d\d(?::\d\d)?Z',literal)
          and literal in text and any('november' in line.lower() and statement.search(line)
                                      for line in text.splitlines() if len(line)<=1000),'REPLAY_REPORT')
    minute = len(literal)==17
    at = stamp(literal[:-1]+':00Z' if minute else literal)
    bound = shift(at,60) if minute else at
    check(RELEASE < at and bound<=stamp(report['received_at'])<=now,'REPLAY_TIME')
    return bound


def reviewed(store,req,spec):
    try:
        proof = spec['proof']
        bounded = 'corroboration' in proof
        fields = {'artifact','proof','proof_sha256'} | ({'report'} if bounded else set())
        check(set(spec)==fields and digest(proof)==spec['proof_sha256']
              and set(proof)-{'corroboration'}=={'url','original_version','issue','period','evidence_id',
                               'published_at','received_at','source_sha256','value'}
              and proof['url']==URL and proof['original_version'] is True
              and proof['period']=='2026-11','REPLAY_RELEASE')
        # The embargo alone cannot establish publication. Require independent confirmation.
        seen = stamp(proof['received_at'])
        pub = None if bounded else stamp(proof['published_at'])
        effective = reported_bound(proof,Path(spec['report']),store.clock()) if bounded else pub
        prev = next((s for s in reversed(store.cal.sessions) if s.date<req['target_date']),None)
        check(prev and prev.close_at < effective <= req['cutoff_at'] and (bounded or pub==RELEASE)
              and effective<=seen<=store.clock(),'REPLAY_TIME')
        path = Path(spec['artifact'])
        check(path.is_absolute(),'REPLAY_FILE')
        data = private(path,LIMIT)
        check(sha(data)==proof['source_sha256'],'REPLAY_FILE')
        clause,value = parse(data,proof['issue'])
        html = data.decode('utf-8')
        check(value==proof['value'],'REPLAY_MEASURE')
        page = dict(html=html,proof=proof,proof_sha256=spec['proof_sha256'])
        raw = dict(response_sha=digest(page),source_sha256=proof['source_sha256'],
                   proof_sha256=spec['proof_sha256'],clause=clause,url=URL,issue=proof['issue'])
        if bounded:
            raw.update(time_basis='independent_report_v1',known_by=effective)
        # One original only. A new review cannot silently replace its first receipt.
        with store.read() as db:
            prior = db.execute("""SELECT hash FROM db1_raw WHERE source='macro'
                AND natural_key=? AND origin='reconstructed'""",(URL,)).fetchall()
        check(all(row['hash']==digest(raw) for row in prior),'REPLAY_CONFLICT')
        item = dict(url=URL,revision=proof['source_sha256'],published_at=pub,
                    proof_id=token(proof['evidence_id']),version_verified=True,ppi_archive=raw,
                    value=value)
        return [item],False,0,page,None,seen
    except (Fault,KeyError,TypeError,ValueError,OSError,AttributeError,OverflowError) as exc:
        if isinstance(exc,Fault) and exc.code.startswith('REPLAY_'):
            raise
        raise Fault('REPLAY_DOCUMENT') from None


def fact(raw,pub,value):
    text = raw['clause'].replace(value.lstrip('-')+' percent','[수치]')
    detail = dict(subject=SUBJECT,text=text,kind='fact',value=value,unit='percent',
                  comparison='mom',market='US',spacing=' ',evidence_type='reviewed_excerpt',
                  publisher='BLS',observation_period='2026-11')
    if pub is None:
        detail.update(time_basis=raw['time_basis'],known_by=raw['known_by'])
    return 'GLOBAL','bls-ppi-final-demand-2026-11',pub,'2026-11-01','macro',detail,'/clause'
