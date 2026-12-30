"""Local health snapshots. Never dispatch a model, modify a watchlist or place an order."""
import argparse
from contextlib import closing, suppress
from datetime import datetime, timedelta, timezone
import fcntl
from http.client import HTTPConnection
import json
import os
import re
import shutil
import stat
import sys
import sqlite3
import subprocess
from pathlib import Path
from time import monotonic, sleep
from urllib.parse import urlencode
from urllib.request import Request, HTTPRedirectHandler, ProxyHandler, build_opener

from mi_service.locate import DB1, locate, setting
from tools import watchlist as watch
from tools.oci_preopen import tick
from tools.pointb_local import minute_client, save
from tools.selected_paper import books
from tools.watch_prices import BASE_URL, KISHTTPError, daily_page

HOME = watch.HOME.parent / 'prism-swing-health'
WINDOWS_DRIVE = '/mnt/c'
LOW_DISK = 15       # GB
ACCOUNT = Path.home()/'.config/prism-kis/health-account.json'
PAPER = watch.ROOT / 'paper'
PENNY = {'034830': '한국토지신탁', '012800': '대창', '009270': '신원'}
NXT = '424870'
OCI = '010060'
RESEARCH = Path.home()/'.local/state/prism-minute-archive-research/daily-status.json'
TITLES = Path.home()/'.local/state/prism-kis-titles'
QUOTES = {**PENNY, OCI: 'OCI홀딩스'}
KST = watch.KST


def read(path):
    try:
        data = watch.read(path)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def calendar_info(at):
    with closing(sqlite3.connect(locate(watch.HOME/'market/mi.sqlite3').as_uri()+'?mode=ro',
                                 uri=True, timeout=2)) as db:
        cfg = json.loads(db.execute('SELECT calendar FROM db1_config').fetchone()[0])
    day = at.date().isoformat()
    if not cfg['coverage']['from'] <= day <= cfg['coverage']['to']:
        raise ValueError('calendar')
    dates = {row['date']: row for row in cfg['sessions']}
    if day in dates:
        session = dates[day]
        phase = cfg.get('continuous', {}).get(day)
        opened, closed = (datetime.fromisoformat(day+'T'+session[k]+':00+09:00') for k in ('open','close'))
        if phase:
            start, end = (datetime.fromisoformat(phase[k]).astimezone(KST) for k in ('start','end'))
            if start != opened or not start < end <= closed or end.second or end.microsecond:
                raise ValueError('calendar phase')
            session['continuousEnd'] = end.strftime('%H:%M')
        elif closed-opened == timedelta(minutes=390):
            session['continuousEnd'] = (closed-timedelta(minutes=10)).strftime('%H:%M')
    previous = max(d for d in dates if d < day)
    return previous, dates.get(day), min((d for d in dates if day<d<=cfg['coverage']['to']),default=None)


def calendar(at):
    return calendar_info(at)[:2]


def opening(day):
    """When the exchange opens on another trading day. None when its stored row cannot be read."""
    with suppress(ValueError, OSError, sqlite3.Error, KeyError, TypeError, IndexError):
        return calendar_info(datetime.fromisoformat(day+'T12:00:00+09:00'))[1]['open']


def result(state='ok', reason='checked', **values):
    return dict(state=state, reason=reason, values=values)


def measure(fn, at, previous):
    start = monotonic()
    try:
        row = fn()
    except (TimeoutError, subprocess.TimeoutExpired):
        row = result('error', 'timeout')
    except (KISHTTPError, BrokerRejected) as exc:
        # Private evidence only. The public projector drops these fields.
        row = dict(result('error', 'invalid'), brokerCode=broker_code(exc.code))
        if isinstance(exc, KISHTTPError):
            row['httpStatus'] = exc.status
    except (KeyError, IndexError, TypeError, ValueError, AttributeError) as exc:
        row = result('error', 'invalid')
        # Keep transport and broker rejection distinct without logging exception text.
        if isinstance(exc, ValueError):
            message = str(exc)
            if message.startswith('KIS_TOKEN_REJECTED_'):
                row.update(failureKind='REJECTED', brokerCode=broker_code(message.removeprefix('KIS_TOKEN_REJECTED_')))
            elif message == 'KIS_TRANSPORT_FAILED':
                row['failureKind'] = 'TRANSPORT'
            elif message in ('KIS_INVALID_JSON_RESPONSE','KIS_INVALID_RESPONSE_SHAPE'):
                row['failureKind'] = 'RESPONSE'
    except Exception:
        row = result('error', 'offline')
    stamp = at.isoformat(timespec='seconds')
    return dict(row, at=stamp, ms=round((monotonic()-start)*1000),
                lastOk=stamp if row['state'] == 'ok' else previous.get('lastOk'))


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def broker_code(code):
    return code if isinstance(code, str) and re.fullmatch('[A-Z]{3}[0-9]{5}|[A-Z]{4}[0-9]{4}', code) else 'UNKNOWN'


