"""Private Telegram fault alerts for Swing. Nothing is sent unless PRISM_SWING_ALERTS=on.

Delivery reuses prism_core.ops_alert (maintenance chat only). This module adds what a timer needs:
one message per new fault, a recovery message, an hourly limit and a record of confirmed delivery.
"""
import argparse
from contextlib import contextmanager
from datetime import date, datetime, timedelta
import fcntl
from importlib.util import find_spec
import json
import os
from pathlib import Path
import re
import stat
import subprocess
from types import SimpleNamespace

from prism_core import ops_alert
from prism_core.log_redaction import redact
from tools import swing_health as h
from tools.pointb_local import save
from tools.swing_events import CALENDAR, no_buy_days, reviewed  # noqa: F401  The phone notifier reads all three here.
from tools.swing_live_h1 import AFTER_OPEN, REASON as CORE, traded
from tools.swing_live_ledger import CAUSES

HOME = h.HOME.parent/'prism-swing-alert'
LIVE = h.HOME.parent/'prism-live-oci'
FEED = h.HOME.parent/'prism-feed/latest.json'
CONFIG = Path.home()/'.config/prism-alert/telegram.env'
KEYS = ('PRISM_SWING_ALERTS', 'PRISM_SWING_DAILY', 'OPS_ALERT_BOT_TOKEN', 'OPS_ALERT_CHAT_ID')
REPEAT = timedelta(hours=6)  # Same interval as tools/ops_watchdog.py.
HOURLY_LIMIT = 6
HOURLY_MORE = 3         # for every other live stock
OPENING = timedelta(minutes=2)      # The first trade of the day may take this long.
STALE = timedelta(minutes=5)
UNCLEAR = timedelta(minutes=3)      # Nobody can say whether the stock trades normally, or it is halted.
LONG_VI = timedelta(minutes=10)     # A volatility interruption that was read well ends by itself after a few minutes.
DECIDES = timedelta(minutes=8)      # From the check before the open until the executor knows whether R6 may buy.
RECONCILE_DELAY = timedelta(minutes=2)
ORDERED = timedelta(minutes=2)      # After the open the first buys are surely sent, also after a hold of ten seconds.
NO_ORDER = timedelta(minutes=10)     # After the open. Until then a stock without its first order is waited for.
RESULT = timedelta(minutes=15)      # after the close
LATEST = timedelta(minutes=31)      # After the close. The executor tries for thirty minutes to end its day properly.
SETTLED = timedelta(minutes=3)     # After the close the executor's final check, two minutes later, is surely on record.
CRITICAL = frozenset(('live', 'live.halt', 'live.limit', 'live.order', 'live.reconcile',
                      'live.stale', 'live.error', 'live.failing', 'live.cause', 'live.unmanaged', 'live.foreign'))
# Evaluated only during the session, so they disappear at the close without being fixed.
SESSION_ONLY = frozenset(('live.feed', 'live.stale', 'live.executor', 'live.reconcile_pending', 'live.unmanaged',
                          'live.foreign', 'live.other', 'live.status'))
# One day's record. It is sent once that day, and its absence is not a recovery.
ONCE = frozenset(('preflight', 'daily.review', 'daily.read', 'live.unsold', 'live.unseen', 'live.rebased',
                  'live.lastday', 'live.cut', 'pc.disk'))
DAILY = frozenset(('day.orders', 'day.close'))      # never use up the hourly budget of the faults
CUT = ('live.lastday', 'live.cut')     # A day that ended before its close, told the next morning and the same evening.
# Critical while real shares or orders are open, because nothing can sell them. Without any it can wait its turn.
WHILE_HELD = frozenset(('live.feed', 'live.status', 'live.executor', 'health.calendar'))
FEED_LOST = 'OCI 실시간 시세가 끊겼습니다. 시세가 돌아올 때까지 자동 매수와 매도를 하지 못합니다.'
# With several live stocks a lost connection is one fault that names none of them.
FEED_DOWN = '실시간 시세가 끊겼습니다. 시세가 돌아올 때까지 자동 매수와 매도를 하지 못합니다.'
NO_TRADE = 'live.trades'        # Common in this stock. The quotes still arrive, so it is never critical.
JOB_FAILED = ' 작업이 실패했습니다.'
UNIT_NAME = re.compile(r'[a-z][a-z0-9-]{0,50}(@\d{6})?(\.timer)?')
UNIT_SYMBOLS = {'005850': '에스엘', '005930': '삼성전자'}  # clean() hides ticker digits.
CRITICAL_ATTEMPTS = 3  # Includes the first attempt.
CRITICAL_WINDOW = timedelta(minutes=5)
LABELS = {
    'auth': '한투 인증', 'firstAuth': '08:05 한투 인증', 'account': '계좌 조회', 'firstBalance': '08:05 잔고 조회',
    h.OCI: 'OCI홀딩스 시세', 'services': '서비스·예약', 'storage': '시세 DB·백업', 'gui': '대시보드',
    'mcp': 'MCP', 'disk': '디스크 여유', 'db1': 'DB1 일봉', 'watch': '관심종목 시세', 'archive': '시황 보관소', 'schedule': '장전 작업 예약',
    # The names of the page 작업 일정. The live plan of the morning is another job.
    'collect': '장전 자료 수집', 'verify': '장전 자료 검증', 'decision': 'OCI 모의 판단', 'final': '모의투자 최종 대조'}
REASONS = {
    'timeout': '응답이 늦습니다', 'offline': '연결하지 못했습니다', 'invalid': '응답이 올바르지 않습니다',
    'service': '중지된 항목이 있습니다', 'missing': '작업이 실패했습니다', 'identity': '다른 종목이 응답했습니다',
    'integrity': 'DB 검사를 통과하지 못했습니다', 'backup': '백업 검증에 실패했습니다', 'schedule': '예약이 꺼져 있습니다',
    'space': '남은 공간이 5GB보다 적습니다. 이대로 두면 다음 장전 점검에서 막혀 새로 사지 않습니다. C 드라이브에서 쓰지 않는 파일을 지우십시오'}
# The broker grants the use of its API for one year. A renewal gives a new key.
KEY_REFUSED = ('증권사가 API 키를 받지 않았습니다. 이용 기간(1년)이 끝났거나 키를 새로 받으셨을 수 있습니다. '
               '그대로 두면 조회와 주문, 가진 주식의 손절이 되지 않습니다. 증권사 앱에서 보유와 주문을 직접 확인하십시오')
SERVICE_END = Path.home()/'.config/prism-kis/service-end'      # the last day of that year, e.g. 2027-12-17


CHECK_NAMES = {
    'session': '거래일', 'events': '배당락·신규 매수 제한 일정', 'stock': '거래 제한', 'daily_bar': '전일 시세',
    'preopen_data': '장전 자료', 'broker_login': '한투 로그인', 'broker_balance': '계좌 확인',
    'broker_cash': '주문 가능 여부', 'broker_debt': '신용·미수 확인', 'broker_orders': '미체결 조회',
    'reconcile': '보유분 대조', 'ai_decision': '당일 AI 판단', 'loss_limit': '손실 한도',
    'kill_switch': '비상 정지', 'alert': '알림 시험', 'sleep': '절전·로그인', 'disk': '디스크 여유',
    'clock': '시계 오차', 'approval': '당일 승인', 'system_ready': '시스템 시험'}


# Checks that only matter for new buys and fail by themselves without an approval.
FOR_BUYS = frozenset(('approval', 'system_ready', 'loss_limit', 'preopen_data', 'ai_decision', 'daily_bar', 'events'))
SET_CLOCK = ('\nPC 시계는 윈도우 설정 → 시간 및 언어 → 날짜 및 시간에서 "지금 동기화"를 한 번 누르시면 됩니다. '
             '개장 전이면 몇 분 안에 다시 점검합니다.')      # The same words after the open, or they would be sent again.
FREE_MEMORY = ('\n윈도우가 제때 답하지 않아 절전 설정이나 디스크를 확인하지 못했습니다. 가상 휴대전화처럼 메모리를 많이 쓰는 '
               '프로그램이 켜져 있으면 닫아 주십시오. 개장 전이면 몇 분 안에 다시 점검합니다.')
CHANGED = ('승인이 지금 프로그램과 맞지 않아 새로 사지 않습니다. 가진 주식은 계속 관리합니다. '
           '다시 승인하시려면 PC에서 prism-swing live approve 를 입력해 주십시오.')
ENDED = dict(REVOKED='승인을 해제하신 상태라 새로 사지 않습니다. 가진 주식은 계속 관리합니다.',
             CONFIG=CHANGED, CONFIG_OR_REVOKED=CHANGED,
             TOTAL_LOSS='누적 손실 한도에 닿아 승인이 끝난 상태입니다. 새로 사지 않습니다.')


def settings():
    """Load the private file. The environment wins, and values are never returned or logged."""
    try:
        info = CONFIG.lstat()
    except FileNotFoundError:
        return
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError('alert settings permissions')
    for line in CONFIG.read_text().splitlines():
        key, found, value = line.partition('=')
        if found and key.strip() in KEYS:
            os.environ.setdefault(key.strip(), value.strip().strip('"\''))


def channel():
    """Return why nothing can be sent, or None when the channel is usable."""
    try:
        settings()
    except (OSError, ValueError):
        return '알림 설정 파일을 읽지 못했거나 파일 권한이 안전하지 않습니다.'
    if os.environ.get('PRISM_SWING_ALERTS', '').strip().lower() != 'on':
        return '알림 발송이 꺼져 있습니다.'
    if not all(ops_alert._target()):
        return '텔레그램 알림 설정이 없습니다.'
    if find_spec('httpx') is None:
        return '알림 전송에 필요한 httpx가 설치되어 있지 않습니다.'
    return None


