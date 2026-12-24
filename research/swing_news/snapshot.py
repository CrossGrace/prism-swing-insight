"""Offline planner and one-shot historical Search protocol. No network client."""
from contextlib import closing
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
from pathlib import Path
import re
from urllib.parse import urlsplit

from mi_service.locate import locate

from .history import development_day, eligible_days, reference_candidate, valid_date
from .store import before_open, canonical, digest, finish, store, utc

PROVIDER = 'PERPLEXITY_SNAPSHOT'
LIMIT = 50
STATE = Path.home()/'.local/state'
PREVIOUS = STATE/'prism-oci-perplexity-practice-20261214-one-search'
AUTHORITY = STATE/'prism/oci-pit/campaign-spend.sqlite3'


def audit(directory=PREVIOUS, authority=AUTHORITY):
    # A historical quota header is not an account-wide statement for today.
    out = dict(authorityPresent=authority.is_file(), approved=False, remainingNow=None,
               reason='ACCOUNT_USAGE_UNVERIFIED' if authority.is_file() else 'SHARED_LEDGER_MISSING')
    for artifact, receipt, key in [('request', 'reservation', 'request_sha256'),
                                   ('response', 'receipt', 'response_sha256')]:
        source = directory/(artifact+'.json')
        if not source.is_file() or not (directory/(receipt+'.json')).is_file():
            return dict(out, reason='PRIOR_RECEIPT_MISSING')
        record = json.loads((directory/(receipt+'.json')).read_bytes())
        if sha256(source.read_bytes()).hexdigest() != record[key]:
            return dict(out, reason='PRIOR_RECEIPT_MISMATCH')
    headers = record['quota_headers']
    return dict(out, lastObserved=record['received_at'], historicalLimit=int(headers['x-ratelimit-limit']),
                historicalUsed=int(headers['x-ratelimit-used']), historicalRemaining=int(headers['x-ratelimit-remaining']))


def payload(day, now):
    cutoff = before_open(day)
    if not now-timedelta(days=365) <= cutoff < now:
        raise ValueError('OUTSIDE_SNAPSHOT_WINDOW')
    return dict(snapshot_as_of=cutoff.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
                max_results=20, search_language_filter=['ko'], query=[
                    'OCI홀딩스 010060 실적 공시 뉴스', '에스엘 005850 실적 공시 뉴스', '삼성전자 005930 실적 공시 뉴스',
                    '한국 미국 기준금리 환율 통상 정책 뉴스', '태양광 자동차 부품 반도체 업황 한국 뉴스'])


def quality(day, items):
    if not isinstance(items, list) or len(items) > 20:
        raise ValueError('SEARCH_SCHEMA')
    cutoff = before_open(day)
    records, seen = [], set()
    korean = date_only = 0
    for item in items:
        try:
            title = item['title'].strip()
            if not re.search('[가-힣]', title):
                continue
            korean += 1
            stamp = item['date']
            if len(stamp) == 10:
                # Date-only results are coverage evidence, not timed reports.
                valid_date(stamp)
                date_only += 1
                continue
            else:
                published = datetime.fromisoformat(stamp)
                if not published.tzinfo:
                    continue
            url = urlsplit(item['url'])
            if not (url.scheme == 'https' and url.hostname and not url.username and not url.password
                    and cutoff-timedelta(days=7) <= published < cutoff):
                continue
            normalized = re.sub(r'\W+', '', title).casefold()
            identity = url.hostname+url.path
            if normalized in seen or identity in seen:
                continue
            seen.update([normalized, identity])
            records.append((identity, published, title, item))
        except (KeyError, TypeError, ValueError, AttributeError):
            continue
    covered = [name for name in ('OCI', '에스엘', '삼성전자') if any(name in r[2] for r in records)]
    return dict(status='REVIEW' if len(records) >= 5 and len(covered) >= 2 else 'STOP_LOW_QUALITY',
                total=len(items), korean=korean, koreanDateOnly=date_only, accepted=len(records),
                covered=covered, decisionEligible=False), records


def pilot(db, day, eligible, quota, send_once, now, *, probe_floor=None):
    """Transport injection for offline tests. The CLI does not dispatch a request."""
    if not eligible.get(day):
        raise ValueError('NO_DIP')
    if day == '2026-09-14':
        reference = reference_candidate(STATE/'prism-r4-review-20261221/010060.json')
        if reference['day'] != day or eligible[day] != [reference['ticker']]:
            raise ValueError('REFERENCE_MISMATCH')
    else:
        for code in eligible[day]:
            development_day(day, code)
    if probe_floor is None:
        used = quota.get('used')
        if (quota.get('verified') is not True or type(used) is not int or not 0 <= used < LIMIT
                or quota.get('remaining') != LIMIT-used):
            raise ValueError('QUOTA_UNVERIFIED')
    elif (day != '2026-09-14' or quota is not None or type(probe_floor) is not int
          or not 0 < probe_floor < LIMIT):
        raise ValueError('INVALID_REFERENCE_PROBE')
    request = payload(day, now)
    with db:
        db.execute('BEGIN IMMEDIATE')
        if db.execute('SELECT 1 FROM requests WHERE provider=?', (PROVIDER,)).fetchone():
            raise ValueError('PILOT_ALREADY_RESERVED')
        db.execute('INSERT INTO requests(provider,day,reserved,request_hash) VALUES(?,?,?,?)',
                   (PROVIDER, day, utc(), digest(request)))
    try:
        body, headers = send_once(request)
        results, records = quality(day, body['results'])
        remaining = int(headers['x-ratelimit-remaining'])
        if probe_floor is not None:
            used = int(headers['x-ratelimit-used']) - 1
            if not probe_floor <= used < LIMIT:
                raise ValueError('QUOTA_DISCREPANCY')
            results.update(quotaOnly=True, priorObservedUsed=probe_floor, providerUsed=used+1)
        if int(headers['x-ratelimit-limit']) != LIMIT or remaining != LIMIT-used-1:
            raise ValueError('QUOTA_DISCREPANCY')
        results['remaining'] = remaining
        results['limit'] = LIMIT
        if remaining == 0:
            results['status'] = 'STOP_QUOTA'
    except Exception as exc:
        results = dict(status='STOP_FAILED', error=type(exc).__name__, decisionEligible=False)
        body, records = None, []
    finish(db, PROVIDER, day, results, body, records)
    return results


if __name__ == '__main__':
    import os
    os.umask(0o077)
    source = STATE/'prism-minute-archive/market/mi.sqlite3'
    reference = STATE/'prism-r4-review-20261221/010060.json'
    status = dict(audit(), qualifyingDays=eligible_days(source) if locate(source).is_file() else None,
                  referencePilot=reference_candidate(reference) if reference.is_file() else None)
    with closing(store()) as db, db:
        db.execute('CREATE TABLE IF NOT EXISTS audit(at TEXT PRIMARY KEY, result TEXT NOT NULL)')
        db.execute('INSERT INTO audit VALUES(?,?)', (utc(), canonical(status)))
    print(canonical(status))