class BrokerRejected(ValueError):
    def __init__(self, code):
        super().__init__('broker')
        self.code = broker_code(code)


def kis(client, api, tr, params):
    req = Request(BASE_URL+'/uapi/domestic-stock/v1/'+api+'?'+urlencode(params),
                  headers={'authorization': 'Bearer '+client.ensure_token(), 'appkey': client.app_key,
                           'appsecret': client.app_secret, 'tr_id': tr, 'custtype': 'P'})
    body = client._get_json(req)
    if body['rt_cd'] != '0':
        raise BrokerRejected(body.get('msg_cd'))
    return body


def number(value):
    if not re.fullmatch(r'[0-9]{1,15}', str(value)):
        raise ValueError('number')
    return int(value)


def snapshot(client, code, market):
    params = dict(FID_COND_MRKT_DIV_CODE=market, FID_INPUT_ISCD=code)
    q = kis(client, 'quotations/inquire-price', 'FHKST01010100', params)['output']
    book = kis(client, 'quotations/inquire-asking-price-exp-ccn', 'FHKST01010200', params)
    if q['stck_shrn_iscd'] != code or book['output2']['stck_shrn_iscd'] != code:
        return None, None, result('error', 'identity')
    if q['temp_stop_yn'] != 'N' or q['mang_issu_cls_code'] != 'N' or q['mrkt_warn_cls_code'] != '00':
        return None, None, result('warn', 'restricted')
    return q, book, None


def nxt_quote(client, at, clock=None):
    q, book, error = snapshot(client, NXT, 'NX')
    if error:
        return error
    top = book['output1']
    price, bid, ask = number(q['stck_prpr']), number(top['bidp1']), number(top['askp1'])
    if not 0 < bid < ask or min(number(top['bidp_rsqn1']), number(top['askp_rsqn1'])) <= 0:
        return result('warn', 'emptyBook')
    low, high = number(q['stck_llam']), number(q['stck_mxpr'])
    if (not 0 < low <= min(price, bid) <= max(price, ask) <= high
            or number(q['aspr_unit']) != tick(price) or any(v % tick(v) for v in (price, bid, ask))):
        return result('warn', 'price')
    stamp = datetime.combine(at.date(), datetime.strptime(top['aspr_acpt_hour'], '%H%M%S').time(), KST)
    received = clock() if clock else at
    if (not -5 <= (received-stamp).total_seconds() <= 180
            or stamp.hour != at.hour or stamp.minute >= 50):
        return result('warn', 'staleBook')
    return result(reason='nxtQuote', price=price, bid=bid, ask=ask)


def quote(client, code, previous, at, session):
    price = number(daily_page(client, code, [previous], QUOTES[code])[previous]['stck_clpr'])
    q, book, error = snapshot(client, code, 'J')
    if error:
        return error
    if price <= 0 or number(q['stck_prpr']) <= 0 or number(q['stck_sdpr']) <= 0:
        return result('error', 'invalid')
    unit = tick(price)
    limit = price // unit * unit
    data = dict(price=price, unit=unit, limit=limit, day=previous)
    if not number(q['stck_llam']) <= limit <= number(q['stck_mxpr']) or limit != price:
        return result('warn', 'price', **data)
    top = book['output1']
    if not any(number(x) for x in (top['askp1'], top['bidp1'], book['output2']['antc_cnpr'])):
        # KRX starts filling the book at 08:30. Empty before the open is expected, not a fault.
        waiting = isinstance(session, dict) and at.strftime('%H:%M') < session['open']
        return result('wait' if waiting else 'warn', 'emptyBook', **data)
    if session:
        stamp = datetime.strptime(top['aspr_acpt_hour'], '%H%M%S').time()
        age = (at - datetime.combine(at.date(), stamp, KST)).total_seconds()
        if not -5 <= age <= 180:
            return result('warn', 'staleBook', **data)
    if number(q['aspr_unit']) != tick(number(q['stck_prpr'])):
        return result('warn', 'price', **data)
    return result(reason='quote', **data)


def waiting_book(row):
    return row.get('state') == 'wait' and row.get('reason') == 'emptyBook'


def account_ids(account_id, product):
    if not (re.fullmatch('[0-9]{8}', account_id) and re.fullmatch('[0-9]{2}', product)):
        raise ValueError('account format')
    return dict(CANO=account_id, ACNT_PRDT_CD=product)


def configure_account():
    import getpass
    if not sys.stdin.isatty() or not sys.stderr.isatty():
        raise SystemExit('WSL 대화형 터미널에서 실행하십시오.')
    try:
        ids = account_ids(getpass.getpass('계좌번호 앞 8자리 (입력 숨김) '),
                          getpass.getpass('상품코드 2자리 (입력 숨김) '))
    except ValueError:
        raise SystemExit('자리수를 확인하십시오.') from None
    ACCOUNT.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        with ACCOUNT.open('x') as stream:
            os.fchmod(stream.fileno(), 0o600)
            json.dump(ids, stream)
    except FileExistsError:
        raise SystemExit('기존 계좌 설정을 보존했습니다. 조회만 하려면 --probe를 사용하십시오.') from None