def clean(text):
    """Last guard before sending: no token, account, order number or amount."""
    text = re.sub(r'\d[\d,.]*\s*[천만억]*\s*원', '(금액 생략)', redact(text))
    return re.sub(r'\d{1,3}(?:,\d{3})+|\d{5,}(?:-\d+)*', '(숫자 생략)', text)


def read(path):
    data = json.loads(path.read_bytes())
    if not isinstance(data, dict):
        raise ValueError('record')
    return data


def load():
    """A missing record is an empty one. A damaged record is an error, not an empty one."""
    try:
        data = read(HOME/'state.json')
    except FileNotFoundError:
        return dict(active={}, deliveries=[])
    if not isinstance(data['active'], dict) or not isinstance(data['deliveries'], list):
        raise ValueError('record')
    return data


@contextmanager
def record():
    HOME.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (HOME/'run.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            state = load()
        except (ValueError, KeyError):
            # Keep the damaged file for review. Alerts must go on without it.
            os.replace(HOME/'state.json', HOME/'state.damaged.json')
            state = dict(active={}, deliveries=[])
        yield state
        save(HOME/'state.json', state)


def deliver(state, at, kind, keys, text, sender):
    try:
        ok = channel() is None and (sender or ops_alert.send_ops_alert_sync)(clean(text)) is True
    except Exception:
        ok = False
    state['deliveries'] = [*state['deliveries'], dict(
        at=at.isoformat(timespec='seconds'), kind=kind, keys=sorted(keys), delivered=ok)][-200:]
    return ok


def title(at):
    return f'[PRISM 스윙] {at:%m/%d %H:%M}'


# Several live stocks. `cfg` is None as long as OCI is the only one: then keys and texts name no stock.

def stocks(at):
    """The live stocks to report about: [None] for OCI alone, else the config of each, OCI first."""
    try:
        from tools.swing_live_symbols import taking_part
        found = [cfg for cfg in taking_part(LIVE, lambda: at) if cfg.root == LIVE or not begins_later(cfg, at)]
    except Exception as exc:        # must not hold up the alerts about OCI
        print('Other live stocks unknown', type(exc).__name__)
        found = []
    return found if len(found) > 1 else [None]


def begins_later(cfg, at):
    """Approved after today's open. The checks and jobs of today did not know this stock, so nothing is missing."""
    from tools.swing_live_approval import STANDING
    from tools.swing_live_ledger import control
    day = at.date().isoformat()
    try:
        session = h.calendar_info(at)[1]
        given = max((control(cfg.root/name)['at'] for name in STANDING.values() if (cfg.root/name).exists()),
                    default='')
        return bool(session) and not (cfg.root/day).exists() and given[:16] >= f"{day}T{session['open']}"
    except Exception:
        return False


def folder_of(cfg):
    return cfg.root if cfg else LIVE


def label(cfg):
    return 'OCI' if cfg is None or cfg.ticker == h.OCI else cfg.name


def name_of(cfg):
    return cfg.name if cfg else 'OCI홀딩스'


def tag(key, cfg):
    """OCI has the plain key. That of another stock ends with its number."""
    return key if cfg is None or cfg.ticker == h.OCI else f'{key}@{cfg.ticker}'


def plain(key):
    return key.partition('@')[0]


def owner(key):
    """The config of the stock in a key, None for a plain one."""
    ticker = key.partition('@')[2]
    if ticker:
        from tools.swing_live_symbols import config
        return config(ticker, LIVE)


def critical(key, held=False):
    """Safety incidents have a separate delivery budget from routine alerts."""
    return plain(key) in CRITICAL or held and plain(key) in WHILE_HELD


def exposed(at, cfg=None):
    """Whether the executor's books show real shares or open orders. Unreadable books count as yes."""
    from tools import swing_live_ledger as ledger
    try:
        return bool(ledger.exposed(folder_of(cfg), at.date().isoformat(), lambda: at))
    except Exception:
        return True


def awaited(at, cfg=None):
    """Whether the real executor has work today. Only a recorded NO_GO without open shares or orders says no."""
    day = at.date().isoformat()
    try:
        record = read(folder_of(cfg)/day/'preflight.json')
        return record['date'] != day or record['decision'] != 'NO_GO' or exposed(at, cfg)
    except (OSError, ValueError, KeyError):
        return True


def publishing(at, cfg=None):
    """Whether an executor has written a normal record within the last minute."""
    try:
        data = read(folder_of(cfg)/at.date().isoformat()/'status.json')
        return data.get('failing') is not True and recent(data['at'], at, timedelta(minutes=1))
    except (OSError, ValueError, KeyError, TypeError):
        return False


def suppress(state, at, kind, keys, reason):
    """Keep a bounded record of skipped sends, including the affected keys."""
    entry = dict(at=at.isoformat(timespec='seconds'), kind=kind, keys=sorted(keys), reason=reason)
    state['suppressed'] = [*state.get('suppressed', []), entry][-200:]


def critical_history(state, at):
    failures = []
    for f in state.get('criticalFailures', []):
        try:
            if (critical(f['key'], True) and f['phase'] in ('fault', 'recovery')
                    and at-datetime.fromisoformat(f['at']) < CRITICAL_WINDOW):
                failures.append(f)
        except (KeyError, TypeError, ValueError):
            continue
    state['criticalFailures'] = failures
    return failures


def reset_critical_attempts(state, at, faults):
    """A resolved incident can alert immediately if it starts again."""
    state['criticalFailures'] = [f for f in critical_history(state, at)
                                 if (f['key'] in faults) == (f['phase'] == 'fault')]


def critical_ready(state, at, keys, phase):
    """Limit repeated failed attempts independently for each incident and phase."""
    failures = critical_history(state, at)
    keys = list(keys)
    blocked = [k for k in keys if sum(f['key'] == k and f['phase'] == phase
                                     for f in failures) >= CRITICAL_ATTEMPTS]
    if blocked:
        suppress(state, at, 'critical', blocked, 'critical_retry_limit')
    return [k for k in keys if k not in blocked]


def critical_result(state, at, keys, phase, ok):
    """A confirmed send clears this phase's failures, allowing later incidents."""
    keys = set(keys)
    failures = state.get('criticalFailures', [])
    if ok:
        failures = [f for f in failures if f['key'] not in keys or f['phase'] != phase]
    else:
        failures = [*failures, *(dict(at=at.isoformat(timespec='seconds'), key=k, phase=phase)
                                  for k in sorted(keys))]
    state['criticalFailures'] = failures


def legacy_reconcile(text):
    """Discard old unconfirmed alerts without announcing a false recovery."""
    return isinstance(text, str) and text.endswith('의 잔고 대조 결과를 확인하지 못했습니다.')


def routine_count(state, at):
    return sum(d['kind'] not in ('critical', 'fill') and not {*d.get('keys', ())} & DAILY
               and at-datetime.fromisoformat(d['at']) < timedelta(hours=1) for d in state['deliveries'])


def test(at, sender=None, *, outcome=None):
    """Send the daily test once. Only a confirmed delivery counts."""
    with record() as state:
        if tested(state, at) is True:
            return True
        tests = sum(d['kind'] == 'test' and at-datetime.fromisoformat(d['at']) < timedelta(hours=1)
                    for d in state['deliveries'])
        if tests >= HOURLY_LIMIT:
            suppress(state, at, 'test', [], 'hourly_limit')
            if outcome is not None:
                outcome['limited'] = True
            return False
        return deliver(
            state, at, 'test', [], title(at)+'\n오늘 알림 시험입니다. 장애가 생기면 이 대화방으로 알려 드립니다.', sender)


def tested(state, at):
    """True or False for today's latest delivery evidence. None when there is no test today."""
    today = [d for d in state['deliveries'] if d['at'][:10] == at.date().isoformat()]
    if any(datetime.fromisoformat(d['at']) > at for d in today):
        return None
    if not any(d['kind'] == 'test' for d in today):
        return None
    # A normal delivery cannot clear a failed delivery. Require a later explicit test.
    for event in reversed(today):
        if event['delivered'] is not True:
            return False
        if event['kind'] == 'test':
            return True
    return None


def announce(text, at):
    """Tell the phone what somebody just typed on this PC. It is no fault and leaves no record that tested() would read."""
    try:
        return channel() is None and ops_alert.send_ops_alert_sync(clean(title(at)+'\n'+text)) is True
    except Exception:
        return False


def unit_state(unit, *names):
    """Read one unit's systemd properties. An empty result means unknown."""
    try:
        done = subprocess.run(['systemctl', '--user', 'show', unit, '-p', ','.join(names)],
                              timeout=2, capture_output=True, text=True, check=False)
        return dict(line.split('=', 1) for line in done.stdout.splitlines()) if done.returncode == 0 else {}
    except (OSError, ValueError, subprocess.SubprocessError):
        return {}


def job_recovery(job, text):
    """A restarted job is not a recovered job. Return None until its success is confirmed."""
    state = unit_state(f'prism-{job}.service', 'LoadState', 'ActiveState', 'SubState', 'Result',
                       'ExecMainExitTimestampMonotonic')
    name = text.removesuffix(JOB_FAILED)
    if state.get('LoadState') != 'loaded':
        return None
    if job == 'oci-feed' and (state.get('ActiveState'), state.get('SubState')) == ('active', 'running'):
        return f'[복구] {name} 작업이 다시 실행 중입니다.'
    # A unit that has not run since boot also reads inactive and success, with no exit time.
    if (state.get('ActiveState') == 'inactive' and state.get('Result') == 'success'
            and state.get('ExecMainExitTimestampMonotonic', '0') != '0'):
        return f'[복구] {name} 작업이 정상으로 끝났습니다.'
    return None


def db1_retry_ahead(at):
    """After-hours trades move the broker's daily close, so the 16:12 and 17:12 runs often fail and 07:18 passes.
    Wait only for a confirmed retry. Unreadable times and a failed morning run are faults."""
    def moment(unit, name):
        _, day, clock, zone = unit_state('prism-db1-close.'+unit, name)[name].split()
        if zone != 'KST':
            raise ValueError('zone')
        return datetime.fromisoformat(f'{day}T{clock}+09:00')
    try:
        started = moment('service', 'ExecMainStartTimestamp')
        retry = moment('timer', 'NextElapseUSecRealtime')
    except (KeyError, ValueError):
        return False
    # Friday 17:12 to Monday 07:18 is under three days. A longer gap means that retries did not run.
    return (started.hour >= 16 and retry.hour in (7, 17)
            and started <= at < retry < started+timedelta(days=3))


def session_over(at):
    try:
        return at.strftime('%H:%M') >= h.calendar_info(at)[1]['close']
    except Exception:
        return True


def settling(at):
    return session_over(at) and not session_over(at-SETTLED)


def unlooked(key):
    """The check of this row is still to come today, or it could not be made. Nobody knows whether its fault is over."""
    try:
        row = read(h.HOME/'latest.json')['rows'].get(key.removeprefix('health.'), {})
        return row.get('state') == 'unknown' or row.get('state') == 'wait' and row['reason'] in ('waiting', 'closed')
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return False    # A report that cannot be read is a fault of its own.


def recovery(key, text, faults, at):
    """Say what is true now, or return None to keep an alert whose state is unknown."""
    if key.startswith('job.'):
        return job_recovery(key.removeprefix('job.'), text)
    name, stock = plain(key), key[len(plain(key)):]
    # Without the calendar nobody looked at the executor, and nobody knows whether the session is over.
    if name.split('.')[0] == 'live' and 'health.calendar' in faults:
        return None
    if (name in SESSION_ONLY or name == NO_TRADE) and session_over(at):
        return '[종료] 장이 끝나 더 확인하지 않습니다: '+text
    if name == 'live.reconcile' and settling(at):
        return None
    # A process that was started again may end again at once. Only its record shows that it works.
    if name == 'live.executor' and not publishing(at, owner(key)):
        return None
    # A new connection starts the clock of this fault again, and without a connection nobody looks.
    if name == 'live.status' and not normal(at, key.partition('@')[2] or h.OCI):
        return None
    # These faults mean the source of the others could not be read, or that its record measured nothing.
    # The connection of all stocks has its own source.
    if (key.startswith('health.') and ('health' in faults or unlooked(key))
            or key.startswith('live.') and text != FEED_DOWN and {'live'+stock, 'live.failing'+stock} & faults.keys()):
        return None
    return '[복구] 해결됨: '+text


def worded(new):
    """The lines of new faults. Stocks whose day was cut short alike share one line."""
    lines = {}
    for key, text in new.items():
        name, mark = plain(key), '[장애] '
        if name in ('preflight', 'daily.review'):
            mark = ''
        elif name in ('live.lastday', 'pc.disk'):
            mark = '[안내] '
        stock, end, rest = text[1:].partition('] ') if name in CUT and text.startswith('[') else ('', '', text)
        lines.setdefault((mark, name if end else key, rest), []).append(stock)
    return [mark+(f"[{', '.join(names)}] " if names[0] else '')+rest for (mark, _, rest), names in lines.items()]


def update(faults, at, sender=None, *, outcome=None):
    """Send urgent and routine changes separately, with independent retry budgets."""
    if channel():
        return False
    day = at.date().isoformat()
    # The calendar reminder is a to-do that only the monitor passes. It has no recovery.
    faults = dict(faults)
    notice = faults.pop('events', None)
    live = stocks(at)
    tickers = {cfg.ticker for cfg in live if cfg}
    hourly = HOURLY_LIMIT+HOURLY_MORE*(len(live)-1)
    with record() as state:
        state['active'].pop('events', None)
        if 'job.db1-close' in faults and db1_retry_ahead(at):
            # Forget it completely, so that a later real failure is sent as new.
            del faults['job.db1-close']
            state['active'].pop('job.db1-close', None)
        reset_critical_attempts(state, at, faults)
        # Yesterday's decision or executor state did not recover just because the date changed.
        active = state['active'] = {k: v for k, v in state['active'].items()
                                    if v['day'] == day or k.startswith(('health', 'job.'))}
        if 'live.reconcile' in active and legacy_reconcile(active['live.reconcile']['text']):
            del active['live.reconcile']
        fresh = {k: text for k, text in faults.items() if k not in active or active[k]['text'] != text
                 or plain(k) not in ONCE and at-datetime.fromisoformat(active[k]['at']) >= REPEAT}
        # Nobody looked at a stock that is not in the list of this moment.
        gone = {k: recovery(k, active[k]['text'], faults, at) if '@' not in k or k.partition('@')[2] in tickers else None
                for k in active if k not in faults and plain(k) not in ONCE}
        # A plain key can concern all stocks.
        held = {k for k in {*fresh, *gone} if plain(k) in WHILE_HELD and any(
            exposed(at, cfg) for cfg in live if '@' not in k or cfg and cfg.ticker == k.partition('@')[2])}
        result = True
        for urgent in (True, False):
            new = {k: text for k, text in fresh.items() if critical(k, k in held) == urgent}
            recovered = [k for k, line in gone.items() if line and critical(k, k in held) == urgent]
            if urgent:
                ready = critical_ready(state, at, new, 'fault')
                ready_recovered = critical_ready(state, at, recovered, 'recovery')
                if outcome is not None and (len(ready) != len(new) or len(ready_recovered) != len(recovered)):
                    outcome['limited'] = True
                new = {k: new[k] for k in ready}
                recovered = ready_recovered
            if not new and not recovered:
                continue
            if not urgent and routine_count(state, at) >= hourly:
                # The user already has the fault. Its recovery must not wait for the hour to end,
                # unless the channel itself is failing.
                kept = [] if state['deliveries'][-1]['delivered'] else recovered
                if new or kept:
                    suppress(state, at, 'fault', [*new, *kept], 'hourly_limit')
                    if outcome is not None:
                        outcome['limited'] = True
                new = {}
                recovered = [k for k in recovered if k not in kept]
                # A recorded rate limit is an expected skip, not a failed delivery.
                if not recovered:
                    continue
            lines = worded(new)+[gone[k] for k in recovered]
            ok = deliver(state, at, 'critical' if urgent else 'fault', [*new, *recovered],
                         '\n'.join([title(at), *lines]), sender)
            if urgent:
                critical_result(state, at, new, 'fault', ok)
                critical_result(state, at, recovered, 'recovery', ok)
            if ok:
                active.update({k: dict(text=text, day=day, at=at.isoformat(timespec='seconds'))
                               for k, text in new.items()})
                for k in recovered:
                    del active[k]
            else:
                result = False
        # Faults go first. A reminder must not use their hourly budget on a failing channel.
        if notice and result and state.get('noticeDay') != day:
            if routine_count(state, at) >= hourly:
                suppress(state, at, 'notice', ['events'], 'hourly_limit')
                if outcome is not None:
                    outcome['limited'] = True
            elif deliver(state, at, 'notice', ['events'], title(at)+'\n[안내] '+notice, sender):
                state['noticeDay'] = day
            else:
                result = False
        return result


SOLD = dict(TARGET='목표가 익절', STOP='손절', EMERGENCY_STOP='비상 손절', TIME='보유 기한 종료', TOTAL_LOSS='누적 손실 한도')


def filled(at, seen, cfg=None):
    """Lines for real fills recorded after `seen`, and the last event read. Prices and quantities stay out."""
    from tools.swing_live_h1_view import bought as kept
    from tools.swing_live_ledger import State, apply, read_lines
    events, _ = read_lines(folder_of(cfg)/at.date().isoformat()/'events.jsonl')
    orders, prior, last, news = {}, {}, seen, {}
    for e in events:
        key = e['book'], e.get('id')
        if e['type'] == 'session':
            prior[e['book']] = e.get('priorClose')
        elif e['type'] == 'intent':
            orders[key] = dict(e, prior=prior.get(e['book']))
        elif e['type'] == 'fill' and e['seq'] > seen and e['book'].startswith('LIVE/'):
            news[key] = e       # fills are cumulative, so the newest one tells the whole story
        last = max(last, e['seq'])
    lines = []
    for key, e in news.items():
        o = orders[key]
        done = '모두' if e['filled'] == o['qty'] else '일부'
        clock = datetime.fromisoformat(e['at']).astimezone(h.KST).strftime('%H:%M')
        if o.get('reason') == CORE:
            state = State()     # all of today, also from several orders
            for event in events:
                if event['book'] == e['book']:
                    apply(state, event)
            lines += [line for line in (f'[체결] {clock} {text}' for text in kept(state)) if line not in lines]
        elif o['side'] == 'buy':
            level = f" (전 거래일 종가 대비 {percent(o['limit']/o['prior']-1)})" if o['prior'] else ''
            lines.append(f"[체결] {clock} {o['stage']}차 매수가 {done} 체결됐습니다.{level}")
        else:
            stage = f"{o['stage']}차 " if o['stage'] else ''
            lines.append(f"[체결] {clock} {stage}매도가 {done} 체결됐습니다. ({SOLD.get(o['reason'], '기타')})")
    return lines, last


def fills(at, sender=None, cfg=None):
    """Tell the user about new real fills of one stock, once each. An unsent message is repeated with the next check."""
    if channel():
        return False
    day, name = at.date().isoformat(), tag('fills', cfg)
    keys = [name]*(name != 'fills')
    with record() as state:
        saved = state.get(name)
        seen = saved['seq'] if saved and saved['day'] == day else 0
        lines, last = filled(at, seen, cfg)
        failed = sum(d['kind'] == 'fill' and d['keys'] == keys and d['delivered'] is not True and
                     at-datetime.fromisoformat(d['at']) < timedelta(hours=1)
                     for d in state['deliveries'])
        if lines and failed >= HOURLY_LIMIT:
            suppress(state, at, 'fill', keys, 'hourly_limit')
            return True
        if lines and not deliver(state, at, 'fill', keys, '\n'.join([title(at)+' '+name_of(cfg), *lines]), sender):
            return False
        state[name] = dict(day=day, seq=last)
    return True


# Two short messages a day: the orders after the open and the result after the close. No price, amount or quantity.

def percent(value):
    return f'{round(value*100, 1)+0:+.1f}%'      # +0 turns -0.0 into 0.0


def day_events(at, cfg):
    """Today's events of the real book. The one-share test is no trading day, and two books at once are not explained."""
    from tools.swing_live_ledger import LIVE as REAL, read_lines
    from tools.swing_live_policy import ONE_SHARE
    events = [e for e in read_lines(folder_of(cfg)/at.date().isoformat()/'events.jsonl')[0]
              if e['book'].startswith(REAL+'/') and e['book'] != f'{REAL}/{ONE_SHARE}']
    return events if len({e['book'] for e in events}) == 1 else []


def ordered(at, cfg):
    """The accepted buys of today and, where one price sells everything, that price. Shares with such a price are told
    without a buy too. None when there is nothing to say. Every percent counts from yesterday's close, as in a stock app.
    """
    from tools.swing_live_ledger import State, apply
    from tools.swing_live_r6 import SIXTH, sixth
    state, plan, sent, buys, core = State(), None, {}, {}, False
    for e in day_events(at, cfg):
        apply(state, e)
        if e['type'] == 'plan':
            plan = e
        elif e['type'] == 'intent' and e.get('reason') == CORE:
            core = True
        elif e['type'] == 'intent' and e['side'] == 'buy':
            sent[e['id']] = e, state.session['priorClose']
        elif e['type'] == 'accepted' and e['id'] in sent:
            buys[sent[e['id']][0]['stage']] = sent[e['id']]
        elif e['type'] == 'closed' and e['state'] == 'rejected' and e['id'] in sent:      # refused after all
            buys.pop(sent[e['id']][0]['stage'], None)
    # A halt, the end of the day and a changed base price have their own messages.
    held = state.qty and (state.position.get('r5') or {}).get('policy') in SIXTH
    if state.halt or state.ended or 'REBASED' in state.hits or not (buys or held or core):
        return None
    text = '기본 보유 매수 주문'+' · '*bool(buys) if core else ''
    text += buys and '매수 '+', '.join(f"{stage}차 {percent(o['limit']/prior-1)}" for stage, (o, prior) in sorted(buys.items())) or ''
    terms = state.position if held else plan        # shares keep the stop of the day on which they were first bought
    stop = sixth(terms.get('r5') or {}, terms['anchor'])
    if text and not core and state.session.get('coreCash') and not state.core_off:
        text += f' · 기본 보유는 장 시작 {AFTER_OPEN}분 뒤에 삽니다'
    return (text or '보유 중')+(f" · 손절 {percent(stop/state.session['priorClose']-1)}" if stop else '')


def unordered(at, opened, cfg):
    """Why a stock that may buy today has no order, so that silence never hides a fault. None: nothing to say. False: wait."""
    from tools.swing_live_ledger import State, apply
    from tools.swing_live_r6 import SIXTH
    from tools.swing_preflight import decision as verified
    root, state = folder_of(cfg), State()
    for e in day_events(at, cfg):
        apply(state, e)
    # Shares, a sale, a halt, a reached limit and a day on which nothing is bought anyway have their own messages.
    if (traded(state.position) or state.exited or state.halt or state.ended or state.hits
            or at.date().isoformat() in no_buy_days(cfg.ticker if cfg else h.OCI)
            or verified(at, root) != 'GO' or declined(at, cfg) is not False or below_average(root, at)):
        return None
    if state.plan and not state.plan['buys'] and not (state.session.get('coreCash') and not state.core_off):
        return '정한 돈이 한 주 값보다 적어 오늘은 사지 않습니다.'
    if state.signal == 0 and state.session['policy'] in SIXTH:
        return '가격이 이미 모두 파는 가격에 닿아 오늘은 사지 않습니다.'
    if at < opened+NO_ORDER:
        return False
    if executor(at, True, cfg):
        return None         # told as a fault
    return ('매수 주문이 접수되지 않았습니다. 증권사 앱의 오늘 주문 내역과 대시보드의 현황을 확인하십시오.' if state.orders else
            '아직 매수 주문이 없습니다. 대시보드의 현황을 확인하십시오.')


def bought(orders):
    """The stages of which shares were bought today. The last order of a stage tells whether it is complete."""
    stages = {}
    for o in orders:
        if o.side == 'buy' and o.reason != CORE:
            some, _ = stages.get(o.stage, (False, None))
            stages[o.stage] = some or o.filled > 0, o.state == 'filled'
    stages = {n: full for n, (some, full) in sorted(stages.items()) if some}
    if not stages:
        return []
    numbers = [*stages]
    first, last = numbers[0], numbers[-1]
    name = f'{first}~{last}차' if first < last and last-first == len(numbers)-1 else ', '.join(f'{n}차' for n in numbers)
    part = ', '.join(f'{n}차' for n in numbers if not stages[n])
    if part and len(numbers) == 1:
        return [f'{name} 매수가 일부 체결됐습니다.']
    return [f'{name} 매수가 체결됐습니다'+(f' ({part}는 일부)' if part else '')+'.']


def holding(state, at, closed, cfg):
    """The shares at the end of the day. Numbers only from a status after the close that agrees with the ledger."""
    try:
        data, p = read(folder_of(cfg)/at.date().isoformat()/'status.json'), state.position
        now = data['position']
        if (data['date'] == at.date().isoformat() and datetime.fromisoformat(data['at']) >= closed
                and all(now[k] == p[k] for k in ('qty', 'avg', 'stage')) and 'REBASED' not in state.hits):
            # `unrealized` is State.worth(): after the cost of buying and of selling.
            gain = data['pnl']['unrealized']/(p['qty']*p['avg']*(1+state.session['fee']))
            return f"보유 {int(now['day'])}일째, 산 값보다 {percent(gain)}."
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return '보유 중입니다.'


def closing(at, closed, cfg):
    """What happened today in one stock. False while its real book may still end, None when it did not end properly."""
    from tools.swing_live_h1_view import bought as kept
    from tools.swing_live_ledger import State, apply
    state, reason, manual, ended, cost, had, shared = State(), None, False, None, 0, 0, False
    for e in day_events(at, cfg):
        if e['type'] == 'fill' and state.orders[e['id']].side == 'sell':
            # Of H1 only the shares of R10 are sold, so their own average price tells what the sale brought.
            cost += (e['filled']-state.orders[e['id']].filled)*(traded(state.position) or state.position)['avg']
        apply(state, e)
        had = max(had, ((state.position or {}).get('core') or {}).get('qty', 0))       # the most of today. Only a sale by hand takes from it.
        shared = shared or bool(traded(state.position))
        if e['type'] == 'fill' and state.orders[e['id']].side == 'sell':
            reason = SOLD.get(state.orders[e['id']].reason, '기타')
        elif e['type'] == 'manual':
            manual = True
            if any(f['side'] == 'sell' for f in e['fills']):
                reason = '직접 매도'
        elif e['type'] == 'session_end':
            ended = datetime.fromisoformat(e['at'])
    if state.session and not state.ended and not state.halt and at < closed+LATEST:
        return False
    if not state.ended or state.halt or ended >= closed+LATEST:     # an end written later says nothing about the day
        return None
    s = state.session
    parts = bought(state.orders.values())+kept(state)
    if reason:
        if not manual:      # shares sold by hand are in the result, but not in the orders
            proceeds = sum(o.amount for o in state.orders.values() if o.side == 'sell')*(1-s['fee']-s['tax'])
            gain = proceeds-cost*(1+s['fee']) if any((p or {}).get('core') for p in (s['position'], state.position)) else state.realized-s['realized']
            reason += f', {percent(gain/(proceeds-gain))}'
        core = ((state.position or {}).get('core') or {}).get('qty', 0)
        if shared or not had:
            parts.append(('나누어 산 주식을 ' if had else '')+f"{'일부' if traded(state.position) else '모두'} 팔았습니다({reason}).")
        if core < had:
            parts.append(f"기본 보유{'도' if shared else '를'} {'일부' if core else '모두'} 파셨습니다.")
        elif core and not traded(state.position):
            parts.append('기본 보유는 그대로 있습니다.')
    if state.qty:
        parts.append(holding(state, at, closed, cfg))
    return ' '.join(parts) or '사고판 것이 없습니다.'


def next_day(at, cfgs):
    """The next trading day, for the stocks of this message. Nothing when the calendar does not know it."""
    try:
        day = h.calendar_info(at)[2]
        opens = day and h.opening(day)
    except Exception:
        opens = None
    if not opens:
        return []
    date = datetime.fromisoformat(day)
    text = f"다음 거래일은 {date.month}/{date.day}({'월화수목금토일'[date.weekday()]})입니다."
    if opens != '09:00':
        hour, minute = map(int, opens.split(':'))
        text += f' {hour}시{f" {minute}분" if minute else ""}에 엽니다.'
    resting = [name_of(cfg) for cfg in cfgs if day in no_buy_days(cfg.ticker if cfg else h.OCI)]
    if len(resting) == len(cfgs):
        text += ' 새로 사지 않는 날입니다.'
    elif resting:
        ending = '은' if (ord(resting[-1][-1])-ord('가')) % 28 else '는'
        text += f" {', '.join(resting)}{ending} 새로 사지 않습니다."
    return [text]


def daily(at, session, cfgs, sender=None):
    """Send the orders or the result of the day, each once. An unsent message is repeated with the next check."""
    if channel():
        return False
    day = at.date().isoformat()
    opened, closed = (datetime.fromisoformat(f'{day}T{session[k]}:00+09:00') for k in ('open', 'close'))
    if os.environ.get('PRISM_SWING_DAILY', '').strip().lower() == 'off':
        return True
    if opened+ORDERED <= at < closed:       # after the close no order rests any more
        key, word = 'day.orders', '주문'

        def tell(at, cfg):
            return ordered(at, cfg) or unordered(at, opened, cfg)
    elif at >= closed+RESULT:
        key, word, tell = 'day.close', '마감', lambda at, cfg: closing(at, closed, cfg)
    else:
        return True
    try:
        if load().get(key) == day:
            return True
    except (ValueError, KeyError):
        pass        # record() puts the damaged file aside
    told, lines = [], []
    for cfg in cfgs:
        try:
            text = tell(at, cfg)
        except Exception as exc:        # the executor reports a ledger that it cannot read
            print('Day line failed', type(exc).__name__)
            continue
        if text is False:
            return True         # one message for all stocks, with the next check
        if text:
            told.append(cfg)
            lines.append(f'[{word}] {name_of(cfg)}: {text}')
    if not lines:
        return True
    if word == '주문':
        measured = [line for line in lines if '%' in line]
        if measured:
            lines.append('전 거래일 종가에서 잰 값입니다.'+(' 닿지 않으면 사지 않습니다.' if any(': 매수 ' in line or ' · 매수 ' in line for line in measured) else ''))
    else:
        lines += next_day(at, told)
    with record() as state:
        failed = sum(key in d['keys'] and d['delivered'] is not True and
                     at-datetime.fromisoformat(d['at']) < timedelta(hours=1) for d in state['deliveries'])
        if failed >= HOURLY_LIMIT:
            suppress(state, at, 'notice', [key], 'hourly_limit')
            return True
        # A kind that server/handlers/live-run.mjs does not know would make the page lose the whole record.
        if not deliver(state, at, 'notice', [key], '\n'.join([title(at), *lines]), sender):
            return False
        state[key] = day
    return True


def recent(value, at, limit):
    return timedelta(seconds=-5) <= at-datetime.fromisoformat(value) <= limit


def reconcile_unconfirmed(value, at):
    """Require the executor's continuous-unknown clock and a recent check."""
    if not isinstance(value, dict) or 'ok' not in value or value['ok'] is not None:
        return False
    try:
        since = datetime.fromisoformat(value['since'])
        checked = datetime.fromisoformat(value['at'])
        return (since.tzinfo is not None and checked.tzinfo is not None
                and checked-since >= RECONCILE_DELAY and at-since >= RECONCILE_DELAY
                and recent(value['at'], at, STALE))
    except (ValueError, KeyError, TypeError):
        return False


def unit_label(name):
    if not isinstance(name, str) or not UNIT_NAME.fullmatch(name):
        return '이름 확인 필요'
    name = re.sub(r'-[0-9a-f]{8}$', '', name)  # A release hash is not useful to the reader.
    return re.sub(r'@(\d{6})', lambda m: '@'+UNIT_SYMBOLS.get(m[1], '기타 종목'), name)


def opening(at):
    """Days that the exchange opens or closes now, unlike the saved calendar, and that tools/watch_calendar.py leaves to a person."""
    try:
        data, today = read(h.watch.HOME/'calendar-check.json'), at.date().isoformat()
        looked = datetime.fromisoformat(data['at'])
        old = at-looked > timedelta(days=5)
        # A day that had passed when it was looked at stays a problem. Records of the old version have no `first`.
        days = [f"{int(r['date'][5:7])}/{int(r['date'][8:])} {'개장' if r['now'] else '휴장'}으로 바뀜"
                for r in data['changed'] if (r.get('stuck') or 'first' not in r)
                and (r['date'] >= today or r['date'] < looked.astimezone(at.tzinfo).date().isoformat())]
    except (OSError, ValueError, KeyError, TypeError):
        return {}
    more = f' 외 {len(days)-3}일' if len(days) > 3 else ''
    lines = [f"거래소 개장일이 저장한 달력과 다릅니다({', '.join(days[:3])}{more}). "
             '스스로 고칠 수 없는 경우라 달력을 직접 고쳐야 합니다.']*bool(days)
    lines += ['거래소 개장일을 닷새 넘게 다시 확인하지 못했습니다.']*old
    return {'health.opening': ' '.join(lines)} if lines else {}


def corrected_days(at, since):
    """A line about each opening day that was corrected after `since`. A reminder, not a fault."""
    lines = []
    try:
        for r in read(h.watch.HOME/'calendar-check.json')['corrected']:
            when = datetime.fromisoformat(r['at']).astimezone(at.tzinfo)
            day, opened = date.fromisoformat(r['date']), r['opened']
            if not since < when <= at:
                continue
            name = f'{day.month}/{day.day}'
            if day < when.date():
                lines.append(f"{name}에 거래소가 {'연' if opened else '쉰'} 것을 확인해 저장한 개장일을 고쳤습니다.")
            else:
                lines.append(f"거래소가 {name}을 {'여는' if opened else '쉬는'} 날로 바꿔 저장한 개장일을 고쳤습니다. "
                             +('그날도 매매합니다.' if opened else '그날은 매매하지 않습니다.'))
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return lines


def cause(row):
    """The reason of a failed check in words."""
    # EGW00133 and EGW00201 are limits of the broker that pass by themselves. Without a code a firewall may have answered.
    if ((row.get('httpStatus') in (401, 403) or row.get('failureKind') == 'REJECTED')
            and row.get('brokerCode', 'UNKNOWN') not in ('EGW00133', 'EGW00201', 'UNKNOWN')):
        return KEY_REFUSED
    return REASONS.get(row['reason'], '확인이 필요합니다')


def service_year(at):
    """A line about the end of the broker's API year: weekly in its last 30 days, daily in the last 7 and after it.

    Without a recorded day nothing is said.
    """
    try:
        end = date.fromisoformat(SERVICE_END.read_text().strip())
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        return '한국투자증권 API 이용 기간의 기록을 읽지 못했습니다.'
    left, day = (end-at.date()).days, f'{end.month}/{end.day}'
    if left < 0:
        return f'한국투자증권 API 이용 기간이 {day}에 끝난 것으로 적혀 있습니다. 연장하셨으면 새 날짜를 적어야 합니다.'
    if left > 30 or left > 7 and at.weekday():
        return None
    return (f"한국투자증권 API 이용 기간이 {f'{left}일 남았습니다({day}까지)' if left else '오늘 끝납니다'}. "
            '끝나면 조회와 주문, 손절이 모두 멈춥니다. 연장하면 키가 바뀌므로 장이 끝난 뒤에 하십시오.')


def health(at):
    try:
        data = read(h.HOME/'latest.json')
        if not recent(data['at'], at, timedelta(minutes=12)):
            return {'health': '상태 점검이 멈췄습니다.'}
        rows = data['rows']
        # The 08:30 check supersedes 08:05. Practice penny quotes and the NXT sample are not faults.
        skip = {*h.PENNY, 'nxt', 'firstNxt', *(first for first, later in (('firstAuth', 'auth'),
                ('firstBalance', 'account')) if rows.get(later, {}).get('state') == 'ok')}
        found = {'health.'+k: f"{LABELS.get(k, '기타 점검')}: {cause(r)}."
                for k, r in rows.items() if r['state'] == 'error' and k not in skip}
        if rows.get('disk', {}).get('state') == 'warn':     # Once a day while there is still time to clear up.
            found['pc.disk'] = ('PC 디스크에 남은 공간이 15GB보다 적습니다. 5GB 아래로 내려가면 새로 사지 않습니다. '
                                'C 드라이브에서 쓰지 않는 파일을 지우십시오.')
        if 'health.services' in found:
            values = rows['services'].get('values', {})
            failed = values.get('failedJobs', [])
            for job in failed:
                if job in h.CLOSE_JOBS:
                    found['job.'+job] = h.CLOSE_JOBS[job]+JOB_FAILED
            stopped = values.get('stopped')  # Absent in records written by the old version.
            if isinstance(stopped, list) and stopped:
                found['health.services'] = (f"{LABELS['services']}: {REASONS['service']}"
                                            f"({', '.join(map(unit_label, stopped))}).")
            elif stopped == [] and failed and all(job in h.CLOSE_JOBS for job in failed):
                del found['health.services']  # Each failed job already has its own line.
        return {**found, **opening(at)}
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return {'health': '상태 점검 결과를 읽지 못했습니다.'}


# Conditions that end by themselves. Until then nothing is sold.
WAITING = dict(
    ORDER_UNSEEN='가 낸 주문이 증권사 주문 목록에 보이지 않거나 읽을 수 없어 매도와 매수를 멈추고 기다립니다. 다시 보이면 스스로 이어집니다. '
                 '증권사 앱에서 주문과 보유 수량을 확인하십시오.',
    LOCKED='가 보유한 주식 일부가 증권사에서 묶여 있어 매도와 매수를 멈추고 기다립니다. 풀리면 스스로 이어집니다. '
           '증권사 앱에서 매도 가능 수량과 직접 내신 주문을 확인하십시오.')


def executor(at, trading, cfg=None):
    """Read the executor's public status. Its free text never reaches a message."""
    folder = folder_of(cfg)/at.date().isoformat()
    try:
        data = read(folder/'status.json')
    except FileNotFoundError:
        started = trading and (folder/'arm.json').exists() and awaited(at, cfg)
        return {'live': '당일 승인이 있지만 실행기 기록이 없습니다.'} if started else {}
    except (OSError, ValueError):
        return {'live': '실행기 상태를 읽지 못했습니다.'}
    try:
        if data['date'] != at.date().isoformat() or data['ticker'] != (cfg.ticker if cfg else h.OCI) or \
                data['mode'] not in ('HALTED','LIVE','DRY_RUN'):
            raise ValueError('identity')
        practice = data['mode'] == 'DRY_RUN' or (
            data['mode'] == 'HALTED' and isinstance(data['halt'], dict)
            and str(data['halt'].get('reason')).startswith('[연습]'))
        name = '연습 실행기' if practice else '실전 실행기'
        cause = CAUSES[data['cause']]+' ' if data.get('cause') in CAUSES else ''
        if data.get('failing') is True:     # Written instead of a normal record. Nothing below was measured.
            held = data['position']
            return {'live.failing': name+'가 오류로 시작하지 못해 자동 매도가 돌고 있지 않습니다. '+(
                '기록상 보유한 주식이 없습니다.' if held is None else '기록상 보유한 주식이 있습니다.' if held.get('qty')
                else '주식을 보유하고 있는지도 확인하지 못했습니다.')+' '+cause+'증권사 앱에서 보유와 주문을 직접 확인하십시오.'}
        found = {}
        if cause:
            found['live.cause'] = name+'가 다시 시작하지 못해 자동 매도가 돌고 있지 않습니다. '+cause+'증권사 앱에서 보유와 주문을 직접 확인하십시오.'
        if data['mode'] == 'HALTED' or data['halt'] is not None:
            found['live.halt'] = name+'가 정지했습니다. 대시보드에서 사유를 확인하십시오.'
        if 'UNTRACKED_FILES' in data.get('buyBlocks', []):
            found['release.extra'] = name+'가 배포 폴더의 미추적 파일로 신규 매수를 제한했습니다.'
        if 'EXECUTOR_ERROR' in data.get('buyBlocks', []):
            found['live.error'] = name+'가 반복 오류로 매수를 멈췄습니다. 잔고 대조 후 매도만 허용합니다.'
        if 'BUY_REJECTED' in data.get('buyBlocks', []):
            found['live.rejected'] = name+'의 매수 주문이 여러 번 거절되거나 증권사에 접수되지 않아 오늘 신규 매수를 멈췄습니다. 매도는 계속합니다.'
        if 'MA200_UNKNOWN' in data.get('buyBlocks', []):
            found['live.average'] = name+'가 200일 평균을 계산할 자료가 모자라거나 오래돼 오늘은 새로 사지 않습니다. 매도는 계속합니다.'
        kept = (data.get('position') or {}).get('a1') or {}     # shares of A1 or R10, see view() in tools/swing_live_a1.py
        if kept.get('rebased'):
            if kept['rebased'] == 'TODAY':
                found['live.rebased'] = ('분할이나 증자 등으로 거래소 기준가가 어제 종가와 크게 다릅니다. '+name+'가 이 주식을 더 사지도, 스스로 팔지도 않습니다. '
                                         '분할이나 증자가 맞으면 다 팔 때까지 이 상태가 이어집니다. 수량과 평균은 증권사 앱에서 확인하시고, 파실 때는 직접 파십시오.')
        elif 'REBASED' in data.get('buyBlocks', []):
            found['live.rebased'] = '오늘 거래소 기준가가 어제 종가와 크게 다릅니다(증자·분할 가능). '+name+'가 새로 사지 않습니다.'+(
                ' 보유 주식의 손익은 실제와 다르게 계산될 수 있으니 증권사 앱에서 확인하십시오.' if (data['position'] or {}).get('qty') else '')
        if trading and 'FOREIGN_ORDER' in data.get('buyBlocks', []):
            found['live.foreign'] = (name+'가 내지 않은 주문이 증권사에 남아 있거나 읽을 수 없어 신규 매수를 멈췄습니다. 보유분 매도는 계속합니다. '
                                     '직접 내신 주문이면 취소하십시오. 체결되면 보유 수량이 달라져 매도까지 멈춥니다.')
        if trading and 'OTHER_RECORD' in data.get('buyBlocks', []):
            found['live.other'] = '다른 종목의 거래 기록을 읽지 못해 새로 사지 않습니다. 가진 주식의 매도는 계속합니다. PC에서 기록을 확인하십시오.'
        from tools.swing_preflight import kept_name
        if kept.get('totalLoss'):       # told on the day it was reached. The shares can stay for months after it.
            if kept['totalLoss'] == 'TODAY':
                found['live.limit'] = (name+'가 누적 손실 한도에 닿아 새 매수를 멈췄습니다. '+kept_name(kept, data.get('ticker'), data.get('core'))+'으로 산 주식은 팔지 않고 들고 있습니다. '
                                       '다시 사시려면 PC에서 새로 승인하십시오. 그날의 계좌 금액이 새 기준이 됩니다.')
        elif data['limits']['hit'] is not None:
            found['live.limit'] = name+'가 손실 한도에 걸렸습니다.'
        if data.get('unsold') is True:      # Absent in records written by the old version.
            found['live.unsold'] = name+'가 팔기로 한 주식이 마감까지 다 팔리지 않았습니다. 다음 거래일에 이어서 팝니다.'
        if data.get('unseen') is True:
            found['live.unseen'] = (name+'가 정규 거래가 끝나기 직전의 정상 시세를 받지 못해 오늘은 팔지 판단하지 않았습니다. '
                                    '주식은 그대로 있고 다음 거래일 마감에 다시 봅니다. 여섯 번째 가격에 모두 파는 규칙은 계속 작동합니다.')
        comparison = data['lastReconcile']
        problems = comparison.get('problems', []) if comparison else []
        if problems == ['ORDER_UNSEEN'] and settling(at):
            pass        # the list of the orders that have just ended is not complete yet
        elif comparison and comparison['ok'] is False:
            found['live.reconcile'] = name+next((text for code, text in WAITING.items() if code in problems),
                                                '의 잔고가 내부 기록과 다릅니다.')
        elif trading and reconcile_unconfirmed(comparison, at):
            found['live.reconcile_pending'] = name+'의 잔고 대조 결과를 2분 이상 확인하지 못했습니다.'
        if any(str(o['state']).lower() == 'unknown' for o in data['openOrders']):
            found['live.order'] = name+'의 주문 결과를 확인하지 못했습니다.'+(
                ' 모의 주문 기록을 확인하십시오.' if practice else ' 증권사 앱에서 주문을 확인하십시오.')
        if trading and data['mode'] == 'LIVE' and data.get('capitalCap', 0) is None and data['position']:
            found['live.unmanaged'] = name+'가 오늘 보유분 관리를 시작하지 못해 자동 매도가 돌고 있지 않습니다. 증권사 앱에서 보유와 주문을 직접 확인하십시오.'
        if trading and not recent(data['at'], at, STALE):
            found['live.stale'] = name+' 기록이 멈췄습니다.'
        if trading:
            found.update(feed(at, cfg, bool((data['position'] or {}).get('qty'))) if cfg else feed(at))
        if trading and data['mode'] == 'LIVE' and 'live.feed' not in found:      # without prices that is the message
            found.update(blocked(at, cfg.ticker if cfg else h.OCI))
        return found
    except (ValueError, KeyError, TypeError, AttributeError):
        return {'live': '실행기 상태를 읽지 못했습니다.'}


def normal(at, ticker):
    """Whether the feed says now that the stock is neither halted nor in a volatility interruption."""
    try:
        data = read(FEED)
        row = data['symbols'][ticker]
        return (data['connected'] is True and recent(data['at'], at, timedelta(seconds=15))
                and row['vi'] is row['halted'] is False)
    except (OSError, ValueError, KeyError, TypeError):
        return False


def blocked(at, ticker):
    """The executor neither buys nor sells until it knows that there is no halt and no volatility interruption.

    Its other blocks have their own alerts. A connection that is down has its own as well.
    """
    try:
        data = read(FEED)
        session, day = data['session'], at.date().isoformat()
        opened, end = (datetime.fromisoformat(f'{day}T{clock}:00+09:00')
                       for clock in (session['open'], session.get('continuousEnd') or '15:20'))
        if (data['connected'] is not True or not recent(data['at'], at, timedelta(seconds=15)) or session['date'] != day
                or not opened+timedelta(minutes=1) <= at < end):
            return {}
        since = data['unclear'][ticker]
        unknown, stopped = (at-max(opened, datetime.fromisoformat(since[name])) if name in since else timedelta()
                            for name in ('unknown', 'blocked'))
        if unknown >= UNCLEAR:
            return {'live.status': '거래 정지·변동성완화장치 상태를 확인하지 못해 새 주문과 손절이 멈춰 있습니다. '
                                   '증권사 앱에서 직접 확인하십시오.'}
        if stopped >= (UNCLEAR if data['symbols'][ticker]['halted'] is True else LONG_VI):
            return {'live.status': '거래 정지나 변동성완화장치가 길어져 새 주문과 손절이 멈춰 있습니다. '
                                   '증권사 앱에서 직접 확인하십시오.'}
    except (OSError, ValueError, KeyError, TypeError):
        pass        # feed() reports a file that cannot be read
    return {}


def feed(at, cfg=None, held=False):
    connected = False
    try:
        data = read(FEED)
        if data['connected'] is True and recent(data['at'], at, timedelta(seconds=15)):
            connected = True
            quote = data['symbols'][cfg.ticker if cfg else h.OCI]
            session = data.get('session')
            if (session and session.get('date') == at.date().isoformat()
                    and session.get('continuousEnd') and session['continuousEnd'] <= at.strftime('%H:%M') < session['close']):
                if (all(type(quote.get(k)) is int and quote[k]>0 for k in ('bid1','bidQty1','ask1','askQty1'))
                        and quote['bid1']<=quote['ask1'] and quote.get('vi') is not True
                        and quote.get('halted') is False and recent(quote['bookAt'], at, timedelta(seconds=15))):
                    return {}
                return {'live.feed': '마감 동시호가의 호가 수신 또는 거래 상태를 확인하십시오.'}
            if session and session.get('date') == at.date().isoformat() and session.get('open'):
                opened = datetime.fromisoformat(session['date']+'T'+session['open']+':00+09:00')
                if timedelta() <= at-opened < OPENING:
                    return {}
            if recent(quote['receivedAt'], at, timedelta(seconds=60)) and recent(
                    quote['tradeAt'], at, timedelta(seconds=60)):
                return {}
            if recent(quote['bookAt'], at, timedelta(seconds=60)):
                return {NO_TRADE: f'1분 넘게 {label(cfg)} 체결이 없습니다. 호가는 들어오고 있습니다.'}
    except (OSError, ValueError, KeyError, TypeError):
        pass
    from tools.swing_preflight import closed_today
    if connected and closed_today(at):
        return {}       # The broker's register calls this a day off, so no price will come.
    if cfg is None:
        return {'live.feed': FEED_LOST}
    if not connected:
        return {'live.feed': FEED_DOWN}
    # The broker can refuse the prices of one stock while those of the others arrive. Right after the open and after a
    # new connection the first trade may still come.
    if at-priced(data, cfg.ticker) < OPENING:
        return {}
    # Without them the executor cannot sell either (Executor.quote).
    return {'live.feed': '실시간 시세를 받지 못하고 있습니다. '+(
        '새로 사지 않으며 보유한 주식의 자동 매도도 하지 못합니다. 증권사 앱에서 직접 확인하십시오.' if held else '새로 사지 않습니다.')}


def priced(data, ticker):
    """The last moment from which nothing was missing: the open, the start of this connection, or a trade or quote."""
    found = [datetime.min.replace(tzinfo=h.KST)]
    for time in (lambda: data['session']['date']+'T'+data['session']['open']+':00+09:00', lambda: data['gaps'][-1]['to'],
                 lambda: data['symbols'][ticker]['receivedAt'], lambda: data['symbols'][ticker]['bookAt']):
        try:
            found.append(datetime.fromisoformat(time()))
        except (KeyError, IndexError, TypeError, ValueError):
            continue
    return max(found)


def below_average(root, at):
    """Whether R6 buys nothing today because of the 200-day average. None until its executor has said so."""
    day = root/at.date().isoformat()
    try:
        if read(day/'arm.json')['policy'] == 'r6':
            status = read(day/'status.json') if (day/'status.json').exists() else {}
            return 'MA200' in status['buyBlocks'] if status.get('capitalCap') else None     # there is none before its day begins
    except (OSError, ValueError, KeyError, TypeError):
        pass        # executor() reports a record that cannot be read
    return False


def declined(at, cfg=None):
    """Whether a morning answer says not to buy today: the plan itself or the warning of the other session. The executor
    asks the same question to the same saved answers. None when they cannot be read, and then it does not buy either."""
    from tools import swing_live_r5
    from tools.swing_live_a1 import MORNING
    from tools.swing_live_h1 import holding
    try:
        if read(folder_of(cfg)/at.date().isoformat()/'arm.json')['policy'] not in MORNING:
            return False
    except (OSError, ValueError, KeyError, TypeError):
        return False        # executor() reports a record that cannot be read
    try:
        plan = swing_live_r5.decision(cfg or SimpleNamespace(ticker=h.OCI), at, None)
        if plan is None and holding(folder_of(cfg), lambda: at):
            return False        # shares of A1 and R10 need no plan of today
        return not plan['allow']
    except Exception:
        return None


def approval_change(root, since):
    """What happened to the approval after `since`: STANDING for a new one, else the reason why it ended. None: nothing."""
    try:
        last = read(root/'approval-status.json')
        if last['event'] in ('STANDING', 'INVALIDATED') and datetime.fromisoformat(last['at']) > datetime.fromisoformat(since):
            return last.get('reason') or last['event']
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return None


def approval_end(root, ticker):
    """Why the approval of this stock has ended. None while it counts, and when the record is damaged or not its own."""
    try:
        last = read(root/'approval-status.json')
        return str(last['reason']) if last['event'] == 'INVALIDATED' and last['ticker'] == ticker else None
    except (OSError, ValueError, KeyError, TypeError):
        return None


def left_open(at, since, cfg=None):
    """Whether the last live day before today still had open orders at the check of `since`. The executor settles them."""
    from tools import swing_live_ledger as ledger
    try:
        for folder in ledger.books(folder_of(cfg), before=at.date().isoformat()):
            states = {}
            for e in ledger.read_lines(folder/'events.jsonl')[0]:
                if e['book'].startswith(ledger.LIVE):
                    state = states.setdefault(e['book'], ledger.State())
                    if datetime.fromisoformat(e['at']) <= datetime.fromisoformat(since):
                        ledger.apply(state, e)
            if states:
                return any(state.open() for state in states.values())
    except Exception:
        pass        # the executor reports a ledger that it cannot read
    return False


def decision(at, opened, cfg=None):
    """Report the saved decision. An unfinished one is only reported once the market is open."""
    from tools.swing_live_a1 import holding
    root = folder_of(cfg)
    path = root/at.date().isoformat()/'preflight.json'
    try:
        data = read(path)
        if data['date'] != at.date().isoformat():
            raise ValueError('date')
        # A planned day without buying is no fault. The reason comes from the reviewed calendar in this repository.
        resting = no_buy_days(cfg.ticker if cfg else h.OCI).get(data['date'])
        reason = resting and '\n'+resting.split('. ')[0].rstrip('.')+'.'
        if data['decision'] == 'GO':
            from tools.swing_preflight import decision as verified
            if verified(at, root) == 'GO':
                if resting:
                    return {'preflight': '[장전 판정] 모든 점검을 통과했습니다. 오늘은 새로 사지 않고 가진 주식만 관리합니다.'+reason}
                no = declined(at, cfg)
                if no is not False:
                    return {'preflight': '[장전 판정] 모든 점검을 통과했습니다. '+(
                        'AI가 오늘은 사지 말라고 답해' if no else '아침에 받은 AI의 답을 읽지 못해')+
                        ' 새로 사지 않고 가진 주식만 관리합니다.'}
                low = below_average(root, at)
                if low is None and (opened or at-datetime.fromisoformat(data['at']) < DECIDES):
                    return {}       # one message with the answer. After the open a lost answer changes nothing.
                if low:
                    return {'preflight': '[장전 판정] 모든 점검을 통과했습니다. 전 거래일 종가가 200일 평균보다 높지 않아 '
                                         '오늘은 새로 사지 않고 가진 주식만 관리합니다.'}
                return {'preflight': '[장전 판정] 실행 가능. 모든 점검을 통과했습니다.'}
            change = approval_change(root, data['at'])
            if change in ('STANDING', 'REVOKED') or change == 'TOTAL_LOSS' and holding(root, lambda: at):
                return {}       # Typed by the user after the check and confirmed on the phone at once. No check has failed.
                                # The limit that keeps the shares of A1 or R10 is told in full by executor().
            if change:
                return {'preflight': '[승인] 오늘 점검을 통과한 뒤에 승인이 끝나 더 사지 않습니다. '
                                     '까닭을 확인하고 PC에서 새로 승인하셔야 다시 삽니다.'}
            return {'preflight': '[장전 판정] 실행 금지. 당일 승인과 점검 기록을 다시 확인하십시오.'}
        if opened or any(c['ok'] is not None for c in data['checks']):
            # Never relay free text from files, including preflight reasons.
            failed = [c['id'] for c in data['checks'] if c['ok'] is not True]
            blocked = [CHECK_NAMES.get(key, '기타 점검') for key in failed]
            from tools.swing_preflight import closed_today
            if 'session' in failed and closed_today(at):
                return {'preflight': '[장전 판정] 증권사의 안내에 따르면 오늘은 거래소가 쉬는 날입니다. 새로 사지 않습니다.'}
            if 'approval' in failed:
                if approval_change(root, data.get('at')) in ('STANDING', 'REVOKED'):
                    return {}       # typed by the user after this check and confirmed at once, as above
                why = approval_end(root, cfg.ticker if cfg else h.OCI)
                more = [CHECK_NAMES.get(key, '기타 점검') for key in failed if key not in FOR_BUYS]
                # With shares the executor says itself, minutes later, that the limit is reached. Not twice.
                kept = why == 'TOTAL_LOSS' and holding(root, lambda: at)        # and then only on the first day
                if why == 'TOTAL_LOSS' and not kept and not more and (
                        'live.limit' in executor(at, False, cfg) or not opened and exposed(at, cfg)):
                    return {}
                if why in ENDED:
                    return {'preflight': '[장전 판정] '+ENDED[why]+' 가진 주식은 그대로 들고 있습니다.'*kept+(f"\n그 밖에 확인할 항목: {', '.join(more)}" if more else '')}
            if resting and blocked == [CHECK_NAMES['events']]:
                return {'preflight': '[장전 판정] 오늘은 새로 사지 않는 날입니다. 따로 하실 일은 없습니다.'+reason}
            if not opened and blocked == [CHECK_NAMES['reconcile']] and left_open(at, data.get('at'), cfg):
                begins = h.opening(data['date'])
                if begins:
                    again = datetime.fromisoformat(f"{data['date']}T{begins}")-timedelta(minutes=5)
                    return {'preflight': '[장전 판정] 아직 실행 금지입니다. 지난 거래일에 남은 주문을 실행기가 정리한 뒤 '
                                         f'{again:%H:%M}에 다시 점검합니다.'}
            # The check is repeated until the open, and a clock that is known to be wrong is mended with one click.
            slow = any(c['id'] == 'clock' and c['ok'] is False for c in data['checks'])
            # Windows programs do not start from WSL while another program holds most of the memory.
            silent = any(c['id'] in ('sleep', 'disk') and c['ok'] is None for c in data['checks'])
            return {'preflight': '[장전 판정] 실행 금지. 다음 항목을 확인하십시오.\n'
                                 + ', '.join(blocked)+SET_CLOCK*slow+FREE_MEMORY*silent}
    except (OSError, ValueError, KeyError, TypeError):
        if opened:
            return {'preflight': '[장전 판정] 실행 금지: 오늘 판정 기록이 없습니다.'}
    return {}


def daily_review(at, cfg=None):
    """Report review separately from a failed report job. Never expose ledger details."""
    try:
        data = read(folder_of(cfg)/at.date().isoformat()/'daily.json')
    except FileNotFoundError:
        return {}
    except (OSError, ValueError):
        return {'daily.read': label(cfg)+' 마감 보고를 읽지 못했습니다.'}
    if data.get('date') != at.date().isoformat():
        return {}
    lines = [f'[확인] {label(cfg)} 마감 보고에 확인할 항목이 있습니다. 잔고와 주문 기록을 확인하십시오.'] if data.get('state') == 'REVIEW' else []
    try:
        data = read(folder_of(cfg)/'compare'/f"{data['date']}.json")      # written later than the report
    except (OSError, ValueError):
        pass
    difference = data.get('paperDiff') or {}
    if difference.get('attention') is True:
        lines.append(f'[확인] {label(cfg)} 모의와 실제가 다릅니다. '+clean(str(difference.get('summary'))[:120])+'.')
    return {'daily.review': '\n'.join(lines)} if lines else {}


def last_day(at, day, cfg=None):
    """Tell that nothing looked after the real shares until the close of `day`, the trading day before."""
    from tools import swing_live_ledger as ledger
    root = folder_of(cfg)

    def clock():
        return at
    try:
        real = [e for e in ledger.read_lines(root/day/'events.jsonl')[0] if e['book'].startswith(ledger.LIVE)]
        if real and {e['book'] for e in real} == {e['book'] for e in real if e['type'] == 'session_end'}:
            return {}       # the usual day needs no look at the older ones
        for book in sorted(ledger.exposed(root, day, clock)):
            last = ledger.previous(root, at.date().isoformat(), book, clock)
            ran, since = '돌지 않았습니다', '그날은'
            if last.folder.name == day:
                # Today's executor can still halt that day. Only a halt of the day itself has been told.
                if last.state.ended or last.state.halt and last.state.halt['at'][:10] == day:
                    continue
                ran, since = '마감까지 돌지 못했습니다', '그 뒤로는'
            close = h.calendar_info(datetime.fromisoformat(day+'T12:00:00+09:00'))[1]['close']
            try:        # nobody writes the status of a past day again
                status = read(root/day/'status.json')
                if status['mode'] != ledger.PRACTICE and status.get('failing') is not True:
                    until = datetime.fromisoformat(status['at']).astimezone(h.KST)
                    if until >= datetime.fromisoformat(f'{day}T{close}:00+09:00'):
                        continue        # what was wrong until the close has been told that day
                    ran, since = f'{until:%H:%M}까지만 돌았습니다', '그 뒤로는'
            except (OSError, ValueError, KeyError, TypeError):
                pass
            return {'live.lastday': f'지난 거래일({int(day[5:7])}/{int(day[8:])})에 실전 프로그램이 {ran}. '
                                    f'{since} 손절과 매도 판단이 없었습니다. 남은 주식은 오늘 이어서 관리합니다.'}
    except Exception:
        pass        # the executor reports a ledger that it cannot read
    return {}


def stop_told(at, until, closed, cfg=None):
    """Whether the phone got a message during the session that this executor had stopped. Up to a minute after its last
    record it can also be the recovery from an earlier stop."""
    keys = {tag(key, cfg) for key in ('live.executor', 'live.stale')}
    return any(d['delivered'] is True and keys & {*d['keys']}
               and until+timedelta(minutes=1) <= datetime.fromisoformat(d['at']) < closed+SETTLED
               for d in load()['deliveries'])


def cut_short(at, close, cfg=None):
    """Tell in the evening that nothing looked after the real shares from some time until the close of today."""
    from tools import swing_live_ledger as ledger
    root, day = folder_of(cfg), at.date().isoformat()

    def clock():
        return at
    try:
        closed = datetime.fromisoformat(f'{day}T{close}:00+09:00')
        if at < closed+SETTLED:
            return {}
        status = read(root/day/'status.json')
        until = datetime.fromisoformat(status['at']).astimezone(h.KST)
        # One that could not start has its own alert.
        if until >= closed or status['mode'] == ledger.PRACTICE or status.get('failing') is True or status.get('cause') in CAUSES:
            return {}
        for book in sorted(ledger.exposed(root, day, clock)):
            last = ledger.previous(root, (at+timedelta(days=1)).date().isoformat(), book, clock)
            if last.folder.name == day and (last.state.ended or last.state.halt):
                continue
            if stop_told(at, until, closed, cfg) or unit_state('prism-oci-live.service', 'ActiveState').get('ActiveState') == 'active':
                break
            return {'live.cut': f'오늘 실전 프로그램이 {until:%H:%M}까지만 돌았습니다. 그 뒤로는 손절과 매도 판단이 없었습니다. '
                                '가진 주식은 다음 거래일 아침부터 이어서 관리합니다.'}
    except Exception:
        pass        # executor() reports a record that cannot be read
    return {}


def about(at, session, cfg, before=None):
    """The faults of one stock. With several stocks every text about one begins with its name."""
    now = at.strftime('%H:%M')
    try:
        found = executor(at, session['open'] <= now < session['close'], cfg)
        found.update(decision(at, now >= session['open'], cfg))
        found.update(cut_short(at, session['close'], cfg))
        found.update(daily_review(at, cfg))
        found.update(last_day(at, before, cfg) if before else {})
    except Exception:
        if cfg is None:
            raise
        found = {'live': '실행기 상태를 읽지 못했습니다.'}      # a damaged folder of one stock must not hide the others
    if cfg is None:
        return found
    return {key if (shared := key == 'release.extra' or text == FEED_DOWN) else tag(key, cfg):
            text if shared else f'[{cfg.name}] {text}' for key, text in found.items()}


def faults(at):
    found = health(at)
    if os.environ.get('PRISM_SWING_UNTRACKED') == '1':
        found['release.extra'] = '배포 폴더에 미추적 파일이 있습니다. 신규 매수 제한 상태를 확인하십시오.'
    try:
        before, session = h.calendar_info(at)[:2]
    except Exception:
        text = '거래일 달력을 읽지 못했습니다.'
        # An executor that is already running does not need it any more.
        if any(exposed(at, cfg) and not publishing(at, cfg) for cfg in stocks(at)):
            text += ' 고칠 때까지 보유한 주식의 자동 매도가 시작되지 않습니다. 증권사 앱에서 보유와 주문을 직접 확인하십시오.'
        return {**found, 'health.calendar': text}
    if session:
        for cfg in stocks(at):
            found.update(about(at, session, cfg, before))
    return found


def check(at, sender=None, *, outcome=None):
    found = faults(at)
    for text in found.values():
        print(clean(text))
    ok = update(found, at, sender, outcome=outcome)
    # Retry on the existing timer only after today's first test. Preserve disabled-by-default.
    if channel() is None and tested(load(), at) is False:
        return test(at, sender, outcome=outcome) and ok
    return ok


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('action', choices=['check', 'test'])
    action = parser.parse_args().action
    os.umask(0o077)
    at = datetime.now(h.KST)
    outcome = {}
    ok = test(at, outcome=outcome) if action == 'test' else check(at, outcome=outcome)
    if outcome.get('limited'):
        print('한도 때문에 보내지 않은 알림이 있습니다.')
        if not ok:
            print(channel() or '알림을 보내지 못했습니다.')
    else:
        print('알림 전송을 확인했습니다.' if ok else channel() or '알림을 보내지 못했습니다.')
    # A disabled channel is the default, not a failed timer. A requested test must confirm delivery.
    return int(not ok and (action == 'test' or channel() is None))


if __name__ == '__main__':
    raise SystemExit(main())