def inquiry_ids():
    # Never combine identifiers from different sources.
    if 'KIS_CANO' in os.environ or 'KIS_ACNT_PRDT_CD' in os.environ:
        ids = account_ids(os.environ.get('KIS_CANO', ''), os.environ.get('KIS_ACNT_PRDT_CD', ''))
    else:
        try:
            info = ACCOUNT.lstat()
        except FileNotFoundError:
            return None
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError('account permissions')
        config = read(ACCOUNT)
        ids = account_ids(config['CANO'], config['ACNT_PRDT_CD'])
    return ids


def inquire_balance(client, ids):
    return kis(client, 'trading/inquire-balance', 'TTTC8434R', dict(
        **ids, AFHR_FLPR_YN='N', OFL_YN='', INQR_DVSN='02', UNPR_DVSN='01', FUND_STTL_ICLD_YN='N',
        FNCG_AMT_AUTO_RDPT_YN='N', PRCS_DVSN='00', CTX_AREA_FK100='', CTX_AREA_NK100=''))


def account(client, rows, *, penny_test=False):
    ids = inquiry_ids()
    if ids is None:
        return result('unknown', 'unconfigured')
    balance = inquire_balance(client, ids)
    number(balance['output2'][0]['tot_evlu_amt'])
    if not penny_test:
        return result(reason='balance')

    def buying_power(code):
        if rows[code]['state'] != 'ok':
            return result('wait', 'emptyBook') if waiting_book(rows[code]) else result('warn', 'incomplete')
        limit = rows[code]['values']['limit']
        cash = kis(client, 'trading/inquire-psbl-order', 'TTTC8908R', dict(
            **ids, PDNO=code, ORD_UNPR=str(limit), ORD_DVSN='00',
            CMA_EVLU_AMT_ICLD_YN='N', OVRS_ICLD_YN='N'))['output']
        if number(cash['ord_psbl_cash']) < limit or number(cash['nrcvb_buy_qty']) < 1:
            return result('warn', 'cash')
        return result()

    # Keep account inquiries separate from the broader paper quote universe.
    checks = [measure(lambda code=code: buying_power(code), datetime.now(KST), {}) for code in PENNY]
    passed = sum(r['state'] == 'ok' for r in checks)
    worst = max(checks, key=lambda r: ('ok', 'wait', 'warn', 'error').index(r['state']))
    return result(worst['state'], worst['reason'], count=passed, total=len(PENNY))


FIRST_NXT = ('firstAuth', 'firstNxt', 'firstBalance')


def connect(rows, at, key):
    client = None

    def authenticate():
        nonlocal client
        client = minute_client()
        opener = build_opener(ProxyHandler({}), NoRedirect())
        client._opener = lambda req, timeout: opener.open(req, timeout=min(5, timeout))
        client.ensure_token()
        return result()

    rows[key] = measure(authenticate, at, rows.get(key, {}))
    return client if rows[key]['state'] == 'ok' else None


def first_checks(rows, at):
    client = connect(rows, at, 'firstAuth')
    for key, read in [('firstNxt', lambda: nxt_quote(client, at, lambda: datetime.now(KST))),
                      ('firstBalance', lambda: account(client, rows, penny_test=False))]:
        rows[key] = measure(read if client is not None else lambda: result('unknown','auth'), at, {})


def retry_first(rows, first, clock):
    # The time belongs to the retry. Never re-stamp the first observation.
    now = clock()
    if not (first.strftime('%H:%M') == '08:05' and now.strftime('%H:%M') == '08:06'
            and 61 <= (now-first).total_seconds() < 120
            and rows.get('firstAuth', {}).get('state') == 'error'):
        return {}
    retry = {}
    first_checks(retry, now)
    return retry


def first_preflight(rows, prior, at, manual):
    # One scheduled snapshot. Never reuse a manual or later observation as 08:05 evidence.
    hm = at.strftime('%H:%M')
    slot = at.date().isoformat()+'T08:05:'
    observed = any(str(prior.get(k, {}).get('at', '')).startswith(slot)
                   and prior[k].get('reason') not in ('waiting','missing') for k in FIRST_NXT)
    if hm == '08:05' and not manual and not observed:
        first_checks(rows, at)
        return
    for key in FIRST_NXT:
        row = prior.get(key, {})
        if observed and str(row.get('at','')).startswith(slot):
            rows[key] = row
        elif hm <= '08:05' and not observed:
            rows[key] = measure(lambda: result('wait', 'waiting'), at, {})
        elif row.get('reason') == 'missing':
            rows[key] = row
        else:
            rows[key] = measure(lambda: result('unknown', 'missing'), at, {})


def probe(rows, at, previous, session, manual=False, scheduled=False):
    client = connect(rows, at, 'auth')
    if scheduled and session and session['open'] == '09:00':
        rows['nxt'] = measure(lambda: nxt_quote(client, at, lambda: datetime.now(KST)) if client is not None
                              else result('unknown', 'auth'), at, rows.get('nxt', {}))
    for code in [*QUOTES, 'account']:
        def check():
            if rows['auth']['state'] != 'ok':
                return result('unknown', 'auth')
            if code == 'account':
                days = os.environ.get('PRISM_SWING_PENNY_DATES', '').split(',')
                penny_day = bool(session) and at.astimezone(KST).date().isoformat() in days
                return account(client, rows, penny_test=manual or penny_day)
            return quote(client, code, previous, datetime.now(KST), session)
        rows[code] = measure(check, datetime.now(KST), rows.get(code, {}))


def local(port, path, **params):
    headers = {}
    if port in (18787, 18790):
        lines = (watch.ROOT/'READER.env').read_text().splitlines()
        key = next(s.split('=', 1)[1].strip().strip("'\"") for s in lines if s.startswith('PRISM_DB_READER='))
        headers['Authorization'] = 'Bearer '+key
    with closing(HTTPConnection('127.0.0.1', port, timeout=4)) as conn:
        conn.request('GET', path+('?'+urlencode(params) if params else ''), headers=headers)
        reply = conn.getresponse()
        if reply.status != 200 or reply.headers.get_content_type() != 'application/json':
            raise OSError('http')
        return json.loads(reply.read(4_000_000))


CLOSE_JOBS = {'swing-evening': '야간 연구', 'oci-feed': '실시간 시세', 'oci-report': '마감 보고',
              'oci-flows': '수급 저장', 'db1-close': 'DB1 마감', 'db1-feed': 'DB1 시세 기록',
              'company-filings': '공시·실적', 'db1-gather': 'DB1 지표·뉴스·AI 결정',
              'symbol-days': '하루 요약', 'policy-lab': '나란히 모의', 'offsite-backup': 'D드라이브 사본'}


def shown(job):
    """What systemd says about the last run of one job. is-active alone hides a failure behind the next attempt."""
    text = subprocess.run(['systemctl', '--user', 'show', f'prism-{job}.service', '--timestamp=unix', '-p',
                           'SubState,ExecMainStatus,ExecMainStartTimestamp'], timeout=4,
                          capture_output=True, text=True, check=False).stdout
    return dict(line.split('=', 1) for line in text.splitlines() if '=' in line)


def lab_waits():
    """The paper policies ended with code 6 only because minute bars are not complete yet. The next run continues."""
    try:
        run = shown('policy-lab')
        if run['ExecMainStatus'] != '6':
            return False
        start = datetime.fromtimestamp(int(run['ExecMainStartTimestamp'].removeprefix('@')), timezone.utc)
        with closing(sqlite3.connect((watch.HOME.parent/'prism-swing-policy/policy.sqlite3').as_uri()+'?mode=ro',
                                     uri=True, timeout=2)) as db:
            rows = db.execute('SELECT waiting,reason FROM lab_runs WHERE at>=?',
                              (start.isoformat(timespec='microseconds'),)).fetchall()
        return any(waiting for waiting, _ in rows) and not any(reason for _, reason in rows)
    except (OSError, ValueError, KeyError, sqlite3.Error, subprocess.SubprocessError):
        return False


def disk():
    """Free space in GB of this disk or, when that is less, of the Windows drive on which WSL keeps it.
    Below 5 GB tools/swing_preflight.py stops new buys on the next morning."""
    free = shutil.disk_usage(HOME).free
    if os.path.ismount(WINDOWS_DRIVE):
        with suppress(OSError):
            free = min(free, shutil.disk_usage(WINDOWS_DRIVE).free)
    free //= 2**30
    return result(free=free) if free >= LOW_DISK else result('warn' if free >= 5 else 'error', 'space', free=free)


def services():
    units = ['prism-'+s for s in (
        'approved-release-dashboard', 'approved-release-mi-20874fbb', 'watch-reader', 'agent-db1',
        'private-release-proxy', 'tailscale-web', 'status-mcp', 'agent-paper-status', 'pointb-quotes',
        'swing-archive.timer', 'watch-sync.timer', 'watch-preopen.timer', 'watch-company.timer', 'watch-backup.timer',
        'oci-r3-report.timer', 'oci-r4-report.timer', 'pointb-hourly.timer')]
    if (watch.HOME/OCI/'forward/selection.json').exists():
        units=[u for u in units if u not in ('prism-oci-r3-report.timer','prism-oci-r4-report.timer','prism-pointb-hourly.timer')]
        units.extend(['prism-selected-paper.timer',*('prism-paper-morning@'+code+'.timer' for code in books(watch.HOME) if code != OCI)])
    # The feed recorder exists only while DB1 is in use, the jobs with their own store in DB1 once they have run,
    # the second backup copy where another disk has been set up for it.
    # The paper policies side by side count once their timer is installed.
    absent = {'db1-feed': not setting(watch.HOME),
              'company-filings': not (watch.HOME.parent/DB1/'stores/company/company.sqlite3').exists(),
              'db1-gather': not (watch.HOME.parent/DB1/'stores/gathered/gathered.sqlite3').exists(),
              'symbol-days': not (watch.HOME.parent/DB1/'stores/summary/summary.sqlite3').exists(),
              'policy-lab': not (Path.home()/'.config/systemd/user/prism-policy-lab.timer').exists(),
              'offsite-backup': not (Path.home()/'.config/systemd/user/prism-offsite-backup.timer').exists()}
    timers = [job for job in CLOSE_JOBS if not absent.get(job)]
    units.extend('prism-'+job+'.timer' for job in timers)
    # Completed oneshots normally become inactive. A timer can stay active after its job failed.
    jobs = ['prism-'+job+'.service' for job in timers]
    states = subprocess.run(['systemctl', '--user', 'is-active', *units, *jobs], timeout=4,
                            capture_output=True, text=True, check=False).stdout.splitlines()
    count = states[:len(units)].count('active')
    failed = [job for job, state in zip(timers, states[len(units):])
              if state not in ('active', 'inactive', 'activating', 'deactivating', 'reloading')
              or job == 'offsite-backup' and state == 'activating' and shown(job).get('SubState') == 'auto-restart']
    waiting = {}
    if 'policy-lab' in failed and lab_waits():
        failed.remove('policy-lab')
        waiting = dict(waitingJobs=['policy-lab'])
    if count != len(units) or failed or len(states) != len(units)+len(jobs):
        # Name units only when every state was returned. Short output cannot be matched to units.
        named = {} if len(states) != len(units)+len(jobs) else dict(
            stopped=[unit.removeprefix('prism-') for unit, state in zip(units, states) if state != 'active'])
        return result('error', 'service', count=count, total=len(units), failedJobs=failed, **named, **waiting)
    return result(count=count, total=len(units), **waiting)


def storage(at):
    data = watch.audit(at)
    if not all(data[k] for k in ('integrity', 'foreignKeys', 'uniqueRevisions', 'calendarCovers')):
        return result('error', 'integrity')
    if not data['checksumVerified'] or watch.ledger_missing(data['backup']):
        return result('error', 'backup')
    backup = datetime.strptime(data['backup'], '%Y%m%d-%H%M%S').replace(tzinfo=KST)
    if not timedelta(0) <= at-backup <= timedelta(hours=26):
        return result('warn', 'backup')
    if data['storage'] != 'OK':
        # Group a summary and a ticker only when the audit proves a single cause.
        symbols = data.get('symbols', {})
        gaps = [k for k, v in symbols.items() if v.get('previousMinuteGaps')]
        if (len(gaps) == 1 and gaps[0] in ('005850', '005930', OCI)
                and all(v.get('publishedMatches') is True and v.get('dailyGaps') == []
                        and isinstance(v.get('previousMinuteGaps'), list) for v in symbols.values())):
            return result('warn', 'incomplete', minuteGapSymbol=gaps[0], day=symbols[gaps[0]]['lastDue'])
        return result('warn', 'incomplete', gapAudit=True)
    return result(day=backup.date().isoformat())


def quality(code, day, at, session):
    p = read(watch.HOME/code/'prices.json')
    daily, minute = p['daily'], p['minute']
    if (p['symbol'] != code or daily['through'] != day or p['lastAttempt']['status'] != 'OK'
            or not daily.get('sma121') or daily.get('gaps') or watch.unasked(code, day, minute)
            or (minute.get('through') or '') < day):
        return result('warn', 'incomplete')
    stamp = datetime.fromisoformat(p['as_of']).astimezone(KST)
    if session and at.strftime('%H:%M') >= '07:40' and not at.replace(
            hour=7, minute=30, second=0, microsecond=0) <= stamp <= at:
        return result('warn', 'sync')
    if (daily.get('closeStatus') == 'AFTER_MATCH' and daily.get('closeVerified') is True
            and daily.get('afterMinute') == '195900' and daily.get('afterClose') == daily['close']
            and daily.get('regularClose') and daily['close'] > 0):
        return result(reason='sessions', day=day, price=daily['close'], regular=daily['regularClose'],
                      continuous=minute.get('lastPrice') if minute.get('through') == day and
                      minute.get('last') == '151900' else None)
    if daily['closeVerified'] is not True or daily['close'] != daily['regularClose']:
        return result('warn', 'close', day=day, price=daily.get('close'), regular=daily.get('regularClose'))
    return result(day=day, price=daily['close'])


def research(due, morning):
    """Is storage for the three research-only symbols still moving? Advisory: warn at most, no prices."""
    if not due:
        return result('unknown', 'missing')
    if due < '2026-12-23':
        return result('wait', 'waiting')
    try:
        data = json.loads(RESEARCH.read_bytes())
        rows = {code: dict(through=r['through'], pending=len(r['pending']), result=r['result'], error=r.get('error'),
                           missing=sum(g['minutes'] for g in r['gaps'].values()),
                           titles=(TITLES/morning/(code+'.json')).is_file()) for code, r in data['symbols'].items()}
        current = sum((r['through'] or '') >= due and not r['pending'] and r['titles'] for r in rows.values())
        # "missing" counts minutes KIS did not return. It stays visible and is never filled.
        values = dict(count=current, total=len(rows), day=min(r['through'] or '' for r in rows.values()) or None,
                      symbols=rows)
        if current < len(rows):
            return result('warn', 'incomplete', **values)
        return result(reason='partial' if any(r['missing'] for r in rows.values()) else 'checked', **values)
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return result('warn', 'missing')


def market(port, day, at, *, pending=False):
    data = local(port, '/api/market/read', symbol=OCI, origin='receipt', interval='1d',
                 bars=120, format='json', as_of=at)
    if data['symbol'] != OCI or data['decisionEligible'] is not False:
        return result('error', 'identity')
    last = data['points'][-1]
    if (last['day'] == day and not data.get('gaps') and data['status'] == 'partial'
            and data.get('missing') == ['WARMUP']):
        values = [p['indicators'].get('SMA20') for p in data['points']]
        # A 20-session average can lack at most 19 leading observations.
        start = next((i for i, v in enumerate(values) if v is not None), len(values))
        ready = len(values) == 120 and start < 20 and all(float(v or 0) > 0 for v in values[start:])
        return result('ok' if ready else 'warn', 'history' if ready else 'warmup', day=day)
    # Only the newest close may be late, and only until the next session's 07:18 run of prism-db1-close.
    # A run that failed for another reason has its own line.
    if (pending and data.get('gaps') == [day] and last['day'] < day
            and set(data.get('missing') or []) <= {'MISSING_SESSIONS', 'WARMUP'}):
        return result('wait', 'closeWait', day=last['day'])
    if last['day'] != day or data.get('gaps') or data['status'] != 'complete':
        return result('warn', 'partial', day=last['day'])
    return result(day=day)


def mcp_status():
    python = Path.home()/'.local/share/prism-status-mcp/venv/bin/python'
    if not python.is_file():
        return result('unknown', 'missing')
    probe = subprocess.run([str(python), '-B', '-m', 'tools.status_mcp.check'],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
    return result() if probe.returncode == 0 else result('error', 'offline')


def dashboard():
    for view in ('live-status', 'live-policy', 'paper-policy', 'agentic-decision', 'market-intelligence'):
        d = local(8283, '/api/gui/v1/snapshot', view=view, ticker=OCI)
        if d['ticker'] != OCI or d['view'] != view:
            return result('error', 'identity')
    return result(count=5, total=5)


def archive(day, at):
    chart = local(18786, '/v1/chart', entity='KR.010060', interval='1d', limit=1)
    date = max(r['day'] for r in chart['items'] if r['entity'] == 'KR.010060')
    snap = local(18786, '/v1/asof', entity='KR.010060', date=at.date().isoformat(),
                 asOf=at.astimezone(timezone.utc).isoformat(), limit=100, **{'from': day})
    def current(item):
        if item.get('day') != day or item.get('entity') != 'KR.010060' or item.get('slot') != '1d':
            return False
        if item.get('quality') == 'complete':
            return True
        bar = item.get('payload', {})
        if item.get('origin') != 'reconstructed' or item.get('source') != 'sessions.v1':
            return False
        # Cross-check the full continuous session, including shortened trading days.
        from tools import watch_prices
        store = watch_prices.Store(watch.HOME/'market')
        labels = watch_prices.labels(store.cal.session(day), watch_prices.now())
        return (item.get('quality') == 'partial' and labels and bar.get('minutes') == len(labels)
                and bar.get('first') == labels[0] and bar.get('last') == labels[-1] and bar.get('close', 0) > 0)

    if (date != day or snap.get('revisionIssues') != [] or snap.get('status') not in ('ok', 'partial')
            or snap.get('decisionEligible') is not False or not any(map(current, snap.get('chart', [])))):
        return result('warn', 'partial', day=date)
    return result(reason='archiveChart' if snap['status'] == 'partial' else 'checked', day=date)


def schedule(day):
    d = local(18789, '/status.json')
    found = {r['task']: r['enabled'] for r in d['rows']}
    needed = {found.get(task) for task in ('collect', 'verify', 'decision')}
    if d['date'] == day and '확인 불가' in needed and needed <= {'켜짐', '확인 불가'}:
        return result('warn', 'offline')    # Windows could not be asked. That does not say the job is off.
    if d['date'] != day or needed != {'켜짐'}:
        return result('error', 'schedule')
    return result()


def automation(at, session, add):
    day, hm = at.date().isoformat(), at.strftime('%H:%M')

    def step(name, ready):
        d = read(PAPER/'status'/day/(name+'.json'))
        if name == 'collect' and d.get('date') == day and d.get('status') == 'PARTIAL':
            return result('warn', 'partial', missing=d['missing'])     # Only parts that trading does not need.
        if d.get('date') != day or d.get('status') not in ready:
            # A recorded failure is a fault. An absent or partial result is not proven to be one.
            failed = d.get('date') == day and d.get('status') == 'FAILED'
            return result('error' if failed else 'warn', 'missing')
        return result()

    def final():
        d = read(watch.HOME/'checks'/(day+'.json'))
        if d.get('date') != day or d.get('status') != 'PAPER_CHECKED' or not d.get('checks'):
            return result('warn', 'hold')
        if not all(v is True for v in d['checks'].values()):
            return result('warn', 'hold')
        return result()

    def report(path, policy):
        d = read(path)
        if (d.get('date') != day or d.get('policy') != policy or d.get('mode') != 'PAPER_ONLY'
                or d.get('decisionEligible') is not False
                or d.get('status') not in ('PREOPEN', 'INTRADAY', 'MARKED')):
            return result('warn', 'missing')
        return result()

    def bars():
        p = read(watch.HOME/OCI/'prices.json')
        if (p['minute']['through'] != day or not p['minute']['last']
                or p['lastAttempt']['status'] != 'OK'):
            return result('warn', 'sync')
        stamp = datetime.fromisoformat(p['as_of']).astimezone(KST)
        last = datetime.strptime(p['minute']['last'], '%H%M%S').time()
        cutoff = datetime.combine(at.date(), datetime.strptime(session['close'], '%H:%M').time(), KST)
        if stamp > at or min(at, cutoff) - datetime.combine(at.date(), last, KST) > timedelta(minutes=70):
            return result('warn', 'sync')
        return result(day=day, minute=number(p['minute']['last']))

    def due(key, start, fn, deadline=None):
        def check():
            if not session or hm < start:
                return result('wait', 'waiting' if session else 'closed')
            row = fn()
            if deadline and hm < deadline and row['reason'] in ('missing', 'hold'):
                return result('wait', 'waiting')
            return row
        add(key, check)

    def company():
        if read(watch.HOME/'005850/company.json').get('report_date') != day:
            return result('warn', 'missing')
        return result()

    due('collect', '08:10', lambda: step('collect', ('COLLECTED',)), '08:30')
    due('company', '08:18', company, '08:35')
    due('verify', '08:35', lambda: step('verify', ('VERIFIED',)), '08:40')
    due('decision', '08:40', lambda: step('decision', ('PAPER_READY', 'ALREADY_SAVED')), '08:50')
    if (watch.HOME/OCI/'forward/selection.json').exists():
        for code in books(watch.HOME):
            due('paper'+code, '08:52', lambda c=code: result() if watch.selected_report(watch.HOME,c,day,at)
                else result('warn','missing'), '08:55')
    else:
        due('r3', '08:52', lambda: report(watch.REPLAY/'latest.json', 'OCI-20261219-R3'), '08:55')
        due('r4', '08:52', lambda: report(PAPER/'r4/latest.json', 'R4'), '08:55')
    due('final', '08:55', final, '08:56')
    due('bars', '10:04' if session and session['open'] == '10:00' else '09:04', bars)


EARLY = ('services', 'storage', 'gui', 'schedule', 'auth', *QUOTES, 'nxt', 'watch',
         'close010060', 'collect', 'verify')


def early(rows, *, include_nxt=True):
    # A book that has not opened yet is neither passed nor blocked: leave it out of the total.
    checks = [key for key in EARLY if (key != 'nxt' or include_nxt) and not waiting_book(rows.get(key, {}))]
    blocked = sum(rows.get(k, {}).get('state') != 'ok' for k in checks)
    return result('warn' if blocked else 'ok', 'earlyHold' if blocked else 'checked',
                  count=len(checks)-blocked, total=len(checks))


def collect(at, old, manual=False):
    day, hm = at.date().isoformat(), at.strftime('%H:%M')
    from tools import swing_observation as observation
    try:
        previous, session, following = calendar_info(at)
    except (ValueError, OSError, sqlite3.Error, KeyError, TypeError, IndexError):
        previous, session, following = None, None, None
    today = old.get('date') == day
    prior = old.get('rows', {})
    rows = {}

    def add(key, fn):
        rows[key] = measure(fn, at, prior.get(key, {}))

    def cached(key, fn, due):
        row = prior.get(key)
        if not row or not today or due or (row['state'] != 'ok' and hm.endswith(':00')):
            add(key, fn)
        else:
            rows[key] = row

    open_at = session['open'] if session else None
    test_at = '09:30' if open_at == '10:00' else '08:30'
    quote_ids = ['auth', *QUOTES, 'account']
    if open_at == '09:00':
        first_preflight(rows, prior if today else {}, at, manual)
    if not session or open_at == '09:00':
        quote_ids.append('nxt')
    for key in quote_ids:
        if today and key in prior:
            rows[key] = prior[key]
        else:
            overdue = session and hm > test_at
            add(key, lambda: result('unknown', 'missing') if overdue else
                result('wait', 'waiting' if session else 'closed'))
    scheduled = session and hm == test_at and not (today and old.get('probed'))
    if manual or scheduled:
        probe(rows, at, previous, session, manual, scheduled)
    elif session and hm > test_at and (not today or not old.get('probed')):
        for key in quote_ids:
            add(key, lambda: result('unknown', 'missing'))
    due_day = day if session and hm >= '15:45' else previous
    add('services', services)
    add('disk', disk)
    previous_storage = prior.get('storage', {})
    legacy_gap = (previous_storage.get('reason') == 'incomplete'
                  and not previous_storage.get('values'))
    cached('storage', lambda: storage(at), legacy_gap or hm in ('08:00', '16:45'))
    add('gui', dashboard)
    add('mcp', mcp_status)
    # No session has begun since the due day: the same evening, a holiday or the next morning before the job.
    pending = due_day == day or not session or hm < '07:25'
    add('db1', lambda: market(18787, due_day, at.isoformat(), pending=pending))
    add('watch', lambda: market(18790, due_day, at.isoformat()))
    # The close is published late while after-hours trading goes on, and the chart store is filled at 16:55. When only
    # that is missing it is a wait until 17:00. quality() says "close" only after everything else was in place.
    settling = due_day == day and hm < '17:00'

    def stored():
        row = archive(due_day, at)
        waits = settling and row['state'] != 'ok' and archive(previous, at)['state'] == 'ok'
        return result('wait', 'settling', day=previous) if waits else row

    def close(code):
        row = quality(code, due_day, at, session)
        return dict(row, state='wait', reason='settling') if settling and row['reason'] == 'close' else row
    add('archive', stored)
    add('schedule', lambda: schedule(day))
    for code in (OCI, '005850'):
        add('close'+code, lambda: close(code))
    # Bars are collected at 17:35, headlines at 08:33.
    add('research', lambda: research(day if session and hm >= '18:10' else previous,
                                     day if session and hm >= '08:36' else previous))
    automation(at, session, add)
    # Do not reconstruct a pre-decision check from a later observation.
    early_at = '09:38' if open_at == '10:00' else '08:38'
    if session and hm == early_at:
        add('early', lambda: early(rows, include_nxt=open_at == '09:00'))
    elif session and hm > early_at:
        if today and prior.get('early', {}).get('at', '')[11:16] == early_at:
            rows['early'] = prior['early']
        else:
            add('early', lambda: result('unknown', 'missing'))
    else:
        add('early', lambda: result('wait', 'waiting' if session else 'closed'))
    report = dict(version=1, date=day, at=at.isoformat(timespec='seconds'), session=bool(session),
                probed=bool(session and hm == test_at or today and old.get('probed')), rows=rows,
                nextOpen=opening(following), papers=list(books(watch.HOME)))
    if today and 'firstRetry' in old:
        report['firstRetry'] = old['firstRetry']
    if previous:
        report['observation']=observation.observe(watch.HOME,PAPER,at,previous,session,following,rows,old,manual)
    else:
        report['calendarUnknown']=True
    report['orderSchedule']=observation.schedule(at, HOME.parent/'prism-penny-order')
    return report


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--probe', action='store_true', help='Run an explicit read-only KIS diagnostic')
    parser.add_argument('--setup-account', action='store_true', help='Configure private inquiry IDs and probe')
    args = parser.parse_args()
    os.umask(0o077)
    HOME.mkdir(parents=True, exist_ok=True)
    with (HOME/'run.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.setup_account:
            configure_account()
        at = datetime.now(KST)
        report = collect(at, read(HOME/'latest.json'), args.probe or args.setup_account)
        save(HOME/report['date']/(at.strftime('%H%M%S')+'.json'), report)
        save(HOME/'latest.json', report)
        first = report['rows'].get('firstAuth', {})
        if (not args.probe and not args.setup_account and report['session']
                and at.strftime('%H:%M') == '08:05' and first.get('state') == 'error'
                and first.get('at') == report['at'] and 'firstRetry' not in report):
            # The initial evidence is already durable. Allow a full token cooldown.
            sleep(61)
            retry = retry_first(report['rows'], at, lambda: datetime.now(KST))
            if retry:
                later = datetime.now(KST)
                updated = dict(report, firstRetry=retry, at=later.isoformat(timespec='seconds'))
                save(HOME/report['date']/(later.strftime('%H%M%S')+'.json'), updated)
                save(HOME/'latest.json', updated)
                print('08:05 authentication retry', {k:v['state'] for k,v in retry.items()})
        print(report['date'], {k: v['state'] for k, v in report['rows'].items()})


if __name__ == '__main__':
    main()
